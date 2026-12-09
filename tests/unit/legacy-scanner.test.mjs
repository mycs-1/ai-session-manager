import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ConfigManager,
  RegistryDB,
  LifecycleEngine,
  StorageManager,
  TrashService,
  SandboxTrashBackend,
  LegacyOrphanScanner,
} from '../../dist/index.js';
import { makeTempDir, rmTempDir, snapshotTree } from '../helpers/prng.mjs';

function createAntigravityDb(dbPath, rows = [], parentEdges = []) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      status TEXT,
      not_fully_idle INTEGER,
      parent_conversation_id TEXT,
      last_modified_time TEXT
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    );
  `);
  const insSummary = db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, workspace_uris, status, not_fully_idle, parent_conversation_id, last_modified_time)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    insSummary.run(
      r.id,
      r.title ?? null,
      r.workspaceUris ?? null,
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.notFullyIdle ? 1 : 0,
      r.parentId ?? null,
      r.lastModifiedTime ?? '2026-12-08T10:00:00.000Z',
    );
  }
  const insParent = db.prepare(
    'INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)',
  );
  for (const e of parentEdges) {
    insParent.run(e.childId, e.parentId);
  }
  db.close();
}

function createCodexDb(dbPath, threads = [], spawnEdges = []) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      cwd TEXT,
      archived INTEGER DEFAULT 0,
      attached_thread_parent_id TEXT
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL
    );
  `);
  const ins = db.prepare(
    'INSERT INTO threads (id, rollout_path, cwd, archived, attached_thread_parent_id) VALUES (?, ?, ?, ?, ?)',
  );
  for (const t of threads) {
    ins.run(t.id, t.rolloutPath ?? null, t.cwd ?? null, t.archived ? 1 : 0, t.parentId ?? null);
  }
  const insEdge = db.prepare(
    'INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)',
  );
  for (const e of spawnEdges) {
    insEdge.run(e.parentId, e.childId);
  }
  db.close();
}

function writeDshWorkspace(dshDataDir, { workspaces = {}, archived = [], pinned = [] } = {}) {
  const wsPath = path.join(dshDataDir, 'storages', 'workspace.json');
  fs.mkdirSync(path.dirname(wsPath), { recursive: true });
  fs.writeFileSync(
    wsPath,
    JSON.stringify({
      unit: { name: 'workspace' },
      global: { archivedSessionIds: archived, pinnedSessionIds: pinned },
      tables: { workspaces },
    }),
  );
}

test('LegacyOrphanScanner (Antigravity): live RPC vs orphan artifacts, ancestor subagent exclusion, and 4-filter streaming transcript inference', async (t) => {
  const root = makeTempDir('aism-ls-agy-');
  t.after(() => rmTempDir(root));

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const liveRoot = 'agy-live-root-01';
  const liveChild1 = 'agy-live-child-01';
  const liveGrandChild = 'agy-live-grandchild-01';
  const lockedOrphan = 'agy-locked-orphan-01';
  const deletedRoot = 'agy-deleted-root-01';
  const deletedChild = 'agy-deleted-child-01';

  // Summaries DB has parent chains + running status; RPC has authoritative liveRoot only.
  createAntigravityDb(
    path.join(agyDir, 'conversation_summaries.db'),
    [
      { id: liveRoot, title: 'Live Root', workspaceUris: JSON.stringify([`file://${projectDir}`]) },
      { id: liveChild1, title: 'Live Child', parentId: liveRoot },
      { id: deletedRoot, title: 'Stale Summary Entry' },
    ],
    [
      { childId: liveGrandChild, parentId: liveChild1 },
      { childId: deletedChild, parentId: deletedRoot },
    ],
  );

  // Create brain/conversations/annotations/presence entries
  for (const id of [liveRoot, liveChild1, liveGrandChild, lockedOrphan, deletedRoot, deletedChild]) {
    fs.mkdirSync(path.join(agyDir, 'brain', id, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'brain', id, 'plan.md'), `plan for ${id}`);
    fs.mkdirSync(path.join(agyDir, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'conversations', `${id}.pb`), `pb-${id}`);
  }
  // Reserved brain dir must NEVER be reported
  fs.mkdirSync(path.join(agyDir, 'brain', 'tempmediaStorage'), { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'brain', 'tempmediaStorage', 'img.png'), 'png');

  // Annotation title for deletedRoot
  fs.mkdirSync(path.join(agyDir, 'annotations'), { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'annotations', `${deletedRoot}.pbtxt`), 'title: "Old Deleted Task"\n');

  // Presence locks: lockedOrphan is actively held; deletedRoot lock is stale/unheld
  const presenceDir = path.join(agyDir, 'presence');
  fs.mkdirSync(presenceDir, { recursive: true });
  const heldLock = path.join(presenceDir, `${lockedOrphan}.lock`);
  const staleLock = path.join(presenceDir, `${deletedRoot}.lock`);
  fs.writeFileSync(heldLock, '12345');
  fs.writeFileSync(staleLock, '');

  // Orphan .ai-sessions dir under projectDir
  const orphanManagedDir = path.join(projectDir, '.ai-sessions', 'active', 'antigravity', deletedRoot);
  fs.mkdirSync(orphanManagedDir, { recursive: true });
  fs.writeFileSync(path.join(orphanManagedDir, 'notes.txt'), 'temp');

  // External files referenced in deletedRoot transcript.jsonl to verify all 4 medium-confidence filters
  const untrackedScratch = path.join(projectDir, 'scratch-report.txt');
  const gitTrackedSrc = path.join(projectDir, 'app.ts');
  const crossRefFile = path.join(projectDir, 'shared-doc.md');
  const protectedFile = path.join(projectDir, 'deliverables', 'final.md');
  const symlinkEscape = path.join(projectDir, 'evil-link.txt');
  const toolInternalFile = path.join(agyDir, 'internal-note.txt');
  fs.mkdirSync(path.dirname(protectedFile), { recursive: true });
  fs.writeFileSync(untrackedScratch, 'generated scratch content');
  fs.writeFileSync(gitTrackedSrc, 'export const tracked = true;');
  fs.writeFileSync(crossRefFile, 'referenced by live session');
  fs.writeFileSync(protectedFile, 'deliverable output');
  fs.symlinkSync(untrackedScratch, symlinkEscape);
  fs.writeFileSync(toolInternalFile, 'internal');

  // Live conversation transcript references crossRefFile -> MUST prevent medium inference!
  fs.writeFileSync(
    path.join(agyDir, 'brain', liveRoot, '.system_generated', 'logs', 'transcript.jsonl'),
    `${JSON.stringify({ tool_calls: [{ name: 'read_file', args: { Path: crossRefFile } }] })}\n`,
  );

  // Orphan transcript has: a >600KB oversized line (must skip cleanly without crash),
  // plus write_file/edit_file entries for all candidate paths + projectDir itself.
  const hugeLine = JSON.stringify({
    type: 'GENERIC',
    content: 'A'.repeat(600 * 1024),
    secretToken: 'should-never-crash-or-leak',
  });
  const orphanLines = [
    hugeLine,
    JSON.stringify({
      tool_calls: [
        { name: 'write_file', args: { Path: untrackedScratch } },
        { name: 'edit_file', args: { TargetFile: gitTrackedSrc } },
        { name: 'write_file', args: { Path: crossRefFile } },
        { name: 'write_file', args: { Path: protectedFile } },
        { name: 'write_file', args: { Path: symlinkEscape } },
        { name: 'write_file', args: { Path: toolInternalFile } },
        { name: 'write_file', args: { Path: projectDir } },
      ],
    }),
  ];
  fs.writeFileSync(
    path.join(agyDir, 'brain', deletedRoot, '.system_generated', 'logs', 'transcript.jsonl'),
    `${orphanLines.join('\n')}\n`,
  );

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    overrides: { antigravity: { dataDir: agyDir } },
  });

  const trackedSet = new Set([fs.realpathSync(gitTrackedSrc)]);
  const scanner = new LegacyOrphanScanner({
    configManager: cm,
    homeDir,
    antigravityDataDir: agyDir,
    extraProjectRoots: [projectDir],
    antigravityRpcListIds: async () => new Set([liveRoot]),
    isLockHeld: async (p) => path.resolve(p) === path.resolve(heldLock),
    gitRunner: async (args, cwd) => {
      if (args[0] === 'ls-files') {
        const target = fs.realpathSync(path.join(cwd, args[args.length - 1]));
        return { ok: trackedSet.has(target), stdout: trackedSet.has(target) ? target : '', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: '' };
    },
  });

  const scan = await scanner.scan({ tool: 'antigravity' });
  const ids = new Set(scan.items.map((i) => i.sessionId));

  // ZERO false positives on live root, multi-hop subagents, locked session, or reserved dirs
  assert.equal(ids.has(liveRoot), false);
  assert.equal(ids.has(liveChild1), false);
  assert.equal(ids.has(liveGrandChild), false);
  assert.equal(ids.has(lockedOrphan), false);
  assert.equal(ids.has('tempmediaStorage'), false);

  // Deleted root & deleted child ARE reported
  assert.equal(ids.has(deletedRoot), true);
  assert.equal(ids.has(deletedChild), true);

  const rootItem = scan.items.find((i) => i.sessionId === deletedRoot);
  assert.ok(rootItem);
  assert.equal(rootItem.title, 'Old Deleted Task');

  const highPaths = new Set(rootItem.files.filter((f) => f.confidence === 'high').map((f) => f.path));
  assert.equal(highPaths.has(path.join(agyDir, 'brain', deletedRoot)), true);
  assert.equal(highPaths.has(path.join(agyDir, 'conversations', `${deletedRoot}.pb`)), true);
  assert.equal(highPaths.has(path.join(agyDir, 'annotations', `${deletedRoot}.pbtxt`)), true);
  assert.equal(highPaths.has(staleLock), true);
  assert.equal(highPaths.has(fs.realpathSync(orphanManagedDir)), true);
  assert.equal(rootItem.files.filter((f) => f.confidence === 'high').every((f) => f.defaultSelected === true), true);

  // Medium-confidence files: ONLY untrackedScratch passes all 4 strict filters!
  const medFiles = rootItem.files.filter((f) => f.confidence === 'medium');
  assert.equal(medFiles.length, 1, `expected only untrackedScratch, got ${medFiles.map((f) => f.path).join(', ')}`);
  assert.equal(fs.realpathSync(medFiles[0].path), fs.realpathSync(untrackedScratch));
  assert.equal(medFiles[0].defaultSelected, false);
  assert.match(medFiles[0].reasonZh, /未纳入 Git/);

  // Fallback to conversation_summaries.db when RPC is offline (returns null):
  // deletedRoot IS in summaries DB so fallback must NOT report deletedRoot or deletedChild!
  const offlineScanner = new LegacyOrphanScanner({
    configManager: cm,
    homeDir,
    antigravityDataDir: agyDir,
    antigravityRpcListIds: async () => null,
    isLockHeld: async () => false,
  });
  const offlineScan = await offlineScanner.scan({ tool: 'antigravity' });
  const offlineIds = new Set(offlineScan.items.map((i) => i.sessionId));
  assert.equal(offlineIds.has(deletedRoot), false, 'DB fallback must treat summary rows as live');
  assert.equal(offlineIds.has(deletedChild), false, 'DB fallback must exclude children of summary rows');
});

test('LegacyOrphanScanner (Antigravity live RPC): paginated archived conversations + rootConversationId subagents never flagged, csrf token never leaked', async (t) => {
  const root = makeTempDir('aism-ls-agyrpc-');
  t.after(() => rmTempDir(root));

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(path.join(agyDir, 'daemon'), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const liveRoot = 'rpc-live-root-0001';
  const archivedRoot = 'rpc-archived-root-0001';
  const rootConversationChild = 'rpc-root-child-0001';
  const parentConversationChild = 'rpc-parent-child-0001';
  const deadConversation = 'rpc-dead-conv-0001';
  const csrfToken = 'super-secret-csrf-token-value';

  const page1 = {
    conversations: [
      {
        id: liveRoot,
        metadata: { workspaceUris: [`file://${projectDir}`] },
      },
    ],
    nextPageToken: 'page-2',
  };
  const page2 = {
    conversations: [
      { id: archivedRoot, metadata: { workspaceUris: [projectDir] } },
      { id: rootConversationChild, metadata: { rootConversationId: liveRoot } },
      { id: parentConversationChild, metadata: { parentConversationId: liveRoot } },
    ],
  };

  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      requests.push({ headers: req.headers, parsed });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(parsed.pageToken === 'page-2' ? page2 : page1));
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    t.skip('sandbox denies loopback TCP listen (EPERM); live RPC covered on a normal host');
    return;
  }
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  fs.writeFileSync(
    path.join(agyDir, 'daemon', 'hub_1.json'),
    JSON.stringify({ pid: process.pid, httpPort: port, csrfToken }),
  );

  for (const id of [
    liveRoot,
    archivedRoot,
    rootConversationChild,
    parentConversationChild,
    deadConversation,
  ]) {
    fs.mkdirSync(path.join(agyDir, 'brain', id), { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'brain', id, 'note.md'), `note-${id}`);
    fs.mkdirSync(path.join(agyDir, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'conversations', `${id}.pb`), `pb-${id}`);
  }

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    overrides: { antigravity: { dataDir: agyDir } },
  });
  const scanner = new LegacyOrphanScanner({
    configManager: cm,
    homeDir,
    antigravityDataDir: agyDir,
    isLockHeld: async () => false,
  });

  const scan = await scanner.scan({ tool: 'antigravity' });
  const ids = new Set(scan.items.map((i) => i.sessionId));

  assert.equal(ids.has(liveRoot), false, 'live root flagged');
  assert.equal(ids.has(archivedRoot), false, 'archived conversation from RPC must stay protected');
  assert.equal(ids.has(rootConversationChild), false, 'rootConversationId subagent must stay protected');
  assert.equal(ids.has(parentConversationChild), false, 'parentConversationId subagent must stay protected');
  assert.equal(ids.has(deadConversation), true, 'conversation absent from RPC must be flagged');

  assert.equal(requests.length, 2, 'RPC pagination must follow nextPageToken');
  assert.equal(requests[0].parsed.includeArchived, true);
  assert.equal(requests[0].headers['x-antigravity-csrf-token'], csrfToken);
  assert.equal(requests[1].parsed.pageToken, 'page-2');

  // Token must never surface in the scan result (no credential leakage into UI/JSON).
  assert.equal(JSON.stringify(scan).includes(csrfToken), false);
});

test('LegacyOrphanScanner (DSH): workspace.json active/archived/pinned + mnemon/subagent exclusion + conservative cwd inference', async (t) => {
  const root = makeTempDir('aism-ls-dsh-');
  t.after(() => rmTempDir(root));

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const dshDir = path.join(homeDir, '.dsh');
  const codexDir = path.join(homeDir, '.codex');
  const liveCwd = path.join(root, 'live-repo');
  const codexBusyCwd = path.join(root, 'codex-busy-repo');
  const orphanCwd = path.join(root, 'orphan-repo');
  fs.mkdirSync(homeDir, { recursive: true });
  for (const d of [liveCwd, codexBusyCwd, orphanCwd]) {
    fs.mkdirSync(path.join(d, '.git'), { recursive: true });
  }

  const liveUuid = '11111111-2222-4333-8444-555555555555';
  const liveSess = `session-${liveUuid}`;
  const archivedSess = 'session-archived-01';
  const pinnedSess = 'session-pinned-01';
  const childViaParentField = 'session-sub-field-01';
  const childViaMnemonPrefix = `mnemon-run-v1-${liveUuid}`;
  const childViaReverseRef = 'session-sub-ref-01';
  const lockedSess = 'session-locked-01';
  const orphanSess = 'session-orphan-01';
  const orphanInCodexCwd = 'session-orphan-shared-cwd';

  writeDshWorkspace(dshDir, {
    workspaces: { ws1: { path: liveCwd, sessionIds: [liveSess] } },
    archived: [archivedSess],
    pinned: [pinnedSess],
  });

  // Codex has a live thread occupying codexBusyCwd (Bug #3b regression: DSH must not infer files in live Codex cwd!)
  createCodexDb(path.join(codexDir, 'state_5.sqlite'), [
    { id: '00000000-0000-4000-8000-000000000010', cwd: codexBusyCwd, archived: false },
  ]);

  const projDir = path.join(dshDir, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(projDir, { recursive: true });
  const nowMs = Date.now();
  const writeProj = (id, obj) => fs.writeFileSync(path.join(projDir, `${id}.json`), JSON.stringify(obj));

  writeProj(liveSess, {
    record: {
      identity: { cwd: liveCwd, createdAt: nowMs - 5000 },
      rows: { title: { val: 'Live Session' }, refNote: childViaReverseRef },
    },
  });
  writeProj(childViaParentField, {
    record: { identity: { cwd: liveCwd, parentSessionId: archivedSess }, rows: { title: 'Child' } },
  });
  // Intentionally NO parentSessionId and NOT mentioned in liveSess projcache: tests mnemon-* -> session-<uuid> link!
  writeProj(childViaMnemonPrefix, {
    record: { identity: { cwd: liveCwd, createdAt: nowMs - 4000 }, rows: {} },
  });
  writeProj(orphanSess, {
    record: {
      identity: { cwd: orphanCwd, createdAt: nowMs - 5000 },
      rows: { title: { val: 'Deleted DSH Task' } },
    },
  });
  writeProj(orphanInCodexCwd, {
    record: {
      identity: { cwd: codexBusyCwd, createdAt: nowMs - 5000 },
      rows: { title: { val: 'Deleted In Shared CWD' } },
    },
  });

  for (const id of [
    liveSess,
    archivedSess,
    pinnedSess,
    childViaParentField,
    childViaMnemonPrefix,
    childViaReverseRef,
    lockedSess,
    orphanSess,
    orphanInCodexCwd,
  ]) {
    const sDir = path.join(dshDir, 'sessions', 'encoded-ws', id);
    fs.mkdirSync(sDir, { recursive: true });
    fs.writeFileSync(path.join(sDir, 'session.v4.jsonl.zstd'), `data-${id}`);
    fs.writeFileSync(path.join(sDir, 'session.lock'), '');
  }

  // Create files in orphanCwd (one untracked in window, one git-tracked, one in codexBusyCwd)
  const orphanUntracked = path.join(orphanCwd, 'temp-output.txt');
  const orphanTracked = path.join(orphanCwd, 'tracked.js');
  const codexCwdUntracked = path.join(codexBusyCwd, 'codex-untracked.txt');
  fs.writeFileSync(orphanUntracked, 'untracked');
  fs.writeFileSync(orphanTracked, 'tracked');
  fs.writeFileSync(codexCwdUntracked, 'active codex file');

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    overrides: { dsh: { dataDir: dshDir }, codex: { dataDir: codexDir } },
  });
  const trackedSet = new Set([fs.realpathSync(orphanTracked)]);
  const lockedPath = path.join(dshDir, 'sessions', 'encoded-ws', lockedSess, 'session.lock');

  const scanner = new LegacyOrphanScanner({
    configManager: cm,
    homeDir,
    dshDataDir: dshDir,
    codexDataDir: codexDir,
    isLockHeld: async (p) => path.resolve(p) === path.resolve(lockedPath),
    gitRunner: async (args, cwd) => {
      if (args[0] === 'ls-files') {
        const target = fs.realpathSync(path.join(cwd, args[args.length - 1]));
        return { ok: trackedSet.has(target), stdout: trackedSet.has(target) ? target : '', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: '' };
    },
  });

  const scan = await scanner.scan({ tool: 'dsh' });
  const ids = new Set(scan.items.map((i) => i.sessionId));

  // ZERO false positives on live, archived, pinned, all subagent/mnemon types, and locked sessions
  for (const keepId of [
    liveSess,
    archivedSess,
    pinnedSess,
    childViaParentField,
    childViaMnemonPrefix,
    childViaReverseRef,
    lockedSess,
  ]) {
    assert.equal(ids.has(keepId), false, `DSH live/child session ${keepId} MUST NOT be flagged as orphan`);
  }

  assert.equal(ids.has(orphanSess), true);
  const orphanItem = scan.items.find((i) => i.sessionId === orphanSess);
  assert.equal(orphanItem.title, 'Deleted DSH Task');
  const medPaths = orphanItem.files.filter((f) => f.confidence === 'medium').map((f) => fs.realpathSync(f.path));
  assert.deepEqual(medPaths, [fs.realpathSync(orphanUntracked)]);

  // Orphan whose cwd is currently active in Codex MUST NOT infer codexCwdUntracked!
  const sharedItem = scan.items.find((i) => i.sessionId === orphanInCodexCwd);
  assert.ok(sharedItem);
  assert.equal(
    sharedItem.files.filter((f) => f.confidence === 'medium').length,
    0,
    'must not infer medium files from a cwd occupied by another live tool (Codex)',
  );

  // Same rule for a cwd that is live in Antigravity: a DSH orphan sharing it must not infer files.
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const agyLiveCwd = path.join(root, 'agy-busy-repo');
  const dshOrphanInAgyCwd = 'session-orphan-agy-shared';
  fs.mkdirSync(path.join(agyLiveCwd, '.git'), { recursive: true });
  createAntigravityDb(path.join(agyDir, 'conversation_summaries.db'), [
    { id: 'agy-live-shared', title: 'Agy Live', workspaceUris: JSON.stringify([`file://${agyLiveCwd}`]) },
  ]);
  writeProj(dshOrphanInAgyCwd, {
    record: { identity: { cwd: agyLiveCwd, createdAt: nowMs - 5000 }, rows: { title: { val: 'DSH In AGY CWD' } } },
  });
  fs.mkdirSync(path.join(dshDir, 'sessions', 'encoded-ws', dshOrphanInAgyCwd), { recursive: true });
  fs.writeFileSync(path.join(agyLiveCwd, 'agy-untracked.txt'), 'agy active file');

  const crossToolScanner = new LegacyOrphanScanner({
    configManager: new ConfigManager({
      homeDir,
      appDataDir,
      overrides: { dsh: { dataDir: dshDir }, codex: { dataDir: codexDir }, antigravity: { dataDir: agyDir } },
    }),
    homeDir,
    dshDataDir: dshDir,
    codexDataDir: codexDir,
    antigravityDataDir: agyDir,
    antigravityRpcListIds: async () => new Set(['agy-live-shared']),
    isLockHeld: async () => false,
    gitRunner: async () => ({ ok: false, stdout: '', stderr: '' }),
  });
  const crossScan = await crossToolScanner.scan({ tool: 'dsh' });
  const crossItem = crossScan.items.find((i) => i.sessionId === dshOrphanInAgyCwd);
  assert.ok(crossItem, 'DSH orphan itself should still be reported');
  assert.equal(
    crossItem.files.filter((f) => f.confidence === 'medium').length,
    0,
    'must not infer medium files from a cwd live in Antigravity',
  );
});

test('LegacyOrphanScanner (Codex): live/archived/spawned threads + double-UUID sub-rollout protection + clean vs dirty worktrees', async (t) => {
  const root = makeTempDir('aism-ls-codex-');
  t.after(() => rmTempDir(root));

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const codexDir = path.join(homeDir, '.codex');
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const liveParentUuid = '00000000-0000-4000-8000-000000000101';
  const liveSubRolloutUuid = '00000000-0000-4000-8000-000000000102';
  const liveArchivedUuid = '00000000-0000-4000-8000-000000000103';
  const liveSpawnChildUuid = '00000000-0000-4000-8000-000000000104';
  const deadParentUuid = '00000000-0000-4000-8000-000000000201';
  const deadSubRolloutUuid = '00000000-0000-4000-8000-000000000202';
  const deadSimpleUuid = '00000000-0000-4000-8000-000000000203';
  const lockedDeadUuid = '00000000-0000-4000-8000-000000000204';

  const activeWt = path.join(codexDir, 'worktrees', 'wt-live', 'repo');
  const cleanOrphanWt = path.join(codexDir, 'worktrees', 'wt-clean', 'repo');
  const dirtyOrphanWt = path.join(codexDir, 'worktrees', 'wt-dirty', 'repo');
  for (const wt of [activeWt, cleanOrphanWt, dirtyOrphanWt]) {
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /tmp/fake-gitdir\n');
    fs.writeFileSync(path.join(wt, 'README.md'), 'repo');
  }

  createCodexDb(
    path.join(codexDir, 'state_5.sqlite'),
    [
      { id: liveParentUuid, cwd: activeWt, archived: false },
      { id: liveArchivedUuid, cwd: projectDir, archived: true },
    ],
    [{ parentId: liveParentUuid, childId: liveSpawnChildUuid }],
  );

  const sessDayDir = path.join(codexDir, 'sessions', '2026', '12', '08');
  fs.mkdirSync(sessDayDir, { recursive: true });
  // Double-UUID sub-rollout belonging to LIVE parent thread (Bug #1 regression!)
  fs.writeFileSync(
    path.join(sessDayDir, `rollout-2026-12-08T01-00-00-${liveParentUuid}_${liveSubRolloutUuid}.jsonl.zst`),
    'zst-live-sub',
  );
  // Spawned child rollout belonging to live parent via thread_spawn_edges
  fs.writeFileSync(
    path.join(sessDayDir, `rollout-2026-12-08T01-01-00-${liveSpawnChildUuid}.jsonl`),
    `${JSON.stringify({ id: liveSpawnChildUuid, cwd: projectDir })}\n`,
  );
  // Archived live thread rollout
  fs.mkdirSync(path.join(codexDir, 'archived_sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'archived_sessions', `rollout-2026-12-08T01-02-00-${liveArchivedUuid}.jsonl`),
    `${JSON.stringify({ id: liveArchivedUuid, cwd: projectDir })}\n`,
  );
  // Double-UUID sub-rollout where BOTH parent & sub are dead -> MUST be flagged as orphan!
  const deadDoubleRollout = path.join(
    sessDayDir,
    `rollout-2026-12-08T01-03-00-${deadParentUuid}_${deadSubRolloutUuid}.jsonl.zst`,
  );
  fs.writeFileSync(deadDoubleRollout, 'zst-dead-sub');
  // Simple dead rollout with header title
  const deadSimpleRollout = path.join(sessDayDir, `rollout-2026-12-08T01-04-00-${deadSimpleUuid}.jsonl`);
  fs.writeFileSync(
    deadSimpleRollout,
    `${JSON.stringify({ payload: { id: deadSimpleUuid, cwd: projectDir, title: 'Deleted Codex Chat' } })}\n`,
  );

  // Thread writer locks: one held (excluded), one stale (orphan)
  const locksDir = path.join(codexDir, 'thread-writer-locks');
  fs.mkdirSync(locksDir, { recursive: true });
  const heldLock = path.join(locksDir, `${lockedDeadUuid}.lock`);
  const staleLock = path.join(locksDir, `${deadSimpleUuid}.lock`);
  fs.writeFileSync(heldLock, '99999');
  fs.writeFileSync(staleLock, '');

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    overrides: { codex: { dataDir: codexDir } },
  });
  const dirtyReal = fs.realpathSync(dirtyOrphanWt);

  const scanner = new LegacyOrphanScanner({
    configManager: cm,
    homeDir,
    codexDataDir: codexDir,
    isLockHeld: async (p) => path.resolve(p) === path.resolve(heldLock),
    gitRunner: async (args, cwd) => {
      const realCwd = fs.realpathSync(cwd);
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') {
        return { ok: true, stdout: 'true\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-dir') {
        return { ok: true, stdout: '/tmp/main/.git/worktrees/sub\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
        return { ok: true, stdout: '/tmp/main/.git\n', stderr: '' };
      }
      if (args[0] === 'status') {
        return { ok: true, stdout: realCwd === dirtyReal ? ' M README.md\n' : '', stderr: '' };
      }
      if (args[0] === 'rev-list') {
        return { ok: true, stdout: '0\n', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: '' };
    },
  });

  const scan = await scanner.scan({ tool: 'codex' });
  const ids = new Set(scan.items.map((i) => i.sessionId));
  const allOrphanPaths = new Set(scan.items.flatMap((i) => i.files.map((f) => fs.realpathSync(f.path))));

  // Live parent, live double-UUID sub-rollout, archived thread, spawned child, locked thread -> NEVER flagged
  assert.equal(ids.has(liveParentUuid), false);
  assert.equal(ids.has(liveSubRolloutUuid), false, 'double-UUID sub-rollout of live parent MUST NOT be flagged');
  assert.equal(ids.has(liveArchivedUuid), false);
  assert.equal(ids.has(liveSpawnChildUuid), false);
  assert.equal(ids.has(lockedDeadUuid), false);

  // Active & dirty worktrees NEVER flagged; clean orphan worktree IS flagged
  assert.equal(allOrphanPaths.has(fs.realpathSync(activeWt)), false);
  assert.equal(allOrphanPaths.has(dirtyReal), false);
  assert.equal(allOrphanPaths.has(fs.realpathSync(cleanOrphanWt)), true);

  // Truly dead rollouts & stale lock ARE flagged
  assert.equal(allOrphanPaths.has(fs.realpathSync(deadDoubleRollout)), true);
  assert.equal(allOrphanPaths.has(fs.realpathSync(deadSimpleRollout)), true);
  assert.equal(allOrphanPaths.has(fs.realpathSync(staleLock)), true);
  assert.equal(scan.items.find((i) => i.sessionId === deadSimpleUuid)?.title, 'Deleted Codex Chat');

  // trashLegacyItems must refuse the dirty worktree (even though it is under ~/.codex/worktrees)
  // and must only move the clean one to Trash.
  const trashDir = path.join(root, 'trash');
  const db = new RegistryDB(path.join(root, 'registry.sqlite'));
  t.after(() => db.close());
  const trashScanner = new LegacyOrphanScanner({
    configManager: cm,
    db,
    trash: new TrashService(new SandboxTrashBackend(trashDir)),
    homeDir,
    codexDataDir: codexDir,
    isLockHeld: async () => false,
    gitRunner: async (args, cwd) => {
      const realCwd = fs.realpathSync(cwd);
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') {
        return { ok: true, stdout: 'true\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-dir') {
        return { ok: true, stdout: '/tmp/main/.git/worktrees/sub\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
        return { ok: true, stdout: '/tmp/main/.git\n', stderr: '' };
      }
      if (args[0] === 'status') {
        return { ok: true, stdout: realCwd === dirtyReal ? ' M README.md\n' : '', stderr: '' };
      }
      if (args[0] === 'rev-list') {
        return { ok: true, stdout: '0\n', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: '' };
    },
  });
  const cleanWtItem = scan.items.find((i) =>
    i.files.some((f) => fs.realpathSync(f.path) === fs.realpathSync(cleanOrphanWt)),
  );
  assert.ok(cleanWtItem, 'clean worktree orphan item must exist');
  const dirtyWtItem = scan.items.find((i) =>
    i.files.some((f) => fs.realpathSync(f.path) === fs.realpathSync(dirtyOrphanWt)),
  );
  const dirtyCleanup = await trashScanner.trashLegacyItems([
    { tool: 'codex', sessionId: cleanWtItem.sessionId, paths: [cleanOrphanWt] },
    ...(dirtyWtItem
      ? [{ tool: 'codex', sessionId: dirtyWtItem.sessionId, paths: [dirtyOrphanWt] }]
      : []),
  ]);
  assert.equal(dirtyCleanup.trashedCount, 1, 'only the clean worktree may be trashed');
  assert.equal(fs.existsSync(dirtyOrphanWt), true, 'dirty worktree must be refused');
  assert.equal(fs.existsSync(cleanOrphanWt), false);
  // A dirty worktree is never even offered as an orphan, so it can't be selected for trashing.
  assert.equal(dirtyWtItem, undefined, 'dirty worktree must not appear in the orphan scan at all');
});

test('LegacyOrphanScanner.trashLegacyItems rejects arbitrary/traversal/symlink/live paths and restores 100% losslessly without corrupting registry sessions', async (t) => {
  const root = makeTempDir('aism-ls-trash-');
  t.after(() => rmTempDir(root));

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const trashDir = path.join(root, 'trash');
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const orphanId = 'agy-orphan-trash-01';
  const liveId = 'agy-live-keep-01';
  createAntigravityDb(path.join(agyDir, 'conversation_summaries.db'), [{ id: liveId, title: 'Live' }]);

  const orphanBrain = path.join(agyDir, 'brain', orphanId);
  const orphanPb = path.join(agyDir, 'conversations', `${orphanId}.pb`);
  const arbitraryFile = path.join(projectDir, 'user-important.txt');
  const symlinkToOrphan = path.join(root, 'symlink-to-orphan');
  fs.mkdirSync(path.join(orphanBrain, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(orphanBrain, 'nested', 'artifact.md'), 'hello artifact');
  fs.mkdirSync(path.dirname(orphanPb), { recursive: true });
  fs.writeFileSync(orphanPb, 'binary-pb-payload');
  fs.writeFileSync(arbitraryFile, 'DO NOT DELETE');
  fs.symlinkSync(orphanPb, symlinkToOrphan);

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    overrides: { mode: 'enforce', antigravity: { dataDir: agyDir } },
  });
  const db = new RegistryDB(cm.getGlobalConfig().dbPath);
  t.after(() => db.close());
  const trash = new TrashService(new SandboxTrashBackend(trashDir));
  const storage = new StorageManager();
  const engine = new LifecycleEngine({ configManager: cm, db, trash, storage });

  // Pre-seed an existing legacy_unmanaged session row with its own workspacePath + tracked file
  // (Bug #2 regression: restoring a legacy_orphan .pb file MUST NOT overwrite workspacePath!)
  const resolved = cm.resolveForProject(projectDir);
  const prov = storage.provisionWorkspace({
    tool: 'antigravity',
    sessionId: orphanId,
    title: 'Original Legacy',
    resolvedConfig: resolved,
  });
  const origWsFile = path.join(prov.workspacePath, 'keep.txt');
  fs.writeFileSync(origWsFile, 'ws-content');
  db.upsertSession({
    tool: 'antigravity',
    sessionId: orphanId,
    title: 'Original Legacy',
    projectRoot: resolved.projectRoot,
    tierRoot: prov.tierRoot,
    workspacePath: prov.workspacePath,
    managementState: 'legacy_unmanaged',
    lifecycleState: 'active',
  });
  const origTracked = db.upsertTrackedFile({
    tool: 'antigravity',
    sessionId: orphanId,
    relPath: 'keep.txt',
    absPath: origWsFile,
    sizeBytes: 10,
  });

  const scanner = new LegacyOrphanScanner({
    configManager: cm,
    db,
    trash,
    homeDir,
    antigravityDataDir: agyDir,
    antigravityRpcListIds: async () => new Set([liveId]),
    isLockHeld: async () => false,
  });

  const beforeBrainTree = snapshotTree(orphanBrain);
  const beforePbBytes = fs.readFileSync(orphanPb);

  // Attempt malicious + valid paths in one batch
  const traversalPath = path.join(orphanBrain, '..', '..', '..', '..', 'project', 'user-important.txt');
  const trashRes = await scanner.trashLegacyItems([
    {
      tool: 'antigravity',
      sessionId: orphanId,
      paths: [arbitraryFile, traversalPath, symlinkToOrphan, projectDir, homeDir, orphanBrain, orphanPb],
    },
    {
      tool: 'antigravity',
      sessionId: liveId,
      paths: [arbitraryFile],
    },
  ]);

  assert.equal(trashRes.trashedCount, 2);
  assert.equal(trashRes.actions.length, 2);
  assert.ok(trashRes.skipped.length >= 5, 'all malicious/unverified paths must be skipped');
  assert.equal(fs.existsSync(arbitraryFile), true, 'arbitrary user file must NEVER be touched');
  assert.equal(fs.existsSync(orphanBrain), false);
  assert.equal(fs.existsSync(orphanPb), false);

  // Restore both legacy_orphan actions -> 100% lossless AND existing DB session/tracked_files intact!
  for (const act of trashRes.actions) {
    const restored = await engine.restore(String(act.id), 'action');
    assert.equal(restored.kind, 'action');
    assert.equal(restored.collided, false);
  }

  assert.equal(snapshotTree(orphanBrain), beforeBrainTree);
  assert.deepEqual(fs.readFileSync(orphanPb), beforePbBytes);

  // Verify Bug #2 regression: session.workspacePath and tracked_files were NOT corrupted by restoring orphanPb/orphanBrain!
  const sessionAfter = db.getSession('antigravity', orphanId);
  assert.equal(sessionAfter?.workspacePath, prov.workspacePath, 'restoring legacy_orphan must NOT overwrite session.workspacePath');
  const trackedAfter = db.getTrackedFileById(origTracked.id);
  assert.equal(trackedAfter?.absPath, origWsFile, 'restoring legacy_orphan must NOT relocate unrelated tracked_files');

  // A symlink that resolves to the orphan is still rejected before any trash move.
  const symlinkEscape = path.join(root, 'escape-link');
  fs.symlinkSync(orphanPb, symlinkEscape);
  const escapeRes = await scanner.trashLegacyItems([
    { tool: 'antigravity', sessionId: orphanId, paths: [symlinkEscape] },
  ]);
  assert.equal(escapeRes.trashedCount, 0);
  assert.equal(escapeRes.skipped[0]?.reason, 'symlink_not_allowed');
  assert.equal(fs.existsSync(orphanPb), true);

  // Paths never present in the latest verified scan (e.g. blacklisted roots or freshly-created files)
  // must be rejected, not silently trashed.
  const freshFile = path.join(projectDir, 'created-after-scan.txt');
  fs.writeFileSync(freshFile, 'not in scan');
  const freshRes = await scanner.trashLegacyItems([
    { tool: 'antigravity', sessionId: orphanId, paths: [freshFile, homeDir, '/'] },
  ]);
  assert.equal(freshRes.trashedCount, 0);
  assert.equal(fs.existsSync(freshFile), true);
  assert.deepEqual(
    freshRes.skipped.map((s) => s.reason).sort(),
    ['path_not_in_verified_orphan_scan', 'path_not_in_verified_orphan_scan', 'path_not_in_verified_orphan_scan'],
  );
});
