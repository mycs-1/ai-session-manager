import fs from 'node:fs';
import path from 'node:path';
import { createAdapters, type DshAdapter } from '../adapters/index.js';
import { ConfigManager } from '../config.js';
import { RegistryDB } from '../db.js';
import { LegacyOrphanScanner } from '../legacy-scanner.js';
import { LifecycleEngine, type LifecycleAlert } from '../lifecycle.js';
import {
  ALL_TOOLS,
  type ConfigPayload,
  type DaemonStatusData,
  type DoctorReport,
  type GlobalConfig,
  type GlobalConfigPatch,
  type IpcRequest,
  type IpcResponse,
  type LegacyOrphanScanResult,
  type LegacyTrashSelection,
  type RunMode,
  type SyncSummary,
  type ToolAdapter,
  type ToolName,
} from '../types.js';
import { IpcServer, resolveDefaultSocketPath } from './ipc-server.js';
import { MacNotifier } from './notifier.js';
import {
  WorkspaceWatcher,
  type StateWatchTarget,
  type WatchedWorkspace,
} from './watcher.js';

export interface DaemonOptions {
  configManager?: ConfigManager;
  configPath?: string;
  homeDir?: string;
  appDataDir?: string;
  socketPath?: string;
  db?: RegistryDB;
  engine?: LifecycleEngine;
  adapters?: ToolAdapter[];
  legacyScanner?: LegacyOrphanScanner;
  notifier?: MacNotifier;
  watcherDebounceMs?: number;
  enableWatchers?: boolean;
  enablePolling?: boolean;
  now?: () => Date;
}

const STATE_WATCH_LOG_INTERVAL_MS = 30_000;
const ORPHAN_CACHE_TTL_MS = 60_000;
const MAX_COOLDOWN_SEC = 3600;
const MAX_HISTORY_VERSIONS_LIMIT = 50;
const MIN_VERSION_FILE_SIZE_BYTES = 1024;
const MIN_POLL_INTERVAL_MS = 250;
const MAX_POLL_INTERVAL_MS = 3_600_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateConfigPatch(
  rawPatch: unknown,
  current: GlobalConfig,
): { ok: true; patch: Partial<GlobalConfig> } | { ok: false; error: string } {
  if (!isPlainObject(rawPatch)) {
    return { ok: false, error: 'update_config requires a non-null patch object' };
  }

  const patch = rawPatch as GlobalConfigPatch & Record<string, unknown>;
  const out: Partial<GlobalConfig> = {};

  // Reject attempts to redirect security-sensitive daemon/storage paths via IPC.
  const immutableStringFields = [
    'globalSessionsDir',
    'appDataDir',
    'socketPath',
    'dbPath',
    'auditLogPath',
    'daemonLogPath',
  ] as const;
  for (const field of immutableStringFields) {
    if (patch[field] !== undefined && patch[field] !== current[field]) {
      return { ok: false, error: `Field "${field}" cannot be modified via update_config` };
    }
  }
  if (patch.blacklistRoots !== undefined) {
    const same =
      Array.isArray(patch.blacklistRoots) &&
      patch.blacklistRoots.length === current.blacklistRoots.length &&
      patch.blacklistRoots.every((v, idx) => v === current.blacklistRoots[idx]);
    if (!same) {
      return { ok: false, error: 'Field "blacklistRoots" cannot be modified via update_config' };
    }
  }

  if (patch.mode !== undefined) {
    if (!isRunMode(patch.mode)) {
      return { ok: false, error: `Invalid mode: ${String(patch.mode)}` };
    }
    out.mode = patch.mode;
  }

  if (patch.deleteCooldownSec !== undefined) {
    if (
      typeof patch.deleteCooldownSec !== 'number' ||
      !Number.isInteger(patch.deleteCooldownSec) ||
      patch.deleteCooldownSec < 0 ||
      patch.deleteCooldownSec > MAX_COOLDOWN_SEC
    ) {
      return {
        ok: false,
        error: `deleteCooldownSec must be an integer between 0 and ${MAX_COOLDOWN_SEC}`,
      };
    }
    out.deleteCooldownSec = patch.deleteCooldownSec;
  }

  if (patch.maxHistoryVersions !== undefined) {
    if (
      typeof patch.maxHistoryVersions !== 'number' ||
      !Number.isInteger(patch.maxHistoryVersions) ||
      patch.maxHistoryVersions < 0 ||
      patch.maxHistoryVersions > MAX_HISTORY_VERSIONS_LIMIT
    ) {
      return {
        ok: false,
        error: `maxHistoryVersions must be an integer between 0 and ${MAX_HISTORY_VERSIONS_LIMIT}`,
      };
    }
    out.maxHistoryVersions = patch.maxHistoryVersions;
  }

  if (patch.maxVersionFileSizeBytes !== undefined) {
    if (
      typeof patch.maxVersionFileSizeBytes !== 'number' ||
      !Number.isSafeInteger(patch.maxVersionFileSizeBytes) ||
      patch.maxVersionFileSizeBytes < MIN_VERSION_FILE_SIZE_BYTES
    ) {
      return {
        ok: false,
        error: `maxVersionFileSizeBytes must be an integer >= ${MIN_VERSION_FILE_SIZE_BYTES}`,
      };
    }
    out.maxVersionFileSizeBytes = patch.maxVersionFileSizeBytes;
  }

  if (patch.pollIntervalMs !== undefined) {
    if (
      typeof patch.pollIntervalMs !== 'number' ||
      !Number.isInteger(patch.pollIntervalMs) ||
      patch.pollIntervalMs < MIN_POLL_INTERVAL_MS ||
      patch.pollIntervalMs > MAX_POLL_INTERVAL_MS
    ) {
      return {
        ok: false,
        error: `pollIntervalMs must be an integer between ${MIN_POLL_INTERVAL_MS} and ${MAX_POLL_INTERVAL_MS}`,
      };
    }
    out.pollIntervalMs = patch.pollIntervalMs;
  }

  if (patch.protectedGlobs !== undefined) {
    if (!Array.isArray(patch.protectedGlobs)) {
      return { ok: false, error: 'protectedGlobs must be an array of non-empty strings' };
    }
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const item of patch.protectedGlobs) {
      if (typeof item !== 'string' || item.trim().length === 0 || item.includes('\0')) {
        return { ok: false, error: 'protectedGlobs entries must be non-empty strings without NUL bytes' };
      }
      const trimmed = item.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        cleaned.push(trimmed);
      }
    }
    out.protectedGlobs = cleaned;
  }

  if (patch.codex !== undefined) {
    if (!isPlainObject(patch.codex)) {
      return { ok: false, error: 'codex config patch must be an object' };
    }
    const codexPatch = patch.codex as Record<string, unknown>;
    if (
      codexPatch.autoPruneCleanWorktrees !== undefined &&
      typeof codexPatch.autoPruneCleanWorktrees !== 'boolean'
    ) {
      return { ok: false, error: 'codex.autoPruneCleanWorktrees must be a boolean' };
    }
    for (const immutableSub of ['dataDir', 'binaryPath', 'appPath', 'hooksPath'] as const) {
      if (codexPatch[immutableSub] !== undefined && codexPatch[immutableSub] !== current.codex[immutableSub]) {
        return { ok: false, error: `codex.${immutableSub} cannot be modified via update_config` };
      }
    }
    if (typeof codexPatch.autoPruneCleanWorktrees === 'boolean') {
      out.codex = {
        ...current.codex,
        autoPruneCleanWorktrees: codexPatch.autoPruneCleanWorktrees,
      };
    }
  }

  if (patch.antigravity !== undefined) {
    if (!isPlainObject(patch.antigravity)) {
      return { ok: false, error: 'antigravity config patch must be an object' };
    }
    const agyPatch = patch.antigravity as Record<string, unknown>;
    for (const immutableSub of ['dataDir', 'configDir', 'appPath', 'hooksPath'] as const) {
      if (agyPatch[immutableSub] !== undefined && agyPatch[immutableSub] !== current.antigravity[immutableSub]) {
        return { ok: false, error: `antigravity.${immutableSub} cannot be modified via update_config` };
      }
    }
  }

  if (patch.dsh !== undefined) {
    if (!isPlainObject(patch.dsh)) {
      return { ok: false, error: 'dsh config patch must be an object' };
    }
    const dshPatch = patch.dsh as Record<string, unknown>;
    for (const immutableSub of ['dataDir', 'binaryPath', 'appPath'] as const) {
      if (dshPatch[immutableSub] !== undefined && dshPatch[immutableSub] !== current.dsh[immutableSub]) {
        return { ok: false, error: `dsh.${immutableSub} cannot be modified via update_config` };
      }
    }
  }

  return { ok: true, patch: out };
}

const SENSITIVE_KEY_RE = /(token|secret|password|cookie|authorization|csrf|apikey|api_key)/i;

function sanitizeLogDetail(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeLogDetail(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : sanitizeLogDetail(v, depth + 1);
    }
    return out;
  }
  return value;
}

function isToolName(value: unknown): value is ToolName {
  return value === 'codex' || value === 'antigravity' || value === 'dsh';
}

function isRunMode(value: unknown): value is RunMode {
  return value === 'dry_run' || value === 'enforce' || value === 'paused';
}

export class DaemonLogger {
  readonly logPath: string;
  private readonly nowFn: () => Date;

  constructor(logPath: string, nowFn: () => Date = () => new Date()) {
    this.logPath = logPath;
    this.nowFn = nowFn;
  }

  log(level: 'info' | 'warn' | 'error', event: string, detail?: Record<string, unknown>): void {
    const entry = {
      ts: this.nowFn().toISOString(),
      level,
      event,
      ...(detail ? { detail: sanitizeLogDetail(detail) } : {}),
    };
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // Never crash daemon on log write failure.
    }
  }
}

export class SessionManagerDaemon {
  readonly configManager: ConfigManager;
  readonly db: RegistryDB;
  readonly engine: LifecycleEngine;
  readonly adapters: readonly ToolAdapter[];
  readonly legacyScanner: LegacyOrphanScanner;
  readonly notifier: MacNotifier;
  readonly ipcServer: IpcServer;
  readonly watcher: WorkspaceWatcher;
  readonly logger: DaemonLogger;
  readonly startedAt: Date;

  private readonly ownsDb: boolean;
  private readonly enableWatchers: boolean;
  private readonly enablePolling: boolean;
  private readonly nowFn: () => Date;

  private readonly stateSyncAt = new Map<ToolName,number>();
  private readonly trailingStateSync = new Map<ToolName,NodeJS.Timeout>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pendingDeleteTimer: NodeJS.Timeout | null = null;
  private initialOrphanScanTimer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<SyncSummary> | null = null;
  private resyncRequestedTool: ToolName | 'all' | null = null;
  private cachedOrphanScan: LegacyOrphanScanResult | null = null;
  private cachedOrphanScanAtMs = 0;
  private orphanScanInFlight: Promise<LegacyOrphanScanResult> | null = null;
  private readonly lastStateWatchLogAt = new Map<ToolName, number>();
  private readonly suppressedStateWatchLogs = new Map<ToolName, number>();
  private running = false;
  private stopping = false;

  constructor(options: DaemonOptions = {}) {
    this.nowFn = options.now ?? (() => new Date());
    this.startedAt = this.nowFn();

    this.configManager =
      options.configManager ??
      new ConfigManager({
        configPath: options.configPath,
        homeDir: options.homeDir,
        appDataDir: options.appDataDir,
        overrides: options.socketPath ? { socketPath: options.socketPath } : undefined,
      });

    const globalCfg = this.configManager.getGlobalConfig();
    this.logger = new DaemonLogger(globalCfg.daemonLogPath, this.nowFn);

    this.notifier =
      options.notifier ??
      new MacNotifier({
        onError: (err) => {
          this.logger.log('warn', 'notifier_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        },
      });

    this.ownsDb = !options.db;
    this.db = options.db ?? new RegistryDB(globalCfg.dbPath);

    this.engine =
      options.engine ??
      new LifecycleEngine({
        configManager: this.configManager,
        db: this.db,
        now: this.nowFn,
        onAlert: (alert) => this.handleLifecycleAlert(alert),
      });

    if (options.adapters) {
      this.adapters = options.adapters;
    } else {
      const adapterMap = createAdapters({ config: globalCfg });
      this.adapters = [adapterMap.codex, adapterMap.antigravity, adapterMap.dsh];
    }

    this.legacyScanner =
      options.legacyScanner ??
      new LegacyOrphanScanner({
        configManager: this.configManager,
        db: this.db,
        adapters: this.adapters,
        trash: this.engine.trash,
        homeDir: options.homeDir ?? this.configManager.homeDir,
        now: this.nowFn,
      });

    const socketPath = resolveDefaultSocketPath(options.socketPath ?? globalCfg.socketPath);
    this.ipcServer = new IpcServer({
      socketPath,
      handler: (req) => this.handleIpcRequest(req),
      onError: (err) => {
        this.logger.log('error', 'ipc_server_error', {
          error: err instanceof Error ? err.message : String(err),
        });
      },
    });

    this.watcher = new WorkspaceWatcher({
      debounceMs: options.watcherDebounceMs ?? 300,
      onWorkspaceFileRemoved: (ev) => {
        if (this.stopping) return;
        if (this.engine.handleTrackedFileRemoved(ev.tool, ev.sessionId, ev.absPath)) {
          this.engine.markSizeDirty(ev.tool, ev.sessionId);
        }
      },
      onWorkspaceFileChange: async (ev) => {
        if (this.stopping || this.engine.getMode() !== 'enforce') return;
        if (this.db.getTool(ev.tool)?.circuitOpen) return;
        const session = this.db.getSession(ev.tool, ev.sessionId);
        if (!session || session.managementState !== 'managed') return;
        if (this.configManager.resolveForProject(session.projectRoot).mode !== 'enforce') return;
        this.engine.markSizeDirty(ev.tool,ev.sessionId);
        const res = this.engine.registerFile(ev.tool, ev.sessionId, ev.absPath);
        if (res.captured) {
          this.logger.log('info', 'watcher_snapshot_captured', {
            tool: ev.tool,
            sessionId: ev.sessionId,
            absPath: ev.absPath,
            versionNo: res.version?.versionNo ?? null,
            prunedCount: res.prunedVersions.length,
          });
        }
      },
      onStateChange: async (tool, triggerPath) => {
        const nowMs = this.nowFn().getTime();
        const lastLogMs = this.lastStateWatchLogAt.get(tool) ?? Number.NEGATIVE_INFINITY;
        if (nowMs - lastLogMs >= STATE_WATCH_LOG_INTERVAL_MS) {
          const suppressed = this.suppressedStateWatchLogs.get(tool) ?? 0;
          this.lastStateWatchLogAt.set(tool, nowMs);
          this.suppressedStateWatchLogs.set(tool, 0);
          this.logger.log('info', 'state_watch_triggered', {
            tool,
            triggerPath,
            ...(suppressed > 0 ? { suppressedCount: suppressed } : {}),
          });
        } else {
          this.suppressedStateWatchLogs.set(
            tool,
            (this.suppressedStateWatchLogs.get(tool) ?? 0) + 1,
          );
        }
        const base = path.basename(triggerPath);
        const id = base === 'session.lock' ? path.basename(path.dirname(triggerPath)) : base.replace(/\.(?:json|lock|pbtxt|pb|db(?:-wal|-shm)?)$/, '');
        this.engine.markSizeDirty(tool,id);
        // Reconcile the first event promptly; merge repeated WAL writes into one
        // trailing inventory. Explicit IPC refreshes and deletion timers bypass this.
        if (this.trailingStateSync.has(tool)) return;
        const remaining = (this.stateSyncAt.get(tool) ?? -Infinity) + 10_000 - nowMs;
        if (remaining > 0) {
          const timer = setTimeout(() => {
            this.trailingStateSync.delete(tool);
            this.stateSyncAt.set(tool,this.nowFn().getTime());
            void this.triggerBackgroundSync(tool);
          },remaining);
          this.trailingStateSync.set(tool,timer);
          timer.unref();
        } else {
          this.stateSyncAt.set(tool,nowMs);
          await this.triggerBackgroundSync(tool);
        }
      },
      onError: (err) => {
        this.logger.log('warn', 'watcher_error', {
          error: err instanceof Error ? err.message : String(err),
        });
      },
    });

    this.enableWatchers = options.enableWatchers ?? true;
    this.enablePolling = options.enablePolling ?? true;
  }

  get socketPath(): string {
    return this.ipcServer.socketPath;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.stopping = false;

    const cfg = this.configManager.getGlobalConfig();
    await this.ipcServer.start();
    this.running = true;

    this.logger.log('info', 'daemon_started', {
      pid: process.pid,
      mode: cfg.mode,
      socketPath: this.ipcServer.socketPath,
      pollIntervalMs: cfg.pollIntervalMs,
    });

    const initialSync = this.syncNow().catch(err => {
      this.logger.log('error', 'initial_sync_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    // With normal background scheduling the IPC service is usable during inventory.
    // In one-shot mode start() also provides the caller's initial-sync barrier.
    if (!this.enablePolling) await initialSync;

    if (this.enableWatchers && !this.stopping) {
      this.watcher.watchStatePaths(this.collectStateWatchTargets(cfg));
      this.refreshWorkspaceWatchers();
    }

    if (this.enablePolling && !this.stopping) {
      this.startPolling(cfg.pollIntervalMs);
      this.initialOrphanScanTimer = setTimeout(() => {
        this.initialOrphanScanTimer = null;
        if (this.stopping) return;
        void this.scanLegacyOrphans({ refresh: true }).catch((err) => {
          this.logger.log('warn', 'initial_orphan_scan_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }, 1000);
      this.initialOrphanScanTimer.unref?.();
    }

    this.schedulePendingDeleteTimer();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.running = false;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pendingDeleteTimer) {
      clearTimeout(this.pendingDeleteTimer);
      this.pendingDeleteTimer = null;
    }
    if (this.initialOrphanScanTimer) {
      clearTimeout(this.initialOrphanScanTimer);
      this.initialOrphanScanTimer = null;
    }

    for (const timer of this.trailingStateSync.values()) clearTimeout(timer);
    this.trailingStateSync.clear();
    this.stateSyncAt.clear();
    this.watcher.close();
    await this.ipcServer.close();

    while (this.syncInFlight) {
      try {
        await this.syncInFlight;
      } catch {
        // Ignore in-flight sync error during shutdown.
      }
    }

    for (const adapter of this.adapters) adapter.close?.();
    if (this.ownsDb) {
      this.db.close();
    }

    this.logger.log('info', 'daemon_stopped', { pid: process.pid });
  }

  async syncNow(options?: { dryRun?: boolean; tool?: ToolName; refreshSizes?: boolean }): Promise<SyncSummary> {
    while (this.syncInFlight) {
      try {
        await this.syncInFlight;
      } catch {
        // Proceed with the explicitly requested sync after prior attempt settles.
      }
    }

    const run = this.executeSync(options);
    this.syncInFlight = run;
    try {
      return await run;
    } finally {
      if (this.syncInFlight === run) {
        this.syncInFlight = null;
      }
    }
  }

  private async triggerBackgroundSync(tool?: ToolName): Promise<void> {
    if (this.stopping) return;
    if (this.syncInFlight) {
      if (this.resyncRequestedTool === null) {
        this.resyncRequestedTool = tool ?? 'all';
      } else if (this.resyncRequestedTool !== tool) {
        this.resyncRequestedTool = 'all';
      }
      return;
    }

    try {
      await this.syncNow(tool ? { tool } : undefined);
    } catch (err) {
      this.logger.log('error', 'background_sync_error', {
        tool: tool ?? 'all',
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (!this.stopping && this.resyncRequestedTool !== null) {
      const next = this.resyncRequestedTool;
      this.resyncRequestedTool = null;
      await this.triggerBackgroundSync(next === 'all' ? undefined : next);
    }
  }

  private async executeSync(options?: { dryRun?: boolean; tool?: ToolName; refreshSizes?: boolean }): Promise<SyncSummary> {
    this.db.resetTrashedSizes(this.nowFn().toISOString(), options?.tool);
    const summary = await this.engine.syncFromAdapters(this.adapters, options);
    this.refreshWorkspaceWatchers();
    this.schedulePendingDeleteTimer();

    if (
      summary.executedActions.length > 0 ||
      summary.circuitTripped.length > 0 ||
      summary.errors.length > 0
    ) {
      this.logger.log(summary.errors.length > 0 ? 'warn' : 'info', 'sync_completed', {
        mode: summary.mode,
        tool: options?.tool ?? 'all',
        discoveredLegacy: summary.discoveredLegacy,
        discoveredManaged: summary.discoveredManaged,
        planned: summary.plannedActions.length,
        executed: summary.executedActions.length,
        circuitTripped: summary.circuitTripped,
        errors: summary.errors,
      });
    }

    return summary;
  }

  private refreshWorkspaceWatchers(): void {
    if (!this.enableWatchers || this.stopping) return;
    const activeSessions = this.db.listSessions({
      managementState: 'managed',
      state: 'active',
    });
    const workspaces: WatchedWorkspace[] = [];
    for (const s of activeSessions) {
      if (s.workspacePath) {
        workspaces.push({
          tool: s.tool,
          sessionId: s.sessionId,
          workspacePath: s.workspacePath,
        });
      }
    }
    this.watcher.syncWorkspaces(workspaces);
  }

  private schedulePendingDeleteTimer(): void {
    if (this.pendingDeleteTimer) {
      clearTimeout(this.pendingDeleteTimer);
      this.pendingDeleteTimer = null;
    }
    if (this.stopping) return;

    const pending = this.db.listSessions({
      managementState: 'managed',
      state: 'pending_delete',
    });
    if (pending.length === 0) return;

    const nowMs = this.nowFn().getTime();
    let earliestDelayMs = Number.POSITIVE_INFINITY;

    for (const session of pending) {
      if (!session.pendingDeleteSince) continue;
      const sinceMs = Date.parse(session.pendingDeleteSince);
      if (Number.isNaN(sinceMs)) continue;
      const resolved = this.configManager.resolveForProject(session.projectRoot);
      const dueMs = sinceMs + resolved.deleteCooldownSec * 1000;
      const remaining = Math.max(100, dueMs - nowMs + 50);
      if (remaining < earliestDelayMs) {
        earliestDelayMs = remaining;
      }
    }

    if (!Number.isFinite(earliestDelayMs)) return;

    this.pendingDeleteTimer = setTimeout(() => {
      this.pendingDeleteTimer = null;
      void this.triggerBackgroundSync();
    }, earliestDelayMs);
    this.pendingDeleteTimer.unref?.();
  }

  private startPolling(pollIntervalMs: number): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      void this.triggerBackgroundSync();
    }, Math.max(250, pollIntervalMs));
    this.pollTimer.unref?.();
  }

  private collectStateWatchTargets(cfg: GlobalConfig): StateWatchTarget[] {
    const targets: StateWatchTarget[] = [];
    const seen = new Set<string>();
    const add = (tool: ToolName, targetPath: string | undefined, isDirectory?: boolean) => {
      if (!targetPath) return;
      const resolved = path.resolve(targetPath);
      const key = `${tool}:${resolved}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ tool, targetPath: resolved, isDirectory });
    };

    for (const adapter of this.adapters) {
      for (const watchPath of adapter.getWatchPaths?.() ?? []) {
        add(adapter.tool, watchPath);
      }
    }

    // Explicit fallback watch paths required for immediate reconciliation.
    if (cfg.codex.dataDir) {
      add('codex', path.join(cfg.codex.dataDir, 'state_5.sqlite-wal'), false);
    }
    if (cfg.antigravity.dataDir) {
      add('antigravity', path.join(cfg.antigravity.dataDir, 'annotations'), true);
      add('antigravity', path.join(cfg.antigravity.dataDir, 'conversation_summaries.db-wal'), false);
    }
    if (cfg.dsh.dataDir) {
      add('dsh', path.join(cfg.dsh.dataDir, 'storages', 'workspace.json'), false);
    }

    return targets;
  }

  private async handleLifecycleAlert(alert: LifecycleAlert): Promise<void> {
    if (alert.kind === 'circuit_open') {
      this.logger.log('error', 'circuit_breaker_tripped', {
        tool: alert.tool,
        message: alert.message,
        detail: alert.detail,
      });
      await this.notifier.notifyCircuitTripped(alert.tool, alert.message);
      return;
    }

    if (alert.kind === 'cleanup_error') {
      this.logger.log('error', 'critical_cleanup_error', {
        tool: alert.tool,
        sessionId: alert.sessionId,
        message: alert.message,
        detail: alert.detail,
      });
      await this.notifier.notifyCriticalError(alert.tool, alert.message);
      return;
    }

    this.logger.log('warn', 'lifecycle_alert', {
      kind: alert.kind,
      tool: alert.tool,
      sessionId: alert.sessionId,
      message: alert.message,
    });
  }

  async buildDoctorReport(): Promise<DoctorReport> {
    const cfg = this.configManager.getGlobalConfig();
    const warnings: string[] = [];
    const tools: DoctorReport['tools'] = [];

    for (const adapter of this.adapters) {
      const [probe, schema] = await Promise.all([adapter.probe(), adapter.checkSchema()]);
      const dbTool = this.db.getTool(adapter.tool);
      const circuitOpen = dbTool?.circuitOpen ?? !schema.schemaValid;
      const circuitReason = dbTool?.circuitReason ?? (schema.schemaValid ? null : (schema.reason ?? null));
      tools.push({ probe, schema, circuitOpen, circuitReason });

      if (probe.installed && !schema.schemaValid) {
        warnings.push(`${adapter.tool}: schema validation failed (${schema.reason ?? 'unknown mismatch'})`);
      }
      if (circuitOpen) {
        warnings.push(`${adapter.tool}: circuit breaker open (${circuitReason ?? 'paused'})`);
      }
    }

    return {
      daemonRunning: this.running,
      mode: cfg.mode,
      configPath: this.configManager.configPath,
      dbPath: cfg.dbPath,
      socketPath: this.ipcServer.socketPath,
      tools,
      warnings,
    };
  }

  private buildStatusData(): DaemonStatusData {
    const base = this.engine.getStatus(this.startedAt, process.pid);
    if (this.cachedOrphanScan) {
      return {
        ...base,
        orphanCount: this.cachedOrphanScan.totalOrphans,
        orphanBytes: this.cachedOrphanScan.totalBytes,
      };
    }
    return base;
  }

  async scanLegacyOrphans(options?: {
    tool?: ToolName;
    refresh?: boolean;
  }): Promise<LegacyOrphanScanResult> {
    const nowMs = this.nowFn().getTime();
    if (options?.tool && (options.refresh || !this.cachedOrphanScan || nowMs - this.cachedOrphanScanAtMs >= ORPHAN_CACHE_TTL_MS))
      return this.legacyScanner.scan({tool:options.tool});
    let fullResult: LegacyOrphanScanResult;

    if (
      !options?.refresh &&
      this.cachedOrphanScan &&
      nowMs - this.cachedOrphanScanAtMs < ORPHAN_CACHE_TTL_MS
    ) {
      fullResult = this.cachedOrphanScan;
    } else {
      if (!this.orphanScanInFlight) {
        const run = this.legacyScanner.scan();
        this.orphanScanInFlight = run;
        try {
          const scanned = await run;
          this.cachedOrphanScan = scanned;
          this.cachedOrphanScanAtMs = this.nowFn().getTime();
          fullResult = scanned;
        } finally {
          if (this.orphanScanInFlight === run) {
            this.orphanScanInFlight = null;
          }
        }
      } else {
        fullResult = await this.orphanScanInFlight;
      }
    }

    if (!options?.tool) {
      return fullResult;
    }

    const filtered = fullResult.items.filter((item) => item.tool === options.tool);
    return {
      scannedAt: fullResult.scannedAt,
      totalOrphans: filtered.length,
      totalBytes: filtered.reduce((sum, item) => sum + item.totalSizeBytes, 0),
      items: filtered,
    };
  }

  async handleIpcRequest(req: IpcRequest): Promise<IpcResponse> {
    switch (req.cmd) {
      case 'ping':
        return {
          ok: true,
          data: {
            pong: true,
            pid: process.pid,
            startedAt: this.startedAt.toISOString(),
          },
        };

      case 'status':
        return {
          ok: true,
          data: this.buildStatusData(),
        };

      case 'set_mode': {
        if (!isRunMode(req.mode)) {
          return { ok: false, error: `Invalid run mode: ${String(req.mode)}`, code: 'BAD_REQUEST' };
        }
        const mode = this.engine.setMode(req.mode, true);
        this.logger.log('info', 'mode_changed', { mode });
        return {
          ok: true,
          data: { mode, status: this.buildStatusData() },
        };
      }

      case 'reset_circuit': {
        if (!isToolName(req.tool)) {
          return { ok: false, error: `Invalid tool: ${String(req.tool)}`, code: 'BAD_REQUEST' };
        }
        this.engine.resetCircuit(req.tool);
        this.notifier.resetRateLimit(req.tool);
        this.logger.log('info', 'circuit_reset', { tool: req.tool });
        return {
          ok: true,
          data: { tool: req.tool, circuitOpen: false },
        };
      }

      case 'scan_now': {
        if (req.tool !== undefined && !isToolName(req.tool)) {
          return { ok: false, error: `Invalid tool: ${String(req.tool)}`, code: 'BAD_REQUEST' };
        }
        const summary = await this.syncNow({ dryRun: req.dryRun, tool: req.tool, refreshSizes:true });
        return { ok: true, data: summary };
      }

      case 'event': {
        if (
          !req.event ||
          !isToolName(req.event.tool) ||
          typeof req.event.sessionId !== 'string' ||
          !req.event.sessionId.trim() ||
          typeof req.event.type !== 'string' ||
          !req.event.type.trim()
        ) {
          return { ok: false, error: 'Invalid adapter event payload', code: 'BAD_REQUEST' };
        }
        // Forward real-time DSH Cordis bridge events into DshAdapter for multi-signal awareness.
        if (req.event.tool === 'dsh') {
          const dshAdapter = this.adapters.find((a) => a.tool === 'dsh') as DshAdapter | undefined;
          if (dshAdapter && typeof dshAdapter.recordBridgeEvent === 'function') {
            dshAdapter.recordBridgeEvent(req.event);
          }
        }
        const result = await this.engine.handleEvent(req.event);
        this.refreshWorkspaceWatchers();
        this.schedulePendingDeleteTimer();
        return { ok: true, data: result };
      }

      case 'adopt_all': {
        if (req.tool !== undefined && !isToolName(req.tool)) {
          return { ok: false, error: 'Invalid tool', code: 'BAD_REQUEST' };
        }
        const result = this.engine.adoptAllLegacySessions({ tool: req.tool });
        this.refreshWorkspaceWatchers();
        this.schedulePendingDeleteTimer();
        return { ok: true, data: result };
      }

      case 'adopt': {
        if (!isToolName(req.tool) || !req.sessionId) {
          return { ok: false, error: 'adopt requires valid tool and sessionId', code: 'BAD_REQUEST' };
        }
        const session = this.engine.adoptSession(req.tool, req.sessionId, {
          dir: req.dir,
          title: req.title,
        });
        this.refreshWorkspaceWatchers();
        return { ok: true, data: session };
      }

      case 'protect': {
        if (typeof req.path !== 'string' || !req.path.trim()) {
          return { ok: false, error: 'protect requires a non-empty file path', code: 'BAD_REQUEST' };
        }
        const updated = this.engine.setFileProtection(
          path.resolve(req.path),
          Boolean(req.protected),
          req.reason,
        );
        if (!updated) {
          return { ok: false, error: `Tracked file not found: ${req.path}`, code: 'NOT_FOUND' };
        }
        return { ok: true, data: updated };
      }

      case 'restore': {
        if (typeof req.target !== 'string' || !req.target.trim()) {
          return { ok: false, error: 'restore requires target id', code: 'BAD_REQUEST' };
        }
        const outcome = await this.engine.restore(req.target, req.targetType);
        this.cachedOrphanScan = null;
        this.cachedOrphanScanAtMs = 0;
        this.refreshWorkspaceWatchers();
        return { ok: true, data: outcome };
      }

      case 'list_sessions': {
        if (req.tool !== undefined && !isToolName(req.tool)) {
          return { ok: false, error: `Invalid tool: ${String(req.tool)}`, code: 'BAD_REQUEST' };
        }
        const sessions = this.db.listSessions({
          tool: req.tool,
          state: req.state,
          managementState: req.managementState,
          sortBy: req.sortBy,
          limit: req.limit,
        });
        return { ok: true, data: sessions };
      }

      case 'list_files': {
        if (req.tool !== undefined && !isToolName(req.tool)) {
          return { ok: false, error: `Invalid tool: ${String(req.tool)}`, code: 'BAD_REQUEST' };
        }
        const files = this.db.listTrackedFiles({
          tool: req.tool,
          sessionId: req.sessionId,
        });
        return { ok: true, data: files };
      }

      case 'list_versions': {
        if (!Number.isInteger(req.fileId) || req.fileId <= 0) {
          return { ok: false, error: 'list_versions requires a positive integer fileId', code: 'BAD_REQUEST' };
        }
        const versions = this.db.listFileVersions(req.fileId, { includePruned: true });
        return { ok: true, data: versions };
      }

      case 'clear_actions':
      case 'list_actions': {
        if (req.tool !== undefined && !isToolName(req.tool)) {
          return { ok: false, error: `Invalid tool: ${String(req.tool)}`, code: 'BAD_REQUEST' };
        }
        if (req.cmd === 'clear_actions') return { ok: true, data: { deletedCount: this.db.clearCleanupActions(req.tool) } };
        const actions = this.db.listCleanupActions({
          tool: req.tool,
          sessionId: req.sessionId,
          limit: req.limit ?? 50,
        });
        return { ok: true, data: actions };
      }

      case 'doctor': {
        const report = await this.buildDoctorReport();
        return { ok: true, data: report };
      }

      case 'get_config': {
        const payload: ConfigPayload = {
          config: this.configManager.getGlobalConfig(),
          configPath: this.configManager.configPath,
        };
        return { ok: true, data: payload };
      }

      case 'update_config': {
        const current = this.configManager.getGlobalConfig();
        const validated = validateConfigPatch(req.patch, current);
        if (!validated.ok) {
          return { ok: false, error: validated.error, code: 'BAD_REQUEST' };
        }

        const updated = this.configManager.updateGlobalConfig(validated.patch, true);
        if (
          validated.patch.pollIntervalMs !== undefined &&
          this.running &&
          this.enablePolling
        ) {
          this.startPolling(updated.pollIntervalMs);
        }
        this.schedulePendingDeleteTimer();
        this.logger.log('info', 'config_updated', {
          fields: Object.keys(validated.patch),
          mode: updated.mode,
        });

        const payload: ConfigPayload = {
          config: updated,
          configPath: this.configManager.configPath,
        };
        return { ok: true, data: payload };
      }

      case 'scan_legacy_orphans': {
        if (req.tool !== undefined && !isToolName(req.tool)) {
          return { ok: false, error: `Invalid tool: ${String(req.tool)}`, code: 'BAD_REQUEST' };
        }
        const result = await this.scanLegacyOrphans({
          tool: req.tool,
          refresh: Boolean(req.refresh),
        });
        return { ok: true, data: result };
      }

      case 'trash_legacy_items': {
        if (!Array.isArray(req.selections)) {
          return {
            ok: false,
            error: 'trash_legacy_items requires a selections array',
            code: 'BAD_REQUEST',
          };
        }
        for (const sel of req.selections as LegacyTrashSelection[]) {
          if (
            !sel ||
            !isToolName(sel.tool) ||
            typeof sel.sessionId !== 'string' ||
            !sel.sessionId.trim() ||
            !Array.isArray(sel.paths) ||
            sel.paths.some((p) => typeof p !== 'string' || !p.trim())
          ) {
            return {
              ok: false,
              error: 'Each selection must include valid tool, non-empty sessionId, and string[] paths',
              code: 'BAD_REQUEST',
            };
          }
        }
        const result = await this.legacyScanner.trashLegacyItems(req.selections);
        try {
          await this.scanLegacyOrphans({ refresh: true });
        } catch {
          this.cachedOrphanScan = null;
          this.cachedOrphanScanAtMs = 0;
        }
        this.logger.log('info', 'legacy_orphans_trashed', {
          trashedCount: result.trashedCount,
          freedBytes: result.freedBytes,
          skippedCount: result.skipped.length,
        });
        return { ok: true, data: result };
      }

      default:
        return {
          ok: false,
          error: `Unknown IPC command: ${String((req as { cmd?: unknown }).cmd)}`,
          code: 'UNKNOWN_CMD',
        };
    }
  }
}

export async function runDaemonForeground(options: DaemonOptions = {}): Promise<void> {
  const daemon = new SessionManagerDaemon(options);
  await daemon.start();

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      daemon.logger.log('info', 'signal_received', { signal });
      void daemon.stop().finally(() => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        resolve();
      });
    };
    const onSigInt = () => shutdown('SIGINT');
    const onSigTerm = () => shutdown('SIGTERM');
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  });
}

export { ALL_TOOLS };
