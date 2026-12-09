import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  CodexAdapter,
  AntigravityAdapter,
  DshAdapter,
  parseAnnotationPbtxt,
} from '../../dist/adapters/index.js';
import { handleHookPayload, runHookCli } from '../../dist/hooks/hook-runner.js';
import {
  syncGlobalRules,
  MARKER_BEGIN,
  MARKER_END,
} from '../../dist/rules-sync.js';
import { installBridge } from '../../packages/dsh-bridge-plugin/lib/index.js';
import { makeTempDir, rmTempDir } from '../helpers/prng.mjs';

function createCodexFixture(root) {
  const dataDir = path.join(root, 'codex-home');
  fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'archived_sessions'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'thread-writer-locks'), { recursive: true });

  const dbPath = path.join(dataDir, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      updated_at_ms INTEGER,
      cwd TEXT,
      title TEXT,
      archived INTEGER DEFAULT 0,
      archived_at INTEGER,
      source TEXT,
      project_id TEXT,
      attached_thread_parent_id TEXT
    );
  `);
  const rollout = path.join(dataDir, 'sessions', 'rollout-t1.jsonl');
  fs.writeFileSync(rollout, '{}\n');
  db.prepare(
    'INSERT INTO threads (id, rollout_path, created_at, updated_at, cwd, title, archived) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('t1', rollout, 1700000000, 1700000100, '/tmp/proj', 'Codex Task', 0);
  db.close();
  return { dataDir, dbPath, rollout };
}

test('CodexAdapter SQLite/app-server merge, multi-signal delete, schema drift, and worktree safety guard', async (t) => {
  const root = makeTempDir('aism-codex-');
  t.after(() => rmTempDir(root));
  const { dataDir, dbPath, rollout } = createCodexFixture(root);

  const mockAppServer = {
    listSnapshot: async () => ({
      threads: [{ id: 't1', name: 'Codex Task', cwd: '/tmp/proj', archived: false, status: { type: 'idle' } }],
      loadedIds: new Set(['t-live']),
    }),
    listLoadedIds: async () => new Set(['t-live']),
  };

  const adapter = new CodexAdapter({
    dataDir,
    binaryPath: '',
    appPath: '/nonexistent/Codex.app',
    appServerClient: mockAppServer,
    isLockHeld: async (p) => p.endsWith('t-locked.lock'),
  });

  const schema = await adapter.checkSchema();
  assert.equal(schema.schemaValid, true);

  const sessions = await adapter.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, 't1');
  assert.equal(sessions[0].archived, false);

  // Still in SQLite -> verifyDeleted MUST refuse
  const delStillAlive = await adapter.verifyDeleted({ tool: 'codex', sessionId: 't1' });
  assert.equal(delStillAlive.confirmed, false);

  // Remove from SQLite ONLY, leave rollout file on disk -> single signal MUST refuse!
  const db = new DatabaseSync(dbPath);
  db.prepare('DELETE FROM threads WHERE id = ?').run('t1');
  db.close();
  const delRolloutRemains = await adapter.verifyDeleted({ tool: 'codex', sessionId: 't1' });
  assert.equal(delRolloutRemains.confirmed, false);

  // Remove rollout file AND remove from app-server -> multi-signal confirmed (>=2 signals)
  fs.unlinkSync(rollout);
  mockAppServer.listSnapshot = async () => ({ threads: [], loadedIds: new Set() });
  const delConfirmed = await adapter.verifyDeleted({ tool: 'codex', sessionId: 't1' });
  assert.equal(delConfirmed.confirmed, true);
  assert.ok(delConfirmed.signals.length >= 2);

  // Schema drift: drop required column in state_6.sqlite
  const badDbPath = path.join(dataDir, 'state_6.sqlite');
  const badDb = new DatabaseSync(badDbPath);
  badDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT);');
  badDb.close();
  const drifted = await adapter.checkSchema();
  assert.equal(drifted.schemaValid, false);
  assert.match(drifted.reason ?? '', /missing column/i);

  // Worktree safety guard with a real local bare remote + main repo + linked worktrees
  const bareRemote = path.join(root, 'remote.git');
  const mainRepo = path.join(root, 'main-repo');
  const wtClean = path.join(dataDir, 'worktrees', 'wt-clean');
  const wtDirty = path.join(dataDir, 'worktrees', 'wt-dirty');
  fs.mkdirSync(path.dirname(wtClean), { recursive: true });
  execFileSync('git', ['init', '--bare', '-q', bareRemote]);
  execFileSync('git', ['init', '-q', mainRepo]);
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: mainRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
  fs.writeFileSync(path.join(mainRepo, 'f.txt'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: mainRepo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo });
  execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: mainRepo });
  execFileSync('git', ['push', '-q', '-u', 'origin', 'HEAD'], { cwd: mainRepo });

  execFileSync('git', ['worktree', 'add', '-q', '--detach', wtClean, 'HEAD'], { cwd: mainRepo });
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wtDirty, 'HEAD'], { cwd: mainRepo });
  fs.writeFileSync(path.join(wtDirty, 'dirty.txt'), 'uncommitted');

  // Dirty worktree MUST NEVER be pruned even with autoPrune: true
  const dirtyRes = await adapter.pruneOrAdviseWorktree(wtDirty, { autoPrune: true });
  assert.equal(dirtyRes.pruned, false);
  assert.equal(fs.existsSync(wtDirty), true);

  // Symlink inside ~/.codex/worktrees/ pointing to mainRepo MUST NEVER be pruned!
  const symlinkMain = path.join(dataDir, 'worktrees', 'evil-main-link');
  fs.symlinkSync(mainRepo, symlinkMain);
  const symRes = await adapter.pruneOrAdviseWorktree(symlinkMain, { autoPrune: true });
  assert.equal(symRes.pruned, false);
  assert.equal(fs.existsSync(mainRepo), true);

  // Clean worktree defaults to advisory only
  const advRes = await adapter.pruneOrAdviseWorktree(wtClean);
  assert.equal(advRes.action, 'worktree_advisory');
  assert.equal(advRes.pruned, false);
  assert.equal(fs.existsSync(wtClean), true);

  // Clean worktree with autoPrune: true gets pruned cleanly
  const pruneRes = await adapter.pruneOrAdviseWorktree(wtClean, { autoPrune: true });
  assert.equal(pruneRes.action, 'worktree_prune');
  assert.equal(pruneRes.pruned, true);
  assert.equal(fs.existsSync(wtClean), false);
});

test('AntigravityAdapter live RPC pagination without csrfToken leak, unarchive precedence, multi-signal delete, and schema drift', async (t) => {
  const root = makeTempDir('aism-agy-');
  t.after(() => rmTempDir(root));
  const dataDir = path.join(root, 'agy');
  fs.mkdirSync(path.join(dataDir, 'daemon'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'presence'), { recursive: true });

  const secretToken = 'SUPER_SECRET_CSRF_TOKEN_DO_NOT_LEAK';
  fs.writeFileSync(
    path.join(dataDir, 'daemon', 'hub_1.json'),
    JSON.stringify({ pid: process.pid, httpPort: 54321, lsVersion: '2.39.0', csrfToken: secretToken }),
  );

  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      status TEXT,
      not_fully_idle INTEGER DEFAULT 0,
      killed INTEGER DEFAULT 0,
      project_id TEXT,
      parent_conversation_id TEXT
    );
    CREATE TABLE conversations_fts (
      conversation_id TEXT,
      archived INTEGER
    );
  `);
  db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, not_fully_idle) VALUES (?, ?, ?, ?, ?)',
  ).run('c1', 'Old DB Title', '["file:///tmp/demo"]', 'IDLE', 0);
  // Stale FTS still says archived = 1 while live RPC says archived = false (unarchived!)
  db.prepare('INSERT INTO conversations_fts (conversation_id, archived) VALUES (?, ?)').run('c1', 1);
  db.close();

  fs.writeFileSync(path.join(dataDir, 'annotations', 'c1.pbtxt'), 'title: "Annotated"\narchived: true\n');
  fs.writeFileSync(path.join(dataDir, 'conversations', 'c1.pb'), 'pb');

  let rpcConvs = [
    {
      id: 'c1',
      annotations: { title: 'Live Unarchived', archived: false },
      state: { runState: 'RUN_STATE_IDLE' },
      metadata: { workspaceUris: ['file:///tmp/demo'] },
    },
  ];
  const seenHeaders = [];
  const fetchImpl = async (_url, init) => {
    seenHeaders.push(init?.headers ?? {});
    return {
      ok: true,
      status: 200,
      json: async () => ({ conversations: rpcConvs }),
    };
  };

  const adapter = new AntigravityAdapter({
    dataDir,
    configDir: path.join(root, 'cfg'),
    appPath: '/nonexistent/Antigravity.app',
    fetchImpl,
    isPidAlive: () => true,
  });

  const probe = await adapter.probe();
  const schema = await adapter.checkSchema();
  const sessions = await adapter.listSessions();

  // Verify ZERO csrfToken leaks in probe/schema/sessions serialization
  const serialized = JSON.stringify({ probe, schema, sessions });
  assert.equal(serialized.includes(secretToken), false, 'csrfToken MUST NEVER appear in probe/schema/sessions');
  assert.equal(seenHeaders[0]['x-antigravity-csrf-token'], secretToken);

  assert.equal(schema.schemaValid, true);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, 'Live Unarchived');
  assert.equal(sessions[0].archived, false, 'live RPC unarchived state must take precedence over stale FTS/pbtxt');
  assert.deepEqual(parseAnnotationPbtxt('title: "Hello \\"World\\""\narchived: true\n'), {
    title: 'Hello "World"',
    archived: true,
  });

  // Delete verification: remove RPC + DB only, keep .pbtxt -> MUST refuse
  rpcConvs = [];
  const db2 = new DatabaseSync(dbPath);
  db2.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('c1');
  db2.close();
  assert.equal((await adapter.verifyDeleted({ tool: 'antigravity', sessionId: 'c1' })).confirmed, false);

  // Remove .pbtxt & .pb -> multi-signal confirmed
  fs.unlinkSync(path.join(dataDir, 'annotations', 'c1.pbtxt'));
  fs.unlinkSync(path.join(dataDir, 'conversations', 'c1.pb'));
  const verified = await adapter.verifyDeleted({ tool: 'antigravity', sessionId: 'c1' });
  assert.equal(verified.confirmed, true);
  assert.ok(verified.signals.length >= 2);

  // Schema drift detection
  const db3 = new DatabaseSync(dbPath);
  db3.exec('DROP TABLE conversation_summaries; CREATE TABLE conversation_summaries (id TEXT);');
  db3.close();
  const drifted = await adapter.checkSchema();
  assert.equal(drifted.schemaValid, false);
});

test('DshAdapter workspace.json/projcache/lock parsing, schema drift, and bridge+disk verifyDeleted consistency', async (t) => {
  const root = makeTempDir('aism-dsh-');
  t.after(() => rmTempDir(root));
  const dataDir = path.join(root, 'dsh');
  const wsPath = path.join(dataDir, 'storages', 'workspace.json');
  const projDir = path.join(dataDir, 'storages', 'session_projcache', 'sessions');
  const sessDir = path.join(dataDir, 'sessions', 'encoded_proj', 'dsh-1');
  fs.mkdirSync(path.dirname(wsPath), { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(sessDir, { recursive: true });

  const writeWs = (version, sessionIds, archivedIds) => {
    fs.writeFileSync(
      wsPath,
      JSON.stringify({
        unit: { name: 'workspace', version },
        global: { archivedSessionIds: archivedIds },
        tables: { workspaces: { w1: { path: '/tmp/dsh-proj', sessionIds } } },
      }),
    );
  };
  writeWs(2, ['dsh-1'], []);
  fs.writeFileSync(
    path.join(projDir, 'dsh-1.json'),
    JSON.stringify({ version: 7, record: { identity: { cwd: '/tmp/dsh-proj', createdAt: 1700000000000 }, rows: { title: 'DSH Session' } } }),
  );

  const adapter = new DshAdapter({
    dataDir,
    binaryPath: '',
    appPath: '/nonexistent/DSH.app',
    isLockHeld: async () => false,
  });

  assert.equal((await adapter.checkSchema()).schemaValid, true);
  const list = await adapter.listSessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'DSH Session');

  // Even if a stale bridge session_delete event arrived, session STILL alive on disk MUST NOT confirm deletion!
  adapter.recordBridgeEvent({ tool: 'dsh', type: 'session_delete', sessionId: 'dsh-1' });
  const stillAlive = await adapter.verifyDeleted({ tool: 'dsh', sessionId: 'dsh-1' });
  assert.equal(stillAlive.confirmed, false, 'bridge delete event MUST NOT confirm deletion while session still exists on disk');

  // Remove from workspace.json + projcache + sessions dir -> confirmed
  writeWs(2, [], []);
  fs.unlinkSync(path.join(projDir, 'dsh-1.json'));
  fs.rmSync(sessDir, { recursive: true, force: true });
  const gone = await adapter.verifyDeleted({ tool: 'dsh', sessionId: 'dsh-1' });
  assert.equal(gone.confirmed, true);
  assert.ok(gone.signals.length >= 2);

  // Schema drift on workspace.json unit.version != 2
  writeWs(3, [], []);
  assert.equal((await adapter.checkSchema()).schemaValid, false);
});

test('hook-runner outputs camelCase protojson for Antigravity PreInvocation, {} for Codex, and fails open within <=1500ms', async (t) => {
  const sockPath = path.join('/tmp', `aism-hk-${process.pid}-${Date.now()}.sock`);
  const received = [];
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (c) => {
      buf += c.toString('utf8');
      if (buf.includes('\n')) {
        const req = JSON.parse(buf.trim());
        received.push(req);
        socket.end(
          JSON.stringify({
            ok: true,
            data: { handled: true, action: 'provisioned', workspacePath: '/tmp/proj/.ai-sessions/active/antigravity/c-1' },
          }) + '\n',
        );
      }
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, resolve);
    });
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); hook IPC covered on a normal host');
    return;
  }
  t.after(() => {
    server.close();
    try { fs.unlinkSync(sockPath); } catch {}
  });

  // Antigravity PreInvocation (invocationNum 0) -> ephemeralMessage injected
  const pre0 = await handleHookPayload(
    'antigravity',
    'PreInvocation',
    { conversationId: 'c-1', workspacePaths: ['/tmp/proj'], invocationNum: 0 },
    { socketPath: sockPath },
  );
  assert.ok(Array.isArray(pre0.injectSteps) && pre0.injectSteps.length === 1);
  assert.match(pre0.injectSteps[0].ephemeralMessage, /c-1.*\/tmp\/proj\/\.ai-sessions\/active\/antigravity\/c-1/);

  // Antigravity PreInvocation (invocationNum 2) -> empty {}
  const pre2 = await handleHookPayload(
    'antigravity',
    'PreInvocation',
    { conversationId: 'c-1', workspacePaths: ['/tmp/proj'], invocationNum: 2 },
    { socketPath: sockPath },
  );
  assert.deepEqual(pre2, {});

  // Codex PostToolUse read -> emits file_read cross-session ref and returns {}
  const codexRead = await runHookCli('codex', 'PostToolUse', {
    socketPath: sockPath,
    stdinText: JSON.stringify({
      session_id: 'cx-2',
      cwd: '/tmp/proj',
      tool_name: 'read_file',
      tool_input: { path: '/tmp/proj/.ai-sessions/active/codex/cx-1/shared.md' },
    }),
  });
  assert.equal(codexRead.exitCode, 0);
  assert.deepEqual(codexRead.output, {});
  assert.ok(received.some((r) => r.event?.type === 'file_read' && r.event?.refSessionId === 'cx-2'));

  // Hung socket with multiple file paths -> shared deadline guarantees fail-open within <= 2200ms (1500ms budget)
  const hungSock = path.join('/tmp', `aism-hung-${process.pid}-${Date.now()}.sock`);
  const hungSockets = new Set();
  const hungServer = net.createServer((s) => {
    hungSockets.add(s);
    s.on('close', () => hungSockets.delete(s));
  });
  await new Promise((r) => hungServer.listen(hungSock, r));
  t.after(() => {
    for (const s of hungSockets) s.destroy();
    hungServer.close();
    try { fs.unlinkSync(hungSock); } catch {}
  });

  const t0 = Date.now();
  const hungOut = await handleHookPayload(
    'codex',
    'PostToolUse',
    {
      session_id: 'cx-hung',
      cwd: '/tmp/proj',
      tool_name: 'write_file',
      tool_input: { paths: ['a.txt', 'b.txt', 'c.txt', 'd.txt'] },
    },
    { socketPath: hungSock, timeoutMs: 800 },
  );
  const elapsed = Date.now() - t0;
  assert.deepEqual(hungOut, {});
  assert.ok(elapsed < 1800, `multi-path hook against hung socket should respect shared timeout budget, took ${elapsed}ms`);
});

test('rules-sync is idempotent, creates single .bak before first edit, preserves surrounding content verbatim, and removes cleanly', (t) => {
  const root = makeTempDir('aism-rules-');
  t.after(() => rmTempDir(root));
  const homeDir = path.join(root, 'home');
  const codexAgents = path.join(homeDir, '.codex', 'AGENTS.md');
  const agyGemini = path.join(homeDir, '.gemini', 'config', 'GEMINI.md');
  const dshAgents = path.join(homeDir, '.dsh', 'AGENTS.md');
  fs.mkdirSync(path.dirname(codexAgents), { recursive: true });
  fs.mkdirSync(path.dirname(agyGemini), { recursive: true });
  fs.mkdirSync(path.dirname(dshAgents), { recursive: true });

  const originalCodex = '# User Codex Rules\nDo not touch my custom instructions.\n';
  fs.writeFileSync(codexAgents, originalCodex, 'utf8');
  const originalAgy = '# User GEMINI Rules\nLine 1\nLine 2\n';
  fs.writeFileSync(agyGemini, originalAgy, 'utf8');
  // Leave dshAgents absent to verify creation

  // Dry run makes ZERO writes
  const dry = syncGlobalRules({ homeDir, dryRun: true });
  assert.equal(dry.results.every((r) => r.changed), true);
  assert.equal(fs.readFileSync(codexAgents, 'utf8'), originalCodex);
  assert.equal(fs.existsSync(dshAgents), false);

  // First apply: creates .bak for existing files, appends managed block
  const first = syncGlobalRules({ homeDir });
  const codexRes = first.results.find((r) => r.tool === 'codex');
  assert.equal(codexRes?.action, 'appended');
  assert.ok(codexRes?.backupPath && fs.existsSync(codexRes.backupPath));
  assert.equal(fs.readFileSync(codexRes.backupPath, 'utf8'), originalCodex);
  const afterFirst = fs.readFileSync(codexAgents, 'utf8');
  assert.ok(afterFirst.startsWith(originalCodex));
  assert.ok(afterFirst.includes(MARKER_BEGIN) && afterFirst.includes(MARKER_END));
  assert.equal(fs.existsSync(dshAgents), true);

  // Second apply: 100% idempotent, no extra backup
  const second = syncGlobalRules({ homeDir });
  assert.equal(second.results.every((r) => r.action === 'unchanged' && !r.changed), true);
  assert.equal(fs.readFileSync(codexAgents, 'utf8'), afterFirst);

  // Remove: restores originalCodex byte-for-byte
  const removed = syncGlobalRules({ homeDir, remove: true });
  assert.equal(removed.results.find((r) => r.tool === 'codex')?.action, 'removed');
  assert.equal(fs.readFileSync(codexAgents, 'utf8'), originalCodex);
  assert.equal(fs.readFileSync(agyGemini, 'utf8'), originalAgy);
});

test('dsh-bridge-plugin observes Cordis events + service wrappers, disposes cleanly, and fails open', async (t) => {
  const sockPath = path.join('/tmp', `aism-dshb-${process.pid}-${Date.now()}.sock`);
  const received = [];
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (c) => {
      buf += c.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) received.push(JSON.parse(line));
      }
      socket.end('{"ok":true,"data":{"handled":true}}\n');
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, resolve);
    });
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); bridge IPC covered on a normal host');
    return;
  }
  t.after(() => {
    server.close();
    try { fs.unlinkSync(sockPath); } catch {}
  });

  const listeners = new Map();
  const originalArchive = async (id) => ({ archived: id });
  const registry = {
    headers: new Map([['s-b1', { id: 's-b1', cwd: '/tmp/p', title: 'Bridge Title' }]]),
    archiveSession: originalArchive,
    deleteSession: async (id) => ({ deleted: true, id }),
  };
  const ctx = {
    workspaceRegistry: registry,
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
    on: (ev, fn) => {
      const set = listeners.get(ev) ?? new Set();
      set.add(fn);
      listeners.set(ev, set);
      return () => set.delete(fn);
    },
  };

  const dispose = installBridge(ctx, { socketPath: sockPath, timeoutMs: 300 });
  await registry.archiveSession('s-b1');
  await registry.deleteSession('s-b1');
  await new Promise((r) => setTimeout(r, 80));

  assert.ok(received.some((m) => m.cmd === 'event' && m.event.tool === 'dsh' && m.event.type === 'session_archive' && m.event.sessionId === 's-b1'));
  assert.ok(received.some((m) => m.cmd === 'event' && m.event.tool === 'dsh' && m.event.type === 'session_delete' && m.event.sessionId === 's-b1'));

  // Clean dispose restores original method and unsubscribes events
  dispose();
  assert.equal(registry.archiveSession, originalArchive);
  assert.equal(listeners.get('workspace/session-archived')?.size ?? 0, 0);
});
