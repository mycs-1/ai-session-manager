import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export function findBinary(name: string): string | null {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of dirs.filter(dir => path.isAbsolute(dir))) {
    const file = path.join(dir, name);
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch {}
  }
  return null;
}
export function findApp(name: string): string {
  const system = path.join('/Applications', name);
  return fs.existsSync(system) ? system : path.join(os.homedir(), 'Applications', name);
}
const versions = new Map<string, { mtime: number; expires: number; value: Promise<string | null> }>();
export function binaryVersion(file: string | null): Promise<string | null> {
  if (!file) return Promise.resolve(null);
  const stat = fs.statSync(file, {throwIfNoEntry: false});
  if (!stat) return Promise.resolve(null);
  const now = Date.now();
  const old = versions.get(file);
  if (old && old.mtime === stat.mtimeMs && old.expires > now) return old.value;
  const value = run(file, ['--version'], {timeout: 2000}).then(({stdout}) =>
    /(\d+\.\d+\.\d+[^\s]*)/.exec(stdout)?.[1] ?? (stdout.trim() || null), () => null);
  versions.set(file, {mtime: stat.mtimeMs, expires: now + 600_000, value});
  return value;
}
