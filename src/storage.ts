import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeSessionId, normalizePosixRelPath, SESSION_META_FILENAME } from './policy.js';
import { movePathSafely, pathExistsOrSymlink, resolveCollisionSafePath } from './trash.js';
import type { ResolvedConfig, SessionMetaFile, SessionRecord, ToolName } from './types.js';

export interface ProvisionedWorkspace {
  tierRoot: string;
  workspacePath: string;
  metaPath: string;
  symlinkPath: string;
  gitExcludeUpdated: boolean;
}

export interface MoveWorkspaceResult {
  sourcePath: string;
  targetPath: string;
  collided: boolean;
  symlinkPath: string;
}

export interface DiskFileEntry {
  absPath: string;
  relPath: string;
  isSymlink: boolean;
}

export function sanitizeTitleSlug(title?: string | null): string {
  if (!title || !title.trim()) return 'untitled';
  const cleaned = title
    .trim()
    .replace(/[\/\\:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return 'untitled';
  return cleaned.slice(0, 48).replace(/-+$/g, '') || 'untitled';
}

export function getShortSessionId(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (safe.length >= 6) return safe.slice(0, 8);
  return crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
}

/**
 * Resolves the Git exclude file path for both standard repositories (.git directory)
 * and Git worktrees (.git file pointing via gitdir/commondir).
 */
export function resolveGitExcludePath(projectRoot: string): string | null {
  const dotGitPath = path.join(projectRoot, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotGitPath);
  } catch {
    return null;
  }

  if (st.isDirectory()) {
    return path.join(dotGitPath, 'info', 'exclude');
  }

  if (st.isFile()) {
    try {
      const content = fs.readFileSync(dotGitPath, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (!match?.[1]) return null;
      const gitDir = path.resolve(projectRoot, match[1].trim());
      const commonDirFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonDirFile)) {
        const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim();
        if (commonRel) {
          return path.join(path.resolve(gitDir, commonRel), 'info', 'exclude');
        }
      }
      return path.join(gitDir, 'info', 'exclude');
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Idempotently appends `.ai-sessions/` to `.git/info/exclude` without modifying `.gitignore`.
 */
export function ensureGitInfoExclude(projectRoot: string): {
  updated: boolean;
  excludePath: string | null;
} {
  const excludePath = resolveGitExcludePath(projectRoot);
  if (!excludePath) {
    return { updated: false, excludePath: null };
  }

  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes('.ai-sessions/') || lines.includes('.ai-sessions')) {
    return { updated: false, excludePath };
  }

  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  fs.writeFileSync(excludePath, `${prefix}.ai-sessions/\n`, 'utf8');
  return { updated: true, excludePath };
}

/**
 * Lists files inside `workspaceDir` recursively without following directory symlinks.
 */
export function listWorkspaceFilesRecursive(workspaceDir: string): DiskFileEntry[] {
  const results: DiskFileEntry[] = [];
  if (!fs.existsSync(workspaceDir)) return results;

  const walk = (currentDir: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = normalizePosixRelPath(path.relative(workspaceDir, fullPath));
      if (relPath === SESSION_META_FILENAME) continue;

      if (entry.isSymbolicLink()) {
        results.push({ absPath: fullPath, relPath, isSymlink: true });
      } else if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        results.push({ absPath: fullPath, relPath, isSymlink: false });
      }
    }
  };

  walk(workspaceDir);
  return results;
}

export class StorageManager {
  private readonly nowFn: () => Date;

  constructor(nowFn: () => Date = () => new Date()) {
    this.nowFn = nowFn;
  }

  getActiveWorkspacePath(tierRoot: string, tool: ToolName, sessionId: string): string {
    if (!isSafeSessionId(sessionId)) {
      throw new Error(`Unsafe sessionId rejected: ${sessionId}`);
    }
    return path.join(tierRoot, 'active', tool, sessionId);
  }

  getArchiveWorkspacePath(tierRoot: string, tool: ToolName, sessionId: string): string {
    if (!isSafeSessionId(sessionId)) {
      throw new Error(`Unsafe sessionId rejected: ${sessionId}`);
    }
    return path.join(tierRoot, 'archive', tool, sessionId);
  }

  writeSessionMeta(workspaceDir: string, meta: SessionMetaFile): string {
    fs.mkdirSync(workspaceDir, { recursive: true });
    const metaPath = path.join(workspaceDir, SESSION_META_FILENAME);
    const tmpPath = `${metaPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, metaPath);
    return metaPath;
  }

  /**
   * Synchronizes `<tierRoot>/by-title/<tool>/<slug>__<shortId>` symlink to point to `physicalDir`
   * without ever renaming or moving the physical session directory.
   * Passing `physicalDir = null` removes the symlink (e.g. after trashing).
   */
  syncByTitleSymlink(
    tierRoot: string,
    tool: ToolName,
    sessionId: string,
    title: string | null | undefined,
    physicalDir: string | null,
  ): string {
    const byTitleToolDir = path.join(tierRoot, 'by-title', tool);
    const shortId = getShortSessionId(sessionId);
    const suffix = `__${shortId}`;
    const desiredName = `${sanitizeTitleSlug(title)}${suffix}`;
    const desiredPath = path.join(byTitleToolDir, desiredName);

    // Never follow a redirected by-title directory when removing links.
    if (physicalDir === null && fs.existsSync(byTitleToolDir) &&
        fs.realpathSync(byTitleToolDir) !== path.join(fs.realpathSync(tierRoot), 'by-title', tool)) return desiredPath;
    if (fs.existsSync(byTitleToolDir)) {
      for (const name of fs.readdirSync(byTitleToolDir)) {
        if (!name.endsWith(suffix)) continue;
        const entryPath = path.join(byTitleToolDir, name);
        if (physicalDir === null || name !== desiredName) {
          try {
            if (fs.lstatSync(entryPath).isSymbolicLink()) {
              const target = path.resolve(byTitleToolDir, fs.readlinkSync(entryPath));
              if (physicalDir === null && !['active', 'archive'].some(bucket =>
                path.dirname(target) === path.resolve(tierRoot, bucket, tool) &&
                (path.basename(target) === sessionId || path.basename(target).startsWith(`${sessionId}.restored-`)))) continue;
              fs.unlinkSync(entryPath);
            }
          } catch {
            // Ignore already-removed stale symlink.
          }
        }
      }
    }

    if (!physicalDir) {
      return desiredPath;
    }

    fs.mkdirSync(byTitleToolDir, { recursive: true });
    const relativeTarget = path.relative(byTitleToolDir, physicalDir);

    if (pathExistsOrSymlink(desiredPath)) {
      try {
        const st = fs.lstatSync(desiredPath);
        if (st.isSymbolicLink()) {
          const currentTarget = fs.readlinkSync(desiredPath);
          if (currentTarget === relativeTarget) {
            return desiredPath;
          }
          fs.unlinkSync(desiredPath);
        }
      } catch {
        // Proceed to recreate symlink.
      }
    }

    fs.symlinkSync(relativeTarget, desiredPath, 'dir');
    return desiredPath;
  }

  provisionWorkspace(params: {
    tool: ToolName;
    sessionId: string;
    resolvedConfig: ResolvedConfig;
    title?: string | null;
    createdAt?: string;
  }): ProvisionedWorkspace {
    const { tool, sessionId, resolvedConfig, title } = params;
    const tierRoot = resolvedConfig.tierRoot;
    const workspacePath = this.getActiveWorkspacePath(tierRoot, tool, sessionId);
    fs.mkdirSync(workspacePath, { recursive: true });

    const ts = this.nowFn().toISOString();
    const metaPath = this.writeSessionMeta(workspacePath, {
      tool,
      session_id: sessionId,
      title: title ?? null,
      project_root: resolvedConfig.projectRoot,
      created_at: params.createdAt ?? ts,
      updated_at: ts,
    });

    const symlinkPath = this.syncByTitleSymlink(tierRoot, tool, sessionId, title, workspacePath);

    let gitExcludeUpdated = false;
    if (resolvedConfig.isProjectScoped && resolvedConfig.projectRoot) {
      gitExcludeUpdated = ensureGitInfoExclude(resolvedConfig.projectRoot).updated;
    }

    return {
      tierRoot,
      workspacePath,
      metaPath,
      symlinkPath,
      gitExcludeUpdated,
    };
  }

  archiveWorkspace(session: SessionRecord): MoveWorkspaceResult {
    if (!session.tierRoot || !session.workspacePath) {
      throw new Error(`Session ${session.tool}/${session.sessionId} lacks workspace to archive`);
    }
    const preferredArchive = this.getArchiveWorkspacePath(
      session.tierRoot,
      session.tool,
      session.sessionId,
    );
    const targetPath = resolveCollisionSafePath(preferredArchive, this.nowFn());
    movePathSafely(session.workspacePath, targetPath);

    const symlinkPath = this.syncByTitleSymlink(
      session.tierRoot,
      session.tool,
      session.sessionId,
      session.title,
      targetPath,
    );

    return {
      sourcePath: session.workspacePath,
      targetPath,
      collided: targetPath !== preferredArchive,
      symlinkPath,
    };
  }

  unarchiveWorkspace(session: SessionRecord): MoveWorkspaceResult {
    if (!session.tierRoot || !session.archivePath) {
      throw new Error(`Session ${session.tool}/${session.sessionId} lacks archivePath to restore`);
    }
    const preferredActive = this.getActiveWorkspacePath(
      session.tierRoot,
      session.tool,
      session.sessionId,
    );
    const targetPath = resolveCollisionSafePath(preferredActive, this.nowFn());
    movePathSafely(session.archivePath, targetPath);

    const symlinkPath = this.syncByTitleSymlink(
      session.tierRoot,
      session.tool,
      session.sessionId,
      session.title,
      targetPath,
    );

    return {
      sourcePath: session.archivePath,
      targetPath,
      collided: targetPath !== preferredActive,
      symlinkPath,
    };
  }
}
