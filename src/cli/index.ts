import os from 'node:os';
import path from 'node:path';
import { createAdapters } from '../adapters/index.js';
import { ConfigManager } from '../config.js';
import { runDaemonForeground } from '../daemon/daemon.js';
import { resolveDefaultSocketPath, sendIpcRequest } from '../daemon/ipc-server.js';
import { RegistryDB } from '../db.js';
import { runHookCli } from '../hooks/hook-runner.js';
import { formatInstallSummary, installAll, uninstallAll, type InstallerOptions } from '../installer.js';
import { LifecycleEngine, type RestoreOutcome } from '../lifecycle.js';
import { LegacyOrphanScanner } from '../legacy-scanner.js';
import { formatRulesSyncReport, syncGlobalRules } from '../rules-sync.js';
import {
  ALL_TOOLS,
  type AdoptAllResult,
  type CleanupActionRecord,
  type DaemonStatusData,
  type DoctorReport,
  type FileVersionRecord,
  type IpcRequest,
  type IpcResponse,
  type LegacyOrphanScanResult,
  type LifecycleState,
  type ManagementState,
  type RunMode,
  type SessionRecord,
  type SyncSummary,
  type ToolAdapter,
  type ToolName,
  type TrackedFileRecord,
} from '../types.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface CliOptions {
  io?: CliIo;
  homeDir?: string;
  configPath?: string;
  appDataDir?: string;
  socketPath?: string;
  adapters?: ToolAdapter[];
  installerOverrides?: Partial<InstallerOptions>;
  stdinText?: string;
}

const CLI_VERSION = '0.1.0';
const FAST_IPC_TIMEOUT_MS = 3000;
const SCAN_IPC_TIMEOUT_MS = 20_000;
const ORPHAN_IPC_TIMEOUT_MS = 60_000;

const USAGE_TEXT = `ai-sm — AI Session & File Lifecycle Manager (v${CLI_VERSION})

Usage:
  ai-sm daemon                                         Run background daemon in foreground
  ai-sm status [--json]                                Show daemon, mode, and tool status
  ai-sm doctor [--json]                                Probe tools, schemas, and circuit state
  ai-sm dry-run [--tool <t>] [--json]                  Read-only baseline & cleanup preview
  ai-sm orphans [--tool <t>] [--refresh] [--json]      Compare software vs disk for deleted legacy orphans
  ai-sm mode <dry-run|enforce|paused> [--json]         Switch operating mode
  ai-sm reset-circuit <codex|antigravity|dsh> [--json] Reset schema-drift circuit breaker
  ai-sm sessions [--tool <t>] [--state <s>] [--managed] [--legacy] [--sort recent|size] [--limit <n>] [--json]
  ai-sm adopt-all [--tool <codex|antigravity|dsh>] [--json]
  ai-sm adopt <tool> <session-id> [--dir <path>] [--title <t>] [--json]
  ai-sm files <tool> <session-id> [--json]             List tracked files in a session
  ai-sm protect <path> [--off] [--reason <r>] [--json] Protect or unprotect a tracked file
  ai-sm versions <file-id> [--json]                    List version snapshots for a file
  ai-sm restore <target> [--type action|session|version] [--json]
  ai-sm actions [--clear] [--tool <t>] [--session <id>] [--limit <n>] [--json]
  ai-sm sync-rules [--dry-run] [--remove] [--json]     Sync managed global AGENTS/GEMINI rules
  ai-sm hook <codex|antigravity> <event-name>          Hook runner entrypoint (reads stdin JSON)
  ai-sm install [--dry-run] [--mode dry_run|enforce] [--skip-dsh-plugin] [--skip-menubar] [--json]
  ai-sm uninstall [--keep-data] [--dry-run] [--json]
`;

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'tool',
  'state',
  'dir',
  'title',
  'type',
  'mode',
  'sort',
  'limit',
  'reason',
  'session',
  'socket',
  'config',
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (VALUE_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
      continue;
    }
    if (arg === '-h') {
      flags.set('help', true);
      continue;
    }
    if (arg === '-v') {
      flags.set('version', true);
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function getBoolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true;
}

function parseTool(raw: string | undefined): ToolName | null {
  if (raw === 'codex' || raw === 'antigravity' || raw === 'dsh') return raw;
  return null;
}

function parseMode(raw: string | undefined): RunMode | null {
  if (!raw) return null;
  if (raw === 'dry-run' || raw === 'dry_run') return 'dry_run';
  if (raw === 'enforce') return 'enforce';
  if (raw === 'paused') return 'paused';
  return null;
}

function parseState(raw: string | undefined): LifecycleState | null {
  if (raw === 'active' || raw === 'archived' || raw === 'pending_delete' || raw === 'trashed') {
    return raw;
  }
  return null;
}

function isDaemonUnreachableError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EACCES' || code === 'ENOTSOCK';
}

interface LocalContext {
  configManager: ConfigManager;
  db: RegistryDB;
  engine: LifecycleEngine;
  adapters: ToolAdapter[];
  close: () => void;
}

function openLocalContext(opts: CliOptions, flags: Map<string, string | boolean>): LocalContext {
  const configPath = getStringFlag(flags, 'config') ?? opts.configPath;
  const socketOverride = getStringFlag(flags, 'socket') ?? opts.socketPath;
  const configManager = new ConfigManager({
    configPath,
    homeDir: opts.homeDir,
    appDataDir: opts.appDataDir,
    overrides: socketOverride ? { socketPath: socketOverride } : undefined,
  });
  const cfg = configManager.getGlobalConfig();
  const db = new RegistryDB(cfg.dbPath);
  const engine = new LifecycleEngine({ configManager, db });
  const adapters: ToolAdapter[] = opts.adapters ?? (() => {
    const map = createAdapters({ config: cfg });
    return [map.codex, map.antigravity, map.dsh];
  })();
  return {
    configManager,
    db,
    engine,
    adapters,
    close: () => db.close(),
  };
}

function resolveSocketPathForCli(opts: CliOptions, flags: Map<string, string | boolean>): string {
  const flagSocket = getStringFlag(flags, 'socket');
  if (flagSocket) return flagSocket;
  if (opts.socketPath) return opts.socketPath;
  if (opts.appDataDir) return path.join(opts.appDataDir, 'daemon.sock');
  if (opts.homeDir && path.resolve(opts.homeDir) !== path.resolve(os.homedir())) {
    return path.join(opts.homeDir, 'Library', 'Application Support', 'ai-session-manager', 'daemon.sock');
  }
  return resolveDefaultSocketPath();
}

async function tryIpc<T>(
  socketPath: string,
  req: IpcRequest,
  timeoutMs = FAST_IPC_TIMEOUT_MS,
): Promise<{ connected: true; response: IpcResponse<T> } | { connected: false; error: unknown }> {
  try {
    const response = await sendIpcRequest<T>(socketPath, req, timeoutMs);
    return { connected: true, response };
  } catch (err) {
    if (isDaemonUnreachableError(err)) {
      return { connected: false, error: err };
    }
    throw err;
  }
}

function formatStatus(status: DaemonStatusData, daemonRunning: boolean): string {
  const lines: string[] = [
    `Daemon:  ${daemonRunning ? `running (pid ${status.pid}, uptime ${status.uptimeSec}s)` : 'stopped (local snapshot)'}`,
    `Mode:    ${status.mode}`,
    `Data:    ${status.dataDir}`,
    `Archive: ${status.archiveDir}`,
    `Log:     ${status.logPath}`,
    '',
    'Tools:',
  ];

  for (const t of status.tools) {
    const state = !t.installed
      ? 'not installed'
      : t.circuitOpen
        ? `CIRCUIT OPEN (${t.circuitReason ?? 'schema mismatch'})`
        : 'ok';
    lines.push(
      `  - ${t.tool.padEnd(12)} ${state} | ver=${t.version ?? '-'} | managed=${t.managedCount} (active=${t.activeCount}, archived=${t.archivedCount}) | legacy=${t.legacyCount}`,
    );
  }

  if (status.recentActions.length > 0) {
    lines.push('', 'Recent Actions:');
    for (const a of status.recentActions.slice(0, 5)) {
      lines.push(`  #${a.id} [${a.status}] ${a.actionType} ${a.tool}/${a.sessionId.slice(0, 12)} (${a.createdAt})`);
    }
  }

  return lines.join('\n');
}

function formatDoctor(report: DoctorReport): string {
  const lines: string[] = [
    `Daemon:  ${report.daemonRunning ? 'running' : 'stopped'}`,
    `Mode:    ${report.mode}`,
    `Config:  ${report.configPath}`,
    `DB:      ${report.dbPath}`,
    `Socket:  ${report.socketPath}`,
    '',
    'Tool Diagnostics:',
  ];

  for (const entry of report.tools) {
    const { probe, schema, circuitOpen, circuitReason } = entry;
    const status = !probe.installed
      ? 'not installed'
      : circuitOpen
        ? `CIRCUIT OPEN (${circuitReason ?? schema.reason ?? 'unknown'})`
        : schema.schemaValid
          ? 'healthy'
          : `schema invalid (${schema.reason ?? 'mismatch'})`;
    lines.push(
      `  - ${probe.tool.padEnd(12)} ${status} | ver=${probe.version ?? '-'} | dataDir=${probe.dataDir}`,
    );
  }

  if (report.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of report.warnings) {
      lines.push(`  ! ${w}`);
    }
  } else {
    lines.push('', 'Warnings: none');
  }

  return lines.join('\n');
}

function formatDryRun(summary: SyncSummary, legacyTotalByTool?: Record<ToolName, number>): string {
  const lines: string[] = [
    `Dry-Run Preview (zero filesystem mutations):`,
    `  Baseline initialized this run: ${summary.baselineInitialized ? 'yes' : 'no'}`,
    `  Newly discovered legacy:       ${summary.discoveredLegacy}`,
    `  Newly discovered managed:      ${summary.discoveredManaged}`,
    `  Planned actions:               ${summary.plannedActions.length}`,
  ];

  if (legacyTotalByTool) {
    const totalLegacy = ALL_TOOLS.reduce((acc, t) => acc + (legacyTotalByTool[t] ?? 0), 0);
    lines.push(
      `  Total legacy_unmanaged:        ${totalLegacy} (codex=${legacyTotalByTool.codex}, antigravity=${legacyTotalByTool.antigravity}, dsh=${legacyTotalByTool.dsh})`,
    );
  }

  if (summary.plannedActions.length > 0) {
    lines.push('', 'Planned Actions:');
    for (const a of summary.plannedActions) {
      lines.push(
        `  #${a.id} ${a.actionType} ${a.tool}/${a.sessionId} ${a.sourcePath ?? ''} -> ${a.targetPath ?? ''}`.trimEnd(),
      );
    }
  }

  if (summary.circuitTripped.length > 0) {
    lines.push('', 'Circuit Breakers Tripped:');
    for (const c of summary.circuitTripped) {
      lines.push(`  ! ${c.tool}: ${c.reason}`);
    }
  }

  if (summary.errors.length > 0) {
    lines.push('', 'Errors:');
    for (const e of summary.errors) {
      lines.push(`  ! ${e}`);
    }
  }

  return lines.join('\n');
}

function formatSessions(sessions: SessionRecord[]): string {
  if (sessions.length === 0) return 'No sessions found.';
  const lines = sessions.map((s) => {
    const title = s.title ? ` "${s.title.slice(0, 40)}"` : '';
    const running = s.isRunning ? ' [running]' : '';
    return `${s.tool.padEnd(11)} ${s.managementState.padEnd(16)} ${s.lifecycleState.padEnd(14)} ${s.sessionId} ${s.sizeUpdatedAt ? formatBytes(s.diskSizeBytes) : '—'}${running}${title}`;
  });
  return lines.join('\n');
}

function formatFiles(files: TrackedFileRecord[]): string {
  if (files.length === 0) return 'No tracked files found.';
  return files
    .map((f) => {
      const prot = f.protected ? ` [protected${f.protectReason ? `:${f.protectReason}` : ''}]` : '';
      return `#${f.id} ${f.status.padEnd(8)} ${String(f.sizeBytes).padStart(8)}B ${f.relPath}${prot}`;
    })
    .join('\n');
}

function formatVersions(versions: FileVersionRecord[]): string {
  if (versions.length === 0) return 'No file versions found.';
  return versions
    .map((v) => {
      const state = v.prunedAt ? `pruned(${v.prunedAt})` : 'active';
      return `#${v.id} v${v.versionNo} [${state}] ${v.sizeBytes}B sha256=${v.contentHash.slice(0, 12)} ${v.snapshotPath}`;
    })
    .join('\n');
}

function formatActions(actions: CleanupActionRecord[]): string {
  if (actions.length === 0) return 'No cleanup actions found.';
  return actions
    .map((a) => {
      const reverted = a.revertedAt ? ` (reverted ${a.revertedAt})` : '';
      return `#${a.id} [${a.status}] ${a.actionType} ${a.tool}/${a.sessionId} ${a.sourcePath ?? ''} -> ${a.targetPath ?? ''}${reverted}`.trimEnd();
    })
    .join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatOrphans(result: LegacyOrphanScanResult): string {
  const lines = [
    `Legacy Orphans (scanned ${result.scannedAt}): ${result.totalOrphans} session(s), ${formatBytes(result.totalBytes)}`,
  ];
  if (result.items.length === 0) {
    lines.push('  No deleted legacy orphan items found.');
    return lines.join('\n');
  }
  for (const item of result.items) {
    const title = item.title ? ` "${item.title.slice(0, 48)}"` : '';
    lines.push(
      `  - ${item.tool.padEnd(11)} ${item.sessionId} | ${formatBytes(item.totalSizeBytes).padStart(9)} | high=${item.highConfidenceCount} med=${item.mediumConfidenceCount}${title}`,
    );
    for (const f of item.files) {
      lines.push(`      [${f.confidence}] ${formatBytes(f.sizeBytes).padStart(9)} ${f.path}`);
    }
  }
  return lines.join('\n');
}

function formatRestore(outcome: RestoreOutcome): string {
  const lines = [
    `Restored (${outcome.kind}): ${outcome.restoredPaths.length} path(s)${outcome.collided ? ' [collision-safe rename applied]' : ''}`,
  ];
  for (const p of outcome.restoredPaths) {
    lines.push(`  -> ${p}`);
  }
  return lines.join('\n');
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
  };

  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];
  const asJson = getBoolFlag(flags, 'json');

  if (cmd === 'help' || getBoolFlag(flags, 'help')) {
    io.stdout(USAGE_TEXT.trimEnd());
    return 0;
  }

  if (cmd === 'version' || getBoolFlag(flags, 'version')) {
    io.stdout(`ai-sm ${CLI_VERSION}`);
    return 0;
  }

  if (!cmd) {
    io.stdout(USAGE_TEXT.trimEnd());
    return 0;
  }

  const printJson = (data: unknown) => io.stdout(JSON.stringify(data, null, 2));
  const socketPath = resolveSocketPathForCli(options, flags);

  try {
    switch (cmd) {
      case 'daemon': {
        await runDaemonForeground({
          configPath: getStringFlag(flags, 'config') ?? options.configPath,
          homeDir: options.homeDir,
          appDataDir: options.appDataDir,
          socketPath,
          adapters: options.adapters,
        });
        return 0;
      }

      case 'hook': {
        const toolArg = positionals[1];
        const eventArg = positionals[2];
        const res = await runHookCli(toolArg, eventArg, {
          socketPath,
          stdinText: options.stdinText,
        });
        io.stdout(JSON.stringify(res.output));
        return res.exitCode;
      }

      case 'status': {
        const ipc = await tryIpc<DaemonStatusData>(socketPath, { cmd: 'status' });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatStatus(ipc.response.data, true));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const status = local.engine.getStatus(new Date(), 0);
          if (asJson) printJson({ ...status, daemonRunning: false });
          else io.stdout(formatStatus(status, false));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'doctor': {
        const ipc = await tryIpc<DoctorReport>(socketPath, { cmd: 'doctor' }, SCAN_IPC_TIMEOUT_MS);
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatDoctor(ipc.response.data));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const cfg = local.configManager.getGlobalConfig();
          const warnings: string[] = ['daemon is not running'];
          const tools: DoctorReport['tools'] = [];
          for (const adapter of local.adapters) {
            const [probe, schema] = await Promise.all([adapter.probe(), adapter.checkSchema()]);
            const dbTool = local.db.getTool(adapter.tool);
            const circuitOpen = dbTool?.circuitOpen ?? !schema.schemaValid;
            const circuitReason =
              dbTool?.circuitReason ?? (schema.schemaValid ? null : (schema.reason ?? null));
            tools.push({ probe, schema, circuitOpen, circuitReason });
            if (probe.installed && !schema.schemaValid) {
              warnings.push(`${adapter.tool}: schema validation failed (${schema.reason ?? 'mismatch'})`);
            }
            if (circuitOpen) {
              warnings.push(`${adapter.tool}: circuit breaker open (${circuitReason ?? 'paused'})`);
            }
          }
          const report: DoctorReport = {
            daemonRunning: false,
            mode: cfg.mode,
            configPath: local.configManager.configPath,
            dbPath: cfg.dbPath,
            socketPath,
            tools,
            warnings,
          };
          if (asJson) printJson(report);
          else io.stdout(formatDoctor(report));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'dry-run': {
        const toolRaw = getStringFlag(flags, 'tool');
        const tool = toolRaw ? parseTool(toolRaw) : undefined;
        if (toolRaw && !tool) {
          io.stderr(`Invalid --tool: ${toolRaw} (expected codex|antigravity|dsh)`);
          return 1;
        }

        const ipc = await tryIpc<SyncSummary>(
          socketPath,
          { cmd: 'scan_now', dryRun: true, ...(tool ? { tool } : {}) },
          SCAN_IPC_TIMEOUT_MS,
        );
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          let legacyTotals: Record<ToolName, number> | undefined;
          const statusRes = await tryIpc<DaemonStatusData>(socketPath, { cmd: 'status' });
          if (statusRes.connected && statusRes.response.ok) {
            legacyTotals = { codex: 0, antigravity: 0, dsh: 0 };
            for (const t of statusRes.response.data.tools) {
              legacyTotals[t.tool] = t.legacyCount;
            }
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatDryRun(ipc.response.data, legacyTotals));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const summary = await local.engine.syncFromAdapters(local.adapters, {
            dryRun: true,
            ...(tool ? { tool } : {}),
          });
          const legacyTotals: Record<ToolName, number> = { codex: 0, antigravity: 0, dsh: 0 };
          for (const t of ALL_TOOLS) {
            legacyTotals[t] = local.db.getToolSessionCounts(t).legacyCount;
          }
          if (asJson) printJson(summary);
          else io.stdout(formatDryRun(summary, legacyTotals));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'orphans': {
        const toolRaw = getStringFlag(flags, 'tool');
        const tool = toolRaw ? parseTool(toolRaw) : undefined;
        if (toolRaw && !tool) {
          io.stderr(`Invalid --tool: ${toolRaw} (expected codex|antigravity|dsh)`);
          return 1;
        }
        const refresh = getBoolFlag(flags, 'refresh');

        const ipc = await tryIpc<LegacyOrphanScanResult>(
          socketPath,
          { cmd: 'scan_legacy_orphans', ...(tool ? { tool } : {}), ...(refresh ? { refresh: true } : {}) },
          ORPHAN_IPC_TIMEOUT_MS,
        );
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatOrphans(ipc.response.data));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const scanner = new LegacyOrphanScanner({
            configManager: local.configManager,
            db: local.db,
            adapters: local.adapters,
            trash: local.engine.trash,
            homeDir: options.homeDir ?? local.configManager.homeDir,
          });
          const result = await scanner.scan({ ...(tool ? { tool } : {}) });
          if (asJson) printJson(result);
          else io.stdout(formatOrphans(result));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'mode': {
        const mode = parseMode(positionals[1]);
        if (!mode) {
          io.stderr('Usage: ai-sm mode <dry-run|enforce|paused>');
          return 1;
        }

        const ipc = await tryIpc<{ mode: RunMode }>(socketPath, { cmd: 'set_mode', mode });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(`Mode set to ${mode} (daemon updated).`);
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const updated = local.engine.setMode(mode, true);
          if (asJson) printJson({ mode: updated, daemonRunning: false });
          else io.stdout(`Mode set to ${updated} (saved to config; daemon not running).`);
          return 0;
        } finally {
          local.close();
        }
      }

      case 'reset-circuit': {
        const tool = parseTool(positionals[1]);
        if (!tool) {
          io.stderr('Usage: ai-sm reset-circuit <codex|antigravity|dsh>');
          return 1;
        }

        const ipc = await tryIpc<{ tool: ToolName; circuitOpen: boolean }>(socketPath, {
          cmd: 'reset_circuit',
          tool,
        });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(`Circuit breaker reset for ${tool}.`);
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          local.engine.resetCircuit(tool);
          if (asJson) printJson({ tool, circuitOpen: false, daemonRunning: false });
          else io.stdout(`Circuit breaker reset for ${tool} (local DB updated).`);
          return 0;
        } finally {
          local.close();
        }
      }

      case 'sessions': {
        const toolRaw = getStringFlag(flags, 'tool');
        const tool = toolRaw ? parseTool(toolRaw) : undefined;
        if (toolRaw && !tool) {
          io.stderr(`Invalid --tool: ${toolRaw}`);
          return 1;
        }
        const stateRaw = getStringFlag(flags, 'state');
        const state = stateRaw ? parseState(stateRaw) : undefined;
        if (stateRaw && !state) {
          io.stderr(`Invalid --state: ${stateRaw} (expected active|archived|pending_delete|trashed)`);
          return 1;
        }
        const managementState: ManagementState | undefined = getBoolFlag(flags, 'managed')
          ? 'managed'
          : getBoolFlag(flags, 'legacy')
            ? 'legacy_unmanaged'
            : undefined;
        const limitRaw = getStringFlag(flags, 'limit');
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
        if (limitRaw && (!Number.isInteger(limit) || (limit ?? 0) <= 0)) {
          io.stderr(`Invalid --limit: ${limitRaw}`);
          return 1;
        }

        const sortBy = getStringFlag(flags, 'sort') ?? 'recent';
        if (sortBy !== 'recent' && sortBy !== 'size') throw new Error('Invalid --sort (expected recent or size)');
        const req: IpcRequest = {
          cmd: 'list_sessions', sortBy,
          ...(tool ? { tool } : {}),
          ...(state ? { state } : {}),
          ...(managementState ? { managementState } : {}),
          ...(limit ? { limit } : {}),
        };
        const ipc = await tryIpc<SessionRecord[]>(socketPath, req);
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatSessions(ipc.response.data));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const sessions = local.db.listSessions({ tool: tool ?? undefined, state: state ?? undefined, managementState, limit, sortBy });
          if (asJson) printJson(sessions);
          else io.stdout(formatSessions(sessions));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'adopt-all': {
        const tool = parseTool(getStringFlag(flags, 'tool')) ?? undefined;
        if (flags.has('tool') && !tool) throw new Error('Invalid --tool (expected codex, antigravity or dsh)');
        const ipc = await tryIpc<AdoptAllResult>(socketPath, { cmd: 'adopt_all', tool }, SCAN_IPC_TIMEOUT_MS);
        let result: AdoptAllResult;
        if (ipc.connected) {
          if (!ipc.response.ok) throw new Error(ipc.response.error);
          result = ipc.response.data;
        } else {
          const local = openLocalContext(options, flags);
          try { result = local.engine.adoptAllLegacySessions({ tool }); }
          finally { local.close(); }
        }
        if (asJson) printJson(result);
        else io.stdout(`Adopted ${result.adoptedCount} sessions; skipped ${result.skippedRestoredCount} restored sessions.`);
        return 0;
      }

      case 'adopt': {
        const tool = parseTool(positionals[1]);
        const sessionId = positionals[2];
        if (!tool || !sessionId) {
          io.stderr('Usage: ai-sm adopt <codex|antigravity|dsh> <session-id> [--dir <path>] [--title <title>]');
          return 1;
        }
        const dir = getStringFlag(flags, 'dir');
        const title = getStringFlag(flags, 'title');

        const ipc = await tryIpc<SessionRecord>(socketPath, {
          cmd: 'adopt',
          tool,
          sessionId,
          ...(dir ? { dir: path.resolve(dir) } : {}),
          ...(title ? { title } : {}),
        });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(`Adopted ${tool}/${sessionId} -> ${ipc.response.data.workspacePath ?? ''}`);
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const session = local.engine.adoptSession(tool, sessionId, {
            dir: dir ? path.resolve(dir) : undefined,
            title,
          });
          if (asJson) printJson(session);
          else io.stdout(`Adopted ${tool}/${sessionId} -> ${session.workspacePath ?? ''}`);
          return 0;
        } finally {
          local.close();
        }
      }

      case 'files': {
        const tool = parseTool(positionals[1]);
        const sessionId = positionals[2];
        if (!tool || !sessionId) {
          io.stderr('Usage: ai-sm files <codex|antigravity|dsh> <session-id>');
          return 1;
        }

        const ipc = await tryIpc<TrackedFileRecord[]>(socketPath, {
          cmd: 'list_files',
          tool,
          sessionId,
        });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatFiles(ipc.response.data));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const files = local.db.listTrackedFiles({ tool, sessionId });
          if (asJson) printJson(files);
          else io.stdout(formatFiles(files));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'protect': {
        const rawPath = positionals[1];
        if (!rawPath) {
          io.stderr('Usage: ai-sm protect <path> [--off] [--reason <text>]');
          return 1;
        }
        const resolvedPath = path.resolve(rawPath);
        const isProtected = !getBoolFlag(flags, 'off');
        const reason = getStringFlag(flags, 'reason');

        const ipc = await tryIpc<TrackedFileRecord>(socketPath, {
          cmd: 'protect',
          path: resolvedPath,
          protected: isProtected,
          ...(reason ? { reason } : {}),
        });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(`${isProtected ? 'Protected' : 'Unprotected'} #${ipc.response.data.id} ${ipc.response.data.absPath}`);
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const updated = local.engine.setFileProtection(resolvedPath, isProtected, reason);
          if (!updated) {
            io.stderr(`Tracked file not found: ${resolvedPath}`);
            return 1;
          }
          if (asJson) printJson(updated);
          else io.stdout(`${isProtected ? 'Protected' : 'Unprotected'} #${updated.id} ${updated.absPath}`);
          return 0;
        } finally {
          local.close();
        }
      }

      case 'versions': {
        const rawId = positionals[1];
        const fileId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;
        if (!rawId || !/^\d+$/.test(rawId) || !Number.isInteger(fileId) || fileId <= 0) {
          io.stderr('Usage: ai-sm versions <file-id>');
          return 1;
        }

        const ipc = await tryIpc<FileVersionRecord[]>(socketPath, {
          cmd: 'list_versions',
          fileId,
        });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatVersions(ipc.response.data));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const versions = local.db.listFileVersions(fileId, { includePruned: true });
          if (asJson) printJson(versions);
          else io.stdout(formatVersions(versions));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'restore': {
        const target = positionals[1];
        if (!target) {
          io.stderr('Usage: ai-sm restore <action-id|session-id|version-id> [--type action|session|version]');
          return 1;
        }
        const rawType = getStringFlag(flags, 'type');
        let targetType: 'action' | 'session' | 'version' | undefined;
        if (rawType) {
          if (rawType === 'action' || rawType === 'session' || rawType === 'version') {
            targetType = rawType;
          } else {
            io.stderr(`Invalid --type: ${rawType} (expected action|session|version)`);
            return 1;
          }
        }

        const ipc = await tryIpc<RestoreOutcome>(
          socketPath,
          { cmd: 'restore', target, ...(targetType ? { targetType } : {}) },
          SCAN_IPC_TIMEOUT_MS,
        );
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatRestore(ipc.response.data));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const outcome = await local.engine.restore(target, targetType);
          if (asJson) printJson(outcome);
          else io.stdout(formatRestore(outcome));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'actions': {
        const toolRaw = getStringFlag(flags, 'tool');
        const tool = toolRaw ? parseTool(toolRaw) : undefined;
        if (toolRaw && !tool) {
          io.stderr(`Invalid --tool: ${toolRaw}`);
          return 1;
        }
        const sessionId = getStringFlag(flags, 'session');
        const limitRaw = getStringFlag(flags, 'limit');
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 20;

        if (getBoolFlag(flags, 'clear')) {
          if ((flags.has('tool') && !tool) || flags.has('session') || flags.has('limit')) {
            throw new Error('清除记录时仅可按软件筛选，请提供有效的软件名。');
          }
          const ipc = await tryIpc<{ deletedCount: number }>(socketPath, { cmd: 'clear_actions', tool: tool ?? undefined });
          let deletedCount: number;
          if (ipc.connected) {
            if (!ipc.response.ok) throw new Error(ipc.response.error);
            deletedCount = ipc.response.data.deletedCount;
          } else {
            const local = openLocalContext(options, flags);
            try { deletedCount = local.db.clearCleanupActions(tool ?? undefined); }
            finally { local.close(); }
          }
          if (asJson) printJson({ deletedCount });
          else io.stdout(`已清除 ${deletedCount} 条清理记录。`);
          return 0;
        }

        const ipc = await tryIpc<CleanupActionRecord[]>(socketPath, {
          cmd: 'list_actions',
          ...(tool ? { tool } : {}),
          ...(sessionId ? { sessionId } : {}),
          limit,
        });
        if (ipc.connected) {
          if (!ipc.response.ok) {
            io.stderr(`Error: ${ipc.response.error}`);
            return 1;
          }
          if (asJson) printJson(ipc.response.data);
          else io.stdout(formatActions(ipc.response.data));
          return 0;
        }

        const local = openLocalContext(options, flags);
        try {
          const actions = local.db.listCleanupActions({ tool: tool ?? undefined, sessionId, limit });
          if (asJson) printJson(actions);
          else io.stdout(formatActions(actions));
          return 0;
        } finally {
          local.close();
        }
      }

      case 'sync-rules': {
        const result = syncGlobalRules({
          homeDir: options.homeDir,
          dryRun: getBoolFlag(flags, 'dry-run'),
          remove: getBoolFlag(flags, 'remove'),
        });
        if (asJson) printJson(result);
        else io.stdout(formatRulesSyncReport(result));
        return 0;
      }

      case 'install': {
        const rawMode = getStringFlag(flags, 'mode');
        const mode = rawMode ? parseMode(rawMode) : undefined;
        if (rawMode && !mode) {
          io.stderr(`Invalid --mode: ${rawMode} (expected dry_run|enforce|paused)`);
          return 1;
        }
        const summary = installAll({
          homeDir: options.homeDir,
          configPath: getStringFlag(flags, 'config') ?? options.configPath,
          appDataDir: options.appDataDir,
          dryRun: getBoolFlag(flags, 'dry-run'),
          mode: mode ?? undefined,
          skipDshPlugin: getBoolFlag(flags, 'skip-dsh-plugin'),
          skipMenubar: getBoolFlag(flags, 'skip-menubar'),
          skipLaunchd: getBoolFlag(flags, 'skip-launchd'),
          skipRules: getBoolFlag(flags, 'skip-rules'),
          ...options.installerOverrides,
        });
        if (asJson) printJson(summary);
        else io.stdout(formatInstallSummary(summary));
        return 0;
      }

      case 'uninstall': {
        const summary = uninstallAll({
          homeDir: options.homeDir,
          configPath: getStringFlag(flags, 'config') ?? options.configPath,
          appDataDir: options.appDataDir,
          dryRun: getBoolFlag(flags, 'dry-run'),
          keepData: getBoolFlag(flags, 'keep-data'),
          skipDshPlugin: getBoolFlag(flags, 'skip-dsh-plugin'),
          skipLaunchd: getBoolFlag(flags, 'skip-launchd'),
          skipRules: getBoolFlag(flags, 'skip-rules'),
          ...options.installerOverrides,
        });
        if (asJson) printJson(summary);
        else io.stdout(formatInstallSummary(summary));
        return 0;
      }

      default:
        io.stderr(`Unknown command: ${cmd}\nRun "ai-sm --help" for usage.`);
        return 1;
    }
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
