import fs from 'node:fs';
import path from 'node:path';
import type { ToolName } from '../types.js';

export interface WatchedWorkspace {
  tool: ToolName;
  sessionId: string;
  workspacePath: string;
}

export interface WorkspaceFileEvent {
  tool: ToolName;
  sessionId: string;
  absPath: string;
  eventType: string;
}

export interface StateWatchTarget {
  tool: ToolName;
  targetPath: string;
  isDirectory?: boolean;
}

export interface WorkspaceWatcherOptions {
  debounceMs?: number;
  onWorkspaceFileRemoved?: (event: WorkspaceFileEvent) => Promise<void> | void;
  onWorkspaceFileChange: (event: WorkspaceFileEvent) => Promise<void> | void;
  onStateChange: (tool: ToolName, triggerPath: string) => Promise<void> | void;
  onError?: (err: unknown) => void;
}

interface WorkspaceWatchEntry {
  tool: ToolName;
  sessionId: string;
  workspacePath: string;
  watcher: fs.FSWatcher;
}

interface ParentDirBucket {
  dirPath: string;
  watcher: fs.FSWatcher;
  fileFilters: Map<string, Set<ToolName>>;
  watchAllTools: Set<ToolName>;
}

interface PolledWorkspace {
  ws: WatchedWorkspace;
  snapshot: Map<string, string>;
}

interface PolledStateDir {
  dirPath: string;
  fileFilters: Map<string, Set<ToolName>>;
  watchAllTools: Set<ToolName>;
  snapshot: Map<string, string>;
}

const DEFAULT_DEBOUNCE_MS = 300;
const POLL_INTERVAL_MS = 80;
const MAX_POLL_ENTRIES = 5000;
const IGNORED_BASENAMES = new Set(['.session-meta.json', '.DS_Store']);
const IGNORED_SEGMENTS = new Set(['.versions', '.git']);

function isIgnoredWorkspaceRelPath(relPath: string): boolean {
  const parts = relPath.split(path.sep).filter(Boolean);
  if (parts.length === 0) return true;
  const base = parts[parts.length - 1];
  if (!base || IGNORED_BASENAMES.has(base)) return true;
  return parts.some((seg) => IGNORED_SEGMENTS.has(seg));
}

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  return candidatePath.startsWith(normalizedRoot);
}

export class WorkspaceWatcher {
  private readonly debounceMs: number;
  private readonly onWorkspaceFileRemoved: WorkspaceWatcherOptions['onWorkspaceFileRemoved'];
  private readonly onWorkspaceFileChange: WorkspaceWatcherOptions['onWorkspaceFileChange'];
  private readonly onStateChange: WorkspaceWatcherOptions['onStateChange'];
  private readonly onError?: (err: unknown) => void;

  private readonly workspaceWatchers = new Map<string, WorkspaceWatchEntry>();
  private readonly stateWatchers = new Map<string, ParentDirBucket>();
  // shortcut: polling fallback for hosts where FSEvents/fs.watch is unavailable (EMFILE/ENOSPC);
  // upgrade to native events once the platform watcher is reliable again.
  private readonly polledWorkspaces = new Map<string, PolledWorkspace>();
  private readonly polledStateDirs = new Map<string, PolledStateDir>();
  private readonly pendingWorkspaceSnapshots = new Map<string, Map<string, string>>();
  private readonly pendingStateSnapshots = new Map<string, Map<string, string>>();
  private readonly fileTimers = new Map<string, NodeJS.Timeout>();
  private readonly stateTimers = new Map<ToolName, NodeJS.Timeout>();
  private pollTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: WorkspaceWatcherOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.onWorkspaceFileRemoved = options.onWorkspaceFileRemoved;
    this.onWorkspaceFileChange = options.onWorkspaceFileChange;
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
  }

  syncWorkspaces(workspaces: WatchedWorkspace[]): void {
    if (this.closed) return;

    const desired = new Map<string, WatchedWorkspace>();
    for (const ws of workspaces) {
      if (!ws.workspacePath) continue;
      desired.set(`${ws.tool}:${ws.sessionId}`, {
        tool: ws.tool,
        sessionId: ws.sessionId,
        workspacePath: path.resolve(ws.workspacePath),
      });
    }

    for (const [key, entry] of this.workspaceWatchers.entries()) {
      const next = desired.get(key);
      if (!next || next.workspacePath !== entry.workspacePath) {
        this.closeWatcherSafe(entry.watcher);
        this.workspaceWatchers.delete(key);
        this.clearFileTimersForKey(key);
      }
    }
    for (const [key, entry] of this.polledWorkspaces.entries()) {
      const next = desired.get(key);
      if (!next || next.workspacePath !== entry.ws.workspacePath) {
        this.polledWorkspaces.delete(key);
        this.clearFileTimersForKey(key);
      }
    }

    for (const [key, ws] of desired.entries()) {
      if (this.workspaceWatchers.has(key) || this.polledWorkspaces.has(key)) continue;
      if (!this.isExistingDirectory(ws.workspacePath)) continue;

      this.pendingWorkspaceSnapshots.delete(key);
      // Baseline before the native watcher starts, so a fallback never misses an early write.
      this.pendingWorkspaceSnapshots.set(key, this.snapshotWorkspace(ws.workspacePath));
      // Bulk binding must not allocate one native watcher per historical directory.
      if (this.workspaceWatchers.size >= 32) {
        this.enableWorkspacePolling(key, ws);
        continue;
      }
      try {
        const watcher = fs.watch(
          ws.workspacePath,
          { recursive: true, persistent: false },
          (eventType, filename) => {
            if (this.closed || !filename) return;
            const rel = filename.toString();
            if (isIgnoredWorkspaceRelPath(rel)) return;
            const absPath = path.resolve(ws.workspacePath, rel);
            if (!isInsideRoot(ws.workspacePath, absPath)) return;
            this.scheduleWorkspaceFile(key, ws, absPath, eventType);
          },
        );
        watcher.on('error', (err) => {
          this.onError?.(err);
          this.closeWatcherSafe(watcher);
          this.workspaceWatchers.delete(key);
          this.enableWorkspacePolling(key, ws);
        });
        this.workspaceWatchers.set(key, {
          tool: ws.tool,
          sessionId: ws.sessionId,
          workspacePath: ws.workspacePath,
          watcher,
        });
        this.pendingWorkspaceSnapshots.delete(key);
      } catch (err) {
        this.onError?.(err);
        this.enableWorkspacePolling(key, ws);
      }
    }
    this.ensurePollTimer();
  }

  watchStatePaths(targets: StateWatchTarget[]): void {
    if (this.closed) return;

    for (const bucket of this.stateWatchers.values()) {
      this.closeWatcherSafe(bucket.watcher);
    }
    this.stateWatchers.clear();
    this.polledStateDirs.clear();

    const dirSpecs = new Map<string, { fileFilters: Map<string, Set<ToolName>>; watchAllTools: Set<ToolName> }>();

    const ensureSpec = (dirPath: string) => {
      const resolved = path.resolve(dirPath);
      let spec = dirSpecs.get(resolved);
      if (!spec) {
        spec = { fileFilters: new Map(), watchAllTools: new Set() };
        dirSpecs.set(resolved, spec);
      }
      return spec;
    };

    const addFileFilter = (spec: { fileFilters: Map<string, Set<ToolName>> }, baseName: string, tool: ToolName) => {
      let set = spec.fileFilters.get(baseName);
      if (!set) {
        set = new Set();
        spec.fileFilters.set(baseName, set);
      }
      set.add(tool);
    };

    for (const target of targets) {
      if (!target.targetPath) continue;
      const resolved = path.resolve(target.targetPath);
      const treatAsDir = target.isDirectory ?? this.isExistingDirectory(resolved);

      if (treatAsDir) {
        if (!this.isExistingDirectory(resolved)) continue;
        ensureSpec(resolved).watchAllTools.add(target.tool);
        continue;
      }

      const parentDir = path.dirname(resolved);
      if (!this.isExistingDirectory(parentDir)) continue;
      const base = path.basename(resolved);
      const spec = ensureSpec(parentDir);
      addFileFilter(spec, base, target.tool);

      // SQLite WAL / SHM sidecar files may be created/removed dynamically alongside the DB file.
      if (base.endsWith('.sqlite') || base.endsWith('.db')) {
        addFileFilter(spec, `${base}-wal`, target.tool);
        // SHM contains reader coordination, not committed data; watching it can re-trigger our own reads.
      } else if (base.endsWith('-wal')) {
        addFileFilter(spec, base.slice(0, -4), target.tool);
      }
    }

    for (const [dirPath, spec] of dirSpecs.entries()) {
      this.pendingStateSnapshots.set(dirPath, this.snapshotStateDir(dirPath, spec));
      try {
        const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, filename) => {
          if (this.closed) return;
          const base = filename ? path.basename(filename.toString()) : null;
          if (base && (base === '.DS_Store' || base.includes('.tmp-'))) return;
          const triggerPath = base ? path.join(dirPath, base) : dirPath;

          for (const tool of spec.watchAllTools) {
            this.scheduleStateChange(tool, triggerPath);
          }
          if (base) {
            const matchedTools = spec.fileFilters.get(base);
            if (matchedTools) {
              for (const tool of matchedTools) {
                this.scheduleStateChange(tool, triggerPath);
              }
            }
          }
        });
        watcher.on('error', (err) => {
          this.onError?.(err);
          this.closeWatcherSafe(watcher);
          this.stateWatchers.delete(dirPath);
          this.enableStatePolling(dirPath, spec);
        });
        this.stateWatchers.set(dirPath, {
          dirPath,
          watcher,
          fileFilters: spec.fileFilters,
          watchAllTools: spec.watchAllTools,
        });
        this.pendingStateSnapshots.delete(dirPath);
      } catch (err) {
        this.onError?.(err);
        this.enableStatePolling(dirPath, spec);
      }
    }
    this.ensurePollTimer();
  }

  getWatchedWorkspaceCount(): number {
    return this.workspaceWatchers.size;
  }

  getStateWatcherCount(): number {
    return this.stateWatchers.size;
  }

  close(): void {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.fileTimers.values()) clearTimeout(timer);
    this.fileTimers.clear();
    for (const timer of this.stateTimers.values()) clearTimeout(timer);
    this.stateTimers.clear();

    for (const entry of this.workspaceWatchers.values()) {
      this.closeWatcherSafe(entry.watcher);
    }
    this.workspaceWatchers.clear();
    this.polledWorkspaces.clear();

    for (const bucket of this.stateWatchers.values()) {
      this.closeWatcherSafe(bucket.watcher);
    }
    this.stateWatchers.clear();
    this.polledStateDirs.clear();
  }

  private enableWorkspacePolling(key: string, ws: WatchedWorkspace): void {
    if (this.closed || this.polledWorkspaces.has(key)) return;
    const snapshot = this.pendingWorkspaceSnapshots.get(key) ?? this.snapshotWorkspace(ws.workspacePath);
    this.pendingWorkspaceSnapshots.delete(key);
    this.polledWorkspaces.set(key, { ws, snapshot });
    this.ensurePollTimer();
  }

  private enableStatePolling(
    dirPath: string,
    spec: { fileFilters: Map<string, Set<ToolName>>; watchAllTools: Set<ToolName> },
  ): void {
    if (this.closed || this.polledStateDirs.has(dirPath)) return;
    this.polledStateDirs.set(dirPath, {
      dirPath,
      fileFilters: new Map(spec.fileFilters),
      watchAllTools: new Set(spec.watchAllTools),
      snapshot: this.pendingStateSnapshots.get(dirPath) ?? this.snapshotStateDir(dirPath, spec),
    });
    this.pendingStateSnapshots.delete(dirPath);
    this.ensurePollTimer();
  }

  private ensurePollTimer(): void {
    if (this.closed) return;
    const needed = this.polledWorkspaces.size > 0 || this.polledStateDirs.size > 0;
    if (!needed) {
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.pollTimer = null;
      return;
    }
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.pollOnce(), POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
    // Catch the first post-registration write immediately instead of waiting a full interval.
    const kick = setTimeout(() => this.pollOnce(), Math.min(POLL_INTERVAL_MS, this.debounceMs));
    kick.unref?.();
  }

  private pollOnce(): void {
    if (this.closed) return;
    // Rotate the queue so thousands of existing folders don't block the event loop each tick.
    let remaining = Math.min(32, this.polledWorkspaces.size);
    for (const [key, entry] of this.polledWorkspaces) {
      if (remaining-- === 0) break;
      this.polledWorkspaces.delete(key);
      this.polledWorkspaces.set(key, entry);
      const next = this.snapshotWorkspace(entry.ws.workspacePath);
      for (const rel of entry.snapshot.keys()) {
        if (!next.has(rel)) this.scheduleWorkspaceFile(key, entry.ws, path.resolve(entry.ws.workspacePath, rel), 'rename');
      }
      for (const [rel, stamp] of next.entries()) {
        if (entry.snapshot.get(rel) === stamp) continue;
        this.scheduleWorkspaceFile(
          key,
          entry.ws,
          path.resolve(entry.ws.workspacePath, rel),
          'poll',
        );
      }
      entry.snapshot = next;
    }
    for (const entry of this.polledStateDirs.values()) {
      const next = this.snapshotStateDir(entry.dirPath, entry);
      for (const [base, stamp] of next.entries()) {
        if (entry.snapshot.get(base) === stamp) continue;
        const triggerPath = path.join(entry.dirPath, base);
        for (const tool of entry.watchAllTools) this.scheduleStateChange(tool, triggerPath);
        const matchedTools = entry.fileFilters.get(base);
        if (matchedTools) {
          for (const tool of matchedTools) this.scheduleStateChange(tool, triggerPath);
        }
      }
      entry.snapshot = next;
    }
  }

  private snapshotWorkspace(rootDir: string): Map<string, string> {
    const out = new Map<string, string>();
    if (!this.isExistingDirectory(rootDir)) return out;
    const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
    let visited = 0;
    while (stack.length > 0 && visited < MAX_POLL_ENTRIES) {
      const current = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (visited >= MAX_POLL_ENTRIES) break;
        visited += 1;
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(current.dir, entry.name);
        const rel = path.relative(rootDir, fullPath);
        if (isIgnoredWorkspaceRelPath(rel)) continue;
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          if (current.depth < 8) stack.push({ dir: fullPath, depth: current.depth + 1 });
        } else if (stat.isFile()) {
          out.set(rel, `${stat.mtimeMs}:${stat.size}`);
        }
      }
    }
    return out;
  }

  private snapshotStateDir(
    dirPath: string,
    spec: { fileFilters: Map<string, Set<ToolName>>; watchAllTools: Set<ToolName> },
  ): Map<string, string> {
    const out = new Map<string, string>();
    if (spec.watchAllTools.size > 0) {
      try {
        const st = fs.statSync(dirPath);
        out.set('.', `${st.mtimeMs}:${st.size}`);
      } catch {
        // directory missing
      }
    }
    for (const base of spec.fileFilters.keys()) {
      try {
        const st = fs.statSync(path.join(dirPath, base));
        out.set(base, `${st.mtimeMs}:${st.size}`);
      } catch {
        // file missing until created
      }
    }
    return out;
  }

  private scheduleWorkspaceFile(
    wsKey: string,
    ws: WatchedWorkspace,
    absPath: string,
    eventType: string,
  ): void {
    const timerKey = `${wsKey}\0${absPath}`;
    const prev = this.fileTimers.get(timerKey);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.fileTimers.delete(timerKey);
      if (this.closed) return;
      void this.emitWorkspacePath(ws, absPath, eventType);
    }, this.debounceMs);
    timer.unref?.();
    this.fileTimers.set(timerKey, timer);
  }

  private async emitWorkspacePath(
    ws: WatchedWorkspace,
    absPath: string,
    eventType: string,
  ): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        try { await this.onWorkspaceFileRemoved?.({ ...ws, absPath, eventType }); }
        catch (error) { this.onError?.(error); }
      }
      return;
    }

    if (stat.isFile()) {
      try {
        await this.onWorkspaceFileChange({
          tool: ws.tool,
          sessionId: ws.sessionId,
          absPath,
          eventType,
        });
      } catch (err) {
        this.onError?.(err);
      }
      return;
    }

    if (stat.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isFile() || IGNORED_BASENAMES.has(entry.name)) continue;
        const childPath = path.join(absPath, entry.name);
        if (!isInsideRoot(ws.workspacePath, childPath)) continue;
        try {
          await this.onWorkspaceFileChange({
            tool: ws.tool,
            sessionId: ws.sessionId,
            absPath: childPath,
            eventType,
          });
        } catch (err) {
          this.onError?.(err);
        }
      }
    }
  }

  private scheduleStateChange(tool: ToolName, triggerPath: string): void {
    const prev = this.stateTimers.get(tool);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.stateTimers.delete(tool);
      if (this.closed) return;
      Promise.resolve(this.onStateChange(tool, triggerPath)).catch((err) => this.onError?.(err));
    }, this.debounceMs);
    timer.unref?.();
    this.stateTimers.set(tool, timer);
  }

  private clearFileTimersForKey(wsKey: string): void {
    const prefix = `${wsKey}\0`;
    for (const [timerKey, timer] of this.fileTimers.entries()) {
      if (timerKey.startsWith(prefix)) {
        clearTimeout(timer);
        this.fileTimers.delete(timerKey);
      }
    }
  }

  private isExistingDirectory(dirPath: string): boolean {
    try {
      return fs.statSync(dirPath).isDirectory();
    } catch {
      return false;
    }
  }

  private closeWatcherSafe(watcher: fs.FSWatcher): void {
    try {
      watcher.close();
    } catch {
      // Ignore already-closed watcher.
    }
  }
}
