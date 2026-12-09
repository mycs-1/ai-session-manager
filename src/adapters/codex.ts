import { SqliteSnapshot } from '../sqlite-snapshot.js';
import { findBinary, binaryVersion, findApp } from '../tool-discovery.js';
import { batchCheckFlocks as flockBatch, lockPidActive } from '../native-helper.js';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type {
  CodexConfig,
  DeletionVerification,
  SchemaCheckResult,
  SessionRecord,
  SessionSnapshot,
  ToolAdapter,
  ToolProbeResult,
} from '../types.js';

const execFileAsync = promisify(execFile);

const REQUIRED_THREAD_COLUMNS = [
  'id',
  'rollout_path',
  'cwd',
  'title',
  'archived',
  'archived_at',
] as const;

export interface CodexAppServerThread {
  id: string;
  name?: string | null;
  preview?: string | null;
  cwd?: string | null;
  path?: string | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  archived?: boolean;
  status?: { type?: string } | string | null;
  projectId?: string | null;
  parentThreadId?: string | null;
  source?: string | null;
}

export interface CodexAppServerSnapshot {
  threads: CodexAppServerThread[];
  loadedIds: Set<string>;
}

export interface CodexAppServerClient {
  listSnapshot(timeoutMs: number): Promise<CodexAppServerSnapshot | null>;
  listLoadedIds?(timeoutMs: number): Promise<Set<string> | null>;
}

export interface GitCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface WorktreeInspection {
  targetPath: string;
  exists: boolean;
  isUnderCodexWorktrees: boolean;
  isWorktree: boolean;
  isClean: boolean;
  dirtyFiles: string[];
  unpushedCommits: number | null;
  mainWorktreePath?: string | null;
  reason?: string;
}

export interface WorktreeActionResult {
  action: 'worktree_advisory' | 'worktree_prune';
  worktreePath: string;
  pruned: boolean;
  clean: boolean;
  reason: string;
  inspection: WorktreeInspection;
}

export interface CodexAdapterOptions {
  dataDir?: string;
  binaryPath?: string;
  appPath?: string;
  autoPruneCleanWorktrees?: boolean;
  useAppServer?: boolean;
  appServerTimeoutMs?: number;
  appServerClient?: CodexAppServerClient;
  isLockHeld?: (lockPath: string) => Promise<boolean>;
  gitRunner?: (args: string[], cwd: string) => Promise<GitCommandResult>;
}

function defaultCodexDataDir(): string {
  return path.join(os.homedir(), '.codex');
}


function findLatestStateDb(dataDir: string): string | null {
  if (!fs.existsSync(dataDir)) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(dataDir);
  } catch {
    return null;
  }
  const matches: Array<{ num: number; file: string }> = [];
  for (const name of entries) {
    const m = /^state_(\d+)\.sqlite$/.exec(name);
    if (m) matches.push({ num: Number(m[1]), file: name });
  }
  matches.sort((a, b) => b.num - a.num);
  return matches[0] ? path.join(dataDir, matches[0].file) : null;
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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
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

async function defaultGitRunner(args: string[], cwd: string): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: 3000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '' };
  }
}

function isPathInside(parentDir: string, candidatePath: string): boolean {
  const parent = path.resolve(parentDir);
  const candidate = path.resolve(candidatePath);
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

function isRealPathStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathInside(resolvedParent, resolvedCandidate) || resolvedCandidate === resolvedParent) {
    return false;
  }
  try {
    if (fs.lstatSync(resolvedCandidate).isSymbolicLink()) {
      return false;
    }
    const realParent = fs.realpathSync(resolvedParent);
    const realCandidate = fs.realpathSync(resolvedCandidate);
    return isPathInside(realParent, realCandidate) && realCandidate !== realParent;
  } catch {
    return false;
  }
}

function isAppThreadActive(thread?: CodexAppServerThread): boolean {
  if (!thread?.status) return false;
  const type = typeof thread.status === 'string' ? thread.status : thread.status.type;
  return type === 'active' || type === 'running' || type === 'loaded';
}

function findSessionFileInDir(dir: string, sessionId: string, maxDepth = 4): string | null {
  if (maxDepth < 0 || !fs.existsSync(dir)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.includes(sessionId)) {
      return full;
    }
    if (entry.isDirectory() && maxDepth > 0) {
      const nested = findSessionFileInDir(full, sessionId, maxDepth - 1);
      if (nested) return nested;
    }
  }
  return null;
}

class StdioCodexAppServerClient implements CodexAppServerClient {
  constructor(
    private readonly binaryPath: string,
    private readonly dataDir: string,
  ) {}

  private async runRpcSession<T>(
    timeoutMs: number,
    handler: (
      request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
    ) => Promise<T>,
  ): Promise<T | null> {
    if (!fs.existsSync(this.binaryPath)) return null;

    const child = spawn(this.binaryPath, ['app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, CODEX_HOME: this.dataDir },
    });

    const pending = new Map<
      number,
      { resolve: (val: unknown) => void; reject: (err: Error) => void }
    >();
    let nextId = 1;
    let buffer = '';
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const p of pending.values()) {
        p.reject(new Error('codex app-server closed'));
      }
      pending.clear();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        child.kill('SIGTERM');
        const forceKill = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 200);
        forceKill.unref?.();
      }
    };

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: unknown;
            error?: { message?: string };
          };
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const waiter = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) {
              waiter.reject(new Error(msg.error.message ?? 'codex app-server RPC error'));
            } else {
              waiter.resolve(msg.result);
            }
          }
        } catch {
          // Ignore malformed notification lines.
        }
      }
    });

    child.on('error', cleanup);
    child.on('close', cleanup);

    const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('codex app-server already closed'));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        } catch (err) {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

    const deadline = new Promise<null>((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      const work = (async () => {
        await request('initialize', {
          clientInfo: { name: 'ai-session-manager', version: '0.1.0' },
        });
        return await handler(request);
      })();
      return await Promise.race([work, deadline]);
    } catch {
      return null;
    } finally {
      cleanup();
    }
  }

  async listLoadedIds(timeoutMs: number): Promise<Set<string> | null> {
    return this.runRpcSession(timeoutMs, async (request) => {
      const res = (await request('thread/loaded/list', {})) as { data?: unknown[] } | null;
      const loadedIds = new Set<string>();
      for (const item of res?.data ?? []) {
        if (typeof item === 'string') loadedIds.add(item);
        else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
          loadedIds.add((item as { id: string }).id);
        }
      }
      return loadedIds;
    });
  }

  async listSnapshot(timeoutMs: number): Promise<CodexAppServerSnapshot | null> {
    return this.runRpcSession(timeoutMs, async (request) => {
      // Query loaded IDs plus recent active/archived threads in parallel so large
      // histories (1000+ threads) stay within budget while SQLite supplies full history.
      const [loadedRes, activeRes, archivedRes] = await Promise.all([
        request('thread/loaded/list', {}) as Promise<{ data?: unknown[] } | null>,
        request('thread/list', { limit: 50, archived: false }) as Promise<{
          data?: CodexAppServerThread[];
        } | null>,
        request('thread/list', { limit: 50, archived: true }) as Promise<{
          data?: CodexAppServerThread[];
        } | null>,
      ]);

      const loadedIds = new Set<string>();
      for (const item of loadedRes?.data ?? []) {
        if (typeof item === 'string') loadedIds.add(item);
        else if (
          item &&
          typeof item === 'object' &&
          typeof (item as { id?: unknown }).id === 'string'
        ) {
          loadedIds.add((item as { id: string }).id);
        }
      }

      const threads: CodexAppServerThread[] = [];
      for (const item of activeRes?.data ?? []) {
        threads.push({ ...item, archived: false });
      }
      for (const item of archivedRes?.data ?? []) {
        threads.push({ ...item, archived: true });
      }

      return { threads, loadedIds };
    });
  }
}

export async function inspectWorktree(
  targetPath: string,
  options: { dataDir?: string; gitRunner?: (args: string[], cwd: string) => Promise<GitCommandResult> } = {},
): Promise<WorktreeInspection> {
  const dataDir = path.resolve(options.dataDir ?? defaultCodexDataDir());
  const worktreesDir = path.join(dataDir, 'worktrees');
  const resolvedTarget = path.resolve(targetPath);

  let targetLstat: fs.Stats | null = null;
  try {
    targetLstat = fs.lstatSync(resolvedTarget);
  } catch {
    targetLstat = null;
  }

  if (!targetLstat) {
    return {
      targetPath: resolvedTarget,
      exists: false,
      isUnderCodexWorktrees: false,
      isWorktree: false,
      isClean: false,
      dirtyFiles: [],
      unpushedCommits: null,
      mainWorktreePath: null,
      reason: 'Worktree path does not exist',
    };
  }

  if (targetLstat.isSymbolicLink()) {
    return {
      targetPath: resolvedTarget,
      exists: true,
      isUnderCodexWorktrees: false,
      isWorktree: false,
      isClean: false,
      dirtyFiles: [],
      unpushedCommits: null,
      mainWorktreePath: null,
      reason: 'Refusing symlinked worktree path',
    };
  }

  let realTarget = resolvedTarget;
  try {
    realTarget = fs.realpathSync(resolvedTarget);
  } catch {
    // keep resolvedTarget
  }

  const isUnderCodexWorktrees = isRealPathStrictlyInside(worktreesDir, resolvedTarget);

  // Main git repositories store .git as a directory; linked worktrees use a .git pointer file.
  let dotGitIsDirectory = false;
  let dotGitIsFile = false;
  try {
    const dotGitStat = fs.lstatSync(path.join(realTarget, '.git'));
    dotGitIsDirectory = dotGitStat.isDirectory();
    dotGitIsFile = dotGitStat.isFile();
  } catch {
    // .git may be absent in unit-test stubs or non-git directories.
  }

  if (dotGitIsDirectory) {
    return {
      targetPath: resolvedTarget,
      exists: true,
      isUnderCodexWorktrees,
      isWorktree: false,
      isClean: false,
      dirtyFiles: [],
      unpushedCommits: null,
      mainWorktreePath: realTarget,
      reason: 'Path is the main git repository, not a linked worktree',
    };
  }

  const runGit = options.gitRunner ?? defaultGitRunner;
  const insideRes = await runGit(['rev-parse', '--is-inside-work-tree'], resolvedTarget);
  if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
    return {
      targetPath: resolvedTarget,
      exists: true,
      isUnderCodexWorktrees,
      isWorktree: false,
      isClean: false,
      dirtyFiles: [],
      unpushedCommits: null,
      mainWorktreePath: null,
      reason: 'Target path is not a git worktree',
    };
  }

  const listRes = await runGit(['worktree', 'list', '--porcelain'], resolvedTarget);
  let listedAsLinkedWorktree = false;
  let isMainWorktreeEntry = false;
  let mainWorktreePath: string | null = null;

  if (listRes.ok) {
    const worktreePaths = listRes.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length).trim())
      .filter((line) => line.length > 0);

    for (let i = 0; i < worktreePaths.length; i++) {
      let realWp = path.resolve(worktreePaths[i]!);
      try {
        realWp = fs.realpathSync(realWp);
      } catch {
        // ignore
      }
      if (i === 0) {
        mainWorktreePath = realWp;
        if (realWp === realTarget) {
          isMainWorktreeEntry = true;
        }
      } else if (realWp === realTarget) {
        listedAsLinkedWorktree = true;
        break;
      }
    }
  }

  if (isMainWorktreeEntry && !dotGitIsFile) {
    return {
      targetPath: resolvedTarget,
      exists: true,
      isUnderCodexWorktrees,
      isWorktree: false,
      isClean: false,
      dirtyFiles: [],
      unpushedCommits: null,
      mainWorktreePath,
      reason: 'Path is the primary git repository worktree, not a linked worktree',
    };
  }

  const isWorktree = listedAsLinkedWorktree || dotGitIsFile;
  const statusRes = await runGit(['status', '--porcelain'], resolvedTarget);
  if (!statusRes.ok) {
    return {
      targetPath: resolvedTarget,
      exists: true,
      isUnderCodexWorktrees,
      isWorktree,
      isClean: false,
      dirtyFiles: [],
      unpushedCommits: null,
      mainWorktreePath,
      reason: `Unable to inspect git status: ${statusRes.stderr.trim() || 'git error'}`,
    };
  }

  const dirtyFiles = statusRes.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  let unpushedCommits: number | null = null;
  const upstreamRes = await runGit(['rev-list', '--count', '@{u}..HEAD'], resolvedTarget);
  if (upstreamRes.ok && /^\d+$/.test(upstreamRes.stdout.trim())) {
    unpushedCommits = Number(upstreamRes.stdout.trim());
  } else {
    const fallbackRes = await runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes'], resolvedTarget);
    if (fallbackRes.ok && /^\d+$/.test(fallbackRes.stdout.trim())) {
      unpushedCommits = Number(fallbackRes.stdout.trim());
    }
  }

  if (unpushedCommits === null) {
    return {
      targetPath: resolvedTarget,
      exists: true,
      isUnderCodexWorktrees,
      isWorktree,
      isClean: false,
      dirtyFiles,
      unpushedCommits: null,
      mainWorktreePath,
      reason: 'Unable to verify unpushed commits; treating worktree as unsafe to prune',
    };
  }

  const isClean = isWorktree && dirtyFiles.length === 0 && unpushedCommits === 0;
  let reason: string | undefined;
  if (dirtyFiles.length > 0) {
    reason = `Dirty worktree (${dirtyFiles.length} uncommitted change(s))`;
  } else if (unpushedCommits > 0) {
    reason = `Worktree has ${unpushedCommits} unpushed commit(s)`;
  } else if (!isWorktree) {
    reason = 'Path is not registered as a linked git worktree';
  }

  return {
    targetPath: resolvedTarget,
    exists: true,
    isUnderCodexWorktrees,
    isWorktree,
    isClean,
    dirtyFiles,
    unpushedCommits,
    mainWorktreePath,
    ...(reason ? { reason } : {}),
  };
}

export class CodexAdapter implements ToolAdapter {
  readonly tool = 'codex' as const;
  private readonly dataDir: string;
  private readonly binaryPath: string | null;
  private readonly appPath: string;
  private readonly autoPruneCleanWorktrees: boolean;
  private readonly appServerTimeoutMs: number;
  private readonly appServerClient: CodexAppServerClient | null;
  private readonly isLockHeldFn?: (lockPath: string) => Promise<boolean>;
  private readonly gitRunner: (args: string[], cwd: string) => Promise<GitCommandResult>;
  private readonly synchronousAppList: boolean;
  private nextAppRefresh = 0;
  private lastAppSnapshot: CodexAppServerSnapshot | null = null;
  private readonly knownRolloutPaths = new Map<string, string>();

  constructor(options: CodexAdapterOptions & Partial<CodexConfig> = {}) {
    this.dataDir = path.resolve(options.dataDir ?? defaultCodexDataDir());
    this.binaryPath = options.binaryPath !== undefined ? options.binaryPath : findBinary('codex');
    this.appPath = options.appPath ?? findApp('Codex.app');
    this.synchronousAppList = Boolean(options.appServerClient || options.useAppServer === true);
    this.autoPruneCleanWorktrees = options.autoPruneCleanWorktrees === true;
    this.appServerTimeoutMs = options.appServerTimeoutMs ?? 3500;
    this.isLockHeldFn = options.isLockHeld;
    this.gitRunner = options.gitRunner ?? defaultGitRunner;

    // Avoid spawning host codex binary against synthetic temp dataDirs unless opted in.
    const isDefaultHomeDir = path.resolve(this.dataDir) === path.resolve(defaultCodexDataDir());
    const enableAppServer =
      options.appServerClient !== undefined
        ? true
        : options.useAppServer !== undefined
          ? options.useAppServer
          : Boolean(this.binaryPath && (isDefaultHomeDir || options.binaryPath !== undefined));

    if (options.appServerClient) {
      this.appServerClient = options.appServerClient;
    } else if (enableAppServer && this.binaryPath) {
      this.appServerClient = new StdioCodexAppServerClient(this.binaryPath, this.dataDir);
    } else {
      this.appServerClient = null;
    }
  }

  async probe(): Promise<ToolProbeResult> {
    const binaryExists = Boolean(this.binaryPath && fs.existsSync(this.binaryPath));
    const appExists = fs.existsSync(this.appPath);
    const latestStateDb = findLatestStateDb(this.dataDir);

    const version = await binaryVersion(this.binaryPath);

    return {
      tool: this.tool,
      installed: binaryExists || appExists || Boolean(latestStateDb),
      version,
      binaryPath: binaryExists ? this.binaryPath : null,
      appPath: appExists ? this.appPath : null,
      dataDir: this.dataDir,
      details: {
        latestStateDb,
        appServerEnabled: Boolean(this.appServerClient),
      },
    };
  }

  async checkSchema(): Promise<SchemaCheckResult> {
    const checkedAt = new Date().toISOString();
    const dbPath = findLatestStateDb(this.dataDir);
    if (!dbPath) {
      return {
        tool: this.tool,
        schemaValid: false,
        fingerprint: 'missing',
        reason: `Missing state_*.sqlite in ${this.dataDir}`,
        checkedAt,
        details: { dataDir: this.dataDir },
      };
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='threads'")
        .get() as { name?: string } | undefined;

      if (!table?.name) {
        return {
          tool: this.tool,
          schemaValid: false,
          fingerprint: 'missing-threads-table',
          reason: `Missing required table "threads" in ${path.basename(dbPath)}`,
          checkedAt,
          details: { dbPath },
        };
      }

      const columns = db.prepare('PRAGMA table_info(threads)').all() as Array<{
        name: string;
        type: string;
      }>;
      const columnNames = new Set(columns.map((c) => c.name));
      const missingColumns = REQUIRED_THREAD_COLUMNS.filter((col) => !columnNames.has(col));
      const sig = columns
        .map((c) => `${c.name}:${c.type}`)
        .sort()
        .join('|');
      const fingerprint = crypto.createHash('sha256').update(sig).digest('hex').slice(0, 16);

      if (missingColumns.length > 0) {
        return {
          tool: this.tool,
          schemaValid: false,
          fingerprint,
          reason: `Codex threads schema drift: missing column(s) ${missingColumns.join(', ')}`,
          checkedAt,
          details: { dbPath, missingColumns, actualColumns: [...columnNames] },
        };
      }

      return {
        tool: this.tool,
        schemaValid: true,
        fingerprint,
        checkedAt,
        details: { dbPath, columnCount: columns.length },
      };
    } catch (err) {
      return {
        tool: this.tool,
        schemaValid: false,
        fingerprint: 'error',
        reason: `Failed to inspect Codex SQLite schema: ${err instanceof Error ? err.message : String(err)}`,
        checkedAt,
        details: { dbPath },
      };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  private async getActiveLockedSessionIds(): Promise<Set<string>> {
    const locksDir = path.join(this.dataDir, 'thread-writer-locks');
    if (!fs.existsSync(locksDir)) return new Set();

    let entries: string[];
    try {
      entries = fs.readdirSync(locksDir);
    } catch {
      return new Set();
    }

    const candidates: Array<{ id: string; fullPath: string }> = [];
    for (const entry of entries) {
      if (entry.startsWith('.') || !entry.endsWith('.lock')) continue;
      candidates.push({
        id: entry.slice(0, -'.lock'.length),
        fullPath: path.join(locksDir, entry),
      });
    }
    if (candidates.length === 0) return new Set();

    const active = new Set<string>();
    if (this.isLockHeldFn) {
      for (const c of candidates) {
        try {
          if (await this.isLockHeldFn(c.fullPath)) active.add(c.id);
        } catch {
          // ignore
        }
      }
      return active;
    }

    const heldPaths = await batchCheckFlocks(candidates.map((c) => c.fullPath));
    for (const c of candidates) {
      if (heldPaths.has(c.fullPath)) active.add(c.id);
    }
    return active;
  }

  private readonly listDb = new SqliteSnapshot<{rows: Array<Record<string, unknown>>; dbPath: string | null}>();
  private readSqliteThreads(): {
    rows: Array<Record<string, unknown>>;
    dbPath: string | null;
  } {
    const dbPath = findLatestStateDb(this.dataDir);
    if (!dbPath) return { rows: [], dbPath: null };

    try {
      return this.listDb.read(dbPath, db => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      if (!REQUIRED_THREAD_COLUMNS.every((c) => cols.has(c))) {
        return { rows: [], dbPath };
      }

      const desired = [
        'id',
        'rollout_path',
        'created_at',
        'updated_at',
        'updated_at_ms',
        'cwd',
        'title',
        'name',
        'archived',
        'archived_at',
        'source',
        'project_id',
        'attached_thread_parent_id',
      ];
      const selected = desired.filter((c) => cols.has(c));
      const rows = db
        .prepare(`SELECT ${selected.join(', ')} FROM threads`)
        .all() as Array<Record<string, unknown>>;
      return { rows, dbPath };
      });
    } catch { return {rows: [], dbPath}; }
  }

  private listAppSnapshot() {
    if (!this.appServerClient) return null;
    if (this.synchronousAppList) return this.appServerClient.listSnapshot(this.appServerTimeoutMs).catch(() => null);
    if (Date.now() >= this.nextAppRefresh) {
      this.nextAppRefresh = Date.now() + 180_000;
      void this.appServerClient.listSnapshot(this.appServerTimeoutMs).then(snapshot => {
        this.lastAppSnapshot = snapshot;
      }, () => { this.lastAppSnapshot = null; });
    }
    return this.lastAppSnapshot;
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    const [{ rows }, lockedIds, appSnapshot] = await Promise.all([
      Promise.resolve(this.readSqliteThreads()),
      this.getActiveLockedSessionIds(),
      this.listAppSnapshot(),
    ]);

    const worktreesDir = path.join(this.dataDir, 'worktrees');
    const appById = new Map<string, CodexAppServerThread>();
    const loadedIds = appSnapshot?.loadedIds ?? new Set<string>();
    for (const thread of appSnapshot?.threads ?? []) {
      appById.set(thread.id, thread);
    }

    const snapshots = new Map<string, SessionSnapshot>();

    for (const row of rows) {
      const id = String(row.id ?? '');
      if (!id) continue;
      const appThread = appById.get(id);
      const rolloutPath = typeof row.rollout_path === 'string' ? row.rollout_path : null;
      if (rolloutPath) this.knownRolloutPaths.set(id, rolloutPath);

      const cwd =
        (typeof row.cwd === 'string' && row.cwd.length > 0 ? row.cwd : null) ??
        appThread?.cwd ??
        null;
      const title =
        (typeof row.name === 'string' && row.name.trim().length > 0 ? row.name : null) ??
        (typeof row.title === 'string' && row.title.trim().length > 0 ? row.title : null) ??
        appThread?.name ??
        appThread?.preview ??
        null;
      const archived =
        Boolean(row.archived) || (row.archived_at !== null && row.archived_at !== undefined);
      const hasLock = lockedIds.has(id);
      const isLoaded = loadedIds.has(id) || isAppThreadActive(appThread);
      const isWorktree = Boolean(cwd && isRealPathStrictlyInside(worktreesDir, cwd));

      const sources = ['sqlite'];
      if (appThread) sources.push('app-server');

      snapshots.set(id, {
        tool: this.tool,
        sessionId: id,
        title,
        cwd,
        worktreePath: isWorktree ? cwd : null,
        archived,
        isRunning: hasLock || isLoaded,
        createdAt: toIsoTimestamp(row.created_at ?? appThread?.createdAt),
        updatedAt: toIsoTimestamp(row.updated_at_ms ?? row.updated_at ?? appThread?.updatedAt),
        sources,
        meta: {
          rolloutPath,
          source: row.source ?? appThread?.source ?? null,
          projectId: row.project_id ?? appThread?.projectId ?? null,
          parentThreadId: row.attached_thread_parent_id ?? appThread?.parentThreadId ?? null,
          hasWriterLock: hasLock,
          loadedInAppServer: isLoaded,
          worktreeUnderCodex: isWorktree,
        },
      });
    }

    // Include any live app-server threads not yet flushed to SQLite.
    for (const [id, appThread] of appById.entries()) {
      if (snapshots.has(id)) continue;
      const cwd = appThread.cwd ?? null;
      const isWorktree = Boolean(cwd && isRealPathStrictlyInside(worktreesDir, cwd));
      if (appThread.path) this.knownRolloutPaths.set(id, appThread.path);
      const hasLock = lockedIds.has(id);
      const isLoaded = loadedIds.has(id) || isAppThreadActive(appThread);

      snapshots.set(id, {
        tool: this.tool,
        sessionId: id,
        title: appThread.name ?? appThread.preview ?? null,
        cwd,
        worktreePath: isWorktree ? cwd : null,
        archived: Boolean(appThread.archived),
        isRunning: hasLock || isLoaded,
        createdAt: toIsoTimestamp(appThread.createdAt),
        updatedAt: toIsoTimestamp(appThread.updatedAt),
        sources: ['app-server'],
        meta: {
          rolloutPath: appThread.path ?? null,
          source: appThread.source ?? null,
          projectId: appThread.projectId ?? null,
          parentThreadId: appThread.parentThreadId ?? null,
          hasWriterLock: hasLock,
          loadedInAppServer: isLoaded,
          worktreeUnderCodex: isWorktree,
        },
      });
    }

    return [...snapshots.values()];
  }

  async isSessionRunning(sessionId: string): Promise<boolean> {
    const lockPath = path.join(this.dataDir, 'thread-writer-locks', `${sessionId}.lock`);
    if (fs.existsSync(lockPath)) {
      if (this.isLockHeldFn) {
        if (await this.isLockHeldFn(lockPath)) return true;
      } else {
        const held = await batchCheckFlocks([lockPath]);
        if (held.has(lockPath)) return true;
      }
    }

    if (this.appServerClient?.listLoadedIds) {
      const loaded = await this.appServerClient
        .listLoadedIds(Math.min(this.appServerTimeoutMs, 2000))
        .catch(() => null);
      if (loaded?.has(sessionId)) return true;
    }

    return false;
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
        reason: 'Codex session still has an active writer lock or is loaded in app-server',
      };
    }
    signals.push('no_active_writer_lock');

    const dbPath = findLatestStateDb(this.dataDir);
    if (!dbPath) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: 'Codex state database unavailable; cannot confirm deletion',
      };
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare('SELECT id, rollout_path FROM threads WHERE id = ?')
        .get(sessionId) as { id?: string; rollout_path?: string | null } | undefined;
      if (row?.id) {
        return {
          confirmed: false,
          signals,
          isRunning: false,
          reason: 'Session still exists in Codex state SQLite threads table',
        };
      }
      signals.push('missing_from_sqlite');
    } catch (err) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: `Failed to query Codex SQLite during delete verification: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }

    if (this.appServerClient) {
      const appSnapshot = await this.appServerClient
        .listSnapshot(Math.min(this.appServerTimeoutMs, 2500))
        .catch(() => null);
      if (appSnapshot) {
        if (appSnapshot.threads.some((t) => t.id === sessionId)) {
          return {
            confirmed: false,
            signals,
            isRunning: false,
            reason: 'Session still visible in Codex app-server',
          };
        }
        signals.push('missing_from_app_server');
      }
    }

    const cachedRollout = this.knownRolloutPaths.get(sessionId);
    if (cachedRollout && fs.existsSync(cachedRollout)) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: `Rollout file still exists on disk: ${cachedRollout}`,
      };
    }

    const archivedHit = findSessionFileInDir(
      path.join(this.dataDir, 'archived_sessions'),
      sessionId,
      2,
    );
    if (archivedHit) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: `Session file still exists in archived_sessions: ${archivedHit}`,
      };
    }

    const activeRolloutHit = findSessionFileInDir(path.join(this.dataDir, 'sessions'), sessionId, 4);
    if (activeRolloutHit) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: `Session rollout file still exists in sessions/: ${activeRolloutHit}`,
      };
    }
    signals.push('missing_rollout_file');

    return {
      confirmed: true,
      signals,
      isRunning: false,
    };
  }

  async inspectWorktree(targetPath: string): Promise<WorktreeInspection> {
    return inspectWorktree(targetPath, { dataDir: this.dataDir, gitRunner: this.gitRunner });
  }

  async pruneOrAdviseWorktree(
    worktreePath: string,
    opts: { autoPrune?: boolean; dryRun?: boolean } = {},
  ): Promise<WorktreeActionResult> {
    const inspection = await this.inspectWorktree(worktreePath);
    const autoPrune = opts.autoPrune ?? this.autoPruneCleanWorktrees;
    const dryRun = opts.dryRun === true;

    if (!inspection.exists || !inspection.isWorktree) {
      return {
        action: 'worktree_advisory',
        worktreePath: inspection.targetPath,
        pruned: false,
        clean: false,
        reason: inspection.reason ?? 'Path is not a removable git worktree',
        inspection,
      };
    }

    if (!inspection.isClean) {
      return {
        action: 'worktree_advisory',
        worktreePath: inspection.targetPath,
        pruned: false,
        clean: false,
        reason: `Refusing to prune dirty/unpushed worktree: ${inspection.reason ?? 'not clean'}`,
        inspection,
      };
    }

    if (!autoPrune || dryRun || !inspection.isUnderCodexWorktrees) {
      const reason = !inspection.isUnderCodexWorktrees
        ? 'Clean worktree is outside Codex worktrees directory; advisory only'
        : dryRun
          ? 'Clean orphan Codex worktree eligible for pruning (dry-run)'
          : 'Clean orphan Codex worktree detected; enable codex.autoPruneCleanWorktrees to auto-prune';
      return {
        action: 'worktree_advisory',
        worktreePath: inspection.targetPath,
        pruned: false,
        clean: true,
        reason,
        inspection,
      };
    }

    // Run git worktree remove from the main repository (never from inside the directory being removed).
    let removeCwd =
      inspection.mainWorktreePath &&
      path.resolve(inspection.mainWorktreePath) !== path.resolve(inspection.targetPath) &&
      fs.existsSync(inspection.mainWorktreePath)
        ? inspection.mainWorktreePath
        : path.dirname(inspection.targetPath);
    if (!inspection.mainWorktreePath) {
      const commonDirRes = await this.gitRunner(
        ['rev-parse', '--git-common-dir'],
        inspection.targetPath,
      );
      if (commonDirRes.ok && commonDirRes.stdout.trim().length > 0) {
        const commonDir = path.resolve(inspection.targetPath, commonDirRes.stdout.trim());
        const candidateParent = path.dirname(commonDir);
        if (
          fs.existsSync(candidateParent) &&
          path.resolve(candidateParent) !== path.resolve(inspection.targetPath)
        ) {
          removeCwd = candidateParent;
        }
      }
    }

    // Never pass --force: rely on git's own cleanliness guarantee as a second barrier.
    const removeRes = await this.gitRunner(
      ['worktree', 'remove', inspection.targetPath],
      removeCwd,
    );
    if (!removeRes.ok) {
      return {
        action: 'worktree_advisory',
        worktreePath: inspection.targetPath,
        pruned: false,
        clean: true,
        reason: `git worktree remove failed: ${removeRes.stderr.trim() || 'unknown error'}`,
        inspection,
      };
    }

    return {
      action: 'worktree_prune',
      worktreePath: inspection.targetPath,
      pruned: true,
      clean: true,
      reason: 'Pruned verified clean orphan Codex worktree',
      inspection,
    };
  }

  close(): void { this.listDb.close(); }

  getWatchPaths(): string[] {
    const paths = [
      path.join(this.dataDir, 'archived_sessions'),
      path.join(this.dataDir, 'thread-writer-locks'),
    ];
    const dbPath = findLatestStateDb(this.dataDir);
    if (dbPath) {
      paths.unshift(dbPath, `${dbPath}-wal`);
    }
    return paths;
  }
}
