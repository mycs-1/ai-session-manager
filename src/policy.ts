import fs from 'node:fs';
import path from 'node:path';
import type {
  FileReferenceRecord,
  PolicyDecision,
  ResolvedConfig,
  SessionRecord,
  TrackedFileRecord,
} from './types.js';

export const SESSION_META_FILENAME = '.session-meta.json';
const MAX_SYMLINK_DEPTH = 40;

export class SymlinkCycleError extends Error {
  readonly targetPath: string;
  constructor(targetPath: string) {
    super(`Symlink cycle or excessive link depth detected: ${targetPath}`);
    this.name = 'SymlinkCycleError';
    this.targetPath = targetPath;
  }
}

export function isSafeSessionId(sessionId: string): boolean {
  if (!sessionId || sessionId.trim() !== sessionId) return false;
  if (sessionId === '.' || sessionId === '..') return false;
  if (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('\0')) return false;
  if (sessionId.includes('..')) return false;
  return true;
}

/**
 * Resolves realpath even when the leaf or intermediate ancestors are dangling symlinks
 * or do not yet exist. Detects symlink loops via visited tracking + max depth and throws
 * SymlinkCycleError so callers can fail closed.
 */
export function resolveRealpathSafe(
  targetPath: string,
  visited: Set<string> = new Set(),
  depth = 0,
): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new SymlinkCycleError(targetPath);
  }
  const abs = path.resolve(targetPath);
  if (visited.has(abs)) {
    throw new SymlinkCycleError(abs);
  }
  visited.add(abs);

  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new SymlinkCycleError(abs);
    }
  }

  const tail: string[] = [];
  let current = abs;
  while (true) {
    let lst: fs.Stats | null = null;
    try {
      lst = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new SymlinkCycleError(current);
      }
      lst = null;
    }

    if (lst?.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(current);
      const resolvedLink = path.resolve(path.dirname(current), linkTarget);
      const expanded = tail.length > 0 ? path.join(resolvedLink, ...tail) : resolvedLink;
      return resolveRealpathSafe(expanded, visited, depth + 1);
    }

    if (lst !== null) {
      try {
        const realAncestor = fs.realpathSync(current);
        return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
          throw new SymlinkCycleError(current);
        }
        // Ancestor component above `current` may still contain a symlink; keep walking up.
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return tail.length > 0 ? path.join(current, ...tail) : current;
    }
    tail.unshift(path.basename(current));
    current = parent;
  }
}

export function isStrictlyInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function normalizePosixRelPath(relPath: string): string {
  return relPath
    .split(path.sep)
    .join('/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizePosixRelPath(pattern.trim());
  let regex = '^';
  let i = 0;
  while (i < norm.length) {
    if (norm.startsWith('/**/', i)) {
      regex += '(?:/.*)?/';
      i += 4;
      continue;
    }
    if (i === 0 && norm.startsWith('**/', i)) {
      regex += '(?:.*/)?';
      i += 3;
      continue;
    }
    if (norm.slice(i) === '/**') {
      regex += '(?:/.*)?';
      i += 3;
      continue;
    }
    if (norm.startsWith('**', i)) {
      regex += '.*';
      i += 2;
      continue;
    }
    const ch = norm[i]!;
    if (ch === '*') {
      regex += '[^/]*';
    } else if (ch === '?') {
      regex += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

export function matchesGlob(relPath: string, pattern: string): boolean {
  if (!pattern.trim()) return false;
  const normalized = normalizePosixRelPath(relPath);
  if (!normalized) return false;
  return globToRegExp(pattern).test(normalized);
}

export function matchesProtectedGlobs(relPath: string, globs: readonly string[]): string | null {
  for (const pattern of globs) {
    if (matchesGlob(relPath, pattern)) {
      return pattern;
    }
  }
  return null;
}

export interface ManagedWorkspaceCheck {
  valid: boolean;
  reasons: string[];
  resolvedDir?: string;
}

/**
 * Verifies that `dirPath` is genuinely a managed session workspace located at
 * `<tierRoot>/(active|archive)/<tool>/<sessionId>` (or a `.restored-*` collision sibling),
 * never project root, tier root, or a symlink pointing outside the tier root.
 */
export function verifyManagedWorkspaceDir(
  dirPath: string | null | undefined,
  session: SessionRecord,
  expectedBucket?: 'active' | 'archive',
): ManagedWorkspaceCheck {
  const reasons: string[] = [];
  if (!isSafeSessionId(session.sessionId)) {
    reasons.push('invalid_session_id');
  }
  if (!session.tierRoot) {
    reasons.push('missing_tier_root');
  }
  if (!dirPath) {
    reasons.push('missing_workspace_path');
  }
  if (reasons.length > 0) {
    return { valid: false, reasons };
  }

  let realTierRoot: string;
  let realDir: string;
  const lexicalDir = path.resolve(dirPath!);
  try {
    realTierRoot = resolveRealpathSafe(session.tierRoot!);
    realDir = resolveRealpathSafe(lexicalDir);
  } catch (err) {
    if (err instanceof SymlinkCycleError) {
      return { valid: false, reasons: ['symlink_loop'] };
    }
    throw err;
  }

  if (session.projectRoot) {
    try {
      const realProjectRoot = resolveRealpathSafe(session.projectRoot);
      if (realDir === realProjectRoot || lexicalDir === path.resolve(session.projectRoot)) {
        reasons.push('target_is_project_root');
      }
    } catch (err) {
      if (err instanceof SymlinkCycleError) {
        reasons.push('symlink_loop');
      } else {
        throw err;
      }
    }
  }
  if (realDir === realTierRoot) {
    reasons.push('target_is_tier_root');
  }

  try {
    if (fs.lstatSync(lexicalDir).isSymbolicLink()) {
      reasons.push('workspace_is_symlink');
    }
  } catch {
    // Non-existent dir is allowed for planning checks; lexical + parent realpath still validated below.
  }

  const allowedParents = expectedBucket
    ? [path.join(realTierRoot, expectedBucket, session.tool)]
    : [
        path.join(realTierRoot, 'active', session.tool),
        path.join(realTierRoot, 'archive', session.tool),
      ];

  const parentDir = path.dirname(realDir);
  const baseName = path.basename(realDir);
  const expectedBaseMatches =
    baseName === session.sessionId || baseName.startsWith(`${session.sessionId}.restored-`);

  if (!allowedParents.includes(parentDir) || !expectedBaseMatches) {
    reasons.push('outside_managed_workspace_layout');
  }

  return {
    valid: reasons.length === 0,
    reasons,
    resolvedDir: realDir,
  };
}

export interface FileDeletionPolicyInput {
  session: SessionRecord;
  workspaceDir: string;
  targetPath: string;
  file: TrackedFileRecord | null;
  config: Pick<ResolvedConfig, 'protectedGlobs'>;
  activeReferences: readonly FileReferenceRecord[];
}

export interface SessionDeletionClassification {
  sessionAllowed: boolean;
  sessionReasons: string[];
  canTrashWholeDir: boolean;
  resolvedWorkspaceDir?: string;
  trashableFiles: Array<{ file: TrackedFileRecord; absPath: string; relPath: string }>;
  blockedFiles: Array<{
    absPath: string;
    relPath: string;
    file: TrackedFileRecord | null;
    reasons: string[];
  }>;
}

export class PolicyGuard {
  /**
   * Checks that `targetPath` is strictly inside `workspaceDir` (both lexically and after realpath)
   * and that `workspaceDir` itself is a valid managed session workspace.
   */
  checkPathInsideWorkspace(
    targetPath: string,
    workspaceDir: string,
    session: SessionRecord,
  ): PolicyDecision {
    const reasons: string[] = [];
    const wsCheck = verifyManagedWorkspaceDir(workspaceDir, session);
    if (!wsCheck.valid || !wsCheck.resolvedDir) {
      return { allowed: false, reasons: [...wsCheck.reasons] };
    }

    const realWorkspace = wsCheck.resolvedDir;
    const lexicalWorkspace = path.resolve(workspaceDir);
    const lexicalTarget = path.resolve(targetPath);
    let realTarget: string;
    try {
      realTarget = resolveRealpathSafe(lexicalTarget);
    } catch (err) {
      if (err instanceof SymlinkCycleError) {
        return { allowed: false, reasons: ['symlink_loop'] };
      }
      throw err;
    }

    if (
      !isStrictlyInsideDir(lexicalWorkspace, lexicalTarget) &&
      !isStrictlyInsideDir(realWorkspace, lexicalTarget)
    ) {
      reasons.push('outside_managed_workspace');
    }
    if (!isStrictlyInsideDir(realWorkspace, realTarget)) {
      reasons.push('symlink_or_realpath_escape');
    }

    if (session.projectRoot) {
      try {
        const realProject = resolveRealpathSafe(session.projectRoot);
        if (realTarget === realProject) {
          reasons.push('target_is_project_root');
        }
      } catch (err) {
        if (err instanceof SymlinkCycleError) {
          reasons.push('symlink_loop');
        } else {
          throw err;
        }
      }
    }

    return {
      allowed: reasons.length === 0,
      reasons,
      resolvedPath: realTarget,
    };
  }

  canArchiveSession(session: SessionRecord): PolicyDecision {
    const reasons: string[] = [];
    if (session.managementState !== 'managed') {
      reasons.push('legacy_unmanaged');
    }
    if (session.isRunning) {
      reasons.push('session_running');
    }
    const wsCheck = verifyManagedWorkspaceDir(session.workspacePath, session, 'active');
    if (!wsCheck.valid && (session.workspacePath !== null || session.archivePath !== null || session.lifecycleState === 'trashed')) {
      reasons.push(...wsCheck.reasons);
    }
    return {
      allowed: reasons.length === 0,
      reasons,
      resolvedPath: wsCheck.resolvedDir,
    };
  }

  canUnarchiveSession(session: SessionRecord): PolicyDecision {
    const reasons: string[] = [];
    if (session.managementState !== 'managed') {
      reasons.push('legacy_unmanaged');
    }
    if (session.isRunning) {
      reasons.push('session_running');
    }
    const wsCheck = verifyManagedWorkspaceDir(session.archivePath, session, 'archive');
    if (!wsCheck.valid && (session.workspacePath !== null || session.archivePath !== null || session.lifecycleState === 'trashed')) {
      reasons.push(...wsCheck.reasons);
    }
    return {
      allowed: reasons.length === 0,
      reasons,
      resolvedPath: wsCheck.resolvedDir,
    };
  }

  canTrashFile(input: FileDeletionPolicyInput): PolicyDecision {
    const reasons: string[] = [];
    const { session, workspaceDir, targetPath, file, config, activeReferences } = input;

    if (session.managementState !== 'managed') {
      reasons.push('legacy_unmanaged');
    }
    if (session.isRunning) {
      reasons.push('session_running');
    }

    const containment = this.checkPathInsideWorkspace(targetPath, workspaceDir, session);
    if (!containment.allowed) {
      reasons.push(...containment.reasons);
    }

    if (!file) {
      reasons.push('unregistered_file');
    } else {
      if (file.protected) {
        reasons.push('file_protected');
      }
      const matchedGlob = matchesProtectedGlobs(file.relPath, config.protectedGlobs);
      if (matchedGlob) {
        reasons.push(`protected_glob:${matchedGlob}`);
      }
    }

    if (activeReferences.length > 0) {
      reasons.push('active_cross_session_reference');
    }

    return {
      allowed: reasons.length === 0,
      reasons,
      resolvedPath: containment.resolvedPath,
    };
  }

  /**
   * Classifies every file inside a managed session directory before trashing.
   * If ANY file inside is protected, matches protectedGlobs, has active cross-session refs,
   * is unregistered in `tracked_files`, or escapes via symlink, `canTrashWholeDir` is false
   * so only verified `trashableFiles` may be individually trashed while blocked files stay intact.
   */
  classifySessionDeletion(params: {
    session: SessionRecord;
    workspaceDir: string;
    config: Pick<ResolvedConfig, 'protectedGlobs'>;
    trackedFiles: readonly TrackedFileRecord[];
    getActiveReferences: (file: TrackedFileRecord) => FileReferenceRecord[];
    diskFiles: ReadonlyArray<{ absPath: string; relPath: string }>;
  }): SessionDeletionClassification {
    const sessionReasons: string[] = [];
    const { session, workspaceDir, config, trackedFiles, getActiveReferences, diskFiles } = params;

    if (session.managementState !== 'managed') {
      sessionReasons.push('legacy_unmanaged');
    }
    if (session.isRunning) {
      sessionReasons.push('session_running');
    }

    const wsCheck = verifyManagedWorkspaceDir(workspaceDir, session);
    if (!wsCheck.valid) {
      sessionReasons.push(...wsCheck.reasons);
    }

    if (sessionReasons.length > 0) {
      return {
        sessionAllowed: false,
        sessionReasons,
        canTrashWholeDir: false,
        resolvedWorkspaceDir: wsCheck.resolvedDir,
        trashableFiles: [],
        blockedFiles: [],
      };
    }

    const trackedByRel = new Map<string, TrackedFileRecord>();
    for (const tf of trackedFiles) {
      trackedByRel.set(normalizePosixRelPath(tf.relPath), tf);
    }

    const trashableFiles: Array<{ file: TrackedFileRecord; absPath: string; relPath: string }> = [];
    const blockedFiles: Array<{
      absPath: string;
      relPath: string;
      file: TrackedFileRecord | null;
      reasons: string[];
    }> = [];

    for (const entry of diskFiles) {
      const normRel = normalizePosixRelPath(entry.relPath);
      if (normRel === SESSION_META_FILENAME) continue;

      const file = trackedByRel.get(normRel) ?? null;
      const refs = file ? getActiveReferences(file) : [];
      const decision = this.canTrashFile({
        session,
        workspaceDir,
        targetPath: entry.absPath,
        file,
        config,
        activeReferences: refs,
      });

      if (decision.allowed && file) {
        trashableFiles.push({ file, absPath: entry.absPath, relPath: normRel });
      } else {
        blockedFiles.push({
          absPath: entry.absPath,
          relPath: normRel,
          file,
          reasons: decision.reasons,
        });
      }
    }

    return {
      sessionAllowed: true,
      sessionReasons: [],
      canTrashWholeDir: blockedFiles.length === 0,
      resolvedWorkspaceDir: wsCheck.resolvedDir,
      trashableFiles,
      blockedFiles,
    };
  }
}
