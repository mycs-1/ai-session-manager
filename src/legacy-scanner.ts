import { batchCheckFlocks as flockBatch, lockPidActive } from './native-helper.js';
import { SqliteSnapshot } from './sqlite-snapshot.js';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseAnnotationPbtxt } from './adapters/antigravity.js';
import { inspectWorktree, type GitCommandResult } from './adapters/codex.js';
import { expandHome, isBlacklistedRoot, type ConfigManager } from './config.js';
import type { RegistryDB } from './db.js';
import {
  isSafeSessionId,
  isStrictlyInsideDir,
  matchesProtectedGlobs,
  normalizePosixRelPath,
  resolveRealpathSafe,
  SESSION_META_FILENAME,
  SymlinkCycleError,
} from './policy.js';
import { pathExistsOrSymlink, TrashService } from './trash.js';
import {
  ALL_TOOLS,
  type CleanupActionRecord,
  type GlobalConfig,
  type LegacyOrphanConfidence,
  type LegacyOrphanFile,
  type LegacyOrphanFileKind,
  type LegacyOrphanItem,
  type LegacyOrphanScanResult,
  type LegacyTrashResult,
  type LegacyTrashSelection,
  type LegacyTrashSkippedItem,
  type SessionMetaFile,
  type ToolAdapter,
  type ToolName,
} from './types.js';

const execFileAsync = promisify(execFile);

const MAX_STAT_DEPTH = 16;
const MAX_STAT_ENTRIES = 10_000;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_LIVE_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_LINES = 10_000;
const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const MAX_DSH_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_DSH_CWD_ENTRIES = 200;

const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TRAILING_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const AGY_RESERVED_BRAIN_NAMES = new Set(['tempmediaStorage', 'tmp', 'cache']);
const AGY_CONV_FILE_RE = /^([^./\\]+?)\.(?:pb|db|db-wal|db-shm)$/;

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'mcp_agy-fast_fast_apply_edits',
]);

const PATH_ARG_KEYS = [
  'Path',
  'TargetFile',
  'file_path',
  'path',
  'filePath',
  'AbsolutePath',
  'targetPath',
] as const;

const SYSTEM_SUBTREE_BLACKLIST = [
  '/System',
  '/Library',
  '/Applications',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/dev',
] as const;

export interface LegacyScannerOptions {
  configManager: ConfigManager;
  db?: RegistryDB;
  adapters?: readonly ToolAdapter[];
  trash?: TrashService;
  homeDir?: string;
  now?: () => Date;
  antigravityDataDir?: string;
  codexDataDir?: string;
  dshDataDir?: string;
  rpcTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  isPidAlive?: (pid: number) => boolean;
  isLockHeld?: (lockPath: string) => Promise<boolean>;
  gitRunner?: (args: string[], cwd: string) => Promise<GitCommandResult>;
  antigravityRpcListIds?: () => Promise<Set<string> | null>;
  extraProjectRoots?: readonly string[];
}

interface ToolLiveState {
  authoritative: boolean;
  liveIds: Set<string>;
  parentMap: Map<string, string>;
  activeLocks: Set<string>;
}

interface CandidateDraft {
  tool: ToolName;
  sessionId: string;
  title: string | null;
  projectRoot: string | null;
  lastModifiedMs: number | null;
  filesByRealPath: Map<string, LegacyOrphanFile>;
}

interface PathStatsResult {
  isDirectory: boolean;
  sizeBytes: number;
  mtimeMs: number;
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

async function defaultGitRunner(args: string[], cwd: string): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: string | number };
    return {
      ok: false,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
    };
  }
}

function safeRealpathOrResolve(p: string): string {
  const abs = path.resolve(p);
  try {
    return resolveRealpathSafe(abs);
  } catch {
    return abs;
  }
}

function isSameOrInside(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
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

function hasLiveAncestor(
  id: string,
  liveIds: ReadonlySet<string>,
  parentMap: ReadonlyMap<string, string>,
): boolean {
  const visited = new Set<string>();
  let cur: string | undefined = id;
  while (cur && !visited.has(cur)) {
    if (liveIds.has(cur)) return true;
    visited.add(cur);
    cur = parentMap.get(cur);
  }
  return false;
}

const directoryStats = new Map<string,{key:string; result:PathStatsResult}>();
function computePathStats(targetPath: string, fresh = false): PathStatsResult | null {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(targetPath);
  } catch {
    return null;
  }

  if (!rootStat.isDirectory()) {
    return {
      isDirectory: false,
      sizeBytes: rootStat.size,
      mtimeMs: rootStat.mtimeMs,
    };
  }

  let totalBytes = 0;
  const key = rootStat.ino + ':' + rootStat.mtimeMs;
  const cached = directoryStats.get(targetPath);
  if (!fresh && cached?.key === key) return cached.result;
  let maxMtimeMs = rootStat.mtimeMs;
  let visitedCount = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: targetPath, depth: 0 }];

  while (stack.length > 0 && visitedCount < MAX_STAT_ENTRIES) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (visitedCount >= MAX_STAT_ENTRIES) break;
      visitedCount += 1;
      const fullPath = path.join(current.dir, entry.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (current.depth < MAX_STAT_DEPTH) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else {
        totalBytes += st.size;
      }
    }
  }

  const result = {isDirectory:true,sizeBytes:totalBytes,mtimeMs:maxMtimeMs};
  directoryStats.set(targetPath,{key,result});
  return result;
}

function toIsoOrNull(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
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

function readSessionMetaTitleAndRoot(dirPath: string): { title: string | null; projectRoot: string | null } {
  const metaPath = path.join(dirPath, SESSION_META_FILENAME);
  try {
    if (!fs.existsSync(metaPath)) return { title: null, projectRoot: null };
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<SessionMetaFile>;
    return {
      title: typeof parsed.title === 'string' && parsed.title.trim().length > 0 ? parsed.title.trim() : null,
      projectRoot:
        typeof parsed.project_root === 'string' && parsed.project_root.trim().length > 0
          ? parsed.project_root.trim()
          : null,
    };
  } catch {
    return { title: null, projectRoot: null };
  }
}

function extractDshProjTitle(rawTitle: unknown): string | null {
  if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) return rawTitle.trim();
  if (rawTitle && typeof rawTitle === 'object') {
    const obj = rawTitle as Record<string, unknown>;
    if (typeof obj.val === 'string' && obj.val.trim().length > 0) return obj.val.trim();
    if (obj.val && typeof obj.val === 'object') {
      const inner = obj.val as Record<string, unknown>;
      const candidate = inner.title ?? inner.text ?? inner.value;
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
    }
  }
  return null;
}

function extractParentIdFromDshObj(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const rec = obj as Record<string, unknown>;
  const directKeys = [
    'parentSessionId',
    'parent_session_id',
    'parentId',
    'rootSessionId',
    'originSessionId',
  ] as const;
  for (const key of directKeys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  const origin = rec.origin;
  if (typeof origin === 'string' && origin.trim().length > 0) {
    const m = origin.match(UUID_GLOBAL_RE);
    if (m?.[0]) return m[0];
    if (isSafeSessionId(origin.trim()) && origin.trim().length >= 4) {
      return origin.trim();
    }
  } else if (origin && typeof origin === 'object') {
    const nested = extractParentIdFromDshObj(origin);
    if (nested) return nested;
    const sid = (origin as Record<string, unknown>).sessionId;
    if (typeof sid === 'string' && sid.trim().length > 0) return sid.trim();
  }
  return null;
}

function normalizeToolCallName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const colonIdx = trimmed.lastIndexOf(':');
  return (colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed).toLowerCase();
}

function extractPathsFromArgs(args: unknown, out: Set<string>): void {
  if (!args || typeof args !== 'object') return;
  const rec = args as Record<string, unknown>;
  for (const key of PATH_ARG_KEYS) {
    const val = rec[key];
    if (typeof val === 'string' && path.isAbsolute(val) && !val.includes('\0') && val.length <= 4096) {
      out.add(val);
    }
  }
  if (Array.isArray(rec.edits)) {
    const baseCwd = typeof rec.cwd === 'string' && path.isAbsolute(rec.cwd) ? rec.cwd : null;
    for (const item of rec.edits) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      const raw = e.filePath ?? e.path ?? e.Path;
      if (typeof raw === 'string' && !raw.includes('\0') && raw.length <= 4096) {
        if (path.isAbsolute(raw)) out.add(raw);
        else if (baseCwd) out.add(path.resolve(baseCwd, raw));
      }
    }
  }
}

/**
 * Bounded streaming JSONL scanner that skips oversized lines cleanly without allocating them in RAM
 * and never retains or logs transcript text/secrets — returning only absolute filesystem paths.
 */
async function scanTranscriptJsonlPaths(
  transcriptPath: string,
  options: { maxBytes: number; collectAllReferenced: boolean },
): Promise<{ writtenPaths: Set<string>; referencedPaths: Set<string> }> {
  const writtenPaths = new Set<string>();
  const referencedPaths = new Set<string>();

  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(transcriptPath, 'r');
  } catch {
    return { writtenPaths, referencedPaths };
  }

  const processLine = (line: string) => {
    if (!line || line.length < 4) return;
    if (
      !line.includes('tool_calls') &&
      !line.includes('write_file') &&
      !line.includes('edit_file') &&
      !line.includes('write_to_file') &&
      !line.includes('replace_file_content') &&
      !line.includes('"Path"') &&
      !line.includes('"TargetFile"') &&
      !line.includes('"file_path"') &&
      !line.includes('"path"')
    ) {
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(line) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      return;
    }

    const calls: Array<{ name: unknown; args: unknown }> = [];
    if (Array.isArray(parsed.tool_calls)) {
      for (const tc of parsed.tool_calls) {
        if (tc && typeof tc === 'object') {
          const obj = tc as Record<string, unknown>;
          calls.push({ name: obj.name ?? obj.tool, args: obj.args ?? obj.arguments ?? obj.input });
        }
      }
    }
    if (typeof parsed.tool === 'string' || typeof parsed.name === 'string') {
      calls.push({
        name: parsed.tool ?? parsed.name,
        args: parsed.args ?? parsed.arguments ?? parsed.input ?? parsed,
      });
    }

    for (const call of calls) {
      const normName = normalizeToolCallName(call.name);
      if (WRITE_TOOL_NAMES.has(normName)) {
        extractPathsFromArgs(call.args, writtenPaths);
        if (options.collectAllReferenced) {
          extractPathsFromArgs(call.args, referencedPaths);
        }
      } else if (options.collectAllReferenced) {
        extractPathsFromArgs(call.args, referencedPaths);
      }
    }
  };

  try {
    const chunkBuf = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
    let totalRead = 0;
    let lineCount = 0;
    let lineChunks: Buffer[] = [];
    let currentLineBytes = 0;
    let skippingLine = false;

    while (totalRead < options.maxBytes && lineCount < MAX_TRANSCRIPT_LINES) {
      const toRead = Math.min(TRANSCRIPT_CHUNK_BYTES, options.maxBytes - totalRead);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;

      let start = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (chunkBuf[i] === 0x0a) {
          if (!skippingLine) {
            const sliceLen = i - start;
            if (currentLineBytes + sliceLen <= MAX_TRANSCRIPT_LINE_BYTES) {
              if (sliceLen > 0) {
                lineChunks.push(Buffer.from(chunkBuf.subarray(start, i)));
              }
              const lineStr = Buffer.concat(lineChunks).toString('utf8').trim();
              processLine(lineStr);
            }
          }
          lineChunks = [];
          currentLineBytes = 0;
          skippingLine = false;
          lineCount += 1;
          start = i + 1;
          if (lineCount >= MAX_TRANSCRIPT_LINES) break;
        }
      }

      if (start < bytesRead && !skippingLine && lineCount < MAX_TRANSCRIPT_LINES) {
        const rem = bytesRead - start;
        if (currentLineBytes + rem > MAX_TRANSCRIPT_LINE_BYTES) {
          lineChunks = [];
          currentLineBytes = 0;
          skippingLine = true;
        } else {
          lineChunks.push(Buffer.from(chunkBuf.subarray(start, bytesRead)));
          currentLineBytes += rem;
        }
      }
    }

    if (!skippingLine && lineChunks.length > 0 && lineCount < MAX_TRANSCRIPT_LINES) {
      processLine(Buffer.concat(lineChunks).toString('utf8').trim());
    }
  } finally {
    try {
      await fh.close();
    } catch {
      // ignore close error
    }
  }

  return { writtenPaths, referencedPaths };
}

function matchesAnyProtectedGlob(
  realFilePath: string,
  protectedGlobs: readonly string[],
  projectRoot?: string | null,
): string | null {
  if (protectedGlobs.length === 0) return null;

  if (projectRoot) {
    const realProject = safeRealpathOrResolve(projectRoot);
    if (isStrictlyInsideDir(realProject, realFilePath)) {
      const rel = normalizePosixRelPath(path.relative(realProject, realFilePath));
      const matched = matchesProtectedGlobs(rel, protectedGlobs);
      if (matched) return matched;
    }
  }

  // Also test every trailing path suffix so deliverables/**, assets/**, public/** are enforced
  // even when projectRoot is unknown or nested.
  const normPosix = normalizePosixRelPath(realFilePath);
  const segments = normPosix.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const suffix = segments.slice(i).join('/');
    const matched = matchesProtectedGlobs(suffix, protectedGlobs);
    if (matched) return matched;
  }

  return null;
}

function hasAncestorGitMarker(filePath: string): boolean {
  let dir = path.dirname(filePath);
  for (let depth = 0; depth < 32; depth++) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

function findNearestGitRoot(startPath: string): string | null {
  let dir = fs.existsSync(startPath) && fs.lstatSync(startPath).isDirectory()
    ? startPath
    : path.dirname(startPath);
  for (let depth = 0; depth < 32; depth++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function findLatestCodexStateDb(codexDataDir: string): string | null {
  if (!fs.existsSync(codexDataDir)) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(codexDataDir);
  } catch {
    return null;
  }
  const matches: Array<{ num: number; file: string }> = [];
  for (const name of entries) {
    const m = /^state_(\d+)\.sqlite$/.exec(name);
    if (m) matches.push({ num: Number(m[1]), file: name });
  }
  matches.sort((a, b) => b.num - a.num);
  return matches[0] ? path.join(codexDataDir, matches[0].file) : null;
}

function readCodexRolloutHeader(filePath: string): {
  id: string | null;
  parentId: string | null;
  cwd: string | null;
  title: string | null;
  timestampMs: number | null;
} {
  if (!filePath.endsWith('.jsonl')) {
    return { id: null, parentId: null, cwd: null, title: null, timestampMs: null };
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(32 * 1024);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n').slice(0, 5);
    let id: string | null = null;
    let parentId: string | null = null;
    let cwd: string | null = null;
    let title: string | null = null;
    let timestampMs: number | null = null;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const payload =
          parsed.payload && typeof parsed.payload === 'object'
            ? (parsed.payload as Record<string, unknown>)
            : parsed;
        if (!id) {
          const cand = payload.id ?? payload.session_id ?? parsed.id ?? parsed.session_id;
          if (typeof cand === 'string' && cand.trim().length > 0) id = cand.trim();
        }
        if (!parentId) {
          const pCand =
            payload.parent_thread_id ??
            payload.attached_thread_parent_id ??
            payload.parent_session_id ??
            payload.parent_id ??
            parsed.parent_thread_id ??
            parsed.parent_session_id;
          if (typeof pCand === 'string' && pCand.trim().length > 0) parentId = pCand.trim();
        }
        if (!cwd && typeof payload.cwd === 'string' && payload.cwd.trim().length > 0) {
          cwd = payload.cwd.trim();
        }
        if (!title) {
          const t = payload.title ?? payload.name ?? parsed.title ?? parsed.name;
          if (typeof t === 'string' && t.trim().length > 0) title = t.trim();
        }
        if (timestampMs === null) {
          timestampMs = parseTimestampMs(payload.timestamp ?? parsed.timestamp);
        }
      } catch {
        // Ignore truncated last line in 32KB header sample.
      }
    }
    return { id, parentId, cwd, title, timestampMs };
  } catch {
    return { id: null, parentId: null, cwd: null, title: null, timestampMs: null };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function extractCodexIdsFromRolloutFilename(filename: string): {
  primaryId: string | null;
  parentId: string | null;
  allIds: string[];
} {
  const stripped = filename.replace(/\.jsonl(?:\.(?:gz|zst|zstd))?$/i, '');
  if (!stripped || stripped === filename) {
    return { primaryId: null, parentId: null, allIds: [] };
  }

  const allIds: string[] = [];
  const pushUnique = (val: string | null | undefined) => {
    if (val && val.trim().length > 0 && !allIds.includes(val.trim())) {
      allIds.push(val.trim());
    }
  };

  // Match all UUIDs in filename (e.g. rollout-<ts>-<parentUuid>_<subUuid>.jsonl.zst)
  const uuids = stripped.match(UUID_GLOBAL_RE) ?? [];
  for (const u of uuids) pushUnique(u);

  let primaryId: string | null = null;
  let parentId: string | null = null;

  if (uuids.length >= 2) {
    parentId = uuids[0] ?? null;
    primaryId = uuids[uuids.length - 1] ?? null;
  } else if (uuids.length === 1) {
    primaryId = uuids[0] ?? null;
  }

  // Also handle non-UUID stems like rollout-2026-01-01T00-00-00-<parentId>_<subId> or <id>
  const rolloutPrefix = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)$/.exec(stripped);
  const body = rolloutPrefix?.[1] ?? stripped;
  if (!primaryId) {
    const underscoreIdx = body.indexOf('_');
    if (underscoreIdx > 0 && underscoreIdx < body.length - 1) {
      const left = body.slice(0, underscoreIdx);
      const right = body.slice(underscoreIdx + 1);
      parentId = left;
      primaryId = right;
      pushUnique(left);
      pushUnique(right);
    } else {
      primaryId = body;
    }
  }
  pushUnique(body);
  if (primaryId) pushUnique(primaryId);
  if (parentId) pushUnique(parentId);

  return { primaryId, parentId, allIds };
}

export class LegacyOrphanScanner {
  private readonly configManager: ConfigManager;
  private readonly db?: RegistryDB;
  private readonly adapters: readonly ToolAdapter[];
  private readonly trash: TrashService;
  private readonly homeDir: string;
  private readonly nowFn: () => Date;
  private readonly antigravityDataDirOverride?: string;
  private readonly codexDataDirOverride?: string;
  private readonly dshDataDirOverride?: string;
  private readonly rpcTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly isLockHeldFn?: (lockPath: string) => Promise<boolean>;
  private readonly gitRunner: (args: string[], cwd: string) => Promise<GitCommandResult>;
  private readonly antigravityRpcListIds?: () => Promise<Set<string> | null>;
  private readonly extraProjectRoots: readonly string[];

  constructor(options: LegacyScannerOptions) {
    this.configManager = options.configManager;
    this.db = options.db;
    this.adapters = options.adapters ?? [];
    this.trash = options.trash ?? new TrashService();
    this.homeDir = path.resolve(options.homeDir ?? options.configManager.homeDir ?? os.homedir());
    this.nowFn = options.now ?? (() => new Date());
    this.antigravityDataDirOverride = options.antigravityDataDir;
    this.codexDataDirOverride = options.codexDataDir;
    this.dshDataDirOverride = options.dshDataDir;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 2500;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.isPidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
    this.isLockHeldFn = options.isLockHeld;
    this.gitRunner = options.gitRunner ?? defaultGitRunner;
    this.antigravityRpcListIds = options.antigravityRpcListIds;
    this.extraProjectRoots = options.extraProjectRoots ?? [];
  }

  private getToolDataDirs(cfg: GlobalConfig): Record<ToolName, string> {
    return {
      antigravity: path.resolve(
        this.antigravityDataDirOverride ??
          cfg.antigravity.dataDir ??
          path.join(this.homeDir, '.gemini', 'antigravity'),
      ),
      codex: path.resolve(
        this.codexDataDirOverride ?? cfg.codex.dataDir ?? path.join(this.homeDir, '.codex'),
      ),
      dsh: path.resolve(
        this.dshDataDirOverride ?? cfg.dsh.dataDir ?? path.join(this.homeDir, '.dsh'),
      ),
    };
  }

  private async checkLocks(
    candidates: Array<{ id: string; lockPath: string }>,
  ): Promise<Set<string>> {
    const active = new Set<string>();
    const existing = candidates.filter((c) => fs.existsSync(c.lockPath));
    if (existing.length === 0) return active;

    if (this.isLockHeldFn) {
      for (const c of existing) {
        try {
          if (await this.isLockHeldFn(c.lockPath)) active.add(c.id);
        } catch {
          // ignore
        }
      }
      return active;
    }

    const held = await batchCheckFlocks(
      existing.map((c) => c.lockPath),
      this.isPidAliveFn,
    );
    for (const c of existing) {
      if (held.has(c.lockPath)) active.add(c.id);
    }
    return active;
  }

  private transcripts = new Map<string,{key:string; value:Awaited<ReturnType<typeof scanTranscriptJsonlPaths>>}>();
  private async scanTranscript(file:string, options:Parameters<typeof scanTranscriptJsonlPaths>[1]) {
    const st = fs.lstatSync(file,{throwIfNoEntry:false});
    const key = [st?.ino,st?.mtimeMs,st?.size,options.maxBytes,options.collectAllReferenced].join(':');
    const old = this.transcripts.get(file);
    if (old?.key === key) return old.value;
    const value = await scanTranscriptJsonlPaths(file,options);
    this.transcripts.set(file,{key,value}); return value;
  }
  private rpcCache?: {key:string; at:number; value:ReturnType<LegacyOrphanScanner['fetchAntigravityRpc']>};
  private listAntigravityLiveRpc(dir:string, fresh=false) {
    const key = [dir,...['annotations','conversation_summaries.db'].map(f=>fs.statSync(path.join(dir,f),{throwIfNoEntry:false})?.mtimeMs)].join(':');
    if (fresh || !this.rpcCache || this.rpcCache.key !== key || Date.now()-this.rpcCache.at >= 30000)
      this.rpcCache = {key,at:Date.now(),value:this.fetchAntigravityRpc(dir)};
    return this.rpcCache.value;
  }
  private async fetchAntigravityRpc(agyDataDir: string): Promise<{
    available: boolean;
    liveIds: Set<string>;
    parentMap: Map<string, string>;
    cwds: Set<string>;
  }> {
    if (this.antigravityRpcListIds) {
      try {
        const ids = await this.antigravityRpcListIds();
        if (ids !== null) {
          return {
            available: true,
            liveIds: new Set(ids),
            parentMap: new Map(),
            cwds: new Set(),
          };
        }
      } catch {
        // Fall back to DB if RPC override throws.
      }
      return { available: false, liveIds: new Set(), parentMap: new Map(), cwds: new Set() };
    }

    const daemonDir = path.join(agyDataDir, 'daemon');
    if (!fs.existsSync(daemonDir)) {
      return { available: false, liveIds: new Set(), parentMap: new Map(), cwds: new Set() };
    }

    let hubFiles: string[];
    try {
      hubFiles = fs.readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/.test(f));
    } catch {
      return { available: false, liveIds: new Set(), parentMap: new Map(), cwds: new Set() };
    }

    const hubs: Array<{ httpPort: number; token: string; mtimeMs: number }> = [];
    for (const file of hubFiles) {
      const fullPath = path.join(daemonDir, file);
      try {
        const st = fs.statSync(fullPath);
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as {
          pid?: unknown;
          httpPort?: unknown;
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
          hubs.push({ httpPort: parsed.httpPort, token: token, mtimeMs: st.mtimeMs });
        }
      } catch {
        // ignore malformed hub file
      }
    }
    hubs.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const hub of hubs) {
      try {
        const liveIds = new Set<string>();
        const parentMap = new Map<string, string>();
        const cwds = new Set<string>();
        let pageToken: string | undefined;

        for (let page = 0; page < 100; page++) {
          const res = await this.fetchImpl(
            `http://127.0.0.1:${hub.httpPort}/product.v1.ConversationService/ListConversations`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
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
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as {
            conversations?: Array<Record<string, unknown>>;
            nextPageToken?: string;
          };
          for (const raw of body.conversations ?? []) {
            const id = String(raw.id ?? raw.conversationId ?? '');
            if (!id) continue;
            liveIds.add(id);
            const metadata = (raw.metadata ?? {}) as Record<string, unknown>;
            const parent =
              metadata.parentConversationId ??
              raw.parentConversationId ??
              metadata.rootConversationId ??
              raw.rootConversationId;
            if (typeof parent === 'string' && parent.trim().length > 0 && parent !== id) {
              parentMap.set(id, parent.trim());
            }
            const cwd = parseWorkspaceUris(
              metadata.workspaceUris ?? metadata.workspaces ?? raw.workspaceUris ?? raw.workspaces,
            );
            if (cwd) cwds.add(cwd);
          }
          if (!body.nextPageToken) break;
          pageToken = body.nextPageToken;
        }
        return { available: true, liveIds, parentMap, cwds };
      } catch {
        // Try next alive hub without leaking token.
      }
    }

    return { available: false, liveIds: new Set(), parentMap: new Map(), cwds: new Set() };
  }

  private readAntigravityDb(agyDataDir: string): {
    readable: boolean;
    summaryIds: Set<string>;
    runningIds: Set<string>;
    parentMap: Map<string, string>;
    metaById: Map<string, { title: string | null; cwd: string | null; lastModifiedMs: number | null }>;
  } {
    const dbPath = path.join(agyDataDir, 'conversation_summaries.db');
    const summaryIds = new Set<string>();
    const runningIds = new Set<string>();
    const parentMap = new Map<string, string>();
    const metaById = new Map<
      string,
      { title: string | null; cwd: string | null; lastModifiedMs: number | null }
    >();

    if (!fs.existsSync(dbPath)) {
      return { readable: false, summaryIds, runningIds, parentMap, metaById };
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_summaries'")
        .get() as { name?: string } | undefined;
      if (!table?.name) {
        return { readable: false, summaryIds, runningIds, parentMap, metaById };
      }

      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      if (!cols.has('conversation_id')) {
        return { readable: false, summaryIds, runningIds, parentMap, metaById };
      }

      const desired = [
        'conversation_id',
        'title',
        'workspace_uris',
        'status',
        'not_fully_idle',
        'parent_conversation_id',
        'last_modified_time',
      ];
      const selected = desired.filter((c) => cols.has(c));
      const rows = db
        .prepare(`SELECT ${selected.join(', ')} FROM conversation_summaries`)
        .all() as Array<Record<string, unknown>>;

      for (const row of rows) {
        const id = String(row.conversation_id ?? '');
        if (!id) continue;
        summaryIds.add(id);
        const parent = row.parent_conversation_id;
        if (typeof parent === 'string' && parent.trim().length > 0 && parent.trim() !== id) {
          parentMap.set(id, parent.trim());
        }
        if (row.status === 'CASCADE_RUN_STATUS_RUNNING' || Number(row.not_fully_idle ?? 0) === 1) {
          runningIds.add(id);
        }
        metaById.set(id, {
          title: typeof row.title === 'string' && row.title.trim().length > 0 ? row.title.trim() : null,
          cwd: parseWorkspaceUris(row.workspace_uris),
          lastModifiedMs: parseTimestampMs(row.last_modified_time),
        });
      }

      // Read conversation_parents table if present for ancestor chain protection.
      const parentsTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_parents'")
        .get() as { name?: string } | undefined;
      if (parentsTable?.name) {
        const pCols = new Set(
          (db.prepare('PRAGMA table_info(conversation_parents)').all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        const childCol = pCols.has('conversation_id') ? 'conversation_id' : null;
        const parentCol = pCols.has('parent_id')
          ? 'parent_id'
          : pCols.has('parent_conversation_id')
            ? 'parent_conversation_id'
            : null;
        if (childCol && parentCol) {
          const pRows = db
            .prepare(`SELECT ${childCol} AS cid, ${parentCol} AS pid FROM conversation_parents`)
            .all() as Array<{ cid?: unknown; pid?: unknown }>;
          for (const pr of pRows) {
            const cid = typeof pr.cid === 'string' ? pr.cid.trim() : '';
            const pid = typeof pr.pid === 'string' ? pr.pid.trim() : '';
            if (cid && pid && cid !== pid) {
              parentMap.set(cid, pid);
            }
          }
        }
      }

      return { readable: true, summaryIds, runningIds, parentMap, metaById };
    } catch {
      return { readable: false, summaryIds, runningIds, parentMap, metaById };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  private projectFiles = new Map<string,{key:string; info:{filePath:string; cwd:string|null; title:string|null; createdAtMs:number|null; parentId:string|null}; paths:string[]; ids:Set<string>}>();
  private readDshState(dshDataDir: string): {
    authoritative: boolean;
    liveIds: Set<string>;
    parentMap: Map<string, string>;
    projCacheById: Map<
      string,
      {
        filePath: string;
        cwd: string | null;
        title: string | null;
        createdAtMs: number | null;
        parentId: string | null;
      }
    >;
    sessionDirsById: Map<string, { dirPath: string; lockPath: string | null }>;
    liveCwds: Set<string>;
    liveReferencedPaths: Set<string>;
  } {
    const liveIds = new Set<string>();
    const parentMap = new Map<string, string>();
    const projCacheById = new Map<
      string,
      {
        filePath: string;
        cwd: string | null;
        title: string | null;
        createdAtMs: number | null;
        parentId: string | null;
      }
    >();
    const sessionDirsById = new Map<string, { dirPath: string; lockPath: string | null }>();
    const liveCwds = new Set<string>();
    const liveReferencedPaths = new Set<string>();

    const wsPath = path.join(dshDataDir, 'storages', 'workspace.json');
    if (!fs.existsSync(wsPath)) {
      return {
        authoritative: false,
        liveIds,
        parentMap,
        projCacheById,
        sessionDirsById,
        liveCwds,
        liveReferencedPaths,
      };
    }

    try {
      const ws = JSON.parse(fs.readFileSync(wsPath, 'utf8')) as {
        unit?: { name?: unknown };
        global?: { archivedSessionIds?: unknown; pinnedSessionIds?: unknown };
        tables?: { workspaces?: unknown };
      };
      if (
        ws?.unit?.name !== 'workspace' ||
        !Array.isArray(ws?.global?.archivedSessionIds) ||
        !ws?.tables?.workspaces ||
        typeof ws.tables.workspaces !== 'object' ||
        Array.isArray(ws.tables.workspaces)
      ) {
        return {
          authoritative: false,
          liveIds,
          parentMap,
          projCacheById,
          sessionDirsById,
          liveCwds,
          liveReferencedPaths,
        };
      }

      for (const id of ws.global.archivedSessionIds) {
        if (typeof id === 'string' && id.trim().length > 0) liveIds.add(id.trim());
      }
      if (Array.isArray(ws.global.pinnedSessionIds)) {
        for (const id of ws.global.pinnedSessionIds) {
          if (typeof id === 'string' && id.trim().length > 0) liveIds.add(id.trim());
        }
      }
      for (const entry of Object.values(ws.tables.workspaces as Record<string, unknown>)) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as { path?: unknown; sessionIds?: unknown };
        if (typeof e.path === 'string' && e.path.trim().length > 0) {
          liveCwds.add(e.path.trim());
        }
        if (Array.isArray(e.sessionIds)) {
          for (const id of e.sessionIds) {
            if (typeof id === 'string' && id.trim().length > 0) liveIds.add(id.trim());
          }
        }
      }
    } catch {
      return {
        authoritative: false,
        liveIds,
        parentMap,
        projCacheById,
        sessionDirsById,
        liveCwds,
        liveReferencedPaths,
      };
    }

    // Scan ~/.dsh/storages/session_projcache/sessions/*.json
    const projDir = path.join(dshDataDir, 'storages', 'session_projcache', 'sessions');
    const liveProjRawTexts: Array<{ liveId: string; ids:Set<string> }> = [];
    if (fs.existsSync(projDir)) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(projDir).filter((f) => f.endsWith('.json'));
      } catch {
        files = [];
      }
      for (const file of files) {
        const id = file.slice(0, -'.json'.length);
        const fullPath = path.join(projDir, file);
        try {
          const st = fs.statSync(fullPath);
          const key = `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
          const prior = this.projectFiles.get(fullPath);
          let entry = prior;
          if (!entry || entry.key !== key) {
          const raw = fs.readFileSync(fullPath,'utf8');
          const parsed = JSON.parse(raw) as {
            record?: {
              identity?: Record<string, unknown>;
              rows?: Record<string, unknown>;
            };
          };
          const identity = parsed.record?.identity;
          const rows = parsed.record?.rows;
          const cwd =
            typeof identity?.cwd === 'string' && identity.cwd.trim().length > 0
              ? identity.cwd.trim()
              : null;
          const title = extractDshProjTitle(rows?.title);
          const createdAtMs = parseTimestampMs(identity?.createdAt);

          const subRow = rows?.subagent as Record<string, unknown> | undefined;
          const subVal =
            subRow?.val && typeof subRow.val === 'object'
              ? (subRow.val as Record<string, unknown>)
              : undefined;
          const subIdent =
            subVal?.identity && typeof subVal.identity === 'object'
              ? (subVal.identity as Record<string, unknown>)
              : undefined;

          const parentId =
            extractParentIdFromDshObj(identity) ??
            extractParentIdFromDshObj(subRow) ??
            extractParentIdFromDshObj(subVal) ??
            extractParentIdFromDshObj(subIdent);

          // Copy short tokens out of the JSON: V8 substring views otherwise retain the entire project file.
          const ids = new Set<string>(), paths = new Set<string>();
          for (const m of raw.matchAll(/"((?:\\.|[^"\\])*)"/g)) {
            const value = m[1]!;
            if (value.startsWith('/') && value.length >= 4 && value.length <= 1025 && !/[\\\n\0]/.test(value))
              paths.add(Buffer.from(value).toString());
            else if (value.length >= 6 && value.length <= 255 && isSafeSessionId(value))
              ids.add(Buffer.from(value).toString());
          }
          entry = {key,info:{filePath:fullPath,cwd,title,createdAtMs,parentId},paths:[...paths],ids};
          this.projectFiles.set(fullPath,entry);
          }
          const {parentId,cwd} = entry.info;
          if (parentId && parentId !== id) {
            parentMap.set(id, parentId);
          }

          projCacheById.set(id, entry.info);

          if (liveIds.has(id)) {
            if (cwd) liveCwds.add(cwd);
            liveProjRawTexts.push({ liveId: id, ids:entry.ids });
            for (const candPath of entry.paths) {
              if (candPath && fs.existsSync(candPath)) {
                try {
                  if (fs.lstatSync(candPath).isFile()) {
                    liveReferencedPaths.add(safeRealpathOrResolve(candPath));
                  }
                } catch {
                  // ignore stat errors
                }
              }
            }
          }
        } catch {
          // ignore malformed projcache file
        }
      }
    }

    // Scan ~/.dsh/sessions/<encoded-cwd>/<id>/
    const sessionsRoot = path.join(dshDataDir, 'sessions');
    if (fs.existsSync(sessionsRoot)) {
      let encodedDirs: fs.Dirent[] = [];
      try {
        encodedDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      } catch {
        encodedDirs = [];
      }
      for (const enc of encodedDirs) {
        if (!enc.isDirectory() || enc.name.startsWith('.')) continue;
        const encPath = path.join(sessionsRoot, enc.name);
        let sessionEntries: fs.Dirent[] = [];
        try {
          sessionEntries = fs.readdirSync(encPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const s of sessionEntries) {
          if (!s.isDirectory() || s.name.startsWith('.')) continue;
          const sessionDir = path.join(encPath, s.name);
          const lockCandidate = path.join(sessionDir, 'session.lock');
          sessionDirsById.set(s.name, {
            dirPath: sessionDir,
            lockPath: fs.existsSync(lockCandidate) ? lockCandidate : null,
          });
        }
      }
    }

    // Link mnemon-* companion sessions and any subagent referenced inside live projcache JSONs
    // back to their parent session so live subagents are NEVER flagged as orphans.
    const allKnownIds = new Set<string>([
      ...liveIds,
      ...projCacheById.keys(),
      ...sessionDirsById.keys(),
    ]);
    for (const id of allKnownIds) {
      if (liveIds.has(id) || parentMap.has(id)) continue;

      if (id.startsWith('mnemon-')) {
        const uuids = id.match(UUID_GLOBAL_RE) ?? [];
        let linked = false;
        for (const u of uuids) {
          const sessionPrefixed = `session-${u}`;
          if (u !== id && allKnownIds.has(u)) {
            parentMap.set(id, u);
            linked = true;
            break;
          }
          if (sessionPrefixed !== id && allKnownIds.has(sessionPrefixed)) {
            parentMap.set(id, sessionPrefixed);
            linked = true;
            break;
          }
        }
        if (!linked) {
          // Support non-UUID test IDs like mnemon-review-<parentSessionId>
          for (const candidateParent of liveIds) {
            const bareParent = candidateParent.startsWith('session-')
              ? candidateParent.slice('session-'.length)
              : candidateParent;
            if (
              candidateParent.length >= 4 &&
              (id.endsWith(`-${candidateParent}`) ||
                id.includes(`-${candidateParent}-`) ||
                (bareParent.length >= 4 &&
                  (id.endsWith(`-${bareParent}`) || id.includes(`-${bareParent}-`))))
            ) {
              parentMap.set(id, candidateParent);
              break;
            }
          }
        }
      }

      if (!parentMap.has(id) && id.length >= 6) {
        for (const entry of liveProjRawTexts) {
          if (entry.ids.has(id)) {
            parentMap.set(id, entry.liveId);
            break;
          }
        }
      }
    }

    return {
      authoritative: true,
      liveIds,
      parentMap,
      projCacheById,
      sessionDirsById,
      liveCwds,
      liveReferencedPaths,
    };
  }

  private codexDb = new SqliteSnapshot<ReturnType<LegacyOrphanScanner['readCodexState']>>();
  private readCodexState(codexDataDir: string): {
    authoritative: boolean;
    liveIds: Set<string>;
    parentMap: Map<string, string>;
    liveRolloutRealPaths: Set<string>;
    liveWorktreeRealPaths: Set<string>;
    liveCwds: Set<string>;
  } {
    const liveIds = new Set<string>();
    const parentMap = new Map<string, string>();
    const liveRolloutRealPaths = new Set<string>();
    const liveWorktreeRealPaths = new Set<string>();
    const liveCwds = new Set<string>();

    const dbPath = findLatestCodexStateDb(codexDataDir);
    if (!dbPath || !fs.existsSync(dbPath)) {
      return {
        authoritative: false,
        liveIds,
        parentMap,
        liveRolloutRealPaths,
        liveWorktreeRealPaths,
        liveCwds,
      };
    }

    const worktreesRealDir = safeRealpathOrResolve(path.join(codexDataDir, 'worktrees'));
    try {
      return this.codexDb.read(dbPath, db => {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='threads'")
        .get() as { name?: string } | undefined;
      if (!table?.name) {
        return {
          authoritative: false,
          liveIds,
          parentMap,
          liveRolloutRealPaths,
          liveWorktreeRealPaths,
          liveCwds,
        };
      }

      const cols = new Set(
        (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      if (!cols.has('id')) {
        return {
          authoritative: false,
          liveIds,
          parentMap,
          liveRolloutRealPaths,
          liveWorktreeRealPaths,
          liveCwds,
        };
      }

      const desired = ['id', 'rollout_path', 'cwd', 'attached_thread_parent_id'];
      const selected = desired.filter((c) => cols.has(c));
      const rows = db
        .prepare(`SELECT ${selected.join(', ')} FROM threads`)
        .all() as Array<Record<string, unknown>>;

      for (const row of rows) {
        const id = String(row.id ?? '').trim();
        if (!id) continue;
        liveIds.add(id);

        if (typeof row.rollout_path === 'string' && row.rollout_path.trim().length > 0) {
          liveRolloutRealPaths.add(safeRealpathOrResolve(row.rollout_path.trim()));
        }
        if (typeof row.cwd === 'string' && row.cwd.trim().length > 0) {
          const cwd = row.cwd.trim();
          liveCwds.add(cwd);
          const realCwd = safeRealpathOrResolve(cwd);
          if (isStrictlyInsideDir(worktreesRealDir, realCwd)) {
            liveWorktreeRealPaths.add(realCwd);
          }
        }
        if (
          typeof row.attached_thread_parent_id === 'string' &&
          row.attached_thread_parent_id.trim().length > 0 &&
          row.attached_thread_parent_id.trim() !== id
        ) {
          parentMap.set(id, row.attached_thread_parent_id.trim());
        }
      }

      const edgesTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'")
        .get() as { name?: string } | undefined;
      if (edgesTable?.name) {
        try {
          const edges = db
            .prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges')
            .all() as Array<{ parent_thread_id?: unknown; child_thread_id?: unknown }>;
          for (const e of edges) {
            const p = typeof e.parent_thread_id === 'string' ? e.parent_thread_id.trim() : '';
            const c = typeof e.child_thread_id === 'string' ? e.child_thread_id.trim() : '';
            if (p && c && p !== c) parentMap.set(c, p);
          }
        } catch {
          // optional columns
        }
      }

      return {
        authoritative: true,
        liveIds,
        parentMap,
        liveRolloutRealPaths,
        liveWorktreeRealPaths,
        liveCwds,
      };
      });
    } catch {
      return {
        authoritative: false,
        liveIds,
        parentMap,
        liveRolloutRealPaths,
        liveWorktreeRealPaths,
        liveCwds,
      };
    }
  }

  private isExternalPathBlocked(
    candidatePath: string,
    cfg: GlobalConfig,
    toolDataDirs: Record<ToolName, string>,
    knownProjectRootsReal: ReadonlySet<string>,
  ): { blocked: boolean; realPath?: string; reason?: string } {
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(candidatePath);
    } catch {
      return { blocked: true, reason: 'path_missing' };
    }
    if (lstat.isSymbolicLink()) {
      return { blocked: true, reason: 'symlink_not_allowed' };
    }
    if (!lstat.isFile()) {
      return { blocked: true, reason: 'not_regular_file' };
    }

    let realPath: string;
    try {
      realPath = resolveRealpathSafe(candidatePath);
    } catch (err) {
      if (err instanceof SymlinkCycleError) {
        return { blocked: true, reason: 'symlink_loop' };
      }
      return { blocked: true, reason: 'realpath_error' };
    }

    if (knownProjectRootsReal.has(realPath)) {
      return { blocked: true, reason: 'target_is_project_root' };
    }

    if (isBlacklistedRoot(realPath, cfg.blacklistRoots, this.homeDir)) {
      return { blocked: true, reason: 'blacklisted_path' };
    }

    const strictBlockedSubtrees = [
      ...SYSTEM_SUBTREE_BLACKLIST,
      safeRealpathOrResolve(cfg.appDataDir),
      safeRealpathOrResolve(toolDataDirs.antigravity),
      safeRealpathOrResolve(toolDataDirs.codex),
      safeRealpathOrResolve(toolDataDirs.dsh),
      safeRealpathOrResolve(path.join(this.homeDir, '.gemini')),
      safeRealpathOrResolve(path.join(this.homeDir, '.codex')),
      safeRealpathOrResolve(path.join(this.homeDir, '.dsh')),
    ];
    for (const prefix of strictBlockedSubtrees) {
      if (isSameOrInside(prefix, realPath)) {
        return { blocked: true, reason: 'system_or_tool_internal_path' };
      }
    }

    const segments = realPath.split(path.sep);
    if (segments.includes('.git') || segments.includes('.ai-sessions')) {
      return { blocked: true, reason: 'internal_metadata_path' };
    }

    return { blocked: false, realPath };
  }

  private async isFileTrackedByGit(realFilePath: string, cache?: Map<string,Promise<Set<string> | null>>): Promise<boolean> {
    const dir = path.dirname(realFilePath);
    if (cache && this.gitRunner === defaultGitRunner) {
      const root = findNearestGitRoot(dir);
      if (root) {
        let result = cache.get(root);
        if (!result) {
          result = this.gitRunner(['ls-files','-z'],root).then(r => r.ok ? new Set(r.stdout.split('\0')) : null);
          cache.set(root,result);
        }
        const tracked = await result;
        return !tracked || tracked.has(path.relative(root,realFilePath));
      }
    }
    const base = path.basename(realFilePath);
    const res = await this.gitRunner(['ls-files', '--error-unmatch', '--', base], dir);
    if (res.ok) return true;

    // Fail closed if the file sits inside a git repository and the git command itself could not run.
    if (
      hasAncestorGitMarker(realFilePath) &&
      /ENOENT|ETIMEDOUT|spawn git/i.test(res.stderr)
    ) {
      return true;
    }
    return false;
  }

  private collectCandidateTierRoots(
    cfg: GlobalConfig,
    projectRoots: Iterable<string>,
  ): string[] {
    const out = new Set<string>();
    const addRoot = (dir: string | null | undefined) => {
      if (!dir || !dir.trim()) return;
      const abs = path.resolve(expandHome(dir, this.homeDir));
      if (fs.existsSync(abs)) {
        out.add(safeRealpathOrResolve(abs));
      }
    };

    addRoot(cfg.globalSessionsDir);

    const projectSet = new Set<string>();
    for (const p of projectRoots) {
      if (p && p.trim()) projectSet.add(p.trim());
    }
    for (const p of this.extraProjectRoots) {
      if (p && p.trim()) projectSet.add(p.trim());
    }
    if (this.db) {
      for (const s of this.db.listSessions()) {
        if (s.tierRoot) addRoot(s.tierRoot);
        if (s.projectRoot) projectSet.add(s.projectRoot);
      }
    }

    for (const pr of projectSet) {
      addRoot(path.join(pr, '.ai-sessions'));
    }

    return [...out];
  }

  private createOrGetDraft(
    drafts: Map<string, CandidateDraft>,
    tool: ToolName,
    sessionId: string,
  ): CandidateDraft {
    const key = `${tool}:${sessionId}`;
    let draft = drafts.get(key);
    if (!draft) {
      draft = {
        tool,
        sessionId,
        title: null,
        projectRoot: null,
        lastModifiedMs: null,
        filesByRealPath: new Map(),
      };
      drafts.set(key, draft);
    }
    return draft;
  }

  private addOrphanFile(
    draft: CandidateDraft,
    targetPath: string,
    confidence: LegacyOrphanConfidence,
    kind: LegacyOrphanFileKind,
    reasonZh: string,
  ): boolean {
    const absPath = path.resolve(targetPath);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(absPath);
    } catch {
      return false;
    }
    if (lstat.isSymbolicLink()) return false;

    const realPath = safeRealpathOrResolve(absPath);
    if (draft.filesByRealPath.has(realPath)) return false;

    const stats = computePathStats(absPath);
    if (!stats) return false;

    if (draft.lastModifiedMs === null || stats.mtimeMs > draft.lastModifiedMs) {
      draft.lastModifiedMs = stats.mtimeMs;
    }

    draft.filesByRealPath.set(realPath, {
      path: absPath,
      name: path.basename(absPath),
      isDirectory: stats.isDirectory,
      sizeBytes: stats.sizeBytes,
      confidence,
      kind,
      reasonZh,
      defaultSelected: confidence === 'high',
      lastModifiedAt: toIsoOrNull(stats.mtimeMs),
    });
    return true;
  }

  private collectLiveDbReferencedPaths(): {
    referencedPaths: Set<string>;
    protectedPaths: Set<string>;
  } {
    const referencedPaths = new Set<string>();
    const protectedPaths = new Set<string>();
    if (!this.db) return { referencedPaths, protectedPaths };

    const activeSessions = new Set<string>();
    for (const s of this.db.listSessions()) {
      if (s.lifecycleState !== 'trashed') {
        activeSessions.add(`${s.tool}:${s.sessionId}`);
      }
    }

    for (const tf of this.db.listTrackedFiles()) {
      const rp = safeRealpathOrResolve(tf.absPath);
      if (tf.protected) protectedPaths.add(rp);
      if (tf.status !== 'trashed' && activeSessions.has(`${tf.tool}:${tf.sessionId}`)) {
        referencedPaths.add(rp);
      }
      if (this.db.listActiveCrossSessionReferences(tf.id, tf.tool, tf.sessionId).length > 0) {
        referencedPaths.add(rp);
      }
    }

    return { referencedPaths, protectedPaths };
  }

  async scan(options?: { tool?: ToolName; verify?: boolean }): Promise<LegacyOrphanScanResult> {
    const cfg = this.configManager.getGlobalConfig();
    const toolDataDirs = this.getToolDataDirs(cfg);
    const requestedTools: ToolName[] = options?.tool ? [options.tool] : [...ALL_TOOLS];
    const requestedSet = new Set<ToolName>(requestedTools);

    // 1. Gather authoritative live state for all tools (cross-tool live refs & project roots).
    const [agyRpc, agyDb, dshState, codexState] = await Promise.all([
      this.listAntigravityLiveRpc(toolDataDirs.antigravity, options?.verify),
      Promise.resolve(this.readAntigravityDb(toolDataDirs.antigravity)),
      Promise.resolve(this.readDshState(toolDataDirs.dsh)),
      Promise.resolve(this.readCodexState(toolDataDirs.codex)),
    ]);

    // Check active locks per tool.
    const agyLockCandidates: Array<{ id: string; lockPath: string }> = [];
    const agyPresenceDir = path.join(toolDataDirs.antigravity, 'presence');
    if (fs.existsSync(agyPresenceDir)) {
      try {
        for (const f of fs.readdirSync(agyPresenceDir)) {
          if (!f.startsWith('.') && f.endsWith('.lock')) {
            agyLockCandidates.push({
              id: f.slice(0, -'.lock'.length),
              lockPath: path.join(agyPresenceDir, f),
            });
          }
        }
      } catch {
        // ignore
      }
    }

    const dshLockCandidates: Array<{ id: string; lockPath: string }> = [];
    for (const [id, info] of dshState.sessionDirsById.entries()) {
      if (info.lockPath) dshLockCandidates.push({ id, lockPath: info.lockPath });
    }

    const codexLockCandidates: Array<{ id: string; lockPath: string }> = [];
    const codexLocksDir = path.join(toolDataDirs.codex, 'thread-writer-locks');
    if (fs.existsSync(codexLocksDir)) {
      try {
        for (const f of fs.readdirSync(codexLocksDir)) {
          if (!f.startsWith('.') && f.endsWith('.lock')) {
            codexLockCandidates.push({
              id: f.slice(0, -'.lock'.length),
              lockPath: path.join(codexLocksDir, f),
            });
          }
        }
      } catch {
        // ignore
      }
    }

    const candidates = [...agyLockCandidates,...dshLockCandidates,...codexLockCandidates];
    const held = await this.checkLocks(candidates.map(c => ({...c,id:c.lockPath})));
    const active = (group: typeof candidates) => new Set(group.filter(c=>held.has(c.lockPath)).map(c=>c.id));
    const agyActiveLocks = active(agyLockCandidates), dshActiveLocks = active(dshLockCandidates), codexActiveLocks = active(codexLockCandidates);

    // Build Antigravity authoritative live state.
    const agyParentMap = new Map<string, string>(agyDb.parentMap);
    for (const [child, parent] of agyRpc.parentMap.entries()) {
      agyParentMap.set(child, parent);
    }
    const agyAuthoritative = agyRpc.available || agyDb.readable;
    const agyLiveIds = new Set<string>(agyRpc.available ? agyRpc.liveIds : agyDb.summaryIds);
    for (const runningId of agyDb.runningIds) {
      agyLiveIds.add(runningId);
    }

    const liveStateByTool: Record<ToolName, ToolLiveState> = {
      antigravity: {
        authoritative: agyAuthoritative,
        liveIds: agyLiveIds,
        parentMap: agyParentMap,
        activeLocks: agyActiveLocks,
      },
      dsh: {
        authoritative: dshState.authoritative,
        liveIds: dshState.liveIds,
        parentMap: dshState.parentMap,
        activeLocks: dshActiveLocks,
      },
      codex: {
        authoritative: codexState.authoritative,
        liveIds: codexState.liveIds,
        parentMap: codexState.parentMap,
        activeLocks: codexActiveLocks,
      },
    };

    // Collect known project roots & live-referenced paths across all tools + DB.
    const allKnownProjectRoots = new Set<string>();
    const addProjectRoot = (p: string | null | undefined) => {
      if (p && p.trim() && path.isAbsolute(p.trim())) {
        allKnownProjectRoots.add(p.trim());
      }
    };
    for (const p of agyRpc.cwds) addProjectRoot(p);
    for (const meta of agyDb.metaById.values()) addProjectRoot(meta.cwd);
    for (const p of dshState.liveCwds) addProjectRoot(p);
    for (const proj of dshState.projCacheById.values()) addProjectRoot(proj.cwd);
    for (const p of codexState.liveCwds) addProjectRoot(p);
    for (const p of this.extraProjectRoots) addProjectRoot(p);
    if (this.db) {
      for (const s of this.db.listSessions()) {
        addProjectRoot(s.projectRoot);
      }
    }

    const knownProjectRootsReal = new Set<string>();
    for (const pr of allKnownProjectRoots) {
      knownProjectRootsReal.add(safeRealpathOrResolve(pr));
    }

    const { referencedPaths: dbLiveRefs, protectedPaths: dbProtectedPaths } =
      this.collectLiveDbReferencedPaths();
    const liveReferencedRealPaths = new Set<string>([
      ...dbLiveRefs,
      ...dbProtectedPaths,
      ...dshState.liveReferencedPaths,
    ]);



    const drafts = new Map<string, CandidateDraft>();

    const diskScans: Promise<void>[] = [];
    const gitIndex = new Map<string,Promise<Set<string> | null>>();
    // 2. Antigravity disk orphan detection & transcript ownership inference.
    if (requestedSet.has('antigravity') && agyAuthoritative) {
      diskScans.push(this.scanAntigravityDisk(
        toolDataDirs.antigravity,
        cfg,
        toolDataDirs,
        liveStateByTool.antigravity,
        agyDb.metaById,
        knownProjectRootsReal,
        liveReferencedRealPaths,
        drafts,
        gitIndex,
      ));
    }

    // Collect all live cwds across all 3 tools so DSH conservative cwd inference never touches
    // directories actively used by Codex, Antigravity, or DSH.
    const allLiveCwdsReal = new Set<string>();
    const addLiveCwd = (p: string | null | undefined) => {
      if (p && p.trim() && path.isAbsolute(p.trim())) {
        allLiveCwdsReal.add(safeRealpathOrResolve(p.trim()));
      }
    };
    for (const p of agyRpc.cwds) addLiveCwd(p);
    for (const [id, meta] of agyDb.metaById.entries()) {
      if (hasLiveAncestor(id, agyLiveIds, agyParentMap) || agyActiveLocks.has(id)) {
        addLiveCwd(meta.cwd);
      }
    }
    for (const p of dshState.liveCwds) addLiveCwd(p);
    for (const p of codexState.liveCwds) addLiveCwd(p);

    // 3. DSH disk orphan detection & conservative timestamp-window inference.
    if (requestedSet.has('dsh') && dshState.authoritative) {
      diskScans.push(this.scanDshDisk(
        dshState,
        cfg,
        toolDataDirs,
        liveStateByTool.dsh,
        knownProjectRootsReal,
        liveReferencedRealPaths,
        allLiveCwdsReal,
        drafts,
        gitIndex,
      ));
    }

    // 4. Codex disk orphan detection (rollouts, stale locks, clean orphan worktrees).
    if (requestedSet.has('codex') && codexState.authoritative) {
      diskScans.push(this.scanCodexDisk(
        toolDataDirs.codex,
        codexState,
        liveStateByTool.codex,
        drafts,
      ));
    }

    await Promise.all(diskScans);
    const medium = new Map<string, CandidateDraft[]>();
    for (const draft of drafts.values()) for (const [rp,file] of draft.filesByRealPath) {
      if (file.confidence !== 'medium') continue;
      const owners = medium.get(rp) ?? [];
      owners.push(draft); medium.set(rp,owners);
    }
    if (medium.size) {
    // Scan live Antigravity transcripts (bounded) so any file touched by a live conversation is NEVER inferred as orphan.
    const agyBrainDir = path.join(toolDataDirs.antigravity, 'brain');
    if (agyAuthoritative && fs.existsSync(agyBrainDir)) {
      let brainEntries: fs.Dirent[] = [];
      try {
        brainEntries = fs.readdirSync(agyBrainDir, { withFileTypes: true });
      } catch {
        brainEntries = [];
      }
      for (const entry of brainEntries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || AGY_RESERVED_BRAIN_NAMES.has(entry.name)) {
          continue;
        }
        const id = entry.name;
        if (!hasLiveAncestor(id, agyLiveIds, agyParentMap) && !agyActiveLocks.has(id)) continue;
        const transcriptPath = path.join(agyBrainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(transcriptPath)) continue;
        const scanned = await this.scanTranscript(transcriptPath, {
          maxBytes: MAX_LIVE_TRANSCRIPT_BYTES,
          collectAllReferenced: true,
        });
        for (const p of [...scanned.referencedPaths,...scanned.writtenPaths]) {
          const rp = medium.has(p) ? p : safeRealpathOrResolve(p);
          for (const draft of medium.get(rp) ?? []) draft.filesByRealPath.delete(rp);
        }
      }
    }
    }

    // 5. Scan `.ai-sessions/{active,archive}/<tool>/<id>` across global & project tier roots.
    const tierRoots = this.collectCandidateTierRoots(cfg, allKnownProjectRoots);
    this.scanManagedSessionDirs(tierRoots, requestedTools, liveStateByTool, drafts);

    // 6. Reconcile `legacy_unmanaged` rows in our own registry.sqlite that disappeared from apps.
    await this.reconcileRegistryLegacyOrphans(requestedTools, liveStateByTool, drafts);

    // 7. Build final sorted items list (exclude empty items with 0 disk files).
    const items: LegacyOrphanItem[] = [];
    for (const draft of drafts.values()) {
      const files = [...draft.filesByRealPath.values()];
      if (files.length === 0) continue;

      files.sort((a, b) => {
        if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
        return b.sizeBytes - a.sizeBytes;
      });

      let totalSizeBytes = 0;
      let highConfidenceCount = 0;
      let mediumConfidenceCount = 0;
      for (const f of files) {
        totalSizeBytes += f.sizeBytes;
        if (f.confidence === 'high') highConfidenceCount += 1;
        else mediumConfidenceCount += 1;
      }

      items.push({
        tool: draft.tool,
        sessionId: draft.sessionId,
        title: draft.title,
        projectRoot: draft.projectRoot,
        lastModifiedAt: toIsoOrNull(draft.lastModifiedMs),
        totalSizeBytes,
        highConfidenceCount,
        mediumConfidenceCount,
        files,
      });
    }

    items.sort((a, b) => {
      if (b.totalSizeBytes !== a.totalSizeBytes) return b.totalSizeBytes - a.totalSizeBytes;
      return (b.lastModifiedAt ?? '').localeCompare(a.lastModifiedAt ?? '');
    });

    const totalBytes = items.reduce((sum, item) => sum + item.totalSizeBytes, 0);
    return {
      scannedAt: this.nowFn().toISOString(),
      totalOrphans: items.length,
      totalBytes,
      items,
    };
  }

  private async scanAntigravityDisk(
    agyDataDir: string,
    cfg: GlobalConfig,
    toolDataDirs: Record<ToolName, string>,
    liveState: ToolLiveState,
    dbMetaById: ReadonlyMap<string, { title: string | null; cwd: string | null; lastModifiedMs: number | null }>,
    knownProjectRootsReal: ReadonlySet<string>,
    liveReferencedRealPaths: ReadonlySet<string>,
    drafts: Map<string, CandidateDraft>,
    gitIndex: Map<string,Promise<Set<string> | null>>,
  ): Promise<void> {
    const isOrphanId = (id: string): boolean => {
      if (!isSafeSessionId(id)) return false;
      if (AGY_RESERVED_BRAIN_NAMES.has(id) || id.startsWith('.')) return false;
      if (liveState.activeLocks.has(id)) return false;
      if (hasLiveAncestor(id, liveState.liveIds, liveState.parentMap)) return false;
      return true;
    };

    const orphanBrainTranscripts: Array<{ draft: CandidateDraft; transcriptPath: string }> = [];

    // brain/<id>
    const brainDir = path.join(agyDataDir, 'brain');
    if (fs.existsSync(brainDir)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const id = entry.name;
        if (!isOrphanId(id)) continue;
        const draft = this.createOrGetDraft(drafts, 'antigravity', id);
        const dirPath = path.join(brainDir, id);
        this.addOrphanFile(
          draft,
          dirPath,
          'high',
          'session_data',
          '软件中已无此对话，但硬盘仍残留其专属资料夹',
        );
        const transcriptPath = path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(transcriptPath)) {
          orphanBrainTranscripts.push({ draft, transcriptPath });
        }
      }
    }

    // conversations/<id>.(pb|db|db-wal|db-shm)
    const convDir = path.join(agyDataDir, 'conversations');
    if (fs.existsSync(convDir)) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(convDir);
      } catch {
        entries = [];
      }
      for (const file of entries) {
        if (file.startsWith('.')) continue;
        const match = AGY_CONV_FILE_RE.exec(file);
        const id = match?.[1];
        if (!id || !isOrphanId(id)) continue;
        const draft = this.createOrGetDraft(drafts, 'antigravity', id);
        this.addOrphanFile(
          draft,
          path.join(convDir, file),
          'high',
          'session_data',
          '软件中已无此对话，但硬盘仍残留其对话数据文件',
        );
      }
    }

    // annotations/<id>.pbtxt
    const annDir = path.join(agyDataDir, 'annotations');
    if (fs.existsSync(annDir)) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(annDir);
      } catch {
        entries = [];
      }
      for (const file of entries) {
        if (file.startsWith('.') || !file.endsWith('.pbtxt')) continue;
        const id = file.slice(0, -'.pbtxt'.length);
        if (!isOrphanId(id)) continue;
        const fullPath = path.join(annDir, file);
        const draft = this.createOrGetDraft(drafts, 'antigravity', id);
        this.addOrphanFile(
          draft,
          fullPath,
          'high',
          'session_data',
          '软件中已无此对话，但硬盘仍残留其对话标注文件',
        );
        if (!draft.title) {
          try {
            const parsed = parseAnnotationPbtxt(fs.readFileSync(fullPath, 'utf8'));
            if (parsed.title) draft.title = parsed.title;
          } catch {
            // ignore unreadable annotation
          }
        }
      }
    }

    // presence/<id>.lock (only unheld locks for orphans)
    const presenceDir = path.join(agyDataDir, 'presence');
    if (fs.existsSync(presenceDir)) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(presenceDir);
      } catch {
        entries = [];
      }
      for (const file of entries) {
        if (file.startsWith('.') || !file.endsWith('.lock')) continue;
        const id = file.slice(0, -'.lock'.length);
        if (!isOrphanId(id)) continue;
        const draft = this.createOrGetDraft(drafts, 'antigravity', id);
        this.addOrphanFile(
          draft,
          path.join(presenceDir, file),
          'high',
          'lock_file',
          '软件中已无此对话，但硬盘仍残留其状态锁文件',
        );
      }
    }

    // Attach DB metadata (title / projectRoot) if still cached in summaries DB.
    for (const draft of drafts.values()) {
      if (draft.tool !== 'antigravity') continue;
      const meta = dbMetaById.get(draft.sessionId);
      if (meta) {
        if (!draft.title && meta.title) draft.title = meta.title;
        if (!draft.projectRoot && meta.cwd) draft.projectRoot = meta.cwd;
      }
    }

    // Medium-confidence file ownership inference from orphan transcript.jsonl
    for (const { draft, transcriptPath } of orphanBrainTranscripts) {
      const { writtenPaths } = await this.scanTranscript(transcriptPath, {
        maxBytes: MAX_TRANSCRIPT_BYTES,
        collectAllReferenced: false,
      });

      const highDirRealPaths: string[] = [];
      for (const [rp, f] of draft.filesByRealPath.entries()) {
        if (f.confidence === 'high' && f.isDirectory) highDirRealPaths.push(rp);
      }

      for (const candidatePath of writtenPaths) {
        // Filter (a): exists, regular non-symlink file, not blacklisted/system/tool-internal
        const check = this.isExternalPathBlocked(
          candidatePath,
          cfg,
          toolDataDirs,
          knownProjectRootsReal,
        );
        if (check.blocked || !check.realPath) continue;
        const realPath = check.realPath;

        if (draft.filesByRealPath.has(realPath)) continue;
        if (highDirRealPaths.some((dir) => isSameOrInside(dir, realPath))) continue;

        // Filter (c): not referenced by any conversation still in software
        if (liveReferencedRealPaths.has(realPath)) continue;

        // Filter (d): not matching protectedGlobs and not project root
        const resolvedForFile = this.configManager.resolveForProject(
          draft.projectRoot ?? findNearestGitRoot(realPath),
        );
        if (matchesAnyProtectedGlob(realPath, resolvedForFile.protectedGlobs, resolvedForFile.projectRoot)) {
          continue;
        }
        if (matchesAnyProtectedGlob(realPath, cfg.protectedGlobs, draft.projectRoot)) {
          continue;
        }

        // Filter (b): NOT tracked by Git
        if (await this.isFileTrackedByGit(realPath,gitIndex)) continue;

        this.addOrphanFile(
          draft,
          realPath,
          'medium',
          'inferred_file',
          '对话记录显示曾新建此文件，未纳入 Git，且无其他对话引用',
        );
      }
    }
  }

  private async scanDshDisk(
    dshState: ReturnType<LegacyOrphanScanner['readDshState']>,
    cfg: GlobalConfig,
    toolDataDirs: Record<ToolName, string>,
    liveState: ToolLiveState,
    knownProjectRootsReal: ReadonlySet<string>,
    liveReferencedRealPaths: ReadonlySet<string>,
    allLiveCwdsReal: ReadonlySet<string>,
    drafts: Map<string, CandidateDraft>,
    gitIndex: Map<string,Promise<Set<string> | null>>,
  ): Promise<void> {
    const isOrphanId = (id: string): boolean => {
      if (!isSafeSessionId(id) || id.startsWith('.')) return false;
      if (liveState.activeLocks.has(id)) return false;
      if (hasLiveAncestor(id, liveState.liveIds, liveState.parentMap)) return false;
      return true;
    };

    const candidateIds = new Set<string>([
      ...dshState.sessionDirsById.keys(),
      ...dshState.projCacheById.keys(),
    ]);

    const liveCwdRealSet = new Set<string>(allLiveCwdsReal);
    for (const c of dshState.liveCwds) {
      liveCwdRealSet.add(safeRealpathOrResolve(c));
    }

    for (const id of candidateIds) {
      if (!isOrphanId(id)) continue;
      const draft = this.createOrGetDraft(drafts, 'dsh', id);
      const dirInfo = dshState.sessionDirsById.get(id);
      const proj = dshState.projCacheById.get(id);

      if (proj?.title && !draft.title) draft.title = proj.title;
      if (proj?.cwd && !draft.projectRoot) draft.projectRoot = proj.cwd;

      if (dirInfo) {
        this.addOrphanFile(
          draft,
          dirInfo.dirPath,
          'high',
          'session_data',
          '软件中已无此对话，但硬盘仍残留其专属资料夹',
        );
      }
      if (proj) {
        this.addOrphanFile(
          draft,
          proj.filePath,
          'high',
          'session_data',
          '软件中已无此对话，但硬盘仍残留其对话缓存文件',
        );
      }

      // Conservative medium-confidence inference for DSH:
      // Only inspect top-level files in recorded cwd when:
      // - cwd exists, is NOT blacklisted, is inside a Git repo (so tracked source files are guaranteed skipped),
      // - NO live DSH session currently occupies that exact cwd,
      // - session has a valid bounded timestamp window <= 24h,
      // - file birthtime falls strictly inside [createdAtMs - 2s, lastModifiedMs + 2s] and passes all 4 filters.
      const cwd = proj?.cwd;
      const createdAtMs = proj?.createdAtMs ?? null;
      const endMs = draft.lastModifiedMs;
      if (
        cwd &&
        createdAtMs !== null &&
        endMs !== null &&
        endMs >= createdAtMs - 2000 &&
        endMs - createdAtMs <= MAX_DSH_WINDOW_MS &&
        !isBlacklistedRoot(cwd, cfg.blacklistRoots, this.homeDir) &&
        fs.existsSync(cwd)
      ) {
        const realCwd = safeRealpathOrResolve(cwd);
        const allowCwdInference =
          this.gitRunner !== defaultGitRunner || hasAncestorGitMarker(path.join(realCwd, '.keep'));
        if (!liveCwdRealSet.has(realCwd) && allowCwdInference) {
          let entries: fs.Dirent[] = [];
          try {
            entries = fs.readdirSync(realCwd, { withFileTypes: true }).slice(0, MAX_DSH_CWD_ENTRIES);
          } catch {
            entries = [];
          }
          const windowStart = createdAtMs - 2000;
          const windowEnd = endMs + 2000;
          const resolvedForCwd = this.configManager.resolveForProject(realCwd);

          for (const entry of entries) {
            if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
            const filePath = path.join(realCwd, entry.name);
            let st: fs.Stats;
            try {
              st = fs.lstatSync(filePath);
            } catch {
              continue;
            }
            const birthMs = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
            if (birthMs < windowStart || birthMs > windowEnd) continue;

            const check = this.isExternalPathBlocked(
              filePath,
              cfg,
              toolDataDirs,
              knownProjectRootsReal,
            );
            if (check.blocked || !check.realPath) continue;
            if (liveReferencedRealPaths.has(check.realPath)) continue;
            if (
              matchesAnyProtectedGlob(check.realPath, resolvedForCwd.protectedGlobs, realCwd) ||
              matchesAnyProtectedGlob(check.realPath, cfg.protectedGlobs, realCwd)
            ) {
              continue;
            }
            if (await this.isFileTrackedByGit(check.realPath,gitIndex)) continue;

            this.addOrphanFile(
              draft,
              check.realPath,
              'medium',
              'inferred_file',
              '该文件创建于此对话活跃期间，未纳入 Git，且无其他对话引用',
            );
          }
        }
      }
    }
  }

  private async scanCodexDisk(
    codexDataDir: string,
    codexState: ReturnType<LegacyOrphanScanner['readCodexState']>,
    liveState: ToolLiveState,
    drafts: Map<string, CandidateDraft>,
  ): Promise<void> {
    const isOrphanId = (id: string): boolean => {
      if (!isSafeSessionId(id) || id.startsWith('.')) return false;
      if (liveState.activeLocks.has(id)) return false;
      if (hasLiveAncestor(id, liveState.liveIds, liveState.parentMap)) return false;
      return true;
    };

    const scanRolloutDir = (rootDir: string, maxDepth: number, reasonZh: string) => {
      if (!fs.existsSync(rootDir)) return;
      const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
      while (stack.length > 0) {
        const current = stack.pop()!;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(current.dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
          const fullPath = path.join(current.dir, entry.name);
          if (entry.isDirectory()) {
            if (current.depth < maxDepth) {
              stack.push({ dir: fullPath, depth: current.depth + 1 });
            }
            continue;
          }
          if (!entry.isFile() || !/\.jsonl(?:\.(?:gz|zst|zstd))?$/i.test(entry.name)) continue;

          const realPath = safeRealpathOrResolve(fullPath);
          if (codexState.liveRolloutRealPaths.has(realPath)) continue;

          const header = readCodexRolloutHeader(fullPath);
          const fnIds = extractCodexIdsFromRolloutFilename(entry.name);
          const id = header.id ?? fnIds.primaryId;
          if (!id) continue;

          // Record parent links discovered from header or dual-UUID rollout filenames (<parent>_<subId>).
          const inferredParent = header.parentId ?? fnIds.parentId;
          if (inferredParent && inferredParent !== id && !liveState.parentMap.has(id)) {
            liveState.parentMap.set(id, inferredParent);
          }

          // Exclude if ANY id in the filename or header belongs to a live thread, live ancestor, or active lock.
          const candidateIds = new Set<string>(fnIds.allIds);
          candidateIds.add(id);
          if (header.parentId) candidateIds.add(header.parentId);
          if (fnIds.parentId) candidateIds.add(fnIds.parentId);

          let belongsToLive = false;
          for (const cid of candidateIds) {
            if (
              liveState.activeLocks.has(cid) ||
              hasLiveAncestor(cid, liveState.liveIds, liveState.parentMap)
            ) {
              belongsToLive = true;
              break;
            }
          }
          if (belongsToLive || !isOrphanId(id)) continue;

          const draft = this.createOrGetDraft(drafts, 'codex', id);
          if (!draft.title && header.title) draft.title = header.title;
          if (!draft.projectRoot && header.cwd) draft.projectRoot = header.cwd;
          this.addOrphanFile(draft, fullPath, 'high', 'session_data', reasonZh);
        }
      }
    };

    scanRolloutDir(
      path.join(codexDataDir, 'sessions'),
      5,
      '软件中已无此对话，但硬盘仍残留其对话记录文件',
    );
    scanRolloutDir(
      path.join(codexDataDir, 'archived_sessions'),
      2,
      '软件中已无此对话，但硬盘仍残留其归档记录文件',
    );

    // Stale unheld thread-writer-locks/*.lock
    const locksDir = path.join(codexDataDir, 'thread-writer-locks');
    if (fs.existsSync(locksDir)) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(locksDir);
      } catch {
        files = [];
      }
      for (const file of files) {
        if (file.startsWith('.') || !file.endsWith('.lock')) continue;
        const id = file.slice(0, -'.lock'.length);
        if (!isOrphanId(id)) continue;
        const draft = this.createOrGetDraft(drafts, 'codex', id);
        this.addOrphanFile(
          draft,
          path.join(locksDir, file),
          'high',
          'lock_file',
          '软件中已无此对话，但硬盘仍残留其状态锁文件',
        );
      }
    }

    // Clean orphan worktrees under ~/.codex/worktrees/* (depth 1 or depth 2)
    const worktreesDir = path.join(codexDataDir, 'worktrees');
    if (fs.existsSync(worktreesDir)) {
      const candidateWorktrees: Array<{ id: string; wtPath: string }> = [];
      let topEntries: fs.Dirent[] = [];
      try {
        topEntries = fs.readdirSync(worktreesDir, { withFileTypes: true });
      } catch {
        topEntries = [];
      }
      for (const top of topEntries) {
        if (!top.isDirectory() || top.isSymbolicLink() || top.name.startsWith('.')) continue;
        const topPath = path.join(worktreesDir, top.name);
        if (fs.existsSync(path.join(topPath, '.git'))) {
          candidateWorktrees.push({ id: top.name, wtPath: topPath });
          continue;
        }
        let subEntries: fs.Dirent[] = [];
        try {
          subEntries = fs.readdirSync(topPath, { withFileTypes: true });
        } catch {
          subEntries = [];
        }
        for (const sub of subEntries) {
          if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith('.')) continue;
          const subPath = path.join(topPath, sub.name);
          if (fs.existsSync(path.join(subPath, '.git'))) {
            candidateWorktrees.push({ id: `${top.name}-${sub.name}`, wtPath: subPath });
          }
        }
      }

      for (const cand of candidateWorktrees) {
        const realWt = safeRealpathOrResolve(cand.wtPath);
        const belongsToLiveThread = [...codexState.liveWorktreeRealPaths].some(
          (liveWt) => isSameOrInside(liveWt, realWt) || isSameOrInside(realWt, liveWt),
        );
        if (belongsToLiveThread) continue;
        if (hasLiveAncestor(cand.id, liveState.liveIds, liveState.parentMap)) continue;
        if (liveState.activeLocks.has(cand.id)) continue;

        const inspection = await inspectWorktree(cand.wtPath, {
          dataDir: codexDataDir,
          gitRunner: this.gitRunner,
        });
        if (
          !inspection.exists ||
          !inspection.isUnderCodexWorktrees ||
          !inspection.isWorktree ||
          !inspection.isClean
        ) {
          continue;
        }

        const draftId = isSafeSessionId(cand.id) ? cand.id : `worktree-${path.basename(cand.wtPath)}`;
        const draft = this.createOrGetDraft(drafts, 'codex', draftId);
        if (!draft.title) draft.title = `临时代码副本 (${path.basename(cand.wtPath)})`;
        this.addOrphanFile(
          draft,
          cand.wtPath,
          'high',
          'worktree',
          '软件中已无对应对话，且此临时代码副本无未提交改动',
        );
      }
    }
  }

  private scanManagedSessionDirs(
    tierRoots: readonly string[],
    requestedTools: readonly ToolName[],
    liveStateByTool: Record<ToolName, ToolLiveState>,
    drafts: Map<string, CandidateDraft>,
  ): void {
    const buckets: Array<'active' | 'archive'> = ['active', 'archive'];

    for (const tierRoot of tierRoots) {
      for (const bucket of buckets) {
        for (const tool of requestedTools) {
          const liveState = liveStateByTool[tool];
          if (!liveState.authoritative) continue;

          const parentDir = path.join(tierRoot, bucket, tool);
          if (!fs.existsSync(parentDir)) continue;

          let entries: fs.Dirent[] = [];
          try {
            entries = fs.readdirSync(parentDir, { withFileTypes: true });
          } catch {
            continue;
          }

          for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
              continue;
            }
            const rawName = entry.name;
            const sessionId = rawName.replace(/\.restored-\d{8}T\d{9}Z(?:-\d+)?$/, '');
            if (!isSafeSessionId(sessionId)) continue;
            if (liveState.activeLocks.has(sessionId)) continue;
            if (hasLiveAncestor(sessionId, liveState.liveIds, liveState.parentMap)) continue;

            const dbSession = this.db?.getSession(tool, sessionId);
            if (dbSession?.isRunning) continue;

            const dirPath = path.join(parentDir, rawName);
            const draft = this.createOrGetDraft(drafts, tool, sessionId);
            const meta = readSessionMetaTitleAndRoot(dirPath);
            if (!draft.title && meta.title) draft.title = meta.title;
            if (!draft.projectRoot && meta.projectRoot) draft.projectRoot = meta.projectRoot;

            this.addOrphanFile(
              draft,
              dirPath,
              'high',
              'managed_workspace',
              '软件中已无此对话，但临时目录仍残留其专属资料夹',
            );
          }
        }
      }
    }
  }

  private async reconcileRegistryLegacyOrphans(
    requestedTools: readonly ToolName[],
    liveStateByTool: Record<ToolName, ToolLiveState>,
    drafts: Map<string, CandidateDraft>,
  ): Promise<void> {
    if (!this.db) return;

    const adapterByTool = new Map<ToolName, ToolAdapter>();
    for (const adapter of this.adapters) {
      adapterByTool.set(adapter.tool, adapter);
    }

    for (const tool of requestedTools) {
      const liveState = liveStateByTool[tool];
      const adapter = adapterByTool.get(tool);
      if (!liveState.authoritative && !adapter) continue;

      const legacyRows = this.db.listSessions({
        tool,
        managementState: 'legacy_unmanaged',
      });

      for (const row of legacyRows) {
        // With no draft or owned directory this row contributes nothing to the result.
        if (!drafts.has(`${tool}:${row.sessionId}`) && !(row.tierRoot && (row.workspacePath || row.archivePath))) continue;
        if (row.lifecycleState === 'trashed' || row.isRunning) continue;
        if (!isSafeSessionId(row.sessionId)) continue;
        if (liveState.authoritative) {
          if (liveState.activeLocks.has(row.sessionId)) continue;
          if (hasLiveAncestor(row.sessionId, liveState.liveIds, liveState.parentMap)) continue;
        } else if (adapter) {
          try {
            const verification = await adapter.verifyDeleted(row);
            if (!verification.confirmed || verification.isRunning) continue;
          } catch {
            continue;
          }
        }

        const key = `${tool}:${row.sessionId}`;
        const existingDraft = drafts.get(key);
        if (existingDraft) {
          if (!existingDraft.title && row.title) existingDraft.title = row.title;
          if (!existingDraft.projectRoot && row.projectRoot) {
            existingDraft.projectRoot = row.projectRoot;
          }
        }

        // Attach any verified managed/adopted directory paths stored on the legacy row (never projectRoot!).
        const candidateDirs = [row.workspacePath, row.archivePath].filter(
          (p): p is string => typeof p === 'string' && p.trim().length > 0,
        );
        for (const cand of candidateDirs) {
          if (!row.tierRoot) continue;
          const realTier = safeRealpathOrResolve(row.tierRoot);
          const realCand = safeRealpathOrResolve(cand);
          if (realCand === realTier) continue;
          if (row.projectRoot && realCand === safeRealpathOrResolve(row.projectRoot)) continue;
          const allowedParents = [
            path.join(realTier, 'active', tool),
            path.join(realTier, 'archive', tool),
          ];
          if (!allowedParents.includes(path.dirname(realCand))) continue;
          if (!fs.existsSync(cand)) continue;
          // Only admitting a new path requires an additional adapter probe.
          // Display metadata above does not authorize cleanup.
          if (adapter?.isSessionRunning) {
            try { if (await adapter.isSessionRunning(row.sessionId, row.projectRoot)) continue; }
            catch { continue; }
          }

          const draft = this.createOrGetDraft(drafts, tool, row.sessionId);
          if (!draft.title && row.title) draft.title = row.title;
          if (!draft.projectRoot && row.projectRoot) draft.projectRoot = row.projectRoot;
          this.addOrphanFile(
            draft,
            cand,
            'high',
            'managed_workspace',
            '软件中已无此对话，但临时目录仍残留其专属资料夹',
          );
        }
      }
    }
  }

  /**
   * Re-verifies every requested orphan file against a fresh authoritative scan before moving to
   * macOS Trash via TrashService, recording restorable cleanup_actions rows.
   */
  async trashLegacyItems(selections: readonly LegacyTrashSelection[]): Promise<LegacyTrashResult> {
    const actions: CleanupActionRecord[] = [];
    const skipped: LegacyTrashSkippedItem[] = [];
    let trashedCount = 0;
    let freedBytes = 0;

    if (!Array.isArray(selections) || selections.length === 0) {
      return { trashedCount: 0, freedBytes: 0, actions, skipped };
    }

    const cfg = this.configManager.getGlobalConfig();
    const toolDataDirs = this.getToolDataDirs(cfg);

    // Fresh authoritative scan right before executing any trash operation.
    const verifiedScan = await this.scan({verify:true});
    const verifiedBySession = new Map<
      string,
      { item: LegacyOrphanItem; filesByCanonical: Map<string, LegacyOrphanFile> }
    >();
    const knownProjectRootsReal = new Set<string>();
    if (this.db) {
      for (const s of this.db.listSessions()) {
        if (s.projectRoot) knownProjectRootsReal.add(safeRealpathOrResolve(s.projectRoot));
      }
    }
    for (const p of this.extraProjectRoots) {
      if (p) knownProjectRootsReal.add(safeRealpathOrResolve(p));
    }

    for (const item of verifiedScan.items) {
      if (item.projectRoot) knownProjectRootsReal.add(safeRealpathOrResolve(item.projectRoot));
      const filesByCanonical = new Map<string, LegacyOrphanFile>();
      for (const f of item.files) {
        filesByCanonical.set(path.resolve(f.path), f);
        filesByCanonical.set(safeRealpathOrResolve(f.path), f);
      }
      verifiedBySession.set(`${item.tool}:${item.sessionId}`, { item, filesByCanonical });
    }

    const adapterByTool = new Map<ToolName, ToolAdapter>();
    for (const adapter of this.adapters) {
      adapterByTool.set(adapter.tool, adapter);
    }

    const processedRealPaths = new Set<string>();
    const runningCheckCache = new Map<string, boolean>();

    for (const sel of selections) {
      if (
        !sel ||
        (sel.tool !== 'codex' && sel.tool !== 'antigravity' && sel.tool !== 'dsh') ||
        typeof sel.sessionId !== 'string' ||
        !isSafeSessionId(sel.sessionId) ||
        !Array.isArray(sel.paths)
      ) {
        continue;
      }

      const selTool: ToolName = sel.tool;
      const sessionKey = `${selTool}:${sel.sessionId}`;
      const verifiedSession = verifiedBySession.get(sessionKey);

      for (const rawPath of sel.paths) {
        if (typeof rawPath !== 'string' || !rawPath.trim()) {
          skipped.push({ path: String(rawPath ?? ''), reason: 'invalid_path' });
          continue;
        }

        const lexicalPath = path.resolve(rawPath);

        if (!verifiedSession) {
          skipped.push({ path: lexicalPath, reason: 'session_not_verified_orphan' });
          continue;
        }

        // Verify symlink / cycle safety on the requested path itself before matching.
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(lexicalPath);
        } catch {
          skipped.push({ path: lexicalPath, reason: 'path_missing' });
          continue;
        }
        if (lstat.isSymbolicLink()) {
          skipped.push({ path: lexicalPath, reason: 'symlink_not_allowed' });
          continue;
        }

        let realPath: string;
        try {
          realPath = resolveRealpathSafe(lexicalPath);
        } catch (err) {
          skipped.push({
            path: lexicalPath,
            reason: err instanceof SymlinkCycleError ? 'symlink_loop' : 'realpath_error',
          });
          continue;
        }

        if (processedRealPaths.has(realPath)) {
          continue;
        }

        // Strict allowlist check: path MUST exist in the fresh verified orphan scan for this session.
        const matchedFile =
          verifiedSession.filesByCanonical.get(lexicalPath) ??
          verifiedSession.filesByCanonical.get(realPath);
        if (!matchedFile) {
          skipped.push({ path: lexicalPath, reason: 'path_not_in_verified_orphan_scan' });
          continue;
        }

        // Ensure no intermediate symlink swap occurred between scan and trash.
        let expectedRealPath: string;
        try {
          expectedRealPath = resolveRealpathSafe(matchedFile.path);
        } catch {
          skipped.push({ path: lexicalPath, reason: 'realpath_mismatch' });
          continue;
        }
        if (realPath !== expectedRealPath) {
          skipped.push({ path: lexicalPath, reason: 'symlink_escape_detected' });
          continue;
        }

        // Re-check running status via adapter right before trashing.
        let isRunning = runningCheckCache.get(sessionKey);
        if (isRunning === undefined) {
          const adapter = adapterByTool.get(selTool);
          if (adapter?.isSessionRunning) {
            try {
              isRunning = await adapter.isSessionRunning(
                sel.sessionId,
                verifiedSession.item.projectRoot,
              );
            } catch {
              isRunning = false;
            }
          } else {
            isRunning = false;
          }
          runningCheckCache.set(sessionKey, isRunning);
        }
        if (isRunning) {
          skipped.push({ path: lexicalPath, reason: 'session_running' });
          continue;
        }

        // Never trash project root, home, or system root.
        if (
          knownProjectRootsReal.has(realPath) ||
          realPath === '/' ||
          realPath === safeRealpathOrResolve(this.homeDir)
        ) {
          skipped.push({ path: lexicalPath, reason: 'target_is_protected_root' });
          continue;
        }

        // Kind-specific containment & safety re-verification.
        if (
          matchedFile.kind === 'session_data' ||
          matchedFile.kind === 'lock_file' ||
          matchedFile.kind === 'worktree'
        ) {
          // realPath is canonical, so the data dir must be too (macOS /tmp -> /private/tmp).
          const expectedRoot = safeRealpathOrResolve(toolDataDirs[selTool]);
          if (!isStrictlyInsideDir(expectedRoot, realPath)) {
            skipped.push({ path: lexicalPath, reason: 'outside_tool_data_dir' });
            continue;
          }
          if (matchedFile.kind === 'worktree') {
            const inspection = await inspectWorktree(realPath, {
              dataDir: safeRealpathOrResolve(toolDataDirs.codex),
              gitRunner: this.gitRunner,
            });
            if (!inspection.isClean || !inspection.isWorktree || !inspection.isUnderCodexWorktrees) {
              skipped.push({ path: lexicalPath, reason: 'worktree_not_clean' });
              continue;
            }
          }
        } else if (matchedFile.kind === 'managed_workspace') {
          if (isBlacklistedRoot(realPath, cfg.blacklistRoots, this.homeDir)) {
            skipped.push({ path: lexicalPath, reason: 'blacklisted_path' });
            continue;
          }
          const parentName = path.basename(path.dirname(realPath));
          const grandParentName = path.basename(path.dirname(path.dirname(realPath)));
          if (
            parentName !== selTool ||
            (grandParentName !== 'active' && grandParentName !== 'archive')
          ) {
            skipped.push({ path: lexicalPath, reason: 'outside_managed_workspace_layout' });
            continue;
          }
        } else if (matchedFile.kind === 'inferred_file') {
          const extCheck = this.isExternalPathBlocked(
            realPath,
            cfg,
            toolDataDirs,
            knownProjectRootsReal,
          );
          if (extCheck.blocked) {
            skipped.push({ path: lexicalPath, reason: extCheck.reason ?? 'blocked_external_file' });
            continue;
          }
          const resolvedForFile = this.configManager.resolveForProject(
            verifiedSession.item.projectRoot ?? findNearestGitRoot(realPath),
          );
          if (
            matchesAnyProtectedGlob(realPath, resolvedForFile.protectedGlobs, resolvedForFile.projectRoot) ||
            matchesAnyProtectedGlob(realPath, cfg.protectedGlobs, verifiedSession.item.projectRoot)
          ) {
            skipped.push({ path: lexicalPath, reason: 'protected_glob' });
            continue;
          }
          if (await this.isFileTrackedByGit(realPath)) {
            skipped.push({ path: lexicalPath, reason: 'git_tracked_file' });
            continue;
          }
        }

        if (!pathExistsOrSymlink(realPath)) {
          skipped.push({ path: lexicalPath, reason: 'path_missing' });
          continue;
        }

        const preStats = computePathStats(realPath,true);
        const bytesToFree = preStats?.sizeBytes ?? matchedFile.sizeBytes;

        try {
          const trashRes = await this.trash.trash(realPath);
          processedRealPaths.add(realPath);
          trashedCount += 1;
          freedBytes += bytesToFree;

          const nowIso = this.nowFn().toISOString();
          if (this.db) {
            const action = this.db.recordCleanupAction({
              actionType: 'trash',
              triggerSource: 'user_manual',
              tool: selTool,
              sessionId: sel.sessionId,
              sourcePath: realPath,
              targetPath: trashRes.trashPath,
              status: 'completed',
              detail: {
                sessionTitle: verifiedSession.item.title,
                scope: 'legacy_orphan',
                confidence: matchedFile.confidence,
                kind: matchedFile.kind,
                reasonZh: matchedFile.reasonZh,
                sizeBytes: bytesToFree,
              },
              createdAt: nowIso,
            });
            actions.push(action);
          }
        } catch (err) {
          skipped.push({
            path: lexicalPath,
            reason: `trash_failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }

    return {
      trashedCount,
      freedBytes,
      actions,
      skipped,
    };
  }
}
