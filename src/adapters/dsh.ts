import { findBinary, binaryVersion, findApp } from '../tool-discovery.js';
import { batchCheckFlocks as flockBatch, lockPidActive } from '../native-helper.js';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AdapterEvent,
  DeletionVerification,
  DshConfig,
  SchemaCheckResult,
  SessionRecord,
  SessionSnapshot,
  ToolAdapter,
  ToolProbeResult,
} from '../types.js';

const execFileAsync = promisify(execFile);

const EXPECTED_WORKSPACE_UNIT_NAME = 'workspace';
const EXPECTED_WORKSPACE_VERSION = 2;
const EXPECTED_PROJCACHE_VERSION = 7;

interface DshWorkspaceEntry {
  path?: string;
  title?: string;
  sessionIds?: unknown[];
  createdAt?: number;
  updatedAt?: number;
}

interface DshWorkspaceFile {
  unit?: { name?: unknown; version?: unknown };
  global?: { archivedSessionIds?: unknown; pinnedSessionIds?: unknown };
  tables?: { workspaces?: unknown };
}

interface DshProjCacheFile {
  version?: unknown;
  record?: {
    identity?: {
      cwd?: unknown;
      createdAt?: unknown;
    };
    rows?: {
      title?: unknown;
    };
  };
}

export interface DshAdapterOptions {
  dataDir?: string;
  binaryPath?: string;
  appPath?: string;
  isLockHeld?: (lockPath: string) => Promise<boolean>;
  recentActiveTtlMs?: number;
  now?: () => number;
}

function defaultDshDataDir(): string {
  return path.join(os.homedir(), '.dsh');
}


function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}


async function batchCheckFlocks(lockPaths: string[]): Promise<Set<string>> {
  const existing = lockPaths;
  const held = await flockBatch(existing);

  for (const p of existing) {
    if (!held.has(p) && lockPidActive(p, isPidAlive)) {
      held.add(p);
    }
  }
  return held;
}

function extractProjCacheTitle(rawTitle: unknown): string | null {
  if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
    return rawTitle.trim();
  }
  if (rawTitle && typeof rawTitle === 'object') {
    const obj = rawTitle as Record<string, unknown>;
    if (typeof obj.val === 'string' && obj.val.trim().length > 0) {
      return obj.val.trim();
    }
    if (obj.val && typeof obj.val === 'object') {
      const inner = obj.val as Record<string, unknown>;
      const candidate = inner.title ?? inner.text ?? inner.value;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  return null;
}

function toIsoTimestamp(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

export class DshAdapter implements ToolAdapter {
  readonly tool = 'dsh' as const;
  private readonly dataDir: string;
  private readonly binaryPath: string | null;
  private readonly appPath: string;
  private readonly isLockHeldFn?: (lockPath: string) => Promise<boolean>;
  private readonly recentActiveTtlMs: number;
  private readonly now: () => number;
  private readonly bridgeActiveAt = new Map<string, number>();
  private readonly bridgeDeletedAt = new Map<string, number>();

  constructor(options: DshAdapterOptions & Partial<DshConfig> = {}) {
    this.dataDir = path.resolve(options.dataDir ?? defaultDshDataDir());
    this.binaryPath = options.binaryPath !== undefined ? options.binaryPath : findBinary('dsh');
    this.appPath = options.appPath ?? findApp('DeepSeek Harness.app');
    this.isLockHeldFn = options.isLockHeld;
    this.recentActiveTtlMs = options.recentActiveTtlMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  private getWorkspaceJsonPath(): string {
    return path.join(this.dataDir, 'storages', 'workspace.json');
  }

  private getProjCacheSessionsDir(): string {
    return path.join(this.dataDir, 'storages', 'session_projcache', 'sessions');
  }

  private getSessionsDir(): string {
    return path.join(this.dataDir, 'sessions');
  }

  recordBridgeEvent(event: AdapterEvent): void {
    if (event.tool !== 'dsh' || !event.sessionId) return;
    const ts = this.now();
    if (event.type === 'session_start' || event.type === 'session_active') {
      this.bridgeActiveAt.set(event.sessionId, ts);
      this.bridgeDeletedAt.delete(event.sessionId);
    } else if (event.type === 'session_archive' || event.type === 'session_unarchive') {
      this.bridgeDeletedAt.delete(event.sessionId);
    } else if (event.type === 'session_stop') {
      this.bridgeActiveAt.delete(event.sessionId);
    } else if (event.type === 'session_delete') {
      this.bridgeActiveAt.delete(event.sessionId);
      this.bridgeDeletedAt.set(event.sessionId, ts);
    }
  }

  private hasFreshBridgeDelete(sessionId: string): boolean {
    const ts = this.bridgeDeletedAt.get(sessionId);
    if (ts === undefined) return false;
    // Expire stale delete events so an old event cannot trigger deletion later.
    if (this.now() - ts <= this.recentActiveTtlMs) return true;
    this.bridgeDeletedAt.delete(sessionId);
    return false;
  }

  private isRecentlyActiveFromBridge(sessionId: string): boolean {
    const ts = this.bridgeActiveAt.get(sessionId);
    if (ts === undefined) return false;
    if (this.now() - ts <= this.recentActiveTtlMs) return true;
    this.bridgeActiveAt.delete(sessionId);
    return false;
  }

  async probe(): Promise<ToolProbeResult> {
    const binaryExists = Boolean(this.binaryPath && fs.existsSync(this.binaryPath));
    const appExists = fs.existsSync(this.appPath);
    const workspaceExists = fs.existsSync(this.getWorkspaceJsonPath());

    const version = await binaryVersion(this.binaryPath);

    return {
      tool: this.tool,
      installed: binaryExists || appExists || workspaceExists,
      version,
      binaryPath: binaryExists ? this.binaryPath : null,
      appPath: appExists ? this.appPath : null,
      dataDir: this.dataDir,
      details: {
        hasWorkspaceJson: workspaceExists,
        hasProjCache: fs.existsSync(this.getProjCacheSessionsDir()),
      },
    };
  }

  async checkSchema(): Promise<SchemaCheckResult> {
    const checkedAt = new Date().toISOString();
    const wsPath = this.getWorkspaceJsonPath();
    if (!fs.existsSync(wsPath)) {
      return {
        tool: this.tool,
        schemaValid: false,
        fingerprint: 'missing',
        reason: `Missing storages/workspace.json in ${this.dataDir}`,
        checkedAt,
        details: { wsPath },
      };
    }

    let ws: DshWorkspaceFile;
    try {
      ws = JSON.parse(fs.readFileSync(wsPath, 'utf8')) as DshWorkspaceFile;
    } catch (err) {
      return {
        tool: this.tool,
        schemaValid: false,
        fingerprint: 'invalid-json',
        reason: `Failed to parse DSH workspace.json: ${err instanceof Error ? err.message : String(err)}`,
        checkedAt,
        details: { wsPath },
      };
    }

    const errors: string[] = [];
    if (ws?.unit?.name !== EXPECTED_WORKSPACE_UNIT_NAME) {
      errors.push(`workspace.json unit.name expected "${EXPECTED_WORKSPACE_UNIT_NAME}", got ${JSON.stringify(ws?.unit?.name)}`);
    }
    if (ws?.unit?.version !== EXPECTED_WORKSPACE_VERSION) {
      errors.push(`workspace.json unit.version expected ${EXPECTED_WORKSPACE_VERSION}, got ${JSON.stringify(ws?.unit?.version)}`);
    }
    if (!Array.isArray(ws?.global?.archivedSessionIds)) {
      errors.push('workspace.json global.archivedSessionIds must be an array');
    }
    const workspaces = ws?.tables?.workspaces;
    if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) {
      errors.push('workspace.json tables.workspaces must be an object');
    }

    const projDir = this.getProjCacheSessionsDir();
    let projVersions = new Set<string>();
    if (fs.existsSync(projDir)) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(projDir).filter((f) => f.endsWith('.json')).slice(0, 25);
      } catch {
        files = [];
      }
      for (const file of files) {
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(projDir, file), 'utf8'),
          ) as DshProjCacheFile;
          projVersions.add(String(parsed.version));
          if (parsed.version !== EXPECTED_PROJCACHE_VERSION) {
            errors.push(
              `session_projcache/${file} version expected ${EXPECTED_PROJCACHE_VERSION}, got ${JSON.stringify(parsed.version)}`,
            );
            break;
          }
          if (!parsed.record?.identity || typeof parsed.record.identity !== 'object') {
            errors.push(`session_projcache/${file} missing record.identity object`);
            break;
          }
          if (!parsed.record?.rows || typeof parsed.record.rows !== 'object') {
            errors.push(`session_projcache/${file} missing record.rows object`);
            break;
          }
        } catch (err) {
          errors.push(
            `session_projcache/${file} parse error: ${err instanceof Error ? err.message : String(err)}`,
          );
          break;
        }
      }
    }

    const sig = [
      `unit:${String(ws?.unit?.name)}:${String(ws?.unit?.version)}`,
      `archivedArray:${Array.isArray(ws?.global?.archivedSessionIds)}`,
      `workspacesObj:${Boolean(workspaces && typeof workspaces === 'object' && !Array.isArray(workspaces))}`,
      `projVersions:${[...projVersions].sort().join(',')}`,
    ].join('|');
    const fingerprint = crypto.createHash('sha256').update(sig).digest('hex').slice(0, 16);

    if (errors.length > 0) {
      return {
        tool: this.tool,
        schemaValid: false,
        fingerprint,
        reason: `DSH schema drift: ${errors.join('; ')}`,
        checkedAt,
        details: { wsPath, errors },
      };
    }

    return {
      tool: this.tool,
      schemaValid: true,
      fingerprint,
      checkedAt,
      details: { wsPath, projCacheSampledVersions: [...projVersions] },
    };
  }

  private workspaceCache?: {key: string; value: ReturnType<DshAdapter['readWorkspaceState']>};
  private readWorkspaceState(useCache = false): {
    valid: boolean;
    archivedIds: Set<string>;
    sessionWorkspace: Map<string, { path: string | null; createdAt?: number; updatedAt?: number }>;
  } {
    const wsPath = this.getWorkspaceJsonPath();
    const archivedIds = new Set<string>();
    const sessionWorkspace = new Map<
      string,
      { path: string | null; createdAt?: number; updatedAt?: number }
    >();
    if (!fs.existsSync(wsPath)) {
      return { valid: false, archivedIds, sessionWorkspace };
    }

    try {
      const stat = useCache ? fs.statSync(wsPath) : null;
      const key = stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : null;
      if (key && this.workspaceCache?.key === key) return this.workspaceCache.value;
      const ws = JSON.parse(fs.readFileSync(wsPath, 'utf8')) as DshWorkspaceFile;
      if (
        ws?.unit?.name !== EXPECTED_WORKSPACE_UNIT_NAME ||
        ws?.unit?.version !== EXPECTED_WORKSPACE_VERSION ||
        !Array.isArray(ws?.global?.archivedSessionIds) ||
        !ws?.tables?.workspaces ||
        typeof ws.tables.workspaces !== 'object' ||
        Array.isArray(ws.tables.workspaces)
      ) {
        return { valid: false, archivedIds, sessionWorkspace };
      }

      for (const id of ws.global.archivedSessionIds) {
        if (typeof id === 'string' && id.length > 0) archivedIds.add(id);
      }

      const table = ws.tables.workspaces as Record<string, DshWorkspaceEntry>;
      for (const entry of Object.values(table)) {
        if (!entry || typeof entry !== 'object') continue;
        const wsPathVal = typeof entry.path === 'string' && entry.path.length > 0 ? entry.path : null;
        if (Array.isArray(entry.sessionIds)) {
          for (const rawId of entry.sessionIds) {
            if (typeof rawId === 'string' && rawId.length > 0) {
              sessionWorkspace.set(rawId, {
                path: wsPathVal,
                createdAt: entry.createdAt,
                updatedAt: entry.updatedAt,
              });
            }
          }
        }
      }

      const value = { valid: true, archivedIds, sessionWorkspace };
      if (key) this.workspaceCache = { key, value };
      return value;
    } catch {
      return { valid: false, archivedIds, sessionWorkspace };
    }
  }

  private projEntries = new Map<string, {key: string; value: {cwd: string | null; createdAt: string | null; title: string | null}}>();

  private readProjCache(): Map<string, { cwd: string | null; createdAt: string | null; title: string | null }> {
    const projDir = this.getProjCacheSessionsDir();
    const out = new Map<string, { cwd: string | null; createdAt: string | null; title: string | null }>();
    if (!fs.existsSync(projDir)) return out;

    let files: string[];
    try {
      files = fs.readdirSync(projDir).filter((f) => f.endsWith('.json'));
    } catch {
      return out;
    }

    for (const file of files) {
      const id = file.slice(0, -'.json'.length);
      try {
        const full = path.join(projDir, file);
        const st = fs.statSync(full);
        const key = st.mtimeMs + ':' + st.size;
        const cached = this.projEntries.get(id);
        if (cached?.key === key) { out.set(id, cached.value); continue; }
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as DshProjCacheFile;
        const identity = parsed.record?.identity;
        const rows = parsed.record?.rows;
        out.set(id, {
          cwd: typeof identity?.cwd === 'string' && identity.cwd.length > 0 ? identity.cwd : null,
          createdAt: toIsoTimestamp(identity?.createdAt),
          title: extractProjCacheTitle(rows?.title),
        });
        this.projEntries.set(id, {key, value: out.get(id)!});
      } catch {
        // ignore unreadable projcache entry
      }
    }
    for (const id of this.projEntries.keys()) if (!out.has(id)) this.projEntries.delete(id);
    return out;
  }

  private scanSessionDirs(): Map<string, { dir: string; lockPath: string | null }> {
    const sessionsRoot = this.getSessionsDir();
    const out = new Map<string, { dir: string; lockPath: string | null }>();
    if (!fs.existsSync(sessionsRoot)) return out;

    let encodedDirs: fs.Dirent[];
    try {
      encodedDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
    } catch {
      return out;
    }

    for (const enc of encodedDirs) {
      if (!enc.isDirectory()) continue;
      const encPath = path.join(sessionsRoot, enc.name);
      let sessionEntries: fs.Dirent[];
      try {
        sessionEntries = fs.readdirSync(encPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const s of sessionEntries) {
        if (!s.isDirectory()) continue;
        const sessionDir = path.join(encPath, s.name);
        const lockCandidate = path.join(sessionDir, 'session.lock');
        out.set(s.name, {
          dir: sessionDir,
          lockPath: fs.existsSync(lockCandidate) ? lockCandidate : null,
        });
      }
    }
    return out;
  }

  private async findActiveLockSessions(
    sessionDirs: Map<string, { dir: string; lockPath: string | null }>,
  ): Promise<Set<string>> {
    const candidates: Array<{ id: string; lockPath: string }> = [];
    for (const [id, info] of sessionDirs.entries()) {
      if (info.lockPath) candidates.push({ id, lockPath: info.lockPath });
    }
    if (candidates.length === 0) return new Set();

    const active = new Set<string>();
    if (this.isLockHeldFn) {
      for (const c of candidates) {
        try {
          if (await this.isLockHeldFn(c.lockPath)) active.add(c.id);
        } catch {
          // ignore
        }
      }
      return active;
    }

    const held = await batchCheckFlocks(candidates.map((c) => c.lockPath));
    for (const c of candidates) {
      if (held.has(c.lockPath)) active.add(c.id);
    }
    return active;
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    const wsState = this.readWorkspaceState(true);
    const projCache = this.readProjCache();
    const sessionDirs = this.scanSessionDirs();
    const activeLocks = await this.findActiveLockSessions(sessionDirs);

    const allIds = new Set<string>([
      ...wsState.sessionWorkspace.keys(),
      ...wsState.archivedIds,
      ...projCache.keys(),
      ...sessionDirs.keys(),
    ]);

    const snapshots: SessionSnapshot[] = [];
    for (const id of allIds) {
      const wsInfo = wsState.sessionWorkspace.get(id);
      const proj = projCache.get(id);
      const dirInfo = sessionDirs.get(id);
      const inWs = Boolean(wsInfo) || wsState.archivedIds.has(id);
      if (inWs && Boolean(dirInfo)) {
        this.bridgeDeletedAt.delete(id);
      }

      const sources: string[] = [];
      if (inWs) sources.push('workspace.json');
      if (proj) sources.push('projcache');
      if (dirInfo) sources.push('sessions-dir');

      const hasActiveLock = activeLocks.has(id);
      const bridgeActive = this.isRecentlyActiveFromBridge(id);

      snapshots.push({
        tool: this.tool,
        sessionId: id,
        title: proj?.title ?? null,
        cwd: proj?.cwd ?? wsInfo?.path ?? null,
        archived: wsState.archivedIds.has(id),
        isRunning: hasActiveLock || bridgeActive,
        createdAt: proj?.createdAt ?? toIsoTimestamp(wsInfo?.createdAt),
        updatedAt: toIsoTimestamp(wsInfo?.updatedAt),
        sources,
        meta: {
          sessionDir: dirInfo?.dir ?? null,
          hasSessionLock: Boolean(dirInfo?.lockPath),
          hasActiveLock,
          bridgeActive,
          hasProjcache: Boolean(proj),
          inWorkspaceJson: inWs,
        },
      });
    }

    return snapshots;
  }

  async isSessionRunning(sessionId: string): Promise<boolean> {
    if (this.isRecentlyActiveFromBridge(sessionId)) return true;

    const sessionDirs = this.scanSessionDirs();
    const info = sessionDirs.get(sessionId);
    if (!info?.lockPath) return false;

    if (this.isLockHeldFn) {
      return await this.isLockHeldFn(info.lockPath);
    }
    const held = await batchCheckFlocks([info.lockPath]);
    return held.has(info.lockPath);
  }

  async verifyDeleted(session: SessionRecord): Promise<DeletionVerification> {
    const sessionId = session.sessionId;
    const signals: string[] = [];

    const running = await this.isSessionRunning(sessionId);
    if (running) {
      return {
        confirmed: false,
        signals,
        isRunning: true,
        reason: 'DSH session still has an active session.lock or recent bridge activity',
      };
    }
    signals.push('no_active_session_lock');

    const hasExplicitBridgeDelete = this.hasFreshBridgeDelete(sessionId);

    const wsState = this.readWorkspaceState();
    const inWorkspaceJson =
      wsState.sessionWorkspace.has(sessionId) || wsState.archivedIds.has(sessionId);
    const projCacheExists = fs.existsSync(
      path.join(this.getProjCacheSessionsDir(), `${sessionId}.json`),
    );
    const sessionDirExists = this.scanSessionDirs().has(sessionId);

    const diskMissingSignals: string[] = [];
    if (wsState.valid && !inWorkspaceJson) {
      diskMissingSignals.push('missing_from_workspace_json');
    }
    if (!projCacheExists) {
      diskMissingSignals.push('missing_from_projcache');
    }
    if (!sessionDirExists) {
      diskMissingSignals.push('missing_session_dir');
    }
    signals.push(...diskMissingSignals);

    if (hasExplicitBridgeDelete) {
      // Never trust a historical bridge delete event if the session is still alive in
      // workspace.json or has no corroborating disk absence.
      if (inWorkspaceJson || diskMissingSignals.length === 0) {
        this.bridgeDeletedAt.delete(sessionId);
        return {
          confirmed: false,
          signals,
          isRunning: false,
          reason: inWorkspaceJson
            ? 'DSH session still present in workspace.json; cleared stale bridge delete event'
            : 'No corroborating disk absence for DSH bridge delete event',
        };
      }
      signals.push('cordis_bridge_delete_event');
      return {
        confirmed: true,
        signals,
        isRunning: false,
      };
    }

    if (!wsState.valid) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: 'DSH workspace.json unavailable or schema invalid; cannot confirm deletion',
      };
    }

    if (inWorkspaceJson || projCacheExists || sessionDirExists) {
      const remaining: string[] = [];
      if (inWorkspaceJson) remaining.push('workspace.json');
      if (projCacheExists) remaining.push('session_projcache');
      if (sessionDirExists) remaining.push('sessions dir');
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: `DSH session still present in ${remaining.join(', ')}`,
      };
    }

    return {
      confirmed: true,
      signals,
      isRunning: false,
    };
  }

  getWatchPaths(): string[] {
    return [
      this.getWorkspaceJsonPath(),
      this.getProjCacheSessionsDir(),
      this.getSessionsDir(),
    ];
  }
}
