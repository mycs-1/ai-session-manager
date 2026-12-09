import fs from 'node:fs';
import path from 'node:path';
import {isSafeSessionId} from './policy.js';
import type {SessionSnapshot, SessionRecord} from './types.js';

// One batch owns one inventory. Never infer ownership from a project's cwd.
export class SessionSizeCalculator {
  private listings = new Map<string, {key: string; entries: fs.Dirent[]}>();
  constructor(private readonly root: string) {}
  private entries(dir: string): fs.Dirent[] {
    const st = fs.lstatSync(dir, {throwIfNoEntry:false});
    if (!st?.isDirectory()) return [];
    const key = st.ino + ':' + st.mtimeMs;
    const cached = this.listings.get(dir);
    if (cached?.key === key) return cached.entries;
    const entries = fs.readdirSync(dir,{withFileTypes:true});
    this.listings.set(dir,{key,entries});
    return entries;
  }
  // Batch callers own change notifications; measure() remains an unconditional disk read.
  private previous = new Map<string,{key:string; size:{toolDataBytes:number;workspaceBytes:number;diskSizeBytes:number}}>();
  measureBatch(snapshots: readonly SessionSnapshot[], records?: ReadonlyMap<string,SessionRecord>, dirty?: ReadonlySet<string>, force = false) {
    const next: typeof this.previous = new Map();
    const sizes = new Map<string,ReturnType<SessionSizeCalculator['measure']>>();
    for (const snap of snapshots) {
      const id = snap.sessionId, row = records?.get(id);
      const key = JSON.stringify([snap.tool,snap.updatedAt,snap.archived,snap.meta?.rolloutPath,snap.meta?.sessionDir,
        row?.tierRoot,row?.workspacePath,row?.archivePath,row?.managementState]);
      let entry = this.previous.get(id);
      if (force || !entry || entry.key !== key || dirty?.has(id)) {
        try { entry = {key,size:this.measure(snap,row)}; }
        catch { continue; } // Retry unreadable data, never record it as zero.
      }
      next.set(id,entry); sizes.set(id,entry.size);
    }
    this.previous = next;
    return sizes;
  }
  private safeParents = new Map<string,boolean>();
  private safeDir(root: string, dir: string): boolean {
    if (dir === root) return true;
    let safe = this.safeParents.get(dir);
    if (safe === undefined) {
      safe = this.safeDir(root,path.dirname(dir)) && fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory() === true;
      this.safeParents.set(dir,safe);
    }
    return safe;
  }
  private bytes(root: string, file: string): number {
    const rel = path.relative(root,file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return 0;
    if (!this.safeDir(root,path.dirname(file))) return 0;
    const st = fs.lstatSync(file, {throwIfNoEntry:false});
    if (!st || st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    return this.entries(file).reduce((n,e) => n + this.bytes(root,path.join(file,e.name)),0);
  }
  private conversationEntries?: fs.Dirent[];
  private conversations?: Map<string,string[]>;
  measure(snap: SessionSnapshot, record?: SessionRecord) {
    // A parent directory timestamp does not reflect writes inside existing files.
    this.safeParents.clear();
    const {tool,sessionId:id} = snap;
    let workspaceBytes = 0, toolDataBytes = 0;
    if (!isSafeSessionId(id)) return {toolDataBytes,workspaceBytes,diskSizeBytes:0};
    const files = new Set<string>();
    if (tool === 'codex') {
      const rollout = snap.meta?.rolloutPath;
      if (typeof rollout === 'string') {
        const raw = path.resolve(this.root,rollout).replace(/\.zst$/, '');
        for (const dir of ['sessions','archived_sessions']) {
          const base = path.join(this.root,dir);
          const file = dir === 'archived_sessions' ? path.join(base,path.basename(raw)) : raw;
          if (file.startsWith(base + path.sep)) {files.add(file);files.add(file+'.zst');}
        }
      }
    } else if (tool === 'dsh') {
      const dir = snap.meta?.sessionDir;
      if (typeof dir === 'string' && path.basename(dir) === id && path.dirname(path.dirname(dir)) === path.join(this.root,'sessions')) files.add(dir);
      files.add(path.join(this.root,'storages/session_projcache/sessions',id+'.json'));
    } else {
      const dir = path.join(this.root,'conversations');
      const entries = this.entries(dir);
      if (!this.conversations || this.conversationEntries !== entries) {
        this.conversationEntries = entries;
        this.conversations = new Map();
        for (const e of entries) {
          const key = e.name.split('.')[0]!;
          const list = this.conversations.get(key) ?? [];
          list.push(path.join(dir,e.name)); this.conversations.set(key,list);
        }
      }
      for (const file of this.conversations.get(id) ?? []) files.add(file);
      files.add(path.join(this.root,'brain',id));
      files.add(path.join(this.root,'annotations',id+'.pbtxt'));
    }
    for (const f of files) toolDataBytes += this.bytes(this.root,f);
    if (record?.managementState === 'managed' && record.tierRoot) {
      for (const sub of ['active','archive','.versions']) {
        const f = path.join(record.tierRoot,sub,tool,id);
        if (sub === 'active' && record.workspacePath !== f || sub === 'archive' && record.archivePath !== f) continue;
        workspaceBytes += this.bytes(record.tierRoot,f);
      }
    }
    return {toolDataBytes, workspaceBytes, diskSizeBytes: toolDataBytes + workspaceBytes};
  }
}
