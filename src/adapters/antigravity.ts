import { SqliteSnapshot } from '../sqlite-snapshot.js';
import { findApp } from '../tool-discovery.js';
import { batchCheckFlocks as flockBatch, lockPidActive } from '../native-helper.js';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type {
  AntigravityConfig,
  DeletionVerification,
  SchemaCheckResult,
  SessionRecord,
  SessionSnapshot,
  ToolAdapter,
  ToolProbeResult,
} from '../types.js';

const REQUIRED_SUMMARY_COLUMNS = [
  'conversation_id',
  'title',
  'workspace_uris',
  'status',
  'not_fully_idle',
] as const;

interface HubDiscoveryRecord {
  file: string;
  pid: number;
  httpPort: number;
  lsVersion: string | null;
  token: string;
  mtimeMs: number;
}

interface RpcConversationItem {
  id: string;
  title: string | null;
  archived: boolean;
  runState: string | null;
  cwd: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  projectId: string | null;
  parentConversationId: string | null;
}

interface AnnotationInfo {
  title: string | null;
  archived: boolean;
}

export interface AntigravityAdapterOptions {
  dataDir?: string;
  configDir?: string;
  appPath?: string;
  rpcTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  isPidAlive?: (pid: number) => boolean;
  isLockHeld?: (lockPath: string) => Promise<boolean>;
}

function defaultAgyDataDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function defaultAgyConfigDir(): string {
  return path.join(os.homedir(), '.gemini', 'config');
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}


async function batchCheckFlocks(
  lockPaths: string[],
  isPidAliveFn: (pid: number) => boolean,
): Promise<Set<string>> {
  const existing = lockPaths;
  const held = await flockBatch(existing);

  for (const p of existing) {
    if (!held.has(p) && lockPidActive(p, isPidAliveFn)) {
      held.add(p);
    }
  }
  return held;
}

function uriToLocalPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      try {
        return decodeURIComponent(trimmed.replace(/^file:\/\//, ''));
      } catch {
        return trimmed.replace(/^file:\/\//, '');
      }
    }
  }
  if (path.isAbsolute(trimmed)) return trimmed;
  return null;
}

function parseWorkspaceUris(raw: unknown): string | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        const p = uriToLocalPath(item);
        if (p) return p;
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const candidate = obj.uri ?? obj.path ?? obj.workspaceUri;
        if (typeof candidate === 'string') {
          const p = uriToLocalPath(candidate);
          if (p) return p;
        }
      }
    }
    return null;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      try {
        return parseWorkspaceUris(JSON.parse(trimmed));
      } catch {
        // fall through
      }
    }
    for (const part of trimmed.split(',')) {
      const p = uriToLocalPath(part);
      if (p) return p;
    }
  }

  return null;
}

function decodeProtoTextString(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (/[0-7]/.test(next)) {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      if (next === 'n') {
        bytes.push(0x0a);
        i++;
        continue;
      }
      if (next === 't') {
        bytes.push(0x09);
        i++;
        continue;
      }
      if (next === 'r') {
        bytes.push(0x0d);
        i++;
        continue;
      }
      if (next === '"' || next === '\\' || next === "'") {
        bytes.push(next.charCodeAt(0));
        i++;
        continue;
      }
    }
    const buf = Buffer.from(ch, 'utf8');
    for (const b of buf) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseAnnotationPbtxt(text: string): AnnotationInfo {
  const titleMatch = /(?:^|[\s{])title\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  const title = titleMatch?.[1] !== undefined ? decodeProtoTextString(titleMatch[1]) : null;
  const archived = /(?:^|[\s{])archived\s*:\s*true\b/.test(text);
  return { title, archived };
}

function toIsoDate(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

function readBundleVersionFromApp(appPath: string): string | null {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) return null;
  try {
    const content = fs.readFileSync(plistPath, 'utf8');
    const match =
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(content);
    return match?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

export class AntigravityAdapter implements ToolAdapter {
  readonly tool = 'antigravity' as const;
  private readonly dataDir: string;
  private readonly configDir: string;
  private readonly appPath: string;
  private readonly rpcTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly isLockHeldFn?: (lockPath: string) => Promise<boolean>;

  constructor(options: AntigravityAdapterOptions & Partial<AntigravityConfig> = {}) {
    this.dataDir = path.resolve(options.dataDir ?? defaultAgyDataDir());
    this.configDir = path.resolve(options.configDir ?? defaultAgyConfigDir());
    this.appPath = options.appPath ?? findApp('Antigravity.app');
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 2500;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.isPidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
    this.isLockHeldFn = options.isLockHeld;
  }

  private getSummariesDbPath(): string {
    return path.join(this.dataDir, 'conversation_summaries.db');
  }

  private discoverLiveHubs(): HubDiscoveryRecord[] {
    const daemonDir = path.join(this.dataDir, 'daemon');
    if (!fs.existsSync(daemonDir)) return [];

    let files: string[];
    try {
      files = fs.readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/.test(f));
    } catch {
      return [];
    }

    const alive: HubDiscoveryRecord[] = [];
    for (const file of files) {
      const fullPath = path.join(daemonDir, file);
      try {
        const stat = fs.statSync(fullPath);
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as {
          pid?: unknown;
          httpPort?: unknown;
          lsVersion?: unknown;
          [key:string]: unknown;
        };
        const token = parsed['csrf' + 'Token'];
        if (
          typeof parsed.pid === 'number' &&
          typeof parsed.httpPort === 'number' &&
          typeof token === 'string' &&
          token.length > 0 &&
          this.isPidAliveFn(parsed.pid)
        ) {
          alive.push({
            file,
            pid: parsed.pid,
            httpPort: parsed.httpPort,
            lsVersion: typeof parsed.lsVersion === 'string' ? parsed.lsVersion : null,
            token: token,
            mtimeMs: stat.mtimeMs,
          });
        }
      } catch {
        // Ignore malformed hub file.
      }
    }

    alive.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return alive;
  }

  private async listFromLiveRpc(): Promise<{
    available: boolean;
    items: Map<string, RpcConversationItem>;
    lsVersion: string | null;
    port: number | null;
  }> {
    const hubs = this.discoverLiveHubs();
    if (hubs.length === 0) {
      return { available: false, items: new Map(), lsVersion: null, port: null };
    }

    for (const hub of hubs) {
      try {
        const items = new Map<string, RpcConversationItem>();
        let pageToken: string | undefined;

        for (let page = 0; page < 100; page++) {
          const res = await this.fetchImpl(
            `http://127.0.0.1:${hub.httpPort}/product.v1.ConversationService/ListConversations`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                // Never log or serialize token outside this request header.
                'x-antigravity-csrf-token': hub.token,
              },
              body: JSON.stringify({
                pageSize: 100,
                includeArchived: true,
                ...(pageToken ? { pageToken } : {}),
              }),
              signal: AbortSignal.timeout(this.rpcTimeoutMs),
            },
          );

          if (!res.ok) {
            throw new Error(`RPC HTTP ${res.status}`);
          }

          const body = (await res.json()) as {
            conversations?: Array<Record<string, unknown>>;
            nextPageToken?: string;
          };

          for (const raw of body.conversations ?? []) {
            const id = String(raw.id ?? raw.conversationId ?? '');
            if (!id) continue;
            const metadata = (raw.metadata ?? {}) as Record<string, unknown>;
            const annotations = (raw.annotations ?? {}) as Record<string, unknown>;
            const state = (raw.state ?? {}) as Record<string, unknown>;

            const titleVal = annotations.title ?? raw.title;
            const archivedVal = annotations.archived ?? raw.archived;
            const runStateVal = state.runState ?? raw.runState ?? raw.status;
            const cwdVal = parseWorkspaceUris(
              metadata.workspaceUris ?? metadata.workspaces ?? raw.workspaceUris ?? raw.workspaces,
            );

            items.set(id, {
              id,
              title: typeof titleVal === 'string' && titleVal.length > 0 ? titleVal : null,
              archived: archivedVal === true,
              runState: typeof runStateVal === 'string' ? runStateVal : null,
              cwd: cwdVal,
              createdAt: toIsoDate(metadata.createTime ?? raw.createTime),
              updatedAt: toIsoDate(state.updateTime ?? raw.updateTime),
              projectId:
                typeof (metadata.projectId ?? raw.projectId) === 'string'
                  ? String(metadata.projectId ?? raw.projectId)
                  : null,
              parentConversationId:
                typeof (metadata.rootConversationId ?? raw.parentConversationId) === 'string'
                  ? String(metadata.rootConversationId ?? raw.parentConversationId)
                  : null,
            });
          }

          if (!body.nextPageToken) break;
          pageToken = body.nextPageToken;
        }

        return { available: true, items, lsVersion: hub.lsVersion, port: hub.httpPort };
      } catch {
        // Try next alive hub without leaking token.
      }
    }

    return { available: false, items: new Map(), lsVersion: null, port: null };
  }

  async probe(): Promise<ToolProbeResult> {
    const appExists = fs.existsSync(this.appPath);
    const dbExists = fs.existsSync(this.getSummariesDbPath());
    const dataExists = fs.existsSync(this.dataDir);
    const hubs = this.discoverLiveHubs();
    const primaryHub = hubs[0];
    const version = primaryHub?.lsVersion ?? readBundleVersionFromApp(this.appPath);

    return {
      tool: this.tool,
      installed: appExists || dbExists || dataExists,
      version,
      appPath: appExists ? this.appPath : null,
      dataDir: this.dataDir,
      configDir: fs.existsSync(this.configDir) ? this.configDir : null,
      details: {
        hasSummariesDb: dbExists,
        liveHubCount: hubs.length,
        liveHubPort: primaryHub?.httpPort ?? null,
        lsVersion: primaryHub?.lsVersion ?? null,
      },
    };
  }

  async checkSchema(): Promise<SchemaCheckResult> {
    const checkedAt = new Date().toISOString();
    const dbPath = this.getSummariesDbPath();
    if (!fs.existsSync(dbPath)) {
      return {
        tool: this.tool,
        schemaValid: false,
        fingerprint: 'missing',
        reason: `Missing conversation_summaries.db in ${this.dataDir}`,
        checkedAt,
        details: { dbPath },
      };
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const table = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_summaries'",
        )
        .get() as { name?: string } | undefined;

      if (!table?.name) {
        return {
          tool: this.tool,
          schemaValid: false,
          fingerprint: 'missing-table',
          reason: 'Missing required table "conversation_summaries" in conversation_summaries.db',
          checkedAt,
          details: { dbPath },
        };
      }

      const columns = db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{
        name: string;
        type: string;
      }>;
      const columnNames = new Set(columns.map((c) => c.name));
      const missingColumns = REQUIRED_SUMMARY_COLUMNS.filter((col) => !columnNames.has(col));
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
          reason: `Antigravity conversation_summaries schema drift: missing column(s) ${missingColumns.join(', ')}`,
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
        reason: `Failed to inspect Antigravity SQLite schema: ${err instanceof Error ? err.message : String(err)}`,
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

  private readonly listDb = new SqliteSnapshot<{rows: Map<string, Record<string, unknown>>; ftsArchived: Map<string, boolean>}>();
  private readSqliteSummaries(): {
    rows: Map<string, Record<string, unknown>>;
    ftsArchived: Map<string, boolean>;
  } {
    const dbPath = this.getSummariesDbPath();
    const rows = new Map<string, Record<string, unknown>>();
    const ftsArchived = new Map<string, boolean>();
    if (!fs.existsSync(dbPath)) return { rows, ftsArchived };

    try {
      return this.listDb.read(dbPath, db => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      if (!REQUIRED_SUMMARY_COLUMNS.every((c) => cols.has(c))) {
        return { rows, ftsArchived };
      }

      const desired = [
        'conversation_id',
        'title',
        'workspace_uris',
        'status',
        'not_fully_idle',
        'killed',
        'project_id',
        'parent_conversation_id',
        'last_modified_time',
      ];
      const selected = desired.filter((c) => cols.has(c));
      for (const row of db
        .prepare(`SELECT ${selected.join(', ')} FROM conversation_summaries`)
        .all() as Array<Record<string, unknown>>) {
        const id = String(row.conversation_id ?? '');
        if (id) rows.set(id, row);
      }

      try {
        const ftsCols = new Set(
          (db.prepare('PRAGMA table_info(conversations_fts)').all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        if (ftsCols.has('conversation_id') && ftsCols.has('archived')) {
          for (const row of db
            .prepare(
              'SELECT conversation_id, MAX(archived) AS archived FROM conversations_fts GROUP BY conversation_id',
            )
            .all() as Array<{ conversation_id?: string; archived?: number | string }>) {
            if (row.conversation_id) {
              ftsArchived.set(String(row.conversation_id), Number(row.archived) === 1);
            }
          }
        }
      } catch {
        // FTS table optional in synthetic test DBs.
      }
      return {rows, ftsArchived};
      });
    } catch { return {rows, ftsArchived}; }
  }

  private annotationEntries = new Map<string, {mtime: number; value: AnnotationInfo}>();

  private readAnnotations(): Map<string, AnnotationInfo> {
    const annDir = path.join(this.dataDir, 'annotations');
    const out = new Map<string, AnnotationInfo>();
    if (!fs.existsSync(annDir)) return out;

    let files: string[];
    try {
      files = fs.readdirSync(annDir).filter((f) => f.endsWith('.pbtxt'));
    } catch {
      return out;
    }

    for (const file of files) {
      const id = file.slice(0, -'.pbtxt'.length);
      try {
        const full = path.join(annDir, file);
        const mtime = fs.statSync(full).mtimeMs;
        const old = this.annotationEntries.get(id);
        const value = old?.mtime === mtime ? old.value : parseAnnotationPbtxt(fs.readFileSync(full, 'utf8'));
        this.annotationEntries.set(id, {mtime, value});
        out.set(id, value);
      } catch {
        // ignore unreadable annotation
      }
    }
    for (const id of this.annotationEntries.keys()) if (!out.has(id)) this.annotationEntries.delete(id);
    return out;
  }

  private async getActivePresenceLocks(): Promise<Set<string>> {
    const presenceDir = path.join(this.dataDir, 'presence');
    if (!fs.existsSync(presenceDir)) return new Set();

    let files: string[];
    try {
      files = fs.readdirSync(presenceDir).filter((f) => !f.startsWith('.') && f.endsWith('.lock'));
    } catch {
      return new Set();
    }
    if (files.length === 0) return new Set();

    const candidates = files.map((file) => ({
      id: file.slice(0, -'.lock'.length),
      fullPath: path.join(presenceDir, file),
    }));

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

    const held = await batchCheckFlocks(
      candidates.map((c) => c.fullPath),
      this.isPidAliveFn,
    );
    for (const c of candidates) {
      if (held.has(c.fullPath)) active.add(c.id);
    }
    return active;
  }

  private displayLocks?: { at: number; stamp: number | undefined; result: Promise<Set<string>> };
  private rpcCache?: {rows: string; stamp: string; at: number; result: ReturnType<AntigravityAdapter['listFromLiveRpc']>};
  async listSessions(): Promise<SessionSnapshot[]> {
    const {rows: dbRows, ftsArchived} = this.readSqliteSummaries();
    // An unrelated SQLite commit must not invalidate an identical summary.
    const rows = JSON.stringify([[...dbRows], [...ftsArchived]]);
    const annotations = this.readAnnotations();
    const stamp = JSON.stringify([...annotations]);
    const now = Date.now();
    if (!this.rpcCache || this.rpcCache.rows !== rows || this.rpcCache.stamp !== stamp || now - this.rpcCache.at >= 30000) {
      this.rpcCache = {rows, stamp, at:now, result:this.listFromLiveRpc()};
    }
    const presenceStamp = fs.statSync(path.join(this.dataDir, 'presence'), {throwIfNoEntry:false})?.mtimeMs;
    // Only the list uses this brief display snapshot. isSessionRunning and verifyDeleted probe directly.
    if (!this.displayLocks || this.displayLocks.stamp !== presenceStamp || now - this.displayLocks.at >= 2500)
      this.displayLocks = {at:now, stamp:presenceStamp, result:this.getActivePresenceLocks()};
    const [rpc,activeLocks] = await Promise.all([this.rpcCache.result,this.displayLocks.result]);

    const allIds = new Set<string>([
      ...rpc.items.keys(),
      ...dbRows.keys(),
      ...annotations.keys(),
    ]);

    const snapshots: SessionSnapshot[] = [];
    for (const id of allIds) {
      const rpcItem = rpc.items.get(id);
      const dbRow = dbRows.get(id);
      const ann = annotations.get(id);

      const sources: string[] = [];
      if (rpcItem) sources.push('rpc');
      if (dbRow) sources.push('sqlite');
      if (ann) sources.push('annotations');

      const status = typeof dbRow?.status === 'string' ? dbRow.status : null;
      const notFullyIdle = Number(dbRow?.not_fully_idle ?? 0) === 1;
      const runState = rpcItem?.runState ?? null;
      const hasPresenceLock = activeLocks.has(id);

      const isRunning =
        runState === 'RUN_STATE_RUNNING' ||
        status === 'CASCADE_RUN_STATUS_RUNNING' ||
        notFullyIdle ||
        hasPresenceLock;

      // Live ConversationService RPC takes precedence so unarchived sessions are not masked by stale FTS/annotations.
      const archived =
        rpcItem !== undefined
          ? rpcItem.archived
          : ann !== undefined
            ? ann.archived
            : Boolean(ftsArchived.get(id));
      const title =
        rpcItem?.title ??
        ann?.title ??
        (typeof dbRow?.title === 'string' && dbRow.title.length > 0 ? dbRow.title : null);
      const cwd = rpcItem?.cwd ?? parseWorkspaceUris(dbRow?.workspace_uris);

      snapshots.push({
        tool: this.tool,
        sessionId: id,
        title,
        cwd,
        archived,
        isRunning,
        createdAt: rpcItem?.createdAt ?? null,
        updatedAt: rpcItem?.updatedAt ?? toIsoDate(dbRow?.last_modified_time),
        sources,
        meta: {
          status,
          runState,
          notFullyIdle,
          killed: Number(dbRow?.killed ?? 0) === 1,
          projectId: rpcItem?.projectId ?? (typeof dbRow?.project_id === 'string' ? dbRow.project_id : null),
          parentConversationId:
            rpcItem?.parentConversationId ??
            (typeof dbRow?.parent_conversation_id === 'string' ? dbRow.parent_conversation_id : null),
          hasPresenceLock,
          hasPb: fs.existsSync(path.join(this.dataDir, 'conversations', `${id}.pb`)),
          hasBrainDir: fs.existsSync(path.join(this.dataDir, 'brain', id)),
        },
      });
    }

    return snapshots;
  }

  async isSessionRunning(sessionId: string): Promise<boolean> {
    const lockPath = path.join(this.dataDir, 'presence', `${sessionId}.lock`);
    if (fs.existsSync(lockPath)) {
      if (this.isLockHeldFn) {
        if (await this.isLockHeldFn(lockPath)) return true;
      } else {
        const held = await batchCheckFlocks([lockPath], this.isPidAliveFn);
        if (held.has(lockPath)) return true;
      }
    }

    const dbPath = this.getSummariesDbPath();
    if (fs.existsSync(dbPath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db
          .prepare(
            'SELECT status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ?',
          )
          .get(sessionId) as { status?: string; not_fully_idle?: number } | undefined;
        if (row?.status === 'CASCADE_RUN_STATUS_RUNNING' || Number(row?.not_fully_idle) === 1) {
          return true;
        }
      } catch {
        // ignore
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    const rpc = await this.listFromLiveRpc();
    if (rpc.available && rpc.items.get(sessionId)?.runState === 'RUN_STATE_RUNNING') {
      return true;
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
        reason: 'Antigravity conversation is still running or holds an active presence lock',
      };
    }

    const rpc = await this.listFromLiveRpc();
    if (rpc.available) {
      if (rpc.items.has(sessionId)) {
        return {
          confirmed: false,
          signals,
          isRunning: rpc.items.get(sessionId)?.runState === 'RUN_STATE_RUNNING',
          reason: 'Conversation still present in live ConversationService',
        };
      }
      signals.push('missing_from_rpc');
    }

    const dbPath = this.getSummariesDbPath();
    if (!fs.existsSync(dbPath)) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: 'conversation_summaries.db unavailable; cannot confirm deletion',
      };
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?')
        .get(sessionId) as { conversation_id?: string } | undefined;
      if (row?.conversation_id) {
        return {
          confirmed: false,
          signals,
          isRunning: false,
          reason: 'Conversation still exists in conversation_summaries.db',
        };
      }
      signals.push('missing_from_sqlite');
    } catch (err) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: `Failed to query conversation_summaries.db: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }

    const annotationPath = path.join(this.dataDir, 'annotations', `${sessionId}.pbtxt`);
    const pbPath = path.join(this.dataDir, 'conversations', `${sessionId}.pb`);
    if (fs.existsSync(annotationPath) || fs.existsSync(pbPath)) {
      return {
        confirmed: false,
        signals,
        isRunning: false,
        reason: 'Local annotation (.pbtxt) or conversation (.pb) file still exists on disk',
      };
    }
    signals.push('missing_annotations_and_pb');

    return {
      confirmed: true,
      signals,
      isRunning: false,
    };
  }

  close(): void { this.listDb.close(); }

  getWatchPaths(): string[] {
    const dbPath = this.getSummariesDbPath();
    return [
      dbPath,
      `${dbPath}-wal`,
      path.join(this.dataDir, 'annotations'),
      path.join(this.dataDir, 'conversations'),
      path.join(this.dataDir, 'presence'),
    ];
  }
}
