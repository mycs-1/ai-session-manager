import { nativeHelper } from './native-helper.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface TrashResult {
  originalPath: string;
  trashPath: string;
}

export interface RestoreResult {
  trashPath: string;
  requestedPath: string;
  restoredPath: string;
  collided: boolean;
}

export interface TrashBackend {
  trash(targetPath: string): Promise<TrashResult>;
  restore(trashPath: string, originalPath: string): Promise<RestoreResult>;
}

// Using Swift Foundation FileManager.trashItem(at:resultingItemURL:) because JXA Ref()
// segfaults on macOS 27.0.1 and TCC denies directory listing of ~/.Trash.
const SWIFT_TRASH_SCRIPT = `
import Foundation
guard let rawPath = ProcessInfo.processInfo.environment["AI_SM_TRASH_SRC"], !rawPath.isEmpty else {
  fputs("missing AI_SM_TRASH_SRC\\n", stderr)
  exit(2)
}
let src = URL(fileURLWithPath: rawPath)
var resulting: NSURL?
do {
  try FileManager.default.trashItem(at: src, resultingItemURL: &resulting)
} catch {
  fputs("\\(error.localizedDescription)\\n", stderr)
  exit(1)
}
guard let out = resulting?.path, !out.isEmpty else {
  fputs("trashItem did not return resultingItemURL\\n", stderr)
  exit(3)
}
print(out)
`;

export function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function formatCompactTimestamp(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, (m) => `${m.slice(1, 4)}Z`);
}

/**
 * Returns `requestedPath` if unoccupied, otherwise generates a non-colliding sibling
 * with a timestamp suffix (preserving file extension) so existing content is never overwritten.
 */
export function resolveCollisionSafePath(requestedPath: string, now = new Date()): string {
  if (!pathExistsOrSymlink(requestedPath)) {
    return requestedPath;
  }

  const dir = path.dirname(requestedPath);
  const base = path.basename(requestedPath);
  let isDir = false;
  try {
    isDir = fs.lstatSync(requestedPath).isDirectory();
  } catch {
    isDir = false;
  }

  const ext = isDir ? '' : path.extname(base);
  const stem = ext && ext !== base ? base.slice(0, -ext.length) : base;
  const stamp = formatCompactTimestamp(now);

  let candidate = path.join(dir, `${stem}.restored-${stamp}${ext}`);
  let counter = 1;
  while (pathExistsOrSymlink(candidate)) {
    candidate = path.join(dir, `${stem}.restored-${stamp}-${counter}${ext}`);
    counter += 1;
  }
  return candidate;
}

/**
 * Moves a file or directory without overwriting target; falls back to copy+remove on EXDEV.
 */
export function movePathSafely(sourcePath: string, targetPath: string): void {
  if (!pathExistsOrSymlink(sourcePath)) {
    throw new Error(`Source path does not exist: ${sourcePath}`);
  }
  if (pathExistsOrSymlink(targetPath)) {
    throw new Error(`Refusing to overwrite existing destination: ${targetPath}`);
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  try {
    fs.renameSync(sourcePath, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') throw err;
    fs.cpSync(sourcePath, targetPath, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      force: false,
      errorOnExist: true,
    });
    fs.rmSync(sourcePath, { recursive: true, force: true });
  }
}

export async function restoreFromTrash(
  trashPath: string,
  originalPath: string,
  now = new Date(),
): Promise<RestoreResult> {
  const resolvedTrash = path.resolve(trashPath);
  const resolvedOriginal = path.resolve(originalPath);
  if (!pathExistsOrSymlink(resolvedTrash)) {
    throw new Error(`Trash item not found: ${resolvedTrash}`);
  }

  fs.mkdirSync(path.dirname(resolvedOriginal), { recursive: true });
  const destination = resolveCollisionSafePath(resolvedOriginal, now);
  movePathSafely(resolvedTrash, destination);

  return {
    trashPath: resolvedTrash,
    requestedPath: resolvedOriginal,
    restoredPath: destination,
    collided: destination !== resolvedOriginal,
  };
}

export class MacOSTrashBackend implements TrashBackend {
  private readonly swiftBinary: string;
  private readonly timeoutMs: number;

  constructor(options?: { swiftBinary?: string; timeoutMs?: number }) {
    this.swiftBinary = options?.swiftBinary ?? '/usr/bin/swift';
    // First run compiles the Swift script via the JIT; 15s is too tight on cold/sandboxed hosts.
    this.timeoutMs = options?.timeoutMs ?? 60000;
  }

  async trash(targetPath: string): Promise<TrashResult> {
    const resolved = path.resolve(targetPath);
    if (!pathExistsOrSymlink(resolved)) {
      throw new Error(`Cannot trash missing path: ${resolved}`);
    }
    // ~/.cache can be read-only on sandboxed hosts; keep the Swift module cache writable.
    const moduleCache = path.join(os.tmpdir(), `ai-sm-swift-cache-${process.getuid?.() ?? 0}`);
    const helper = this.swiftBinary === '/usr/bin/swift' ? nativeHelper() : undefined;
    const { stdout } = await execFileAsync(helper ?? this.swiftBinary, helper ? ['trash'] : ['-module-cache-path', moduleCache, '-e', SWIFT_TRASH_SCRIPT], {
      env: { ...process.env, AI_SM_TRASH_SRC: resolved },
      timeout: this.timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const trashPath = helper ? JSON.parse(stdout).trashedPath : stdout.trim();
    if (typeof trashPath !== 'string' || !path.isAbsolute(trashPath)) {
      throw new Error(`macOS trashItem returned empty resulting path for: ${resolved}`);
    }
    return {
      originalPath: resolved,
      trashPath,
    };
  }

  async restore(trashPath: string, originalPath: string): Promise<RestoreResult> {
    return restoreFromTrash(trashPath, originalPath);
  }
}

export class SandboxTrashBackend implements TrashBackend {
  readonly trashRootDir: string;

  constructor(trashRootDir: string) {
    this.trashRootDir = path.resolve(trashRootDir);
  }

  async trash(targetPath: string): Promise<TrashResult> {
    const resolved = path.resolve(targetPath);
    if (!pathExistsOrSymlink(resolved)) {
      throw new Error(`Cannot trash missing path: ${resolved}`);
    }
    fs.mkdirSync(this.trashRootDir, { recursive: true });
    const preferred = path.join(this.trashRootDir, path.basename(resolved));
    const trashPath = resolveCollisionSafePath(preferred);
    movePathSafely(resolved, trashPath);
    return {
      originalPath: resolved,
      trashPath,
    };
  }

  async restore(trashPath: string, originalPath: string): Promise<RestoreResult> {
    return restoreFromTrash(trashPath, originalPath);
  }
}

export class TrashService {
  private readonly backend: TrashBackend;

  constructor(backend?: TrashBackend) {
    this.backend = backend ?? new MacOSTrashBackend();
  }

  trash(targetPath: string): Promise<TrashResult> {
    return this.backend.trash(targetPath);
  }

  restore(trashPath: string, originalPath: string): Promise<RestoreResult> {
    return this.backend.restore(trashPath, originalPath);
  }
}
