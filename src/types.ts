export type ToolName = 'codex' | 'antigravity' | 'dsh';

export const ALL_TOOLS: readonly ToolName[] = ['codex', 'antigravity', 'dsh'] as const;

export type RunMode = 'dry_run' | 'enforce' | 'paused';

export type ManagementState = 'legacy_unmanaged' | 'managed';

export type LifecycleState = 'active' | 'archived' | 'pending_delete' | 'trashed';

export type TrackedFileStatus = 'removed' | 'active' | 'archived' | 'trashed';

export type FileReferenceType = 'hook_read' | 'symlink' | 'manual';

export type ActionTriggerSource = 'ai_agent' | 'rule_auto' | 'user_manual';

export type CleanupActionType =
  | 'external_delete'
  | 'archive'
  | 'restore_archive'
  | 'trash'
  | 'restore_trash'
  | 'prune_version'
  | 'restore_version'
  | 'dry_run_plan'
  | 'worktree_advisory'
  | 'worktree_prune';

export type CleanupActionStatus = 'planned' | 'completed' | 'skipped' | 'failed' | 'reverted';

export interface CodexConfig {
  autoPruneCleanWorktrees: boolean;
  dataDir?: string;
  binaryPath?: string;
  appPath?: string;
  hooksPath?: string;
}

export interface AntigravityConfig {
  dataDir?: string;
  configDir?: string;
  appPath?: string;
  hooksPath?: string;
}

export interface DshConfig {
  dataDir?: string;
  binaryPath?: string;
  appPath?: string;
}

export interface GlobalConfig {
  mode: RunMode;
  globalSessionsDir: string;
  appDataDir: string;
  socketPath: string;
  dbPath: string;
  auditLogPath: string;
  daemonLogPath: string;
  deleteCooldownSec: number;
  maxHistoryVersions: number;
  maxVersionFileSizeBytes: number;
  protectedGlobs: string[];
  blacklistRoots: string[];
  pollIntervalMs: number;
  codex: CodexConfig;
  antigravity: AntigravityConfig;
  dsh: DshConfig;
}

export interface ProjectConfig {
  mode?: RunMode;
  deleteCooldownSec?: number;
  maxHistoryVersions?: number;
  maxVersionFileSizeBytes?: number;
  protectedGlobs?: string[];
  pollIntervalMs?: number;
  useGlobalFallback?: boolean;
  codex?: Partial<CodexConfig>;
}

export interface ResolvedConfig extends GlobalConfig {
  projectRoot: string | null;
  tierRoot: string;
  isProjectScoped: boolean;
}

export interface ToolProbeResult {
  tool: ToolName;
  installed: boolean;
  version: string | null;
  binaryPath?: string | null;
  appPath?: string | null;
  dataDir: string;
  configDir?: string | null;
  details?: Record<string, unknown>;
}

export interface SchemaCheckResult {
  tool: ToolName;
  schemaValid: boolean;
  fingerprint: string;
  reason?: string;
  checkedAt: string;
  details?: Record<string, unknown>;
}

export interface SessionSnapshot {
  tool: ToolName;
  sessionId: string;
  title?: string | null;
  cwd?: string | null;
  worktreePath?: string | null;
  archived: boolean;
  isRunning: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
  sources: string[];
  meta?: Record<string, unknown>;
}

export interface DeletionVerification {
  confirmed: boolean;
  signals: string[];
  isRunning: boolean;
  reason?: string;
}

export type AdapterEventType =
  | 'session_start'
  | 'session_active'
  | 'session_archive'
  | 'session_unarchive'
  | 'session_delete'
  | 'session_stop'
  | 'file_write'
  | 'file_read';

export interface AdapterEvent {
  tool: ToolName;
  type: AdapterEventType;
  sessionId: string;
  cwd?: string;
  title?: string;
  filePath?: string;
  refTool?: ToolName;
  refSessionId?: string;
  timestamp?: string;
  meta?: Record<string, unknown>;
}

export interface ToolAdapter {
  readonly tool: ToolName;
  probe(): Promise<ToolProbeResult>;
  checkSchema(): Promise<SchemaCheckResult>;
  listSessions(): Promise<SessionSnapshot[]>;
  verifyDeleted(session: SessionRecord): Promise<DeletionVerification>;
  isSessionRunning?(sessionId: string, cwd?: string | null): Promise<boolean>;
  getWatchPaths?(): string[];
  close?(): void;
}

export interface ToolRecord {
  tool: ToolName;
  installed: boolean;
  installPath: string | null;
  dataDir: string | null;
  version: string | null;
  schemaFingerprint: string | null;
  circuitOpen: boolean;
  circuitReason: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface SessionRecord {
  hasRestorableTrash?: boolean;
  diskSizeBytes: number;
  workspaceBytes: number;
  toolDataBytes: number;
  sizeUpdatedAt: string | null;
  tool: ToolName;
  sessionId: string;
  title: string | null;
  projectRoot: string | null;
  tierRoot: string | null;
  workspacePath: string | null;
  archivePath: string | null;
  worktreePath: string | null;
  managementState: ManagementState;
  lifecycleState: LifecycleState;
  pendingDeleteSince: string | null;
  isRunning: boolean;
  createdAt: string;
  lastSeenAt: string;
  updatedAt: string;
}

export interface TrackedFileRecord {
  id: number;
  tool: ToolName;
  sessionId: string;
  relPath: string;
  absPath: string;
  contentHash: string | null;
  sizeBytes: number;
  protected: boolean;
  protectReason: string | null;
  status: TrackedFileStatus;
  createdAt: string;
  updatedAt: string;
}

export interface FileVersionRecord {
  id: number;
  fileId: number;
  versionNo: number;
  snapshotPath: string;
  contentHash: string;
  sizeBytes: number;
  createdAt: string;
  prunedAt: string | null;
}

export interface FileReferenceRecord {
  fileId: number;
  refTool: ToolName;
  refSessionId: string;
  refType: FileReferenceType;
  createdAt: string;
}

export interface CleanupActionRecord {
  sessionTitle?: string | null;
  ruleName?: string | null;
  id: number;
  actionType: CleanupActionType;
  triggerSource: ActionTriggerSource;
  tool: ToolName;
  sessionId: string;
  sourcePath: string | null;
  targetPath: string | null;
  status: CleanupActionStatus;
  detailJson: string | null;
  createdAt: string;
  revertedAt: string | null;
}

export interface SessionMetaFile {
  tool: ToolName;
  session_id: string;
  title: string | null;
  project_root: string | null;
  created_at: string;
  updated_at?: string;
}

export interface PolicyDecision {
  allowed: boolean;
  reasons: string[];
  resolvedPath?: string;
}

export interface AuditEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  tool?: ToolName;
  sessionId?: string;
  actionId?: number;
  detail?: Record<string, unknown>;
}

export interface ToolStatusSummary {
  tool: ToolName;
  installed: boolean;
  version: string | null;
  circuitOpen: boolean;
  circuitReason: string | null;
  managedCount: number;
  legacyCount: number;
  activeCount: number;
  archivedCount: number;
}

export interface RecentActionSummary {
  sessionTitle?: string | null;
  ruleName?: string | null;
  id: number;
  actionType: CleanupActionType;
  triggerSource: ActionTriggerSource;
  tool: ToolName;
  sessionId: string;
  sourcePath: string | null;
  targetPath: string | null;
  status: CleanupActionStatus;
  createdAt: string;
}

export interface DaemonStatusData {
  mode: RunMode;
  pid: number;
  startedAt: string;
  uptimeSec: number;
  dataDir: string;
  archiveDir: string;
  logPath: string;
  tools: ToolStatusSummary[];
  recentActions: RecentActionSummary[];
  orphanCount?: number;
  orphanBytes?: number;
}

export type LegacyOrphanConfidence = 'high' | 'medium';

export type LegacyOrphanFileKind =
  | 'session_data'
  | 'managed_workspace'
  | 'inferred_file'
  | 'worktree'
  | 'lock_file';

export interface LegacyOrphanFile {
  path: string;
  name: string;
  isDirectory: boolean;
  sizeBytes: number;
  confidence: LegacyOrphanConfidence;
  kind: LegacyOrphanFileKind;
  reasonZh: string;
  defaultSelected: boolean;
  lastModifiedAt: string | null;
}

export interface LegacyOrphanItem {
  tool: ToolName;
  sessionId: string;
  title: string | null;
  projectRoot: string | null;
  lastModifiedAt: string | null;
  totalSizeBytes: number;
  highConfidenceCount: number;
  mediumConfidenceCount: number;
  files: LegacyOrphanFile[];
}

export interface LegacyOrphanScanResult {
  scannedAt: string;
  totalOrphans: number;
  totalBytes: number;
  items: LegacyOrphanItem[];
}

export interface LegacyTrashSelection {
  tool: ToolName;
  sessionId: string;
  paths: string[];
}

export interface LegacyTrashSkippedItem {
  path: string;
  reason: string;
}

export interface LegacyTrashResult {
  trashedCount: number;
  freedBytes: number;
  actions: CleanupActionRecord[];
  skipped: LegacyTrashSkippedItem[];
}

export interface ConfigPayload {
  config: GlobalConfig;
  configPath: string;
}

export type GlobalConfigPatch = Omit<Partial<GlobalConfig>, 'codex' | 'antigravity' | 'dsh'> & {
  codex?: Partial<CodexConfig>;
  antigravity?: Partial<AntigravityConfig>;
  dsh?: Partial<DshConfig>;
};

export interface DoctorReport {
  daemonRunning: boolean;
  mode: RunMode;
  configPath: string;
  dbPath: string;
  socketPath: string;
  tools: Array<{
    probe: ToolProbeResult;
    schema: SchemaCheckResult;
    circuitOpen: boolean;
    circuitReason: string | null;
  }>;
  warnings: string[];
}

export interface SyncSummary {
  baselineInitialized: boolean;
  mode: RunMode;
  discoveredLegacy: number;
  discoveredManaged: number;
  plannedActions: CleanupActionRecord[];
  executedActions: CleanupActionRecord[];
  circuitTripped: Array<{ tool: ToolName; reason: string }>;
  errors: string[];
}

export interface EventHandleResult {
  handled: boolean;
  action: string;
  session?: SessionRecord | null;
  workspacePath?: string | null;
  file?: TrackedFileRecord | null;
}

export interface AdoptAllResult {
  adoptedCount: number;
  boundExistingCount: number;
  skippedRestoredCount: number;
  totalEligible: number;
}

export type IpcRequest =
  | { cmd: 'adopt_all'; tool?: ToolName }
  | { cmd: 'ping' }
  | { cmd: 'status' }
  | { cmd: 'set_mode'; mode: RunMode }
  | { cmd: 'reset_circuit'; tool: ToolName }
  | { cmd: 'scan_now'; dryRun?: boolean; tool?: ToolName }
  | { cmd: 'event'; event: AdapterEvent }
  | { cmd: 'adopt'; tool: ToolName; sessionId: string; dir?: string; title?: string }
  | { cmd: 'protect'; path: string; protected: boolean; reason?: string }
  | { cmd: 'restore'; target: string; targetType?: 'action' | 'session' | 'version' }
  | {
      cmd: 'list_sessions';
      sortBy?: 'recent' | 'size';
      tool?: ToolName;
      state?: LifecycleState;
      managementState?: ManagementState;
      limit?: number;
    }
  | { cmd: 'list_files'; tool?: ToolName; sessionId?: string }
  | { cmd: 'list_versions'; fileId: number }
  | { cmd: 'clear_actions'; tool?: ToolName }
  | { cmd: 'list_actions'; tool?: ToolName; sessionId?: string; limit?: number }
  | { cmd: 'doctor' }
  | { cmd: 'get_config' }
  | { cmd: 'update_config'; patch: GlobalConfigPatch }
  | { cmd: 'scan_legacy_orphans'; tool?: ToolName; refresh?: boolean }
  | { cmd: 'trash_legacy_items'; selections: LegacyTrashSelection[] };

export type IpcResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };
