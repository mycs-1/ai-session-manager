import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  ActionTriggerSource,
  CleanupActionRecord,
  CleanupActionStatus,
  CleanupActionType,
  FileReferenceRecord,
  FileReferenceType,
  FileVersionRecord,
  LifecycleState,
  ManagementState,
  SessionRecord,
  ToolName,
  ToolRecord,
  TrackedFileRecord,
  TrackedFileStatus,
} from './types.js';

function defaultRuleName(type: CleanupActionType, source: ActionTriggerSource | undefined): string | null {
  if (source !== 'rule_auto') return null;
  switch (type) {
    case 'prune_version': return '超历史版本上限';
    case 'archive': return '归档对话自动收纳';
    case 'restore_archive': return '取消归档自动还原';
    case 'trash': return '删对话自动回收';
    case 'dry_run_plan': return '只检查不删除预览';
    default: return null;
  }
}

export interface UpsertToolInput {
  tool: ToolName;
  installed: boolean;
  installPath?: string | null;
  dataDir?: string | null;
  version?: string | null;
  schemaFingerprint?: string | null;
  circuitOpen?: boolean;
  circuitReason?: string | null;
  lastError?: string | null;
  updatedAt?: string;
}

export interface UpsertSessionInput {
  tool: ToolName;
  sessionId: string;
  title?: string | null;
  projectRoot?: string | null;
  tierRoot?: string | null;
  workspacePath?: string | null;
  archivePath?: string | null;
  worktreePath?: string | null;
  managementState: ManagementState;
  lifecycleState: LifecycleState;
  pendingDeleteSince?: string | null;
  isRunning?: boolean;
  createdAt?: string;
  lastSeenAt?: string;
  updatedAt?: string;
}

export interface UpdateSessionPatch {
  title?: string | null;
  projectRoot?: string | null;
  tierRoot?: string | null;
  workspacePath?: string | null;
  archivePath?: string | null;
  worktreePath?: string | null;
  managementState?: ManagementState;
  lifecycleState?: LifecycleState;
  pendingDeleteSince?: string | null;
  isRunning?: boolean;
  lastSeenAt?: string;
  updatedAt?: string;
}

export interface UpsertTrackedFileInput {
  tool: ToolName;
  sessionId: string;
  relPath: string;
  absPath: string;
  contentHash?: string | null;
  sizeBytes?: number;
  protected?: boolean;
  protectReason?: string | null;
  status?: TrackedFileStatus;
  now?: string;
}

export interface AddFileVersionInput {
  fileId: number;
  versionNo: number;
  snapshotPath: string;
  contentHash: string;
  sizeBytes: number;
  createdAt?: string;
}

export interface RecordCleanupActionInput {
  triggerSource?: ActionTriggerSource;
  actionType: CleanupActionType;
  tool: ToolName;
  sessionId: string;
  sourcePath?: string | null;
  targetPath?: string | null;
  status: CleanupActionStatus;
  detail?: Record<string, unknown> | null;
  createdAt?: string;
}

export interface SessionListFilter {
  sortBy?: 'size' | 'recent';
  tool?: ToolName;
  state?: LifecycleState;
  managementState?: ManagementState;
  limit?: number;
}

export interface TrackedFileFilter {
  tool?: ToolName;
  sessionId?: string;
  status?: TrackedFileStatus;
}

export interface ActionListFilter {
  tool?: ToolName;
  sessionId?: string;
  actionType?: CleanupActionType;
  status?: CleanupActionStatus;
  limit?: number;
}

export interface ToolSessionCounts {
  managedCount: number;
  legacyCount: number;
  activeCount: number;
  archivedCount: number;
}

type DbRow = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : String(v ?? '');
}

function asNullableString(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function asNumber(v: unknown): number {
  return typeof v === 'number' ? v : Number(v ?? 0);
}

function asBool(v: unknown): boolean {
  return Number(v ?? 0) !== 0;
}

const sessionSelect = `SELECT sessions.*, EXISTS (
  SELECT 1 FROM cleanup_actions a
  WHERE a.tool = sessions.tool AND a.session_id = sessions.session_id
    AND a.action_type = 'trash' AND a.status = 'completed' AND a.reverted_at IS NULL
) AS has_restorable_trash FROM sessions`;

export class RegistryDB {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, { timeout: 5000 });
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
    this.transaction(() => {
      const names = new Set(this.db.prepare('PRAGMA table_info(sessions)').all().map(r => r.name));
      for (const col of ['tool_data_bytes','workspace_bytes','disk_size_bytes','size_updated_at']) {
        if (!names.has(col)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${col} ${col === 'size_updated_at' ? 'TEXT' : 'INTEGER NOT NULL DEFAULT 0'}`);
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_disk_size ON sessions(disk_size_bytes)');
    });
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tools (
        tool TEXT PRIMARY KEY,
        installed INTEGER NOT NULL DEFAULT 0,
        install_path TEXT,
        data_dir TEXT,
        version TEXT,
        schema_fingerprint TEXT,
        circuit_open INTEGER NOT NULL DEFAULT 0,
        circuit_reason TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        title TEXT,
        project_root TEXT,
        tier_root TEXT,
        workspace_path TEXT,
        archive_path TEXT,
        worktree_path TEXT,
        management_state TEXT NOT NULL DEFAULT 'legacy_unmanaged',
        lifecycle_state TEXT NOT NULL DEFAULT 'active',
        pending_delete_since TEXT,
        is_running INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tool, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_state
        ON sessions (tool, management_state, lifecycle_state);

      CREATE TABLE IF NOT EXISTS tracked_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        abs_path TEXT NOT NULL,
        content_hash TEXT,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        protected INTEGER NOT NULL DEFAULT 0,
        protect_reason TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (tool, session_id, rel_path),
        FOREIGN KEY (tool, session_id) REFERENCES sessions (tool, session_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_tracked_files_abs ON tracked_files (abs_path);
      CREATE INDEX IF NOT EXISTS idx_tracked_files_session ON tracked_files (tool, session_id, status);

      CREATE TABLE IF NOT EXISTS file_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL,
        version_no INTEGER NOT NULL,
        snapshot_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        pruned_at TEXT,
        UNIQUE (file_id, version_no),
        FOREIGN KEY (file_id) REFERENCES tracked_files (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_file_versions_file
        ON file_versions (file_id, pruned_at, version_no);

      CREATE TABLE IF NOT EXISTS file_references (
        file_id INTEGER NOT NULL,
        ref_tool TEXT NOT NULL,
        ref_session_id TEXT NOT NULL,
        ref_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (file_id, ref_tool, ref_session_id),
        FOREIGN KEY (file_id) REFERENCES tracked_files (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_file_refs_session
        ON file_references (ref_tool, ref_session_id);

      CREATE TABLE IF NOT EXISTS cleanup_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action_type TEXT NOT NULL,
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        source_path TEXT,
        target_path TEXT,
        status TEXT NOT NULL,
        detail_json TEXT,
        created_at TEXT NOT NULL,
        reverted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_cleanup_actions_lookup
        ON cleanup_actions (tool, session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    const savepoint = this.txDepth > 0 ? `sp_${this.txDepth}` : null;
    this.db.exec(savepoint ? `SAVEPOINT ${savepoint};` : 'BEGIN IMMEDIATE;');
    this.txDepth += 1;
    try {
      const result = fn();
      this.txDepth -= 1;
      this.db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint};` : 'COMMIT;');
      return result;
    } catch (err) {
      this.txDepth -= 1;
      this.db.exec(
        savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};` : 'ROLLBACK;',
      );
      throw err;
    }
  }

  // --- kv_meta ---

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(key) as DbRow | undefined;
    return row ? asString(row.value) : null;
  }

  setMeta(key: string, value: string, ts = nowIso()): void {
    this.db
      .prepare(
        `INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, ts);
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM kv_meta WHERE key = ?').run(key);
  }

  // --- tools ---

  private mapTool(row: DbRow): ToolRecord {
    return {
      tool: asString(row.tool) as ToolName,
      installed: asBool(row.installed),
      installPath: asNullableString(row.install_path),
      dataDir: asNullableString(row.data_dir),
      version: asNullableString(row.version),
      schemaFingerprint: asNullableString(row.schema_fingerprint),
      circuitOpen: asBool(row.circuit_open),
      circuitReason: asNullableString(row.circuit_reason),
      lastError: asNullableString(row.last_error),
      updatedAt: asString(row.updated_at),
    };
  }

  upsertTool(input: UpsertToolInput): ToolRecord {
    const existing = this.getTool(input.tool);
    const ts = input.updatedAt ?? nowIso();
    const circuitOpen = input.circuitOpen ?? existing?.circuitOpen ?? false;
    const circuitReason =
      input.circuitReason !== undefined ? input.circuitReason : (existing?.circuitReason ?? null);
    const lastError = input.lastError !== undefined ? input.lastError : (existing?.lastError ?? null);
    if (existing && existing.installed === input.installed && existing.installPath === (input.installPath ?? null)
      && existing.dataDir === (input.dataDir ?? null) && existing.version === (input.version ?? null)
      && existing.schemaFingerprint === (input.schemaFingerprint ?? null) && existing.circuitOpen === circuitOpen
      && existing.circuitReason === circuitReason && existing.lastError === lastError) return existing;

    this.db
      .prepare(
        `INSERT INTO tools (
          tool, installed, install_path, data_dir, version, schema_fingerprint,
          circuit_open, circuit_reason, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool) DO UPDATE SET
          installed = excluded.installed,
          install_path = excluded.install_path,
          data_dir = excluded.data_dir,
          version = excluded.version,
          schema_fingerprint = excluded.schema_fingerprint,
          circuit_open = excluded.circuit_open,
          circuit_reason = excluded.circuit_reason,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.tool,
        input.installed ? 1 : 0,
        input.installPath ?? null,
        input.dataDir ?? null,
        input.version ?? null,
        input.schemaFingerprint ?? null,
        circuitOpen ? 1 : 0,
        circuitReason,
        lastError,
        ts,
      );

    return this.getTool(input.tool)!;
  }

  getTool(tool: ToolName): ToolRecord | null {
    const row = this.db.prepare('SELECT * FROM tools WHERE tool = ?').get(tool) as DbRow | undefined;
    return row ? this.mapTool(row) : null;
  }

  listTools(): ToolRecord[] {
    const rows = this.db.prepare('SELECT * FROM tools ORDER BY tool ASC').all() as DbRow[];
    return rows.map((r) => this.mapTool(r));
  }

  setToolCircuit(
    tool: ToolName,
    open: boolean,
    reason: string | null,
    lastError?: string | null,
  ): ToolRecord {
    const existing = this.getTool(tool);
    return this.upsertTool({
      tool,
      installed: existing?.installed ?? true,
      installPath: existing?.installPath ?? null,
      dataDir: existing?.dataDir ?? null,
      version: existing?.version ?? null,
      schemaFingerprint: existing?.schemaFingerprint ?? null,
      circuitOpen: open,
      circuitReason: open ? reason : null,
      lastError: open ? (lastError ?? reason) : null,
    });
  }

  // --- sessions ---

  private mapSession(row: DbRow): SessionRecord {
    return {
      tool: asString(row.tool) as ToolName,
      sessionId: asString(row.session_id),
      title: asNullableString(row.title),
      hasRestorableTrash: asBool(row.has_restorable_trash),
      toolDataBytes: asNumber(row.tool_data_bytes),
      workspaceBytes: asNumber(row.workspace_bytes),
      diskSizeBytes: asNumber(row.disk_size_bytes),
      sizeUpdatedAt: asNullableString(row.size_updated_at),
      projectRoot: asNullableString(row.project_root),
      tierRoot: asNullableString(row.tier_root),
      workspacePath: asNullableString(row.workspace_path),
      archivePath: asNullableString(row.archive_path),
      worktreePath: asNullableString(row.worktree_path),
      managementState: asString(row.management_state) as ManagementState,
      lifecycleState: asString(row.lifecycle_state) as LifecycleState,
      pendingDeleteSince: asNullableString(row.pending_delete_since),
      isRunning: asBool(row.is_running),
      createdAt: asString(row.created_at),
      lastSeenAt: asString(row.last_seen_at),
      updatedAt: asString(row.updated_at),
    };
  }

  upsertSession(input: UpsertSessionInput): SessionRecord {
    const ts = input.updatedAt ?? nowIso();
    const createdAt = input.createdAt ?? ts;
    const lastSeenAt = input.lastSeenAt ?? ts;

    this.db
      .prepare(
        `INSERT INTO sessions (
          tool, session_id, title, project_root, tier_root, workspace_path, archive_path,
          worktree_path, management_state, lifecycle_state, pending_delete_since,
          is_running, created_at, last_seen_at, updated_at, size_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool, session_id) DO UPDATE SET
          title = excluded.title,
          project_root = excluded.project_root,
          tier_root = excluded.tier_root,
          workspace_path = excluded.workspace_path,
          archive_path = excluded.archive_path,
          worktree_path = excluded.worktree_path,
          management_state = excluded.management_state,
          lifecycle_state = excluded.lifecycle_state,
          pending_delete_since = excluded.pending_delete_since,
          is_running = excluded.is_running,
          last_seen_at = excluded.last_seen_at,
          tool_data_bytes = CASE WHEN excluded.lifecycle_state = 'trashed' THEN 0 ELSE sessions.tool_data_bytes END,
          workspace_bytes = CASE WHEN excluded.lifecycle_state = 'trashed' THEN 0 ELSE sessions.workspace_bytes END,
          disk_size_bytes = CASE WHEN excluded.lifecycle_state = 'trashed' THEN 0 ELSE sessions.disk_size_bytes END,
          size_updated_at = CASE WHEN excluded.lifecycle_state = 'trashed' THEN excluded.updated_at ELSE sessions.size_updated_at END,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.tool,
        input.sessionId,
        input.title ?? null,
        input.projectRoot ?? null,
        input.tierRoot ?? null,
        input.workspacePath ?? null,
        input.archivePath ?? null,
        input.worktreePath ?? null,
        input.managementState,
        input.lifecycleState,
        input.pendingDeleteSince ?? null,
        input.isRunning ? 1 : 0,
        createdAt,
        lastSeenAt,
        ts,
        input.lifecycleState === 'trashed' ? ts : null,
      );

    return this.getSession(input.tool, input.sessionId)!;
  }

  getSession(tool: ToolName, sessionId: string): SessionRecord | null {
    const row = this.db
      .prepare(`${sessionSelect} WHERE tool = ? AND session_id = ?`)
      .get(tool, sessionId) as DbRow | undefined;
    return row ? this.mapSession(row) : null;
  }

  getSessionsById(sessionId: string): SessionRecord[] {
    const rows = this.db
      .prepare(`${sessionSelect} WHERE session_id = ? ORDER BY updated_at DESC`)
      .all(sessionId) as DbRow[];
    return rows.map((r) => this.mapSession(r));
  }

  updateSession(tool: ToolName, sessionId: string, patch: UpdateSessionPatch): SessionRecord | null {
    const existing = this.getSession(tool, sessionId);
    if (!existing) return null;

    return this.upsertSession({
      tool,
      sessionId,
      title: patch.title !== undefined ? patch.title : existing.title,
      projectRoot: patch.projectRoot !== undefined ? patch.projectRoot : existing.projectRoot,
      tierRoot: patch.tierRoot !== undefined ? patch.tierRoot : existing.tierRoot,
      workspacePath: patch.workspacePath !== undefined ? patch.workspacePath : existing.workspacePath,
      archivePath: patch.archivePath !== undefined ? patch.archivePath : existing.archivePath,
      worktreePath: patch.worktreePath !== undefined ? patch.worktreePath : existing.worktreePath,
      managementState: patch.managementState ?? existing.managementState,
      lifecycleState: patch.lifecycleState ?? existing.lifecycleState,
      pendingDeleteSince:
        patch.pendingDeleteSince !== undefined
          ? patch.pendingDeleteSince
          : existing.pendingDeleteSince,
      isRunning: patch.isRunning !== undefined ? patch.isRunning : existing.isRunning,
      createdAt: existing.createdAt,
      lastSeenAt: patch.lastSeenAt ?? existing.lastSeenAt,
      updatedAt: patch.updatedAt ?? nowIso(),
    });
  }

  updateSize(tool: ToolName, id: string, data: number, workspace: number, timestamp: string): void {
    this.db.prepare('UPDATE sessions SET tool_data_bytes=?, workspace_bytes=?, disk_size_bytes=?, size_updated_at=? WHERE tool=? AND session_id=?').run(data,workspace,data+workspace,timestamp,tool,id);
  }

  listSessions(filter?: SessionListFilter): SessionRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.tool) {
      clauses.push('tool = ?');
      params.push(filter.tool);
    }
    if (filter?.state) {
      clauses.push('lifecycle_state = ?');
      params.push(filter.state);
    }
    if (filter?.managementState) {
      clauses.push('management_state = ?');
      params.push(filter.managementState);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitClause =
      filter?.limit !== undefined && filter.limit > 0 ? `LIMIT ${Math.floor(filter.limit)}` : '';
    const rows = this.db
      .prepare(`${sessionSelect} ${where} ORDER BY ${filter?.sortBy === "size" ? "disk_size_bytes DESC," : ""} updated_at DESC ${limitClause}`)
      .all(...params) as DbRow[];
    return rows.map((r) => this.mapSession(r));
  }

  getToolSessionCounts(tool: ToolName): ToolSessionCounts {
    const row = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN management_state = 'managed' THEN 1 ELSE 0 END) AS managed_count,
          SUM(CASE WHEN management_state = 'legacy_unmanaged' THEN 1 ELSE 0 END) AS legacy_count,
          SUM(CASE WHEN management_state = 'managed' AND lifecycle_state = 'active' THEN 1 ELSE 0 END) AS active_count,
          SUM(CASE WHEN management_state = 'managed' AND lifecycle_state = 'archived' THEN 1 ELSE 0 END) AS archived_count
        FROM sessions
        WHERE tool = ?`,
      )
      .get(tool) as DbRow | undefined;

    return {
      managedCount: asNumber(row?.managed_count),
      legacyCount: asNumber(row?.legacy_count),
      activeCount: asNumber(row?.active_count),
      archivedCount: asNumber(row?.archived_count),
    };
  }

  // --- tracked_files ---

  private mapTrackedFile(row: DbRow): TrackedFileRecord {
    return {
      id: asNumber(row.id),
      tool: asString(row.tool) as ToolName,
      sessionId: asString(row.session_id),
      relPath: asString(row.rel_path),
      absPath: asString(row.abs_path),
      contentHash: asNullableString(row.content_hash),
      sizeBytes: asNumber(row.size_bytes),
      protected: asBool(row.protected),
      protectReason: asNullableString(row.protect_reason),
      status: asString(row.status) as TrackedFileStatus,
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
    };
  }

  upsertTrackedFile(input: UpsertTrackedFileInput): TrackedFileRecord {
    const existing = this.getTrackedFileByRelPath(input.tool, input.sessionId, input.relPath);
    const ts = input.now ?? nowIso();
    const isProtected = input.protected ?? existing?.protected ?? false;
    const protectReason =
      input.protectReason !== undefined ? input.protectReason : (existing?.protectReason ?? null);
    const status = input.status ?? existing?.status ?? 'active';

    this.db
      .prepare(
        `INSERT INTO tracked_files (
          tool, session_id, rel_path, abs_path, content_hash, size_bytes,
          protected, protect_reason, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool, session_id, rel_path) DO UPDATE SET
          abs_path = excluded.abs_path,
          content_hash = excluded.content_hash,
          size_bytes = excluded.size_bytes,
          protected = excluded.protected,
          protect_reason = excluded.protect_reason,
          status = excluded.status,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.tool,
        input.sessionId,
        input.relPath,
        input.absPath,
        input.contentHash !== undefined ? input.contentHash : (existing?.contentHash ?? null),
        input.sizeBytes ?? existing?.sizeBytes ?? 0,
        isProtected ? 1 : 0,
        protectReason,
        status,
        existing?.createdAt ?? ts,
        ts,
      );

    return this.getTrackedFileByRelPath(input.tool, input.sessionId, input.relPath)!;
  }

  getTrackedFileById(id: number): TrackedFileRecord | null {
    const row = this.db.prepare('SELECT * FROM tracked_files WHERE id = ?').get(id) as
      | DbRow
      | undefined;
    return row ? this.mapTrackedFile(row) : null;
  }

  getTrackedFileByRelPath(
    tool: ToolName,
    sessionId: string,
    relPath: string,
  ): TrackedFileRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tracked_files WHERE tool = ? AND session_id = ? AND rel_path = ?')
      .get(tool, sessionId, relPath) as DbRow | undefined;
    return row ? this.mapTrackedFile(row) : null;
  }

  getTrackedFileByAbsPath(absPath: string): TrackedFileRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tracked_files WHERE abs_path = ? ORDER BY updated_at DESC LIMIT 1')
      .get(absPath) as DbRow | undefined;
    return row ? this.mapTrackedFile(row) : null;
  }

  listTrackedFiles(filter?: TrackedFileFilter): TrackedFileRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.tool) {
      clauses.push('tool = ?');
      params.push(filter.tool);
    }
    if (filter?.sessionId) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM tracked_files ${where} ORDER BY id ASC`)
      .all(...params) as DbRow[];
    return rows.map((r) => this.mapTrackedFile(r));
  }

  setFileProtection(
    fileId: number,
    isProtected: boolean,
    reason?: string | null,
    ts = nowIso(),
  ): TrackedFileRecord | null {
    this.db
      .prepare(
        'UPDATE tracked_files SET protected = ?, protect_reason = ?, updated_at = ? WHERE id = ?',
      )
      .run(isProtected ? 1 : 0, isProtected ? (reason ?? 'manual') : null, ts, fileId);
    return this.getTrackedFileById(fileId);
  }

  updateTrackedFileStatus(
    fileId: number,
    status: TrackedFileStatus,
    absPath?: string,
    ts = nowIso(),
  ): TrackedFileRecord | null {
    if (absPath) {
      this.db
        .prepare('UPDATE tracked_files SET status = ?, abs_path = ?, updated_at = ? WHERE id = ?')
        .run(status, absPath, ts, fileId);
    } else {
      this.db
        .prepare('UPDATE tracked_files SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, ts, fileId);
    }
    return this.getTrackedFileById(fileId);
  }

  relocateSessionFiles(
    tool: ToolName,
    sessionId: string,
    newBaseDir: string,
    status: TrackedFileStatus,
    ts = nowIso(),
  ): void {
    this.transaction(() => {
      const files = this.listTrackedFiles({ tool, sessionId });
      const stmt = this.db.prepare(
        'UPDATE tracked_files SET abs_path = ?, status = ?, updated_at = ? WHERE id = ?',
      );
      for (const f of files) {
        const nextAbs = path.join(newBaseDir, ...f.relPath.split('/'));
        stmt.run(nextAbs, f.status === 'removed' ? 'removed' : status, ts, f.id);
      }
    });
  }

  // --- file_versions ---

  private mapFileVersion(row: DbRow): FileVersionRecord {
    return {
      id: asNumber(row.id),
      fileId: asNumber(row.file_id),
      versionNo: asNumber(row.version_no),
      snapshotPath: asString(row.snapshot_path),
      contentHash: asString(row.content_hash),
      sizeBytes: asNumber(row.size_bytes),
      createdAt: asString(row.created_at),
      prunedAt: asNullableString(row.pruned_at),
    };
  }

  getNextVersionNo(fileId: number): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(version_no), 0) AS max_ver FROM file_versions WHERE file_id = ?')
      .get(fileId) as DbRow | undefined;
    return asNumber(row?.max_ver) + 1;
  }

  addFileVersion(input: AddFileVersionInput): FileVersionRecord {
    const ts = input.createdAt ?? nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO file_versions (
          file_id, version_no, snapshot_path, content_hash, size_bytes, created_at, pruned_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.fileId,
        input.versionNo,
        input.snapshotPath,
        input.contentHash,
        input.sizeBytes,
        ts,
      );
    return this.getFileVersionById(Number(res.lastInsertRowid))!;
  }

  getFileVersionById(id: number): FileVersionRecord | null {
    const row = this.db.prepare('SELECT * FROM file_versions WHERE id = ?').get(id) as
      | DbRow
      | undefined;
    return row ? this.mapFileVersion(row) : null;
  }

  getLatestActiveVersion(fileId: number): FileVersionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM file_versions
         WHERE file_id = ? AND pruned_at IS NULL
         ORDER BY version_no DESC LIMIT 1`,
      )
      .get(fileId) as DbRow | undefined;
    return row ? this.mapFileVersion(row) : null;
  }

  listFileVersions(fileId: number, options?: { includePruned?: boolean }): FileVersionRecord[] {
    const sql = options?.includePruned
      ? 'SELECT * FROM file_versions WHERE file_id = ? ORDER BY version_no ASC'
      : 'SELECT * FROM file_versions WHERE file_id = ? AND pruned_at IS NULL ORDER BY version_no ASC';
    const rows = this.db.prepare(sql).all(fileId) as DbRow[];
    return rows.map((r) => this.mapFileVersion(r));
  }

  markVersionPruned(versionId: number, prunedAt = nowIso()): void {
    this.db
      .prepare('UPDATE file_versions SET pruned_at = ? WHERE id = ?')
      .run(prunedAt, versionId);
  }

  // --- file_references ---

  private mapFileReference(row: DbRow): FileReferenceRecord {
    return {
      fileId: asNumber(row.file_id),
      refTool: asString(row.ref_tool) as ToolName,
      refSessionId: asString(row.ref_session_id),
      refType: asString(row.ref_type) as FileReferenceType,
      createdAt: asString(row.created_at),
    };
  }

  addFileReference(
    fileId: number,
    refTool: ToolName,
    refSessionId: string,
    refType: FileReferenceType,
    createdAt = nowIso(),
  ): FileReferenceRecord {
    this.db
      .prepare(
        `INSERT INTO file_references (file_id, ref_tool, ref_session_id, ref_type, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(file_id, ref_tool, ref_session_id) DO UPDATE SET
           ref_type = excluded.ref_type`,
      )
      .run(fileId, refTool, refSessionId, refType, createdAt);
    const row = this.db
      .prepare(
        'SELECT * FROM file_references WHERE file_id = ? AND ref_tool = ? AND ref_session_id = ?',
      )
      .get(fileId, refTool, refSessionId) as DbRow;
    return this.mapFileReference(row);
  }

  removeFileReference(fileId: number, refTool: ToolName, refSessionId: string): void {
    this.db
      .prepare(
        'DELETE FROM file_references WHERE file_id = ? AND ref_tool = ? AND ref_session_id = ?',
      )
      .run(fileId, refTool, refSessionId);
  }

  listFileReferences(fileId: number): FileReferenceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM file_references WHERE file_id = ? ORDER BY created_at ASC')
      .all(fileId) as DbRow[];
    return rows.map((r) => this.mapFileReference(r));
  }

  /**
   * Returns active cross-session references for a tracked file.
   * Fail-safe: if a referencing session is absent from `sessions` or not `trashed`, treat it as active.
   */
  listActiveCrossSessionReferences(
    fileId: number,
    ownerTool: ToolName,
    ownerSessionId: string,
  ): FileReferenceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT r.*
         FROM file_references r
         LEFT JOIN sessions s
           ON s.tool = r.ref_tool AND s.session_id = r.ref_session_id
         WHERE r.file_id = ?
           AND NOT (r.ref_tool = ? AND r.ref_session_id = ?)
           AND (s.lifecycle_state IS NULL OR s.lifecycle_state != 'trashed')
         ORDER BY r.created_at ASC`,
      )
      .all(fileId, ownerTool, ownerSessionId) as DbRow[];
    return rows.map((r) => this.mapFileReference(r));
  }

  // --- cleanup_actions ---

  private mapCleanupAction(row: DbRow): CleanupActionRecord {
    const detail = JSON.parse(asNullableString(row.detail_json) ?? 'null');
    const source = detail?.triggerSource;
    const manual = detail?.scope === 'legacy_orphan' || ['restore_archive', 'restore_version', 'restore_trash'].includes(asString(row.action_type));
    const triggerSource = source === 'rule_auto' || source === 'ai_agent' || source === 'user_manual' ? source : manual ? 'user_manual' : 'rule_auto';
    const actionType = asString(row.action_type) as CleanupActionType;
    return {
      triggerSource,
      ruleName: typeof detail?.ruleName === 'string' && detail.ruleName.trim() ? detail.ruleName : defaultRuleName(actionType, triggerSource),
      id: asNumber(row.id),
      sessionTitle: asNullableString(row.session_title),
      actionType,
      tool: asString(row.tool) as ToolName,
      sessionId: asString(row.session_id),
      sourcePath: asNullableString(row.source_path),
      targetPath: asNullableString(row.target_path),
      status: asString(row.status) as CleanupActionStatus,
      detailJson: asNullableString(row.detail_json),
      createdAt: asString(row.created_at),
      revertedAt: asNullableString(row.reverted_at),
    };
  }

  recordCleanupAction(input: RecordCleanupActionInput): CleanupActionRecord {
    const ts = input.createdAt ?? nowIso();
    const title = input.detail?.sessionTitle ?? this.getSession(input.tool, input.sessionId)?.title;
    const detailJson = JSON.stringify({ ruleName: defaultRuleName(input.actionType, input.triggerSource), ...input.detail, ...(title ? { sessionTitle: title } : {}), triggerSource: input.triggerSource });
    const res = this.db
      .prepare(
        `INSERT INTO cleanup_actions (
          action_type, tool, session_id, source_path, target_path, status, detail_json, created_at, reverted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.actionType,
        input.tool,
        input.sessionId,
        input.sourcePath ?? null,
        input.targetPath ?? null,
        input.status,
        detailJson,
        ts,
      );
    return this.getCleanupActionById(Number(res.lastInsertRowid))!;
  }

  getCleanupActionById(id: number): CleanupActionRecord | null {
    const row = this.db.prepare("SELECT *, json_extract(detail_json, '$.sessionTitle') AS session_title FROM cleanup_actions WHERE id = ?").get(id) as
      | DbRow
      | undefined;
    return row ? this.mapCleanupAction(row) : null;
  }

  resetTrashedSizes(timestamp: string, tool?: ToolName): void {
    this.db.prepare(`UPDATE sessions SET disk_size_bytes=0, workspace_bytes=0, tool_data_bytes=0, size_updated_at=?
      WHERE lifecycle_state='trashed' AND disk_size_bytes>0${tool ? ' AND tool=?' : ''}`).run(timestamp, ...(tool ? [tool] : []));
  }

  clearCleanupActions(tool?: ToolName): number {
    const result = tool === undefined
      ? this.db.prepare('DELETE FROM cleanup_actions').run()
      : this.db.prepare('DELETE FROM cleanup_actions WHERE tool = ?').run(tool);
    return Number(result.changes);
  }

  listCleanupActions(filter?: ActionListFilter): CleanupActionRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.tool) {
      clauses.push('a.tool = ?');
      params.push(filter.tool);
    }
    if (filter?.sessionId) {
      clauses.push('a.session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.actionType) {
      clauses.push('a.action_type = ?');
      params.push(filter.actionType);
    }
    if (filter?.status) {
      clauses.push('a.status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitClause =
      filter?.limit !== undefined && filter.limit > 0 ? `LIMIT ${Math.floor(filter.limit)}` : '';
    const rows = this.db
      .prepare(`SELECT a.*, COALESCE(NULLIF(TRIM(s.title), ''), json_extract(a.detail_json, '$.sessionTitle')) AS session_title
         FROM cleanup_actions a LEFT JOIN sessions s ON s.tool = a.tool AND s.session_id = a.session_id
         ${where} ORDER BY a.id DESC ${limitClause}`)
      .all(...params) as DbRow[];
    return rows.map((r) => this.mapCleanupAction(r));
  }

  markActionReverted(id: number, revertedAt = nowIso()): CleanupActionRecord | null {
    this.db
      .prepare("UPDATE cleanup_actions SET status = 'reverted', reverted_at = ? WHERE id = ?")
      .run(revertedAt, id);
    return this.getCleanupActionById(id);
  }

  listActiveTrashActionsForSession(tool: ToolName, sessionId: string): CleanupActionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM cleanup_actions
         WHERE tool = ? AND session_id = ?
           AND action_type = 'trash'
           AND status = 'completed'
           AND reverted_at IS NULL
         ORDER BY id DESC`,
      )
      .all(tool, sessionId) as DbRow[];
    return rows.map((r) => this.mapCleanupAction(r));
  }

  findLatestActionForSession(
    tool: ToolName,
    sessionId: string,
    actionType: CleanupActionType,
  ): CleanupActionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM cleanup_actions
         WHERE tool = ? AND session_id = ?
           AND action_type = ?
           AND status = 'completed'
           AND reverted_at IS NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(tool, sessionId, actionType) as DbRow | undefined;
    return row ? this.mapCleanupAction(row) : null;
  }
}
