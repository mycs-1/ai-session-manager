import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RegistryDB } from './db.js';
import {
  normalizePosixRelPath,
  PolicyGuard,
  SESSION_META_FILENAME,
  verifyManagedWorkspaceDir,
} from './policy.js';
import { resolveCollisionSafePath } from './trash.js';
import type {
  FileVersionRecord,
  ResolvedConfig,
  SessionRecord,
  TrackedFileRecord,
} from './types.js';

export interface CaptureSnapshotResult {
  captured: boolean;
  skippedReason?: string;
  reason?: string;
  file: TrackedFileRecord | null;
  version: FileVersionRecord | null;
  prunedVersions: FileVersionRecord[];
}

export interface RestoreVersionResult {
  version: FileVersionRecord;
  file: TrackedFileRecord;
  requestedPath: string;
  restoredPath: string;
  collided: boolean;
}

export function hashRelPath(relPath: string): string {
  return crypto
    .createHash('sha256')
    .update(normalizePosixRelPath(relPath))
    .digest('hex')
    .slice(0, 24);
}

export function sha256FileSync(absPath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function copyFileAtomic(sourcePath: string, targetPath: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.copyFileSync(sourcePath, tmpPath);
  fs.renameSync(tmpPath, targetPath);
}

export class VersionStore {
  private readonly db: RegistryDB;
  private readonly policy: PolicyGuard;
  private readonly nowFn: () => Date;

  constructor(db: RegistryDB, policy = new PolicyGuard(), nowFn: () => Date = () => new Date()) {
    this.db = db;
    this.policy = policy;
    this.nowFn = nowFn;
  }

  getVersionsDir(session: SessionRecord, relPath: string): string {
    if (!session.tierRoot) {
      throw new Error(`Session ${session.tool}/${session.sessionId} has no tierRoot`);
    }
    return path.join(
      session.tierRoot,
      '.versions',
      session.tool,
      session.sessionId,
      hashRelPath(relPath),
    );
  }

  captureSnapshot(
    session: SessionRecord,
    absFilePath: string,
    config: Pick<ResolvedConfig, 'maxHistoryVersions' | 'maxVersionFileSizeBytes'>,
  ): CaptureSnapshotResult {
    const workspaceDir =
      session.lifecycleState === 'archived' && session.archivePath
        ? session.archivePath
        : session.workspacePath;

    if (!workspaceDir || !session.tierRoot) {
      return {
        captured: false,
        skippedReason: 'missing_workspace',
        file: null,
        version: null,
        prunedVersions: [],
      };
    }

    const containment = this.policy.checkPathInsideWorkspace(absFilePath, workspaceDir, session);
    if (!containment.allowed || !containment.resolvedPath) {
      return {
        captured: false,
        skippedReason: containment.reasons[0] ?? 'outside_workspace',
        file: null,
        version: null,
        prunedVersions: [],
      };
    }

    const resolvedWs = verifyManagedWorkspaceDir(workspaceDir, session).resolvedDir!;
    const resolvedFile = containment.resolvedPath;
    const relPath = normalizePosixRelPath(path.relative(resolvedWs, resolvedFile));

    if (!relPath || relPath === SESSION_META_FILENAME || relPath.startsWith('.versions/')) {
      return {
        captured: false,
        skippedReason: 'internal_metadata_file',
        file: null,
        version: null,
        prunedVersions: [],
      };
    }

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(absFilePath);
    } catch {
      return {
        captured: false,
        skippedReason: 'file_missing',
        file: null,
        version: null,
        prunedVersions: [],
      };
    }

    if (!lstat.isFile()) {
      return {
        captured: false,
        skippedReason: 'not_regular_file',
        file: null,
        version: null,
        prunedVersions: [],
      };
    }

    const nowIso = this.nowFn().toISOString();
    const status = session.lifecycleState === 'archived' ? 'archived' : 'active';

    if (config.maxHistoryVersions !== 0 && lstat.size > config.maxVersionFileSizeBytes) {
      const tracked = this.db.upsertTrackedFile({
        tool: session.tool,
        sessionId: session.sessionId,
        relPath,
        absPath: resolvedFile,
        sizeBytes: lstat.size,
        status,
        now: nowIso,
      });
      return {
        captured: false,
        skippedReason: 'exceeds_max_version_size',
        file: tracked,
        version: null,
        prunedVersions: [],
      };
    }

    const contentHash = sha256FileSync(resolvedFile);
    const tracked = this.db.upsertTrackedFile({
      tool: session.tool,
      sessionId: session.sessionId,
      relPath,
      absPath: resolvedFile,
      contentHash,
      sizeBytes: lstat.size,
      status,
      now: nowIso,
    });

    if (config.maxHistoryVersions === 0) {
      return { captured: false, reason: 'versioning_disabled', skippedReason: 'versioning_disabled',
        file: tracked, version: null, prunedVersions: [] };
    }

    const latestActive = this.db.getLatestActiveVersion(tracked.id);
    if (latestActive && latestActive.contentHash === contentHash) {
      const pruned = this.pruneExcessVersions(
        session,
        tracked,
        config.maxHistoryVersions,
        nowIso,
      );
      return {
        captured: false,
        skippedReason: 'unchanged',
        file: tracked,
        version: latestActive,
        prunedVersions: pruned,
      };
    }

    const versionNo = this.db.getNextVersionNo(tracked.id);
    const tsMs = this.nowFn().getTime();
    const versionDir = this.getVersionsDir(session, relPath);
    const snapshotPath = path.join(versionDir, `v${versionNo}_${tsMs}`);

    copyFileAtomic(resolvedFile, snapshotPath);

    const created = this.db.addFileVersion({
      fileId: tracked.id,
      versionNo,
      snapshotPath,
      contentHash,
      sizeBytes: lstat.size,
      createdAt: nowIso,
    });

    const prunedVersions = this.pruneExcessVersions(
      session,
      tracked,
      config.maxHistoryVersions,
      nowIso,
    );

    return {
      captured: true,
      file: tracked,
      version: created,
      prunedVersions,
    };
  }

  pruneExcessVersions(
    session: SessionRecord,
    file: TrackedFileRecord,
    maxHistoryVersions: number,
    nowIso = this.nowFn().toISOString(),
  ): FileVersionRecord[] {
    const keepLimit = Math.max(0, Math.floor(maxHistoryVersions));
    const activeVersions = this.db.listFileVersions(file.id, { includePruned: false });
    const pruned: FileVersionRecord[] = [];

    while (activeVersions.length > keepLimit) {
      const oldest = activeVersions.shift()!;
      try {
        fs.rmSync(oldest.snapshotPath, { force: true });
      } catch {
        // Best-effort removal if snapshot was already removed externally.
      }
      this.db.markVersionPruned(oldest.id, nowIso);
      this.db.recordCleanupAction({
        actionType: 'prune_version',
        triggerSource: 'rule_auto',
        tool: session.tool,
        sessionId: session.sessionId,
        sourcePath: oldest.snapshotPath,
        targetPath: null,
        status: 'completed',
        detail: {
          ruleName: `超历史版本上限（保留最近 ${keepLimit} 版）`,
          fileId: file.id,
          relPath: file.relPath,
          versionId: oldest.id,
          versionNo: oldest.versionNo,
          contentHash: oldest.contentHash,
        },
        createdAt: nowIso,
      });
      pruned.push({ ...oldest, prunedAt: nowIso });
    }

    return pruned;
  }

  /**
   * Restores a historical version snapshot. Defaults to collision-safe restore
   * (preserving any existing file at targetPath) unless `overwrite: true` is passed.
   */
  restoreVersion(
    versionId: number,
    options?: { overwrite?: boolean; now?: Date },
  ): RestoreVersionResult {
    const version = this.db.getFileVersionById(versionId);
    if (!version) {
      throw new Error(`File version not found: ${versionId}`);
    }
    if (version.prunedAt !== null) {
      throw new Error(`File version ${versionId} has already been pruned`);
    }
    if (!fs.existsSync(version.snapshotPath)) {
      throw new Error(`Snapshot file missing on disk: ${version.snapshotPath}`);
    }

    const file = this.db.getTrackedFileById(version.fileId);
    if (!file) {
      throw new Error(`Tracked file ${version.fileId} not found for version ${versionId}`);
    }
    const session = this.db.getSession(file.tool, file.sessionId);
    if (!session) {
      throw new Error(`Session ${file.tool}/${file.sessionId} not found`);
    }

    const workspaceDir =
      session.lifecycleState === 'archived' && session.archivePath
        ? session.archivePath
        : session.workspacePath;
    if (!workspaceDir) {
      throw new Error(`Session ${file.tool}/${file.sessionId} has no active/archive workspace`);
    }

    const requestedPath = path.join(workspaceDir, ...file.relPath.split('/'));
    const containment = this.policy.checkPathInsideWorkspace(requestedPath, workspaceDir, session);
    if (!containment.allowed) {
      throw new Error(
        `Refusing version restore outside managed workspace: ${containment.reasons.join(', ')}`,
      );
    }

    const now = options?.now ?? this.nowFn();
    const restoredPath = options?.overwrite
      ? requestedPath
      : resolveCollisionSafePath(requestedPath, now);

    copyFileAtomic(version.snapshotPath, restoredPath);

    return {
      version,
      file,
      requestedPath,
      restoredPath,
      collided: restoredPath !== requestedPath,
    };
  }
}
