import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function nativeHelper(): string | undefined {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return [process.env.AI_SM_NATIVE_HELPER, path.resolve(dir, '../menubar/build/aism-native'),
    path.resolve(dir, '../../../Helpers/aism-native'), path.join(os.homedir(), 'Applications/AI Session Manager.app/Contents/Helpers/aism-native')]
    .find((p): p is string => {
      if (!p) return false;
      try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
    });
}

const python = `import sys, os, json, fcntl
locked=[]
for p in json.load(sys.stdin):
 try:
  fd=os.open(p, os.O_RDONLY|os.O_NONBLOCK|os.O_NOFOLLOW)
  try: fcntl.flock(fd, fcntl.LOCK_SH|fcntl.LOCK_NB)
  finally: os.close(fd)
 except FileNotFoundError: pass
 except OSError: locked.append(p)
print(json.dumps({"locked":locked}))`;

// Reopen safely: the path may have changed since the flock probe.
export function lockPidActive(file: string, alive: (pid: number) => boolean): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) return true;
    const buf = Buffer.alloc(4097);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n === buf.length) return true;
    const text = buf.toString('utf8', 0, n).trim();
    if (/^\d+$/.test(text)) return alive(Number(text));
    try { const pid = JSON.parse(text)?.pid; return typeof pid === 'number' && alive(pid); }
    catch { return false; }
  } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ENOENT'; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export async function batchCheckFlocks(paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const helper = nativeHelper();
  // Line protocol cannot represent these paths. Treat them as busy rather than splitting them.
  const ambiguous = paths.filter(p => /[\r\n]/.test(p));
  const inputs = paths.filter(p => !/[\r\n]/.test(p));
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(helper ?? 'python3', helper ? ['flock-batch'] : ['-c', python],
        {timeout: 5000, maxBuffer: 16 << 20}, (err, stdout) => err ? reject(err) : resolve(stdout));
      child.stdin!.on('error', reject);
      child.stdin!.end(helper ? inputs.join('\n') + '\n' : JSON.stringify(inputs));
    });
    const {locked} = JSON.parse(output);
    if (!Array.isArray(locked) || !locked.every(p => typeof p === 'string')) throw Error('invalid flock result');
    return new Set([...ambiguous, ...locked]);
  } catch { return new Set(paths); } // Unknown lock state must never authorize cleanup.
}
