import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRealpathSafe, SymlinkCycleError } from './policy.js';
import type { GlobalConfig, ProjectConfig, ResolvedConfig, RunMode } from './types.js';

export const DEFAULT_PROTECTED_GLOBS: readonly string[] = [
  'deliverables/**',
  'assets/**',
  'public/**',
] as const;

export const DEFAULT_DELETE_COOLDOWN_SEC = 15;
export const DEFAULT_MAX_HISTORY_VERSIONS = 3;
export const DEFAULT_MAX_VERSION_FILE_SIZE_BYTES = 50 * 1024 * 1024;
// Filesystem events handle immediate changes; polling reconciles missed notifications.
export const DEFAULT_POLL_INTERVAL_MS = 30_000;

export function expandHome(inputPath: string, homeDir = os.homedir()): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/')) return path.join(homeDir, inputPath.slice(2));
  return inputPath;
}

export function normalizePath(inputPath: string, homeDir = os.homedir()): string {
  const resolved = path.resolve(expandHome(inputPath, homeDir));
  return resolveRealpathSafe(resolved);
}

export function getDefaultBlacklistRoots(homeDir = os.homedir()): string[] {
  return [
    '/',
    homeDir,
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Downloads'),
    '/tmp',
    '/private/tmp',
    '/Applications',
    '/System',
    '/Library',
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.gemini'),
    path.join(homeDir, '.dsh'),
  ];
}

export function getDefaultConfigPath(homeDir = os.homedir()): string {
  return process.env.AI_SM_CONFIG
    ? expandHome(process.env.AI_SM_CONFIG, homeDir)
    : path.join(homeDir, '.config', 'ai-session-manager', 'config.json');
}

export function getDefaultAppDataDir(homeDir = os.homedir()): string {
  return process.env.AI_SM_DATA_DIR
    ? expandHome(process.env.AI_SM_DATA_DIR, homeDir)
    : path.join(homeDir, 'Library', 'Application Support', 'ai-session-manager');
}

export function getDefaultConfig(options?: {
  homeDir?: string;
  appDataDir?: string;
}): GlobalConfig {
  const homeDir = options?.homeDir ?? os.homedir();
  const appDataDir = options?.appDataDir ?? getDefaultAppDataDir(homeDir);
  const socketPath = process.env.AI_SM_SOCKET
    ? expandHome(process.env.AI_SM_SOCKET, homeDir)
    : path.join(appDataDir, 'daemon.sock');

  return {
    mode: 'dry_run',
    globalSessionsDir: path.join(homeDir, 'AI-Sessions'),
    appDataDir,
    socketPath,
    dbPath: path.join(appDataDir, 'registry.sqlite'),
    auditLogPath: path.join(appDataDir, 'logs', 'audit.jsonl'),
    daemonLogPath: path.join(appDataDir, 'logs', 'daemon.log'),
    deleteCooldownSec: DEFAULT_DELETE_COOLDOWN_SEC,
    maxHistoryVersions: DEFAULT_MAX_HISTORY_VERSIONS,
    maxVersionFileSizeBytes: DEFAULT_MAX_VERSION_FILE_SIZE_BYTES,
    protectedGlobs: [...DEFAULT_PROTECTED_GLOBS],
    blacklistRoots: getDefaultBlacklistRoots(homeDir),
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    codex: {
      autoPruneCleanWorktrees: false,
      dataDir: path.join(homeDir, '.codex'),
    },
    antigravity: {
      dataDir: path.join(homeDir, '.gemini', 'antigravity'),
      configDir: path.join(homeDir, '.gemini', 'config'),
    },
    dsh: {
      dataDir: path.join(homeDir, '.dsh'),
    },
  };
}

function isSameOrChildPath(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictlyInsidePath(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Checks whether a candidate project CWD is blacklisted and must fall back to ~/AI-Sessions/.
 * Generic/root directories (/, ~, ~/Desktop, ~/Documents, ~/Downloads, /tmp, /private/tmp)
 * block exact matches so real projects inside ~/Documents/<repo> or /tmp/<sandbox> still work.
 * System and tool-internal trees (/System, /Library, /Applications, ~/.gemini, ~/.dsh, ~/.codex)
 * block their entire subtree EXCEPT concrete worktrees inside ~/.codex/worktrees/<id>.
 */
export function isBlacklistedRoot(
  candidatePath: string,
  blacklistRoots: readonly string[],
  homeDir = os.homedir(),
): boolean {
  if (!candidatePath || !candidatePath.trim()) return true;

  const lexicalCandidate = path.resolve(expandHome(candidatePath, homeDir));
  let realCandidate: string;
  try {
    realCandidate = normalizePath(candidatePath, homeDir);
  } catch (err) {
    if (err instanceof SymlinkCycleError) {
      // Fail closed on symlink loops.
      return true;
    }
    throw err;
  }

  const candidates =
    lexicalCandidate === realCandidate ? [lexicalCandidate] : [lexicalCandidate, realCandidate];

  // Explicit blacklist entries always apply and cannot be bypassed via Codex worktree exemption.
  for (const rawEntry of blacklistRoots) {
    const lexicalEntry = path.resolve(expandHome(rawEntry, homeDir));
    let realEntry: string;
    try {
      realEntry = normalizePath(rawEntry, homeDir);
    } catch {
      realEntry = lexicalEntry;
    }
    for (const c of candidates) {
      if (c === lexicalEntry || c === realEntry) {
        return true;
      }
    }
  }

  const codexDir = normalizePath(path.join(homeDir, '.codex'), homeDir);
  const codexWorktreesDir = path.join(codexDir, 'worktrees');
  const strictSubtreeBlockedPrefixes = [
    '/System',
    '/Library',
    '/Applications',
    normalizePath(path.join(homeDir, '.gemini'), homeDir),
    normalizePath(path.join(homeDir, '.dsh'), homeDir),
  ];

  // OS and non-Codex tool subtrees are never exempted, regardless of symlink origin.
  for (const prefix of strictSubtreeBlockedPrefixes) {
    for (const c of candidates) {
      if (isSameOrChildPath(prefix, c)) {
        return true;
      }
    }
  }

  // Only exempt concrete Codex worktrees whose REAL resolved path sits strictly inside
  // ~/.codex/worktrees/ (never a symlink inside worktrees pointing to /System, /, etc.).
  if (isStrictlyInsidePath(codexWorktreesDir, realCandidate)) {
    return false;
  }

  for (const c of candidates) {
    if (isSameOrChildPath(codexDir, c)) {
      return true;
    }
  }

  return false;
}

function isValidRunMode(value: unknown): value is RunMode {
  return value === 'dry_run' || value === 'enforce' || value === 'paused';
}

function clampNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function clampHistoryLimit(value: unknown, fallback: number): number {
  return Math.min(50, clampNonNegativeInt(value, fallback));
}

function clampPositiveInt(value: unknown, fallback: number, min = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function normalizeStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function readJsonFileSafe<T>(filePath: string): Partial<T> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Partial<T>;
    }
    return null;
  } catch {
    return null;
  }
}

export function mergeGlobalConfig(
  base: GlobalConfig,
  patch: Partial<GlobalConfig> | null | undefined,
  homeDir = os.homedir(),
): GlobalConfig {
  if (!patch) return { ...base };

  const appDataDir =
    typeof patch.appDataDir === 'string' && patch.appDataDir.trim()
      ? path.resolve(expandHome(patch.appDataDir, homeDir))
      : base.appDataDir;

  const globalSessionsDir =
    typeof patch.globalSessionsDir === 'string' && patch.globalSessionsDir.trim()
      ? path.resolve(expandHome(patch.globalSessionsDir, homeDir))
      : base.globalSessionsDir;

  const socketPath =
    typeof patch.socketPath === 'string' && patch.socketPath.trim()
      ? path.resolve(expandHome(patch.socketPath, homeDir))
      : patch.appDataDir
        ? path.join(appDataDir, 'daemon.sock')
        : base.socketPath;

  const dbPath =
    typeof patch.dbPath === 'string' && patch.dbPath.trim()
      ? patch.dbPath === ':memory:'
        ? ':memory:'
        : path.resolve(expandHome(patch.dbPath, homeDir))
      : patch.appDataDir
        ? path.join(appDataDir, 'registry.sqlite')
        : base.dbPath;

  const auditLogPath =
    typeof patch.auditLogPath === 'string' && patch.auditLogPath.trim()
      ? path.resolve(expandHome(patch.auditLogPath, homeDir))
      : patch.appDataDir
        ? path.join(appDataDir, 'logs', 'audit.jsonl')
        : base.auditLogPath;

  const daemonLogPath =
    typeof patch.daemonLogPath === 'string' && patch.daemonLogPath.trim()
      ? path.resolve(expandHome(patch.daemonLogPath, homeDir))
      : patch.appDataDir
        ? path.join(appDataDir, 'logs', 'daemon.log')
        : base.daemonLogPath;

  return {
    mode: isValidRunMode(patch.mode) ? patch.mode : base.mode,
    globalSessionsDir,
    appDataDir,
    socketPath,
    dbPath,
    auditLogPath,
    daemonLogPath,
    deleteCooldownSec: clampNonNegativeInt(patch.deleteCooldownSec, base.deleteCooldownSec),
    maxHistoryVersions: clampHistoryLimit(patch.maxHistoryVersions, base.maxHistoryVersions),
    maxVersionFileSizeBytes: clampPositiveInt(
      patch.maxVersionFileSizeBytes,
      base.maxVersionFileSizeBytes,
      1,
    ),
    protectedGlobs:
      patch.protectedGlobs !== undefined
        ? normalizeStringArray(patch.protectedGlobs, base.protectedGlobs)
        : [...base.protectedGlobs],
    blacklistRoots:
      patch.blacklistRoots !== undefined
        ? normalizeStringArray(patch.blacklistRoots, base.blacklistRoots).map((entry) =>
            path.resolve(expandHome(entry, homeDir)),
          )
        : [...base.blacklistRoots],
    pollIntervalMs: clampPositiveInt(patch.pollIntervalMs, base.pollIntervalMs, 250),
    codex: {
      ...base.codex,
      ...(patch.codex ?? {}),
      autoPruneCleanWorktrees:
        typeof patch.codex?.autoPruneCleanWorktrees === 'boolean'
          ? patch.codex.autoPruneCleanWorktrees
          : base.codex.autoPruneCleanWorktrees,
    },
    antigravity: {
      ...base.antigravity,
      ...(patch.antigravity ?? {}),
    },
    dsh: {
      ...base.dsh,
      ...(patch.dsh ?? {}),
    },
  };
}

export function loadGlobalConfig(
  configPath?: string,
  options?: { homeDir?: string; appDataDir?: string },
): GlobalConfig {
  const homeDir = options?.homeDir ?? os.homedir();
  const targetPath = configPath ?? getDefaultConfigPath(homeDir);
  const defaults = getDefaultConfig({ homeDir, appDataDir: options?.appDataDir });
  const loaded = readJsonFileSafe<GlobalConfig>(targetPath);
  return mergeGlobalConfig(defaults, loaded, homeDir);
}

export function saveGlobalConfig(config: GlobalConfig, configPath?: string): void {
  const targetPath = configPath ?? getDefaultConfigPath();
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
}

export function loadProjectConfig(projectRoot: string): ProjectConfig | null {
  const projectConfigPath = path.join(projectRoot, '.ai-session-manager.json');
  return readJsonFileSafe<ProjectConfig>(projectConfigPath);
}

export function resolveConfig(
  globalConfig: GlobalConfig,
  projectCwd?: string | null,
  homeDir = os.homedir(),
): ResolvedConfig {
  if (!projectCwd || !projectCwd.trim() || isBlacklistedRoot(projectCwd, globalConfig.blacklistRoots, homeDir)) {
    return {
      ...globalConfig,
      protectedGlobs: [...globalConfig.protectedGlobs],
      blacklistRoots: [...globalConfig.blacklistRoots],
      codex: { ...globalConfig.codex },
      antigravity: { ...globalConfig.antigravity },
      dsh: { ...globalConfig.dsh },
      projectRoot: null,
      tierRoot: globalConfig.globalSessionsDir,
      isProjectScoped: false,
    };
  }

  const normalizedRoot = normalizePath(projectCwd, homeDir);
  const projectCfg = loadProjectConfig(normalizedRoot);

  // Union project protectedGlobs with global defaults so a project file cannot accidentally weaken safety globs.
  const mergedProtectedGlobs = projectCfg?.protectedGlobs
    ? Array.from(
        new Set([
          ...globalConfig.protectedGlobs,
          ...normalizeStringArray(projectCfg.protectedGlobs, []),
        ]),
      )
    : [...globalConfig.protectedGlobs];

  const merged: GlobalConfig = {
    ...globalConfig,
    mode: isValidRunMode(projectCfg?.mode) ? projectCfg.mode : globalConfig.mode,
    deleteCooldownSec: clampNonNegativeInt(
      projectCfg?.deleteCooldownSec,
      globalConfig.deleteCooldownSec,
    ),
    maxHistoryVersions: clampHistoryLimit(
      projectCfg?.maxHistoryVersions,
      globalConfig.maxHistoryVersions,
    ),
    maxVersionFileSizeBytes: clampPositiveInt(
      projectCfg?.maxVersionFileSizeBytes,
      globalConfig.maxVersionFileSizeBytes,
      1,
    ),
    pollIntervalMs: clampPositiveInt(projectCfg?.pollIntervalMs, globalConfig.pollIntervalMs, 250),
    protectedGlobs: mergedProtectedGlobs,
    blacklistRoots: [...globalConfig.blacklistRoots],
    codex: {
      ...globalConfig.codex,
      ...(projectCfg?.codex ?? {}),
      autoPruneCleanWorktrees:
        typeof projectCfg?.codex?.autoPruneCleanWorktrees === 'boolean'
          ? projectCfg.codex.autoPruneCleanWorktrees
          : globalConfig.codex.autoPruneCleanWorktrees,
    },
    antigravity: { ...globalConfig.antigravity },
    dsh: { ...globalConfig.dsh },
  };

  if (projectCfg?.useGlobalFallback) {
    return {
      ...merged,
      projectRoot: normalizedRoot,
      tierRoot: merged.globalSessionsDir,
      isProjectScoped: false,
    };
  }

  return {
    ...merged,
    projectRoot: normalizedRoot,
    tierRoot: path.join(normalizedRoot, '.ai-sessions'),
    isProjectScoped: true,
  };
}

export interface ConfigManagerOptions {
  configPath?: string;
  homeDir?: string;
  appDataDir?: string;
  overrides?: Partial<GlobalConfig>;
}

export class ConfigManager {
  readonly homeDir: string;
  readonly configPath: string;
  private readonly appDataDir?: string;
  private readonly overrides?: Partial<GlobalConfig>;
  private config: GlobalConfig;

  constructor(options?: ConfigManagerOptions) {
    this.homeDir = options?.homeDir ?? os.homedir();
    this.appDataDir = options?.appDataDir;
    this.configPath = options?.configPath ?? getDefaultConfigPath(this.homeDir);
    this.overrides = options?.overrides;
    this.config = this.load();
  }

  private load(): GlobalConfig {
    const loaded = loadGlobalConfig(this.configPath, {
      homeDir: this.homeDir,
      appDataDir: this.appDataDir,
    });
    return mergeGlobalConfig(loaded, this.overrides, this.homeDir);
  }

  reload(): GlobalConfig {
    this.config = this.load();
    return this.getGlobalConfig();
  }

  getGlobalConfig(): GlobalConfig {
    return {
      ...this.config,
      protectedGlobs: [...this.config.protectedGlobs],
      blacklistRoots: [...this.config.blacklistRoots],
      codex: { ...this.config.codex },
      antigravity: { ...this.config.antigravity },
      dsh: { ...this.config.dsh },
    };
  }

  save(nextConfig?: GlobalConfig): void {
    if (nextConfig) {
      this.config = mergeGlobalConfig(this.config, nextConfig, this.homeDir);
    }
    saveGlobalConfig(this.config, this.configPath);
  }

  updateGlobalConfig(patch: Partial<GlobalConfig>, persist = true): GlobalConfig {
    this.config = mergeGlobalConfig(this.config, patch, this.homeDir);
    if (persist) {
      saveGlobalConfig(this.config, this.configPath);
    }
    return this.getGlobalConfig();
  }

  setMode(mode: RunMode, persist = true): GlobalConfig {
    return this.updateGlobalConfig({ mode }, persist);
  }

  isBlacklisted(cwd: string): boolean {
    return isBlacklistedRoot(cwd, this.config.blacklistRoots, this.homeDir);
  }

  resolveForProject(cwd?: string | null): ResolvedConfig {
    return resolveConfig(this.config, cwd, this.homeDir);
  }
}
