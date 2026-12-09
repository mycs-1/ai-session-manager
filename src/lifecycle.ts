import { SessionSizeCalculator } from './size-calculator.js';
import fs from 'node:fs';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import type { RegistryDB } from './db.js';
import {
  normalizePosixRelPath,
  PolicyGuard,
  resolveRealpathSafe,
  SESSION_META_FILENAME,
  SymlinkCycleError,
} from './policy.js';
import { listWorkspaceFilesRecursive, StorageManager } from './storage.js';
import { pathExistsOrSymlink, TrashService } from './trash.js';
import {
  ALL_TOOLS,
  type ActionTriggerSource,
  type AdapterEvent,
  type AdoptAllResult,
  type AuditEntry,
  type CleanupActionRecord,
  type DaemonStatusData,
  type EventHandleResult,
  type FileReferenceRecord,
  type FileReferenceType,
  type ResolvedConfig,
  type RunMode,
  type SessionRecord,
  type SessionSnapshot,
  type SyncSummary,
  type ToolAdapter,
  type ToolName,
  type ToolStatusSummary,
  type TrackedFileRecord,
} from './types.js';
import { VersionStore, type CaptureSnapshotResult, type RestoreVersionResult } from './versions.js';

const SENSITIVE_KEY_RE = /(token|secret|password|cookie|authorization|csrf|apikey|api_key)/i;

function redactSensitive(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : redactSensitive(val, depth + 1);
    }
    return out;
  }
  return value;
}

export class AuditLogger {
  readonly logPath: string;
  private readonly nowFn: () => Date;

  constructor(logPath: string, nowFn: () => Date = () => new Date()) {
    this.logPath = logPath;
    this.nowFn = nowFn;
  }

  log(entry: Omit<AuditEntry, 'timestamp'> & { timestamp?: string }): AuditEntry {
    const full: AuditEntry = {
      timestamp: entry.timestamp ?? this.nowFn().toISOString(),
      level: entry.level,
      event: entry.event,
      ...(entry.tool ? { tool: entry.tool } : {}),
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      ...(entry.actionId !== undefined ? { actionId: entry.actionId } : {}),
      ...(entry.detail ? { detail: redactSensitive(entry.detail) as Record<string, unknown> } : {}),
    };
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      fs.appendFileSync(this.logPath, `${JSON.stringify(full)}\n`, 'utf8');
    } catch {
      // Audit log write failure should never crash lifecycle execution.
    }
    return full;
  }
}

export interface LifecycleAlert {
  kind: 'circuit_open' | 'cleanup_error' | 'unregistered_file';
  tool: ToolName;
  sessionId?: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface LifecycleEngineOptions {
  configManager: ConfigManager;
  db: RegistryDB;
  storage?: StorageManager;
  versions?: VersionStore;
  trash?: TrashService;
  policy?: PolicyGuard;
  audit?: AuditLogger;
  now?: () => Date;
  onAlert?: (alert: LifecycleAlert) => void | Promise<void>;
}

export interface RestoreOutcome {
  kind: 'action' | 'session' | 'version';
  restoredPaths: string[];
  collided: boolean;
  actions: CleanupActionRecord[];
  versionResult?: RestoreVersionResult;
  session?: SessionRecord | null;
}

export class LifecycleEngine {
  readonly configManager: ConfigManager;
  readonly db: RegistryDB;
  readonly policy: PolicyGuard;
  readonly storage: StorageManager;
  readonly versions: VersionStore;
  readonly trash: TrashService;
  readonly audit: AuditLogger;
  private readonly nowFn: () => Date;
  private readonly recentAiActivityBySession = new Map<string, number>();
  private readonly trashInProgress = new Set<string>();

  handleTrackedFileRemoved(tool: ToolName, sessionId: string, absPath: string): CleanupActionRecord | null {
    const key = tool + ':' + sessionId;
    const session = this.db.getSession(tool, sessionId);
    if (this.trashInProgress.has(key) || session?.managementState !== 'managed' || !session.workspacePath) return null;
    const rel = path.relative(session.workspacePath, absPath);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
    const now = this.nowFn();
    return this.db.transaction(() => {
      const file = this.db.getTrackedFileByRelPath(tool, sessionId, rel);
      if (file?.status !== 'active' || file.absPath !== absPath) return null;
      const last = this.recentAiActivityBySession.get(key) ?? -Infinity;
      this.db.updateTrackedFileStatus(file.id, 'removed', undefined, now.toISOString());
      return this.db.recordCleanupAction({ tool, sessionId, sourcePath: absPath, status: 'completed',
        actionType: 'external_delete', createdAt: now.toISOString(),
        triggerSource: session.isRunning || now.getTime() - last <= 15_000 ? 'ai_agent' : 'user_manual' });
    });
  }

  private readonly onAlert?: (alert: LifecycleAlert) => void | Promise<void>;

  constructor(options: LifecycleEngineOptions) {
    this.configManager = options.configManager;
    this.db = options.db;
    this.nowFn = options.now ?? (() => new Date());
    this.policy = options.policy ?? new PolicyGuard();
    this.storage = options.storage ?? new StorageManager(this.nowFn);
    this.versions = options.versions ?? new VersionStore(this.db, this.policy, this.nowFn);
    this.trash = options.trash ?? new TrashService();
    this.audit =
      options.audit ??
      new AuditLogger(this.configManager.getGlobalConfig().auditLogPath, this.nowFn);
    this.onAlert = options.onAlert;
  }

  private async emitAlert(alert: LifecycleAlert): Promise<void> {
    if (!this.onAlert) return;
    try {
      await this.onAlert(alert);
    } catch {
      // Alert sink failures must not interrupt lifecycle processing.
    }
  }

  isBaselineInitialized(tool?: ToolName): boolean {
    if (tool) {
      return this.db.getMeta(`baseline_initialized:${tool}`) !== null;
    }
    return this.db.getMeta('baseline_initialized') !== null;
  }

  markBaselineInitialized(tool?: ToolName): void {
    const ts = this.nowFn().toISOString();
    if (tool) {
      this.db.setMeta(`baseline_initialized:${tool}`, ts, ts);
    }
    if (!this.db.getMeta('baseline_initialized')) {
      this.db.setMeta('baseline_initialized', ts, ts);
    }
  }

  getMode(): RunMode {
    return this.configManager.getGlobalConfig().mode;
  }

  setMode(mode: RunMode, persist = true): RunMode {
    const updated = this.configManager.setMode(mode, persist);
    this.audit.log({
      level: 'info',
      event: 'mode_changed',
      detail: { mode: updated.mode },
    });
    return updated.mode;
  }

  resetCircuit(tool: ToolName): void {
    this.db.setToolCircuit(tool, false, null, null);
    this.audit.log({
      level: 'info',
      event: 'circuit_reset',
      tool,
    });
  }

  adoptAllLegacySessions(options?: { tool?: ToolName }): AdoptAllResult {
    const result = this.db.transaction(() => {
      const counts = { adoptedCount: 0, boundExistingCount: 0, skippedRestoredCount: 0, totalEligible: 0 };
      for (const session of this.db.listSessions({ tool: options?.tool, managementState: 'legacy_unmanaged' })) {
        if (session.lifecycleState !== 'active' && session.lifecycleState !== 'archived') continue;
        counts.totalEligible++;
        const { tool, sessionId } = session;
        if (this.db.listTrackedFiles({ tool, sessionId }).some(f => f.protected && f.protectReason === 'restored_from_trash')) {
          counts.skippedRestoredCount++;
          continue;
        }

        const { tierRoot, projectRoot } = this.configManager.resolveForProject(session.projectRoot);
        const existingDir = (dir: string) => {
          const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
          if (!stat) return null;
          if (!stat.isDirectory() || fs.realpathSync(dir) !== dir) throw new Error(`Unsafe session directory: ${dir}`);
          return dir;
        };
        const workspacePath = existingDir(this.storage.getActiveWorkspacePath(tierRoot, tool, sessionId));
        const archivePath = existingDir(this.storage.getArchiveWorkspacePath(tierRoot, tool, sessionId));
        if (workspacePath && archivePath) throw new Error(`Ambiguous session directories: ${tool}/${sessionId}`);
        this.db.updateSession(tool, sessionId, {
          managementState: 'managed', tierRoot, projectRoot, workspacePath, archivePath,
          lifecycleState: archivePath ? 'archived' : workspacePath ? 'active' : session.lifecycleState,
        });
        const dir = workspacePath ?? archivePath;
        if (dir) {
          for (const entry of listWorkspaceFilesRecursive(dir)) {
            if (!entry.isSymlink) this.registerFile(tool, sessionId, entry.absPath, { captureSnapshot: false });
          }
          counts.boundExistingCount++;
        }
        counts.adoptedCount++;
      }
      return counts;
    });
    this.audit.log({ level: 'info', event: 'sessions_adopted_bulk', detail: { tool: options?.tool ?? null, ...result } });
    return result;
  }

  /**
   * Explicitly adopts a session (legacy or newly registered) into managed lifecycle control,
   * provisioning its workspace directory and indexing any pre-existing files inside it.
   */
  adoptSession(
    tool: ToolName,
    sessionId: string,
    options?: { dir?: string; title?: string },
  ): SessionRecord {
    const existing = this.db.getSession(tool, sessionId);
    const candidateCwd = options?.dir ?? existing?.projectRoot ?? null;
    const resolved = this.configManager.resolveForProject(candidateCwd);
    const title = options?.title ?? existing?.title ?? null;
    const nowIso = this.nowFn().toISOString();

    const provisioned = this.storage.provisionWorkspace({
      tool,
      sessionId,
      resolvedConfig: resolved,
      title,
      createdAt: existing?.createdAt ?? nowIso,
    });

    const session = this.db.upsertSession({
      tool,
      sessionId,
      title,
      projectRoot: resolved.projectRoot,
      tierRoot: provisioned.tierRoot,
      workspacePath: provisioned.workspacePath,
      archivePath: null,
      worktreePath: existing?.worktreePath ?? null,
      managementState: 'managed',
      lifecycleState: 'active',
      pendingDeleteSince: null,
      isRunning: existing?.isRunning ?? false,
      createdAt: existing?.createdAt ?? nowIso,
      lastSeenAt: nowIso,
      updatedAt: nowIso,
    });

    // Register any files already present inside the adopted session workspace.
    for (const entry of listWorkspaceFilesRecursive(provisioned.workspacePath)) {
      if (!entry.isSymlink) {
        this.versions.captureSnapshot(session, entry.absPath, resolved);
      }
    }

    this.audit.log({
      level: 'info',
      event: 'session_adopted',
      tool,
      sessionId,
      detail: {
        workspacePath: provisioned.workspacePath,
        projectRoot: resolved.projectRoot,
        isProjectScoped: resolved.isProjectScoped,
      },
    });

    return session;
  }

  /**
   * Provisions a new managed session (post-baseline). In dry_run mode, avoids FS writes.
   */
  provisionSession(params: {
    tool: ToolName;
    sessionId: string;
    cwd?: string | null;
    title?: string | null;
    worktreePath?: string | null;
    isRunning?: boolean;
    createdAt?: string | null;
    forceEnforce?: boolean;
  }): { session: SessionRecord; workspacePath: string | null; plannedAction?: CleanupActionRecord } {
    const resolved = this.configManager.resolveForProject(params.cwd);
    const nowIso = this.nowFn().toISOString();
    const effectiveMode = params.forceEnforce ? 'enforce' : this.getMode();
    const plannedWs = this.storage.getActiveWorkspacePath(
      resolved.tierRoot,
      params.tool,
      params.sessionId,
    );

    if (effectiveMode !== 'enforce') {
      const planned = this.db.recordCleanupAction({
        actionType: 'dry_run_plan',
        triggerSource: 'rule_auto',
        tool: params.tool,
        sessionId: params.sessionId,
        sourcePath: null,
        targetPath: plannedWs,
        status: 'planned',
        detail: {
          intendedAction: 'provision_workspace',
          sessionTitle: params.title ?? null,
          projectRoot: resolved.projectRoot,
          tierRoot: resolved.tierRoot,
        },
        createdAt: nowIso,
      });

      const session = this.db.upsertSession({
        tool: params.tool,
        sessionId: params.sessionId,
        title: params.title ?? null,
        projectRoot: resolved.projectRoot,
        tierRoot: resolved.tierRoot,
        workspacePath: plannedWs,
        archivePath: null,
        worktreePath: params.worktreePath ?? null,
        managementState: 'managed',
        lifecycleState: 'active',
        pendingDeleteSince: null,
        isRunning: params.isRunning ?? false,
        createdAt: params.createdAt ?? nowIso,
        lastSeenAt: nowIso,
        updatedAt: nowIso,
      });
      return { session, workspacePath: null, plannedAction: planned };
    }

    const provisioned = this.storage.provisionWorkspace({
      tool: params.tool,
      sessionId: params.sessionId,
      resolvedConfig: resolved,
      title: params.title ?? null,
      createdAt: params.createdAt ?? nowIso,
    });

    const session = this.db.upsertSession({
      tool: params.tool,
      sessionId: params.sessionId,
      title: params.title ?? null,
      projectRoot: resolved.projectRoot,
      tierRoot: provisioned.tierRoot,
      workspacePath: provisioned.workspacePath,
      archivePath: null,
      worktreePath: params.worktreePath ?? null,
      managementState: 'managed',
      lifecycleState: 'active',
      pendingDeleteSince: null,
      isRunning: params.isRunning ?? false,
      createdAt: params.createdAt ?? nowIso,
      lastSeenAt: nowIso,
      updatedAt: nowIso,
    });

    this.audit.log({
      level: 'info',
      event: 'session_provisioned',
      tool: params.tool,
      sessionId: params.sessionId,
      detail: {
        workspacePath: provisioned.workspacePath,
        projectRoot: resolved.projectRoot,
        gitExcludeUpdated: provisioned.gitExcludeUpdated,
      },
    });

    return { session, workspacePath: provisioned.workspacePath };
  }

  /**
   * Registers a file inside a managed session workspace and captures a version snapshot.
   */
  registerFile(
    tool: ToolName,
    sessionId: string,
    absFilePath: string,
    options?: { captureSnapshot?: boolean },
  ): CaptureSnapshotResult {
    const session = this.db.getSession(tool, sessionId);
    if (!session || session.managementState !== 'managed') {
      return {
        captured: false,
        skippedReason: session ? 'legacy_unmanaged' : 'session_not_found',
        file: null,
        version: null,
        prunedVersions: [],
      };
    }

    const resolved = this.configManager.resolveForProject(session.projectRoot);
    if (options?.captureSnapshot === false) {
      const wsDir =
        session.lifecycleState === 'archived' && session.archivePath
          ? session.archivePath
          : session.workspacePath;
      if (!wsDir) {
        return {
          captured: false,
          skippedReason: 'missing_workspace',
          file: null,
          version: null,
          prunedVersions: [],
        };
      }
      const containment = this.policy.checkPathInsideWorkspace(absFilePath, wsDir, session);
      if (!containment.allowed || !containment.resolvedPath) {
        return {
          captured: false,
          skippedReason: containment.reasons[0] ?? 'outside_workspace',
          file: null,
          version: null,
          prunedVersions: [],
        };
      }
      const relPath = normalizePosixRelPath(
        path.relative(resolveRealpathSafe(wsDir), containment.resolvedPath),
      );
      if (!relPath || relPath === SESSION_META_FILENAME || relPath.startsWith('.versions/')) {
        return {
          captured: false,
          skippedReason: 'internal_metadata_file',
          file: null,
          version: null,
          prunedVersions: [],
        };
      }
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(containment.resolvedPath).size;
      } catch {
        // Keep size 0 if stat unavailable.
      }
      const tracked = this.db.upsertTrackedFile({
        tool,
        sessionId,
        relPath,
        absPath: containment.resolvedPath,
        sizeBytes,
        status: session.lifecycleState === 'archived' ? 'archived' : 'active',
        now: this.nowFn().toISOString(),
      });
      return {
        captured: false,
        skippedReason: 'snapshot_disabled',
        file: tracked,
        version: null,
        prunedVersions: [],
      };
    }

    const result = this.versions.captureSnapshot(session, absFilePath, resolved);
    if (result.captured && result.version) {
      this.audit.log({
        level: 'info',
        event: 'file_version_captured',
        tool,
        sessionId,
        detail: {
          fileId: result.file?.id,
          relPath: result.file?.relPath,
          versionNo: result.version.versionNo,
          prunedCount: result.prunedVersions.length,
        },
      });
    } else if (result.skippedReason === 'exceeds_max_version_size') {
      this.audit.log({
        level: 'info',
        event: 'file_version_skipped_size',
        tool,
        sessionId,
        detail: {
          absFilePath,
          maxVersionFileSizeBytes: resolved.maxVersionFileSizeBytes,
        },
      });
    }
    return result;
  }

  /**
   * Records a cross-session reference when another session reads/links a tracked file.
   */
  recordFileReference(
    filePathOrId: number | string,
    refTool: ToolName,
    refSessionId: string,
    refType: FileReferenceType = 'hook_read',
  ): FileReferenceRecord | null {
    let tracked: TrackedFileRecord | null = null;
    if (typeof filePathOrId === 'number') {
      tracked = this.db.getTrackedFileById(filePathOrId);
    } else {
      tracked = this.db.getTrackedFileByAbsPath(filePathOrId);
      if (!tracked) {
        try {
          tracked = this.db.getTrackedFileByAbsPath(resolveRealpathSafe(filePathOrId));
        } catch (err) {
          if (!(err instanceof SymlinkCycleError)) throw err;
        }
      }
    }

    if (!tracked) return null;
    if (tracked.tool === refTool && tracked.sessionId === refSessionId) {
      return null;
    }

    const ref = this.db.addFileReference(
      tracked.id,
      refTool,
      refSessionId,
      refType,
      this.nowFn().toISOString(),
    );
    this.audit.log({
      level: 'info',
      event: 'file_reference_recorded',
      tool: tracked.tool,
      sessionId: tracked.sessionId,
      detail: {
        fileId: tracked.id,
        relPath: tracked.relPath,
        refTool,
        refSessionId,
        refType,
      },
    });
    return ref;
  }

  setFileProtection(
    targetPath: string,
    isProtected: boolean,
    reason?: string,
  ): TrackedFileRecord | null {
    let file = this.db.getTrackedFileByAbsPath(targetPath);
    if (!file) {
      try {
        file = this.db.getTrackedFileByAbsPath(resolveRealpathSafe(targetPath));
      } catch (err) {
        if (!(err instanceof SymlinkCycleError)) throw err;
      }
    }
    if (!file) return null;

    const updated = this.db.setFileProtection(
      file.id,
      isProtected,
      reason,
      this.nowFn().toISOString(),
    );
    this.audit.log({
      level: 'info',
      event: isProtected ? 'file_protected' : 'file_unprotected',
      tool: file.tool,
      sessionId: file.sessionId,
      detail: {
        fileId: file.id,
        absPath: file.absPath,
        reason: reason ?? null,
      },
    });
    return updated;
  }

  /**
   * Handles real-time events from hooks (Codex, Antigravity) or bridge plugins (DSH Cordis).
   */
  async handleEvent(event: AdapterEvent): Promise<EventHandleResult> {
    if (['session_start', 'session_active', 'file_write', 'file_read'].includes(event.type)) {
      const now = this.nowFn().getTime();
      for (const [key, time] of this.recentAiActivityBySession) {
        if (now - time <= 15_000) break;
        this.recentAiActivityBySession.delete(key);
      }
      const key = event.tool + ':' + event.sessionId;
      this.recentAiActivityBySession.delete(key);
      this.recentAiActivityBySession.set(key, now);
    }
    const nowIso = event.timestamp ?? this.nowFn().toISOString();
    const toolRecord = this.db.getTool(event.tool);
    const circuitOpen = toolRecord?.circuitOpen ?? false;
    const mode = this.getMode();

    if (event.type === 'file_read') {
      if (!event.filePath) return { handled: false, action: 'missing_file_path' };
      const ref = this.recordFileReference(
        event.filePath,
        event.refTool ?? event.tool,
        event.refSessionId ?? event.sessionId,
        'hook_read',
      );
      return {
        handled: Boolean(ref),
        action: ref ? 'reference_recorded' : 'ignored_non_cross_session',
      };
    }

    let existing = this.db.getSession(event.tool, event.sessionId);
    if (mode === 'enforce' && !circuitOpen && existing?.managementState === 'managed' &&
        !existing.workspacePath && !existing.archivePath && existing.lifecycleState !== 'trashed' &&
        (event.type === 'session_start' || event.type === 'session_active' ||
         (event.type === 'file_write' && event.filePath && existing.lifecycleState !== 'pending_delete'))) {
      const resolved = this.configManager.resolveForProject(existing.projectRoot ?? event.cwd);
      const dir = this.storage.getActiveWorkspacePath(resolved.tierRoot, event.tool, event.sessionId);
      const titleDir = path.join(resolved.tierRoot, 'by-title', event.tool);
      if (resolveRealpathSafe(dir) !== dir || resolveRealpathSafe(titleDir) !== titleDir) {
        return { handled: false, action: 'unsafe_workspace', session: existing };
      }
      const provisioned = this.storage.provisionWorkspace({
        tool: event.tool, sessionId: event.sessionId, resolvedConfig: resolved,
        title: event.title ?? existing.title, createdAt: existing.createdAt,
      });
      existing = this.db.updateSession(event.tool, event.sessionId, {
        tierRoot: provisioned.tierRoot, workspacePath: provisioned.workspacePath,
        projectRoot: resolved.projectRoot, lifecycleState: 'active', pendingDeleteSince: null,
      });
    }

    if (event.type === 'file_write') {
      if (!event.filePath) return { handled: false, action: 'missing_file_path' };
      if (!existing || existing.managementState !== 'managed') {
        return {
          handled: false,
          action: existing ? 'ignored_legacy_session' : 'session_not_found',
          session: existing,
        };
      }
      if (mode !== 'enforce') {
        return {
          handled: true,
          action: 'skipped_non_enforce_mode',
          session: existing,
          workspacePath: existing.workspacePath,
        };
      }
      const capture = this.registerFile(event.tool, event.sessionId, event.filePath);
      return {
        handled: Boolean(capture.file),
        action: capture.captured ? 'version_captured' : (capture.skippedReason ?? 'registered'),
        session: existing,
        workspacePath: existing.workspacePath,
        file: capture.file,
      };
    }

    if (event.type === 'session_start' || event.type === 'session_active') {
      if (!existing) {
        if (circuitOpen) {
          return { handled: false, action: 'circuit_open', session: null, workspacePath: null };
        }
        if (event.type === 'session_active' && !this.isBaselineInitialized(event.tool)) {
          return { handled: false, action: 'awaiting_baseline', session: null, workspacePath: null };
        }
        const provisioned = this.provisionSession({
          tool: event.tool,
          sessionId: event.sessionId,
          cwd: event.cwd,
          title: event.title,
          isRunning: true,
          createdAt: nowIso,
        });
        return {
          handled: true,
          action: 'provisioned',
          session: provisioned.session,
          workspacePath: provisioned.workspacePath,
        };
      }

      if (existing.managementState === 'legacy_unmanaged') {
        const updated = this.db.updateSession(event.tool, event.sessionId, {
          isRunning: true,
          title: event.title ?? existing.title,
          lastSeenAt: nowIso,
          updatedAt: nowIso,
        });
        return {
          handled: true,
          action: 'legacy_heartbeat',
          session: updated,
          workspacePath: null,
        };
      }

      const nextState =
        existing.lifecycleState === 'pending_delete' ? 'active' : existing.lifecycleState;
      const updated = this.db.updateSession(event.tool, event.sessionId, {
        isRunning: true,
        title: event.title ?? existing.title,
        lifecycleState: nextState,
        pendingDeleteSince: nextState === 'active' ? null : existing.pendingDeleteSince,
        lastSeenAt: nowIso,
        updatedAt: nowIso,
      })!;

      if (existing.lifecycleState === 'pending_delete') {
        this.audit.log({
          level: 'info',
          event: 'pending_delete_cancelled',
          tool: event.tool,
          sessionId: event.sessionId,
          detail: { reason: event.type },
        });
      }

      if (mode === 'enforce' && updated.workspacePath && updated.tierRoot) {
        if (!fs.existsSync(updated.workspacePath) && updated.lifecycleState === 'active') {
          const resolved = this.configManager.resolveForProject(updated.projectRoot ?? event.cwd);
          this.storage.provisionWorkspace({
            tool: updated.tool,
            sessionId: updated.sessionId,
            resolvedConfig: resolved,
            title: updated.title,
            createdAt: updated.createdAt,
          });
        } else if (event.title && event.title !== existing.title) {
          this.syncManagedTitleOnDisk(updated, nowIso);
        }
      }

      return {
        handled: true,
        action: 'session_updated',
        session: updated,
        workspacePath:
          updated.lifecycleState === 'archived' ? updated.archivePath : updated.workspacePath,
      };
    }

    if (event.type === 'session_stop') {
      if (!existing) return { handled: false, action: 'session_not_found' };
      const updated = this.db.updateSession(event.tool, event.sessionId, {
        isRunning: false,
        lastSeenAt: nowIso,
        updatedAt: nowIso,
      });
      return {
        handled: true,
        action: 'session_stopped',
        session: updated,
        workspacePath: updated?.workspacePath ?? null,
      };
    }

    if (!existing || existing.managementState !== 'managed') {
      return {
        handled: false,
        action: existing ? 'ignored_legacy_session' : 'session_not_found',
        session: existing,
      };
    }

    if (circuitOpen || mode !== 'enforce') {
      return {
        handled: false,
        action: circuitOpen ? 'circuit_open' : `ignored_mode_${mode}`,
        session: existing,
      };
    }

    if (event.type === 'session_archive') {
      const prepared = this.db.updateSession(event.tool, event.sessionId, {
        isRunning: false,
        lastSeenAt: nowIso,
        updatedAt: nowIso,
      })!;
      this.executeArchive(prepared, nowIso);
      const refreshed = this.db.getSession(event.tool, event.sessionId);
      const changed = existing.lifecycleState !== 'archived' && refreshed?.lifecycleState === 'archived';
      return {
        handled: changed,
        action: changed ? 'archived' : 'archive_skipped',
        session: refreshed,
        workspacePath: refreshed?.archivePath ?? refreshed?.workspacePath ?? null,
      };
    }

    if (event.type === 'session_unarchive') {
      this.executeUnarchive(existing, nowIso);
      const refreshed = this.db.getSession(event.tool, event.sessionId);
      const changed = (existing.lifecycleState !== 'active' || !!existing.archivePath) && refreshed?.lifecycleState === 'active';
      return {
        handled: changed,
        action: changed ? 'unarchived' : 'unarchive_skipped',
        session: refreshed,
        workspacePath: refreshed?.workspacePath ?? null,
      };
    }

    if (event.type === 'session_delete') {
      // Never bypass cooldown on real-time delete events; enter pending_delete and let cooldown run.
      if (existing.isRunning) {
        return { handled: false, action: 'blocked_session_running', session: existing };
      }
      if (existing.lifecycleState === 'trashed') {
        return { handled: true, action: 'already_trashed', session: existing };
      }
      const updated = this.db.updateSession(event.tool, event.sessionId, {
        lifecycleState: 'pending_delete',
        pendingDeleteSince: existing.pendingDeleteSince ?? nowIso,
        isRunning: false,
        updatedAt: nowIso,
      });
      this.audit.log({
        level: 'info',
        event: 'pending_delete_started',
        tool: event.tool,
        sessionId: event.sessionId,
        detail: { source: 'adapter_event', meta: event.meta ?? null },
      });
      return { handled: true, action: 'pending_delete_started', session: updated };
    }

    return { handled: false, action: 'unsupported_event' };
  }

  /**
   * Reconciles live state from all provided tool adapters with per-tool schema circuit breaking,
   * baseline legacy detection, archive/unarchive sync, multi-signal delete + cooldown, and dry_run planning.
   */
  private readonly sizeBatches = new Map<ToolName,{root:string; calculator:SessionSizeCalculator; nextAudit:number}>();
  private readonly dirtySizes = new Map<ToolName, Set<string>>();
  markSizeDirty(tool: ToolName, id: string): void {
    const set = this.dirtySizes.get(tool) ?? new Set<string>();
    set.add(id);
    this.dirtySizes.set(tool,set);
  }

  async syncFromAdapters(
    adapters: readonly ToolAdapter[],
    options?: { dryRun?: boolean; tool?: ToolName; refreshSizes?: boolean },
  ): Promise<SyncSummary> {
    const globalCfg = this.configManager.getGlobalConfig();
    const effectiveMode: RunMode = options?.dryRun ? 'dry_run' : globalCfg.mode;
    const now = this.nowFn();
    const nowIso = now.toISOString();

    const summary: SyncSummary = {
      baselineInitialized: false,
      mode: effectiveMode,
      discoveredLegacy: 0,
      discoveredManaged: 0,
      plannedActions: [],
      executedActions: [],
      circuitTripped: [],
      errors: [],
    };

    const selected = options?.tool
      ? adapters.filter((a) => a.tool === options.tool)
      : adapters;

    // Only collect independent reads concurrently. Reconcile and mutate in tool order.
    const reads = await Promise.allSettled(selected.map(async adapter => {
      const [probe,schema] = await Promise.all([adapter.probe(),adapter.checkSchema()]);
      const snapshots = probe.installed && schema.schemaValid && !this.db.getTool(adapter.tool)?.circuitOpen
        ? await adapter.listSessions() : [];
      return {probe,schema,snapshots};
    }));
    for (const [index,adapter] of selected.entries()) {
      try {
        const result = reads[index]!;
        if (result.status === 'rejected') throw result.reason;
        await this.syncSingleAdapter(options?.refreshSizes === true, result.value, adapter, effectiveMode, now, nowIso, summary);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        summary.errors.push(`${adapter.tool}: ${message}`);
        this.audit.log({
          level: 'error',
          event: 'adapter_sync_error',
          tool: adapter.tool,
          detail: { error: message },
        });
      }
    }

    return summary;
  }

  private async syncSingleAdapter(forceSizes: boolean,
    {probe,schema,snapshots}: {probe: Awaited<ReturnType<ToolAdapter['probe']>>;schema: Awaited<ReturnType<ToolAdapter['checkSchema']>>;snapshots: SessionSnapshot[]},
    adapter: ToolAdapter,
    effectiveMode: RunMode,
    now: Date,
    nowIso: string,
    summary: SyncSummary,
  ): Promise<void> {
    const tool = adapter.tool;
    const prevTool = this.db.getTool(tool);



    if (!probe.installed) {
      this.db.upsertTool({
        tool,
        installed: false,
        installPath: probe.binaryPath ?? probe.appPath ?? null,
        dataDir: probe.dataDir,
        version: probe.version,
        schemaFingerprint: schema.fingerprint,
        updatedAt: nowIso,
      });
      return;
    }

    if (!schema.schemaValid) {
      const reason = schema.reason ?? 'schema_drift_detected';
      const newlyTripped = !prevTool?.circuitOpen;
      this.db.upsertTool({
        tool,
        installed: true,
        installPath: probe.binaryPath ?? probe.appPath ?? null,
        dataDir: probe.dataDir,
        version: probe.version,
        schemaFingerprint: schema.fingerprint,
        circuitOpen: true,
        circuitReason: reason,
        lastError: reason,
        updatedAt: nowIso,
      });
      summary.circuitTripped.push({ tool, reason });
      this.audit.log({
        level: 'error',
        event: 'circuit_breaker_tripped',
        tool,
        detail: { reason, fingerprint: schema.fingerprint, details: schema.details ?? null },
      });
      if (newlyTripped) {
        await this.emitAlert({
          kind: 'circuit_open',
          tool,
          message: `${tool} schema drift detected; automated cleanup paused for ${tool}: ${reason}`,
          detail: { reason, fingerprint: schema.fingerprint },
        });
      }
      return;
    }

    this.db.upsertTool({
      tool,
      installed: true,
      installPath: probe.binaryPath ?? probe.appPath ?? null,
      dataDir: probe.dataDir,
      version: probe.version,
      schemaFingerprint: schema.fingerprint,
      updatedAt: nowIso,
    });

    // Respect previously tripped circuit until explicit resetCircuit(tool).
    if (prevTool?.circuitOpen) {
      return;
    }

    const snapshotMap = new Map<string, SessionSnapshot>();
    for (const snap of snapshots) {
      snapshotMap.set(snap.sessionId, snap);
    }

    const refreshSizes = () => {
      let batch = this.sizeBatches.get(tool);
      if (!batch || batch.root !== probe.dataDir) {
        batch = {root:probe.dataDir, calculator:new SessionSizeCalculator(probe.dataDir), nextAudit:0};
        this.sizeBatches.set(tool,batch);
      }
      const full = forceSizes || now.getTime() >= batch.nextAudit;
      if (full) batch.nextAudit = now.getTime()+300_000;
      const rows = this.db.listSessions({tool});
      const sizes = batch.calculator.measureBatch(snapshots,new Map(rows.map(r=>[r.sessionId,r])),this.dirtySizes.get(tool),full);
      this.dirtySizes.delete(tool);
      const changes: Array<[string,number,number]> = [];
      for (const row of rows) {
        if (row.lifecycleState === 'trashed') {
          if (row.diskSizeBytes || row.workspaceBytes || row.toolDataBytes) changes.push([row.sessionId, 0, 0]);
          continue;
        }
        const size = sizes.get(row.sessionId);
        if (size && (!row.sizeUpdatedAt || row.toolDataBytes !== size.toolDataBytes || row.workspaceBytes !== size.workspaceBytes))
          changes.push([row.sessionId,size.toolDataBytes,size.workspaceBytes]);
      }
      if (changes.length) this.db.transaction(() => {
        for (const [id,data,workspace] of changes) this.db.updateSize(tool,id,data,workspace,nowIso);
      });
    };

    // First-run baseline per tool: mark every pre-existing session as legacy_unmanaged with zero FS mutations.
    if (!this.isBaselineInitialized(tool)) {
      this.db.transaction(() => {
        for (const snap of snapshots) {
          const existing = this.db.getSession(tool, snap.sessionId);
          if (existing) continue;
          this.db.upsertSession({
            tool,
            sessionId: snap.sessionId,
            title: snap.title ?? null,
            projectRoot: snap.cwd ?? null,
            tierRoot: null,
            workspacePath: null,
            archivePath: null,
            worktreePath: snap.worktreePath ?? null,
            managementState: 'legacy_unmanaged',
            lifecycleState: snap.archived ? 'archived' : 'active',
            pendingDeleteSince: null,
            isRunning: snap.isRunning,
            createdAt: snap.createdAt ?? nowIso,
            lastSeenAt: snap.updatedAt ?? nowIso,
            updatedAt: nowIso,
          });
          summary.discoveredLegacy += 1;
        }
        this.markBaselineInitialized(tool);
      });
      refreshSizes();
      summary.baselineInitialized = true;
      this.audit.log({
        level: 'info',
        event: 'baseline_initialized',
        tool,
        detail: { legacyCount: summary.discoveredLegacy },
      });
      return;
    }

    const existingById = new Map(this.db.listSessions({tool}).map(row => [row.sessionId, row]));
    const activityChanged = (row: SessionRecord, snap: SessionSnapshot) => Boolean(snap.updatedAt && Date.parse(snap.updatedAt) > Date.parse(row.lastSeenAt));
    // Handle the common (legacy or paused) case with one read and one short transaction.
    this.db.transaction(() => {
      for (const snap of snapshots) {
        const row = existingById.get(snap.sessionId);
        if (!row || (effectiveMode !== 'paused' && row.managementState === 'managed')) continue;
        const lifecycleState = effectiveMode === 'paused' ? row.lifecycleState : snap.archived ? 'archived' : 'active';
        const title = effectiveMode === 'paused' ? row.title : snap.title ?? row.title;
        if (!activityChanged(row,snap) && row.isRunning === snap.isRunning && row.title === title && row.lifecycleState === lifecycleState) continue;
        this.db.updateSession(tool, snap.sessionId, {title, lifecycleState, isRunning: snap.isRunning, lastSeenAt: nowIso, updatedAt: nowIso});
      }
    });
    if (effectiveMode === 'paused') { refreshSizes(); return; }

    // 1. Reconcile all sessions currently observed by adapter.
    for (const snap of snapshots) {
      const existing = existingById.get(snap.sessionId);

      if (!existing) {
        if (effectiveMode === 'dry_run') {
          const resolved = this.configManager.resolveForProject(snap.cwd);
          const plannedWs = this.storage.getActiveWorkspacePath(
            resolved.tierRoot,
            tool,
            snap.sessionId,
          );
          const planned = this.db.recordCleanupAction({
            actionType: 'dry_run_plan',
            triggerSource: 'rule_auto',
            tool,
            sessionId: snap.sessionId,
            sourcePath: null,
            targetPath: plannedWs,
            status: 'planned',
            detail: {
              intendedAction: 'provision_workspace',
              sessionTitle: snap.title ?? null,
              cwd: snap.cwd ?? null,
              archived: snap.archived,
            },
            createdAt: nowIso,
          });
          summary.plannedActions.push(planned);
          summary.discoveredManaged += 1;
        } else {
          const { session } = this.provisionSession({
            tool,
            sessionId: snap.sessionId,
            cwd: snap.cwd,
            title: snap.title,
            worktreePath: snap.worktreePath,
            isRunning: snap.isRunning,
            createdAt: snap.createdAt,
            forceEnforce: true,
          });
          summary.discoveredManaged += 1;

          if (snap.archived && !snap.isRunning && !await adapter.isSessionRunning?.(snap.sessionId,snap.cwd)) {
            const action = this.executeArchive(session, nowIso);
            if (action) summary.executedActions.push(action);
          }
        }
        continue;
      }

      // Never mutate FS or lifecycle of legacy_unmanaged sessions.
      if (existing.managementState !== 'managed') continue;

      // Managed session reappeared while in pending_delete -> CANCEL delete immediately!
      if (existing.lifecycleState === 'pending_delete') {
        const restoredState =
          snap.archived && existing.archivePath && pathExistsOrSymlink(existing.archivePath)
            ? 'archived'
            : 'active';
        if (effectiveMode === 'enforce') {
          this.db.updateSession(tool, snap.sessionId, {
            lifecycleState: restoredState,
            pendingDeleteSince: null,
            isRunning: snap.isRunning,
            title: snap.title ?? existing.title,
            lastSeenAt: nowIso,
            updatedAt: nowIso,
          });
          this.audit.log({
            level: 'info',
            event: 'pending_delete_cancelled',
            tool,
            sessionId: snap.sessionId,
            detail: { reason: 'session_reappeared', restoredState },
          });
        } else {
          const planned = this.db.recordCleanupAction({
            actionType: 'dry_run_plan',
            triggerSource: 'rule_auto',
            tool,
            sessionId: snap.sessionId,
            sourcePath: existing.workspacePath ?? existing.archivePath,
            targetPath: null,
            status: 'planned',
            detail: { intendedAction: 'cancel_pending_delete', restoredState },
            createdAt: nowIso,
          });
          summary.plannedActions.push(planned);
        }
        continue;
      }

      // Sync title / running state for managed session.
      const titleChanged = Boolean(snap.title && snap.title !== existing.title);
      const unchanged = (snap.title ?? existing.title) === existing.title && (snap.worktreePath ?? existing.worktreePath) === existing.worktreePath && snap.isRunning === existing.isRunning;
      const updated = unchanged && !activityChanged(existing,snap) ? existing : this.db.updateSession(tool, snap.sessionId, {
        title: snap.title ?? existing.title,
        worktreePath: snap.worktreePath ?? existing.worktreePath,
        isRunning: snap.isRunning,
        lastSeenAt: nowIso,
        updatedAt: nowIso,
      })!;

      if (titleChanged && effectiveMode === 'enforce') {
        this.syncManagedTitleOnDisk(updated, nowIso);
      }

      // Active -> Archived
      if (updated.lifecycleState === 'active' && snap.archived && !snap.isRunning && !await adapter.isSessionRunning?.(snap.sessionId,snap.cwd)) {
        const guard = this.policy.canArchiveSession(updated);
        if (!guard.allowed) {
          this.audit.log({
            level: 'warn',
            event: 'archive_blocked_policy',
            tool,
            sessionId: snap.sessionId,
            detail: { reasons: guard.reasons },
          });
          continue;
        }

        if (effectiveMode === 'dry_run') {
          const targetArchive = updated.tierRoot
            ? this.storage.getArchiveWorkspacePath(updated.tierRoot, tool, snap.sessionId)
            : null;
          const planned = this.db.recordCleanupAction({
            actionType: 'dry_run_plan',
            triggerSource: 'rule_auto',
            tool,
            sessionId: snap.sessionId,
            sourcePath: updated.workspacePath,
            targetPath: targetArchive,
            status: 'planned',
            detail: { intendedAction: 'archive' },
            createdAt: nowIso,
          });
          summary.plannedActions.push(planned);
        } else {
          const action = this.executeArchive(updated, nowIso);
          if (action) summary.executedActions.push(action);
        }
        continue;
      }

      // Archived -> Active (unarchive)
      if (updated.lifecycleState === 'archived' && !snap.archived && !snap.isRunning) {
        if (effectiveMode === 'dry_run') {
          const targetActive = updated.tierRoot
            ? this.storage.getActiveWorkspacePath(updated.tierRoot, tool, snap.sessionId)
            : null;
          const planned = this.db.recordCleanupAction({
            actionType: 'dry_run_plan',
            triggerSource: 'rule_auto',
            tool,
            sessionId: snap.sessionId,
            sourcePath: updated.archivePath,
            targetPath: targetActive,
            status: 'planned',
            detail: { intendedAction: 'restore_archive' },
            createdAt: nowIso,
          });
          summary.plannedActions.push(planned);
        } else {
          const action = this.executeUnarchive(updated, nowIso);
          if (action) summary.executedActions.push(action);
        }
      }
    }

    refreshSizes();

    // 2. Check managed sessions NOT present in current snapshot -> multi-signal delete + cooldown.
    const managedSessions = this.db.listSessions({
      tool,
      managementState: 'managed',
    });

    for (const session of managedSessions) {
      if (session.lifecycleState === 'trashed') continue;
      if (snapshotMap.has(session.sessionId)) continue;

      const verification = await adapter.verifyDeleted(session);
      const multiSignalConfirmed =
        verification.confirmed && !verification.isRunning && verification.signals.length >= 2;

      if (!multiSignalConfirmed) {
        if (session.lifecycleState === 'pending_delete' && effectiveMode === 'enforce') {
          const restoredState =
            session.archivePath && pathExistsOrSymlink(session.archivePath)
              ? 'archived'
              : 'active';
          this.db.updateSession(tool, session.sessionId, {
            lifecycleState: restoredState,
            pendingDeleteSince: null,
            isRunning: verification.isRunning,
            updatedAt: nowIso,
          });
          this.audit.log({
            level: 'info',
            event: 'pending_delete_cancelled',
            tool,
            sessionId: session.sessionId,
            detail: {
              reason: verification.reason ?? 'multi_signal_not_confirmed',
              signals: verification.signals,
              isRunning: verification.isRunning,
            },
          });
        }
        continue;
      }

      const resolved = this.configManager.resolveForProject(session.projectRoot);

      if (session.lifecycleState !== 'pending_delete') {
        if (effectiveMode === 'dry_run') {
          const planned = this.db.recordCleanupAction({
            actionType: 'dry_run_plan',
            triggerSource: 'rule_auto',
            tool,
            sessionId: session.sessionId,
            sourcePath: session.archivePath ?? session.workspacePath,
            targetPath: null,
            status: 'planned',
            detail: {
              intendedAction: 'pending_delete',
              signals: verification.signals,
              deleteCooldownSec: resolved.deleteCooldownSec,
            },
            createdAt: nowIso,
          });
          summary.plannedActions.push(planned);
        } else {
          this.db.updateSession(tool, session.sessionId, {
            lifecycleState: 'pending_delete',
            pendingDeleteSince: nowIso,
            isRunning: false,
            updatedAt: nowIso,
          });
          this.audit.log({
            level: 'info',
            event: 'pending_delete_started',
            tool,
            sessionId: session.sessionId,
            detail: {
              signals: verification.signals,
              deleteCooldownSec: resolved.deleteCooldownSec,
            },
          });
        }
        continue;
      }

      // Already in pending_delete: verify cooldown elapsed.
      const sinceMs = session.pendingDeleteSince ? Date.parse(session.pendingDeleteSince) : NaN;
      const elapsedSec = Number.isFinite(sinceMs) ? (now.getTime() - sinceMs) / 1000 : 0;
      if (elapsedSec < resolved.deleteCooldownSec) {
        continue;
      }

      if (effectiveMode === 'dry_run') {
        const currentDir = this.getExistingSessionDir(session);
        const classification = currentDir
          ? this.classifySessionForTrash(session, currentDir, resolved)
          : null;
        const planned = this.db.recordCleanupAction({
          actionType: 'dry_run_plan',
          triggerSource: 'rule_auto',
          tool,
          sessionId: session.sessionId,
          sourcePath: currentDir ?? session.archivePath ?? session.workspacePath,
          targetPath: 'macOS Trash',
          status: 'planned',
          detail: {
            intendedAction: 'trash',
            signals: verification.signals,
            canTrashWholeDir: classification?.canTrashWholeDir ?? false,
            trashableCount: classification?.trashableFiles.length ?? 0,
            blockedFiles:
              classification?.blockedFiles.map((b) => ({
                relPath: b.relPath,
                reasons: b.reasons,
              })) ?? [],
          },
          createdAt: nowIso,
        });
        summary.plannedActions.push(planned);
      } else {
        const key = session.tool + ':' + session.sessionId;
        if (this.trashInProgress.has(key)) continue;
        this.trashInProgress.add(key);
        try {
          const actions = await this.executeTrashSession(session, resolved, verification.signals, nowIso);
          summary.executedActions.push(...actions);
        } finally { this.trashInProgress.delete(key); }
      }
    }
  }

  private getExistingSessionDir(session: SessionRecord): string | null {
    if (session.archivePath && pathExistsOrSymlink(session.archivePath)) {
      return session.archivePath;
    }
    if (session.workspacePath && pathExistsOrSymlink(session.workspacePath)) {
      return session.workspacePath;
    }
    return null;
  }

  private syncManagedTitleOnDisk(session: SessionRecord, nowIso: string): void {
    const dir = this.getExistingSessionDir(session);
    if (!dir || !session.tierRoot) return;
    try {
      this.storage.writeSessionMeta(dir, {
        tool: session.tool,
        session_id: session.sessionId,
        title: session.title,
        project_root: session.projectRoot,
        created_at: session.createdAt,
        updated_at: nowIso,
      });
      this.storage.syncByTitleSymlink(
        session.tierRoot,
        session.tool,
        session.sessionId,
        session.title,
        dir,
      );
    } catch {
      // Non-fatal metadata refresh failure.
    }
  }

  private executeArchive(session: SessionRecord, nowIso: string): CleanupActionRecord | null {
    if (session.lifecycleState === 'archived') {
      return null;
    }

    const guard = this.policy.canArchiveSession(session);
    if (!guard.allowed) {
      this.audit.log({
        level: 'warn',
        event: 'archive_blocked_policy',
        tool: session.tool,
        sessionId: session.sessionId,
        detail: { reasons: guard.reasons },
      });
      return null;
    }

    if (!session.workspacePath || !pathExistsOrSymlink(session.workspacePath)) {
      this.db.updateSession(session.tool, session.sessionId, {
        lifecycleState: 'archived',
        pendingDeleteSince: null,
        updatedAt: nowIso,
      });
      return null;
    }

    const moved = this.storage.archiveWorkspace(session);
    this.db.transaction(() => {
      this.db.relocateSessionFiles(
        session.tool,
        session.sessionId,
        moved.targetPath,
        'archived',
        nowIso,
      );
      this.db.updateSession(session.tool, session.sessionId, {
        lifecycleState: 'archived',
        archivePath: moved.targetPath,
        pendingDeleteSince: null,
        updatedAt: nowIso,
      });
    });

    const action = this.db.recordCleanupAction({
      actionType: 'archive',
      triggerSource: 'rule_auto',
      tool: session.tool,
      sessionId: session.sessionId,
      sourcePath: moved.sourcePath,
      targetPath: moved.targetPath,
      status: 'completed',
      detail: { collided: moved.collided, symlinkPath: moved.symlinkPath },
      createdAt: nowIso,
    });

    this.audit.log({
      level: 'info',
      event: 'session_archived',
      tool: session.tool,
      sessionId: session.sessionId,
      actionId: action.id,
      detail: { sourcePath: moved.sourcePath, targetPath: moved.targetPath },
    });

    return action;
  }

  private executeUnarchive(session: SessionRecord, nowIso: string, triggerSource: ActionTriggerSource = 'rule_auto'): CleanupActionRecord | null {
    if (session.lifecycleState === 'active' && !session.archivePath) {
      return null;
    }

    const guard = this.policy.canUnarchiveSession(session);
    if (!guard.allowed) {
      this.audit.log({
        level: 'warn',
        event: 'unarchive_blocked_policy',
        tool: session.tool,
        sessionId: session.sessionId,
        detail: { reasons: guard.reasons },
      });
      return null;
    }

    if (!session.archivePath || !pathExistsOrSymlink(session.archivePath)) {
      this.db.updateSession(session.tool, session.sessionId, {
        lifecycleState: 'active',
        archivePath: null,
        pendingDeleteSince: null,
        updatedAt: nowIso,
      });
      return null;
    }

    const moved = this.storage.unarchiveWorkspace(session);
    this.db.transaction(() => {
      this.db.relocateSessionFiles(
        session.tool,
        session.sessionId,
        moved.targetPath,
        'active',
        nowIso,
      );
      this.db.updateSession(session.tool, session.sessionId, {
        lifecycleState: 'active',
        workspacePath: moved.targetPath,
        archivePath: null,
        pendingDeleteSince: null,
        updatedAt: nowIso,
      });
    });

    const action = this.db.recordCleanupAction({
      actionType: 'restore_archive',
      triggerSource,
      tool: session.tool,
      sessionId: session.sessionId,
      sourcePath: moved.sourcePath,
      targetPath: moved.targetPath,
      status: 'completed',
      detail: { collided: moved.collided, symlinkPath: moved.symlinkPath },
      createdAt: nowIso,
    });

    const priorArchive = this.db.findLatestActionForSession(
      session.tool,
      session.sessionId,
      'archive',
    );
    if (priorArchive) {
      this.db.markActionReverted(priorArchive.id, nowIso);
    }

    this.audit.log({
      level: 'info',
      event: 'session_unarchived',
      tool: session.tool,
      sessionId: session.sessionId,
      actionId: action.id,
      detail: {
        sourcePath: moved.sourcePath,
        targetPath: moved.targetPath,
        collided: moved.collided,
      },
    });

    return action;
  }

  private classifySessionForTrash(
    session: SessionRecord,
    workspaceDir: string,
    resolved: ResolvedConfig,
  ) {
    const trackedFiles = this.db.listTrackedFiles({
      tool: session.tool,
      sessionId: session.sessionId,
    });
    const diskFiles = listWorkspaceFilesRecursive(workspaceDir).filter(entry =>
      entry.isSymlink || ![SESSION_META_FILENAME, '.DS_Store'].includes(path.basename(entry.relPath)) ||
      trackedFiles.some(file => file.relPath === entry.relPath));
    return this.policy.classifySessionDeletion({
      session,
      workspaceDir,
      config: resolved,
      trackedFiles,
      getActiveReferences: (file) =>
        this.db.listActiveCrossSessionReferences(file.id, file.tool, file.sessionId),
      diskFiles,
    });
  }

  private async executeTrashSession(
    session: SessionRecord,
    resolved: ResolvedConfig,
    signals: string[],
    nowIso: string,
  ): Promise<CleanupActionRecord[]> {
    const actions: CleanupActionRecord[] = [];
    const currentDir = this.getExistingSessionDir(session);

    if (!currentDir) {
      if ((session.workspacePath || session.archivePath) && session.tierRoot) {
        this.storage.syncByTitleSymlink(
          session.tierRoot,
          session.tool,
          session.sessionId,
          session.title,
          null,
        );
      }
      this.db.updateSession(session.tool, session.sessionId, {
        lifecycleState: 'trashed',
        pendingDeleteSince: null,
        isRunning: false,
        updatedAt: nowIso,
      });
      this.audit.log({
        level: 'info',
        event: 'session_marked_trashed_no_dir',
        tool: session.tool,
        sessionId: session.sessionId,
        detail: { signals },
      });
      return actions;
    }

    const classification = this.classifySessionForTrash(session, currentDir, resolved);
    if (!classification.sessionAllowed) {
      const skipped = this.db.recordCleanupAction({
        actionType: 'trash',
        triggerSource: 'rule_auto',
        tool: session.tool,
        sessionId: session.sessionId,
        sourcePath: currentDir,
        targetPath: null,
        status: 'skipped',
        detail: { scope: 'session_dir', reasons: classification.sessionReasons },
        createdAt: nowIso,
      });
      actions.push(skipped);
      this.audit.log({
        level: 'warn',
        event: 'session_trash_blocked',
        tool: session.tool,
        sessionId: session.sessionId,
        actionId: skipped.id,
        detail: { reasons: classification.sessionReasons },
      });
      return actions;
    }

    // Collect only known metadata and empty directories. Never recursively remove a tree:
    // rmdir must fail if another writer adds a file after the inspection.
    const emptyShell = (dir: string, entries: Array<[string, boolean]>): boolean => {
      if (!fs.lstatSync(dir).isDirectory()) return false;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!emptyShell(child, entries)) return false;
        } else if (entry.isFile() && [SESSION_META_FILENAME, '.DS_Store'].includes(entry.name)) {
          entries.push([child, false]);
        } else return false;
      }
      entries.push([dir, true]);
      return true;
    };
    const shellEntries: Array<[string, boolean]> = [];
    const versions = session.tierRoot && path.join(session.tierRoot, '.versions', session.tool, session.sessionId);
    const shell = classification.canTrashWholeDir &&
      emptyShell(currentDir, shellEntries) && (!versions || !pathExistsOrSymlink(versions) || emptyShell(versions, []));
    if (classification.canTrashWholeDir) {
      if (shell) {
        for (const [entry, dir] of shellEntries) {
          if (entry !== currentDir && !this.policy.checkPathInsideWorkspace(entry, currentDir, session).allowed)
            throw new Error('目录位置已改变，已停止清理');
          if (dir) fs.rmdirSync(entry); else fs.unlinkSync(entry);
        }
      }
      const trashRes = shell ? null : await this.trash.trash(currentDir);
      if (session.tierRoot) {
        this.storage.syncByTitleSymlink(
          session.tierRoot,
          session.tool,
          session.sessionId,
          session.title,
          null,
        );
      }
      this.db.transaction(() => {
        for (const f of this.db.listTrackedFiles({
          tool: session.tool,
          sessionId: session.sessionId,
        })) {
          if (f.status !== 'removed') this.db.updateTrackedFileStatus(f.id, 'trashed', undefined, nowIso);
        }
        this.db.updateSession(session.tool, session.sessionId, {
          lifecycleState: 'trashed',
          ...(shell ? { workspacePath: null, archivePath: null } : {}),
          pendingDeleteSince: null,
          isRunning: false,
          updatedAt: nowIso,
        });
      });

      if (!trashRes) return actions;
      const action = this.db.recordCleanupAction({
        actionType: 'trash',
        triggerSource: 'rule_auto',
        tool: session.tool,
        sessionId: session.sessionId,
        sourcePath: currentDir,
        targetPath: trashRes.trashPath,
        status: 'completed',
        detail: { scope: 'session_dir', signals },
        createdAt: nowIso,
      });
      actions.push(action);
      this.audit.log({
        level: 'info',
        event: 'session_trashed',
        tool: session.tool,
        sessionId: session.sessionId,
        actionId: action.id,
        detail: { sourcePath: currentDir, trashPath: trashRes.trashPath, signals },
      });
      return actions;
    }

    // Some files are protected, cross-referenced, or unregistered -> NEVER trash the whole directory.
    // Preserve every blocked file untouched and only trash individually verified trashable files.
    for (const blocked of classification.blockedFiles) {
      const skipped = this.db.recordCleanupAction({
        actionType: 'trash',
        triggerSource: 'rule_auto',
        tool: session.tool,
        sessionId: session.sessionId,
        sourcePath: blocked.absPath,
        targetPath: null,
        status: 'skipped',
        detail: {
          scope: 'file',
          relPath: blocked.relPath,
          fileId: blocked.file?.id ?? null,
          reasons: blocked.reasons,
        },
        createdAt: nowIso,
      });
      actions.push(skipped);
      this.audit.log({
        level: 'warn',
        event: 'file_trash_blocked',
        tool: session.tool,
        sessionId: session.sessionId,
        actionId: skipped.id,
        detail: { relPath: blocked.relPath, absPath: blocked.absPath, reasons: blocked.reasons },
      });

      if (blocked.reasons.includes('unregistered_file')) {
        await this.emitAlert({
          kind: 'unregistered_file',
          tool: session.tool,
          sessionId: session.sessionId,
          message: `Skipped unregistered file in ${session.tool}/${session.sessionId}: ${blocked.relPath}`,
          detail: { absPath: blocked.absPath, relPath: blocked.relPath },
        });
      }
    }

    for (const item of classification.trashableFiles) {
      if (!pathExistsOrSymlink(item.absPath)) continue;
      const trashRes = await this.trash.trash(item.absPath);
      this.db.updateTrackedFileStatus(item.file.id, 'trashed', undefined, nowIso);
      const action = this.db.recordCleanupAction({
        actionType: 'trash',
        triggerSource: 'rule_auto',
        tool: session.tool,
        sessionId: session.sessionId,
        sourcePath: item.absPath,
        targetPath: trashRes.trashPath,
        status: 'completed',
        detail: {
          scope: 'file',
          fileId: item.file.id,
          relPath: item.relPath,
          signals,
        },
        createdAt: nowIso,
      });
      actions.push(action);
      this.audit.log({
        level: 'info',
        event: 'file_trashed',
        tool: session.tool,
        sessionId: session.sessionId,
        actionId: action.id,
        detail: {
          relPath: item.relPath,
          sourcePath: item.absPath,
          trashPath: trashRes.trashPath,
        },
      });
    }

    this.db.updateSession(session.tool, session.sessionId, {
      lifecycleState: 'trashed',
      pendingDeleteSince: null,
      isRunning: false,
      updatedAt: nowIso,
    });

    return actions;
  }

  private isPathInArchiveBucket(targetPath: string, session: SessionRecord): boolean {
    if (session.archivePath && path.resolve(targetPath) === path.resolve(session.archivePath)) {
      return true;
    }
    if (!session.tierRoot) return false;
    try {
      const archiveToolDir = path.join(resolveRealpathSafe(session.tierRoot), 'archive', session.tool);
      const realTarget = resolveRealpathSafe(targetPath);
      const rel = path.relative(archiveToolDir, realTarget);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  }

  /**
   * Restores a specific cleanup_action (trash or archive) with collision-safe non-overwriting behavior.
   */
  async restoreAction(actionId: number): Promise<RestoreOutcome> {
    const action = this.db.getCleanupActionById(actionId);
    if (!action) {
      throw new Error(`Cleanup action not found: ${actionId}`);
    }
    if (action.status === 'reverted' || action.revertedAt !== null) {
      throw new Error(`Cleanup action ${actionId} has already been reverted`);
    }
    if (action.status !== 'completed') {
      throw new Error(
        `Cleanup action ${actionId} has status '${action.status}' and cannot be restored`,
      );
    }
    const nowIso = this.nowFn().toISOString();

    if (action.actionType === 'trash') {
      if (!action.sourcePath || !action.targetPath) {
        throw new Error(`Trash action ${actionId} lacks sourcePath or targetPath`);
      }
      const res = await this.trash.restore(action.targetPath, action.sourcePath);
      this.db.markActionReverted(action.id, nowIso);

      const restoreActionRecord = this.db.recordCleanupAction({
        actionType: 'restore_trash',
        triggerSource: 'user_manual',
        tool: action.tool,
        sessionId: action.sessionId,
        sourcePath: action.targetPath,
        targetPath: res.restoredPath,
        status: 'completed',
        detail: {
          revertedActionId: action.id,
          requestedPath: res.requestedPath,
          collided: res.collided,
        },
        createdAt: nowIso,
      });

      const detail = action.detailJson ? (JSON.parse(action.detailJson) as Record<string, unknown>) : {};
      const session = this.db.getSession(action.tool, action.sessionId);
      const wasArchive = session ? this.isPathInArchiveBucket(action.sourcePath, session) : false;

      if (detail.scope === 'legacy_orphan' && detail.kind !== 'managed_workspace') {
        // Restore legacy orphan non-workspace items in place without overwriting session workspace metadata.
      } else if (detail.scope === 'file' && typeof detail.fileId === 'number') {
        this.db.transaction(() => {
          this.db.updateTrackedFileStatus(
            detail.fileId as number,
            wasArchive ? 'archived' : 'active',
            res.restoredPath,
            nowIso,
          );
          const existingFile = this.db.getTrackedFileById(detail.fileId as number);
          this.db.setFileProtection(
            detail.fileId as number,
            true,
            existingFile?.protected && existingFile.protectReason
              ? existingFile.protectReason
              : 'restored_from_trash',
            nowIso,
          );
        });
      } else if (session) {
        const restoredToActive = !wasArchive;
        this.db.transaction(() => {
          this.db.relocateSessionFiles(
            session.tool,
            session.sessionId,
            res.restoredPath,
            restoredToActive ? 'active' : 'archived',
            nowIso,
          );
          for (const f of this.db.listTrackedFiles({
            tool: session.tool,
            sessionId: session.sessionId,
          })) {
            this.db.setFileProtection(
              f.id,
              true,
              f.protected && f.protectReason ? f.protectReason : 'restored_from_trash',
              nowIso,
            );
          }
          // Demote restored trashed session to legacy_unmanaged so polling does not re-trash it
          // while it remains deleted in the client; user can re-enroll via `ai-sm adopt`.
          this.db.updateSession(session.tool, session.sessionId, {
            managementState: 'legacy_unmanaged',
            lifecycleState: restoredToActive ? 'active' : 'archived',
            workspacePath: restoredToActive ? res.restoredPath : session.workspacePath,
            archivePath: restoredToActive ? null : res.restoredPath,
            pendingDeleteSince: null,
            updatedAt: nowIso,
          });
        });
        if (session.tierRoot) {
          this.storage.syncByTitleSymlink(
            session.tierRoot,
            session.tool,
            session.sessionId,
            session.title,
            res.restoredPath,
          );
        }
      }

      this.audit.log({
        level: 'info',
        event: 'trash_restored',
        tool: action.tool,
        sessionId: action.sessionId,
        actionId: restoreActionRecord.id,
        detail: {
          revertedActionId: action.id,
          restoredPath: res.restoredPath,
          collided: res.collided,
        },
      });

      return {
        kind: 'action',
        restoredPaths: [res.restoredPath],
        collided: res.collided,
        actions: [restoreActionRecord],
        session: this.db.getSession(action.tool, action.sessionId),
      };
    }

    if (action.actionType === 'archive') {
      const session = this.db.getSession(action.tool, action.sessionId);
      if (!session) {
        throw new Error(`Session ${action.tool}/${action.sessionId} not found for archive action ${actionId}`);
      }
      const unarchived = this.executeUnarchive(session, nowIso, 'user_manual');
      return {
        kind: 'action',
        restoredPaths: unarchived?.targetPath ? [unarchived.targetPath] : [],
        collided: Boolean(
          unarchived?.detailJson && (JSON.parse(unarchived.detailJson) as { collided?: boolean }).collided,
        ),
        actions: unarchived ? [unarchived] : [],
        session: this.db.getSession(action.tool, action.sessionId),
      };
    }

    throw new Error(`Action ${actionId} of type '${action.actionType}' is not restorable`);
  }

  /**
   * Restores a session from trashed, archived, or pending_delete state.
   */
  async restoreSession(sessionId: string, tool?: ToolName): Promise<RestoreOutcome> {
    const matches = tool
      ? ([this.db.getSession(tool, sessionId)].filter(Boolean) as SessionRecord[])
      : this.db.getSessionsById(sessionId);

    if (matches.length === 0) {
      throw new Error(`Session not found: ${tool ? `${tool}/` : ''}${sessionId}`);
    }
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous sessionId '${sessionId}' across tools (${matches.map((m) => m.tool).join(', ')}); specify tool`,
      );
    }

    const session = matches[0]!;
    const nowIso = this.nowFn().toISOString();

    if (session.lifecycleState === 'pending_delete') {
      const restoredState =
        session.archivePath && pathExistsOrSymlink(session.archivePath) ? 'archived' : 'active';
      const updated = this.db.updateSession(session.tool, session.sessionId, {
        lifecycleState: restoredState,
        pendingDeleteSince: null,
        updatedAt: nowIso,
      });
      this.audit.log({
        level: 'info',
        event: 'pending_delete_cancelled',
        tool: session.tool,
        sessionId: session.sessionId,
        detail: { reason: 'manual_restore', restoredState },
      });
      return {
        kind: 'session',
        restoredPaths:
          restoredState === 'archived'
            ? updated?.archivePath
              ? [updated.archivePath]
              : []
            : updated?.workspacePath
              ? [updated.workspacePath]
              : [],
        collided: false,
        actions: [],
        session: updated,
      };
    }

    if (session.lifecycleState === 'archived') {
      const action = this.executeUnarchive(session, nowIso, 'user_manual');
      const collided = Boolean(
        action?.detailJson && (JSON.parse(action.detailJson) as { collided?: boolean }).collided,
      );
      return {
        kind: 'session',
        restoredPaths: action?.targetPath ? [action.targetPath] : [],
        collided,
        actions: action ? [action] : [],
        session: this.db.getSession(session.tool, session.sessionId),
      };
    }

    if (session.lifecycleState === 'trashed') {
      const trashActions = this.db.listActiveTrashActionsForSession(
        session.tool,
        session.sessionId,
      );
      if (trashActions.length === 0) {
        throw new Error(`No restorable trash records found for session ${session.tool}/${session.sessionId}`);
      }
      const restoredPaths: string[] = [];
      const actions: CleanupActionRecord[] = [];
      let anyCollided = false;
      for (const act of trashActions) {
        const outcome = await this.restoreAction(act.id);
        restoredPaths.push(...outcome.restoredPaths);
        actions.push(...outcome.actions);
        anyCollided = anyCollided || outcome.collided;
      }

      // Keep the restored DB state consistent with actual restored disk location (active vs archive),
      // and demote to legacy_unmanaged so polling never re-trashes user-rescued files.
      let refreshed = this.db.getSession(session.tool, session.sessionId);
      if (refreshed && refreshed.lifecycleState === 'trashed') {
        const hasArchiveOnDisk = Boolean(
          refreshed.archivePath && pathExistsOrSymlink(refreshed.archivePath),
        );
        const restoredInArchive =
          hasArchiveOnDisk ||
          restoredPaths.some((p) => this.isPathInArchiveBucket(p, refreshed!));
        refreshed = this.db.updateSession(session.tool, session.sessionId, {
          managementState: 'legacy_unmanaged',
          lifecycleState: restoredInArchive ? 'archived' : 'active',
          pendingDeleteSince: null,
          updatedAt: nowIso,
        });
      }
      return {
        kind: 'session',
        restoredPaths,
        collided: anyCollided,
        actions,
        session: refreshed,
      };
    }

    return {
      kind: 'session',
      restoredPaths: session.workspacePath ? [session.workspacePath] : [],
      collided: false,
      actions: [],
      session,
    };
  }

  restoreVersion(versionId: number, options?: { overwrite?: boolean }): RestoreOutcome {
    const result = this.versions.restoreVersion(versionId, {
      overwrite: options?.overwrite,
      now: this.nowFn(),
    });
    const nowIso = this.nowFn().toISOString();
    const action = this.db.recordCleanupAction({
      actionType: 'restore_version',
      triggerSource: 'user_manual',
      tool: result.file.tool,
      sessionId: result.file.sessionId,
      sourcePath: result.version.snapshotPath,
      targetPath: result.restoredPath,
      status: 'completed',
      detail: {
        fileId: result.file.id,
        versionId: result.version.id,
        versionNo: result.version.versionNo,
        collided: result.collided,
      },
      createdAt: nowIso,
    });
    this.audit.log({
      level: 'info',
      event: 'file_version_restored',
      tool: result.file.tool,
      sessionId: result.file.sessionId,
      actionId: action.id,
      detail: {
        versionId: result.version.id,
        restoredPath: result.restoredPath,
        collided: result.collided,
      },
    });
    return {
      kind: 'version',
      restoredPaths: [result.restoredPath],
      collided: result.collided,
      actions: [action],
      versionResult: result,
    };
  }

  async restore(
    target: string,
    targetType?: 'action' | 'session' | 'version',
  ): Promise<RestoreOutcome> {
    if (targetType === 'action') {
      const id = Number(target);
      if (!Number.isInteger(id)) throw new Error(`Invalid action id: ${target}`);
      return this.restoreAction(id);
    }
    if (targetType === 'version') {
      const id = Number(target);
      if (!Number.isInteger(id)) throw new Error(`Invalid version id: ${target}`);
      return this.restoreVersion(id);
    }
    if (targetType === 'session') {
      return this.restoreSession(target);
    }

    if (/^\d+$/.test(target)) {
      const numericId = Number(target);
      if (this.db.getCleanupActionById(numericId)) {
        return this.restoreAction(numericId);
      }
      if (this.db.getFileVersionById(numericId)) {
        return this.restoreVersion(numericId);
      }
    }
    return this.restoreSession(target);
  }

  /**
   * Builds the exact DaemonStatusData contract consumed by CLI and the native Swift Menu Bar app.
   */
  getStatus(startedAt: Date, pid = process.pid): DaemonStatusData {
    const cfg = this.configManager.getGlobalConfig();
    const now = this.nowFn();
    const toolMap = new Map(this.db.listTools().map((t) => [t.tool, t]));

    const tools: ToolStatusSummary[] = ALL_TOOLS.map((tool) => {
      const rec = toolMap.get(tool);
      const counts = this.db.getToolSessionCounts(tool);
      return {
        tool,
        installed: rec?.installed ?? false,
        version: rec?.version ?? null,
        circuitOpen: rec?.circuitOpen ?? false,
        circuitReason: rec?.circuitReason ?? null,
        managedCount: counts.managedCount,
        legacyCount: counts.legacyCount,
        activeCount: counts.activeCount,
        archivedCount: counts.archivedCount,
      };
    });

    const recentActions = this.db.listCleanupActions({ limit: 10 }).map((a) => ({
      id: a.id,
      actionType: a.actionType,
      triggerSource: a.triggerSource,
      ruleName: a.ruleName,
      tool: a.tool,
      sessionId: a.sessionId,
      sessionTitle: a.sessionTitle,
      sourcePath: a.sourcePath,
      targetPath: a.targetPath,
      status: a.status,
      createdAt: a.createdAt,
    }));

    return {
      mode: cfg.mode,
      pid,
      startedAt: startedAt.toISOString(),
      uptimeSec: Math.max(0, Math.floor((now.getTime() - startedAt.getTime()) / 1000)),
      dataDir: cfg.appDataDir,
      archiveDir: cfg.globalSessionsDir,
      logPath: cfg.daemonLogPath,
      tools,
      recentActions,
    };
  }
}
