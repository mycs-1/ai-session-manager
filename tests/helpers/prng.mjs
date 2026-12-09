import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Deterministic mulberry32 PRNG for reproducible property-based tests. */
export function createPrng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    bool(prob = 0.5) {
      return next() < prob;
    },
    int(min, maxInclusive) {
      return min + Math.floor(next() * (maxInclusive - min + 1));
    },
    pick(arr) {
      return arr[Math.floor(next() * arr.length)];
    },
    string(len = 8) {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
      let out = '';
      for (let i = 0; i < len; i++) {
        out += alphabet[Math.floor(next() * alphabet.length)];
      }
      return out;
    },
  };
}

export function makeTempDir(prefix = 'ai-sm-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

/** Recursively hashes directory structure + file contents + symlink targets for zero-mutation assertions. */
export function snapshotTree(rootDir) {
  if (!fs.existsSync(rootDir)) return 'MISSING';
  const entries = [];
  const walk = (cur) => {
    const names = fs.readdirSync(cur).sort();
    for (const name of names) {
      const full = path.join(cur, name);
      const rel = path.relative(rootDir, full);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        entries.push(`L:${rel}->${fs.readlinkSync(full)}`);
      } else if (st.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full);
      } else if (st.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push(`F:${rel}:${hash}`);
      }
    }
  };
  walk(rootDir);
  return entries.join('\n');
}
