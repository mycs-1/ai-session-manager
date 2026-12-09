import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ConfigManager,
  isBlacklistedRoot,
  RegistryDB,
  PolicyGuard,
  VersionStore,
  StorageManager,
  TrashService,
  SandboxTrashBackend,
  restoreFromTrash,
  LifecycleEngine,
  LegacyOrphanScanner,
} from '../../dist/index.js';
import { runCli } from '../../dist/cli/index.js';
import { DatabaseSync } from 'node:sqlite';
import {
  CodexAdapter,
  AntigravityAdapter,
  DshAdapter,
} from '../../dist/adapters/index.js';
import {
  mergeCodexHooks,
  removeCodexHooks,
  mergeAntigravityHooks,
  removeAntigravityHooks,
} from '../../dist/installer.js';
import { applyManagedBlock, removeManagedBlock } from '../../dist/rules-sync.js';
import { SessionManagerDaemon } from '../../dist/daemon/daemon.js';
import { createPrng, makeTempDir, rmTempDir, snapshotTree } from '../helpers/prng.mjs';

test('property: cleanup history keeps its source across mixed operations (120 trials)', async t => {
  const root = makeTempDir('aism-source-');
  t.after(() => rmTempDir(root));
  const cm = new ConfigManager({homeDir: root, appDataDir: path.join(root,'data'), overrides: {mode:'enforce', maxHistoryVersions:1}});
  const db = new RegistryDB(':memory:');
  t.after(() => db.close());
  let clock = Date.parse('2026-12-09T10:00:00Z');
  const engine = new LifecycleEngine({configManager:cm, db, now:() => new Date(clock),
    trash:new TrashService(new SandboxTrashBackend(path.join(root,'trash')))});
  const agyDir = path.join(root,'antigravity');
  fs.mkdirSync(agyDir);
  const summaries = new DatabaseSync(path.join(agyDir,'conversation_summaries.db'));
  summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT); INSERT INTO conversation_summaries VALUES ('live','Live')");
  summaries.close();
  const scanner = new LegacyOrphanScanner({configManager:cm, db, trash:engine.trash, homeDir:root,
    antigravityDataDir:agyDir, antigravityRpcListIds:async()=>new Set(['live']), isLockHeld:async()=>false});
  const rng = createPrng(20261209);
  const project = path.join(root,'project');
  fs.mkdirSync(project);
  for (let i=0; i<120; ++i) {
    const key = {tool:rng.pick(['codex','dsh']), sessionId:'source-'+i};
    const {session} = engine.provisionSession({...key,cwd:project});
    const file = path.join(session.workspacePath,'notes');
    const write = value => { fs.writeFileSync(file,value); engine.registerFile(key.tool,key.sessionId,file); };
    for (let j=0; j<4; j++) write(String(j));
    const running = rng.bool();
    db.updateSession(key.tool,key.sessionId,{isRunning:running});
    await engine.handleEvent({...key,type:'file_read',filePath:file});
    const delay = rng.pick([0,14999,15000,15001,30000]);
    clock += delay;
    fs.unlinkSync(file);
    assert.ok(engine.handleTrackedFileRemoved(key.tool,key.sessionId,file));
    assert.equal(engine.handleTrackedFileRemoved(key.tool,key.sessionId,file),null);
    write('back');
    db.updateSession(key.tool,key.sessionId,{isRunning:false});
    const stamp = new Date(clock).toISOString();
    const current = () => db.getSession(key.tool,key.sessionId);
    const archive = engine.executeArchive(current(),stamp);
    const manual = rng.bool();
    if (manual) await engine.restoreAction(archive.id);
    else engine.executeUnarchive(current(),stamp);
    const [trashed] = await engine.executeTrashSession(current(),cm.resolveForProject(project),[],stamp);
    await engine.restoreAction(trashed.id);
    const legacy = rng.pick(['archive','restore_archive','restore_trash','restore_version','trash']);
    const orphan = rng.bool();
    const old = db.recordCleanupAction({...key,actionType:legacy,status:'completed'});
    db.db.prepare('UPDATE cleanup_actions SET detail_json=? WHERE id=?').run(orphan?'{"scope":"legacy_orphan"}':null,old.id);
    const orphanId = 'old-' + i;
    const brain = path.join(agyDir,'brain',orphanId);
    fs.mkdirSync(brain,{recursive:true});
    fs.writeFileSync(path.join(brain,'notes'),'old');
    const cleaned = await scanner.trashLegacyItems([{tool:'antigravity',sessionId:orphanId,paths:[brain]}]);
    assert.equal(cleaned.trashedCount,1);
    assert.equal(cleaned.actions[0].triggerSource,'user_manual');
    const rows = db.listCleanupActions(key);
    assert.ok(rows.some(r=>r.actionType==='prune_version'));
    for (const r of rows) {
      const expected = r.id === old.id ? (orphan || legacy.startsWith('restore_') ? 'user_manual':'rule_auto') :
        r.actionType === 'external_delete' ? (running || delay<=15000 ? 'ai_agent':'user_manual') :
        r.actionType === 'restore_trash' || (manual && r.actionType === 'restore_archive') ? 'user_manual':'rule_auto';
      assert.equal(r.triggerSource,expected);
      if (expected === 'rule_auto') {
        const name = {archive: '归档对话自动收纳', restore_archive: '取消归档自动还原',
          trash: '删对话自动回收', prune_version: '超历史版本上限（保留最近 1 版）'}[r.actionType];
        assert.ok(name);
        assert.equal(r.ruleName, name);
        if (r.id !== old.id) assert.equal(JSON.parse(r.detailJson).ruleName, name);
      }
      if (r.id !== old.id) assert.equal(JSON.parse(r.detailJson).triggerSource,expected);
    }
  }
});

test('property: bulk enrollment respects filter, restore protection and absent directories (120 trials)', t => {
  const root = makeTempDir('aism-adopt-');
  t.after(() => rmTempDir(root));
  const cm = new ConfigManager({ homeDir: root, appDataDir: path.join(root,'data') });
  const project = path.join(root,'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project,'unrelated'), 'keep');
  const before = snapshotTree(project);
  const rng = createPrng(20261208);
  for (let trial = 0; trial < 120; trial++) {
    const db = new RegistryDB(':memory:');
    try {
      const engine = new LifecycleEngine({configManager:cm, db});
      const filter = rng.pick([undefined,'codex','dsh']);
      let adoptedCount = 0, skippedRestoredCount = 0;
      for (let i = 0; i < 8; i++) {
        const tool = rng.pick(['codex','dsh']), sessionId = String(i);
        const lifecycleState = rng.pick(['active','archived','trashed','pending_delete']);
        db.upsertSession({ tool,sessionId,projectRoot:project,managementState:'legacy_unmanaged',lifecycleState });
        const protectedRestore = rng.bool();
        if (protectedRestore) db.upsertTrackedFile({tool,sessionId,relPath:'saved',absPath:path.join(project,sessionId),protected:true,protectReason:'restored_from_trash'});
        if ((!filter || filter === tool) && ['active','archived'].includes(lifecycleState)) {
          if (protectedRestore) skippedRestoredCount++; else adoptedCount++;
        }
      }
      assert.deepEqual(engine.adoptAllLegacySessions({tool:filter}), {
        adoptedCount, skippedRestoredCount, totalEligible:adoptedCount+skippedRestoredCount, boundExistingCount:0
      });
      assert.ok(db.listSessions().every(s => s.workspacePath === null && s.archivePath === null));
      assert.equal(snapshotTree(project), before);
    } finally { db.close(); }
  }
});

test('property: only outstanding completed trash actions make a session restorable (120 trials)', () => {
  const rng = createPrng(20261209);
  for (let trial = 0; trial < 120; trial++) {
    const db = new RegistryDB(':memory:');
    try {
      const expected = new Map();
      for (const sessionId of ['shared', 'another']) {
        const scenarios = ['empty', 'moved', 'restored'];
        for (const tool of ['codex', 'dsh', 'antigravity']) {
          const [scenario] = scenarios.splice(rng.int(0, scenarios.length - 1), 1);
          const key = { tool, sessionId };
          db.upsertSession({ ...key, managementState: 'managed',
            lifecycleState: scenario === 'restored' ? 'active' : 'trashed' });
          const count = rng.int(1, 4);
          for (let i = 0; i < count; i++) {
            if (scenario !== 'empty') {
              const action = db.recordCleanupAction({ ...key, actionType: 'trash', status: 'completed' });
              if (scenario === 'restored' || (i > 0 && rng.bool())) db.markActionReverted(action.id);
            }
            db.recordCleanupAction({ ...key, actionType: 'archive', status: 'completed' });
            if (scenario !== 'empty') db.recordCleanupAction({ ...key, actionType: 'trash',
              status: rng.pick(['planned', 'failed', 'skipped']) });
          }
          expected.set(tool + ':' + sessionId, scenario === 'moved');
        }
      }
      const rows = db.listSessions();
      assert.equal(rows.length, expected.size);
      for (const row of rows) {
        const want = expected.get(row.tool + ':' + row.sessionId);
        assert.equal(row.hasRestorableTrash, want);
        assert.equal(db.getSession(row.tool, row.sessionId).hasRestorableTrash, want);
      }
    } finally { db.close(); }
  }
});

test('property: empty shells bypass Trash; history titles and clearing preserve files (120 trials)', async t => {
  const root = makeTempDir('aism-history-');
  t.after(() => rmTempDir(root));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const cm = new ConfigManager({homeDir: root, appDataDir: path.join(root, 'appdata'), overrides: {mode: 'enforce'}});
  const db = new RegistryDB(':memory:');
  t.after(() => db.close());
  const bin = path.join(root, 'trash');
  const engine = new LifecycleEngine({configManager: cm, db, trash: new TrashService(new SandboxTrashBackend(bin))});
  const cfg = cm.resolveForProject(project);
  const stamp = '2026-12-09T10:00:00.000Z';
  for (let i = 0; i < 120; ++i) {
    for (const empty of [true, false]) {
      const id = `session-${i}-${empty}`, title = `标题 ${i}`;
      const {session} = engine.provisionSession({tool:'codex', sessionId:id, title, cwd:project});
      const dir = session.workspacePath;
      const nested = path.join(dir, ...Array(1+i%4).fill('nested'));
      fs.mkdirSync(nested, {recursive:true});
      fs.writeFileSync(path.join(nested,'.DS_Store'), 'meta');
      const versionDir = path.join(session.tierRoot, '.versions', session.tool, id, 'nested');
      fs.mkdirSync(versionDir, {recursive:true});
      fs.writeFileSync(path.join(versionDir,'.DS_Store'), 'meta');
      const payload = Buffer.from(id);
      if (!empty) {
        const file = path.join(dir,'work.txt');
        fs.writeFileSync(file, payload);
        engine.registerFile('codex', id, file);
      }
      db.updateSize('codex', id, i+1, i+2, stamp);
      const before = fs.existsSync(bin) ? fs.readdirSync(bin) : [];
      await engine.executeTrashSession(session, cfg, [], stamp);
      const row = db.getSession('codex',id);
      assert.deepEqual([row.lifecycleState,row.diskSizeBytes,row.workspaceBytes,row.toolDataBytes,row.sizeUpdatedAt], ['trashed',0,0,0,stamp]);
      assert.equal(fs.existsSync(dir), false);
      const actions = db.listCleanupActions({sessionId:id,actionType:'trash'});
      if (empty) {
        db.updateSize('codex', id, 100, 42, stamp);
        db.resetTrashedSizes(stamp, 'codex');
        assert.equal(db.getSession('codex', id).diskSizeBytes, 0);
        assert.deepEqual([row.workspacePath,row.archivePath], [null,null]);
        assert.deepEqual(actions, []);
        assert.deepEqual(fs.readdirSync(path.join(session.tierRoot,'by-title','codex')), []);
        assert.deepEqual(fs.existsSync(bin) ? fs.readdirSync(bin) : [], before);
      } else {
        assert.equal(actions.length, 1);
        assert.equal(actions[0].sessionTitle, title);
        db.updateSession('codex', id, {title:' 新标题 '});
        assert.equal(db.listCleanupActions({sessionId:id})[0].sessionTitle, '新标题');
        db.updateSession('codex', id, {title:'  '});
        assert.equal(db.listCleanupActions({sessionId:id})[0].sessionTitle, title);
        const saved = path.join(actions[0].targetPath,'work.txt');
        assert.deepEqual(fs.readFileSync(saved), payload);
        const tree = snapshotTree(project);
        assert.equal(db.clearCleanupActions('dsh'), 0);
        assert.equal(db.clearCleanupActions(i%2 ? 'codex' : undefined), 1);
        assert.deepEqual(fs.readFileSync(saved), payload);
        assert.equal(snapshotTree(project), tree);
      }
    }
  }
});

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ============================================================================
// Property 1: Version Count & Content Hash Invariant (150 seeded trials)
// ============================================================================
test('property: disabling snapshots keeps tracking; enabling restores the exact cap and rule (120 trials)', t => {
  const root = makeTempDir('aism-version-switch-');
  t.after(() => rmTempDir(root));
  const db = new RegistryDB(':memory:');
  t.after(() => db.close());
  const cm = new ConfigManager({homeDir: root, appDataDir: path.join(root, 'data'), overrides: {mode: 'enforce'}});
  const engine = new LifecycleEngine({configManager: cm, db});
  const store = new VersionStore(db);
  const rng = createPrng(0x340912);
  for (let i = 0; i < 120; i++) {
    const key = {tool: 'codex', sessionId: 'toggle-' + i};
    const {session} = engine.provisionSession({...key, cwd: root});
    const file = path.join(session.workspacePath, 'notes');
    const dir = store.getVersionsDir(session, 'notes');
    const capture = (n, bytes) => store.captureSnapshot(session, file, {
      maxHistoryVersions: n, maxVersionFileSizeBytes: bytes
    });
    for (let j = rng.int(2, 8); j > 0; j--) {
      const body = 'x'.repeat(j) + rng.int(1, 999);
      fs.writeFileSync(file, body);
      const result = capture(0, 1);
      assert.equal(result.captured, false);
      assert.equal(result.reason, 'versioning_disabled');
      const tracked = db.getTrackedFileByRelPath(key.tool, key.sessionId, 'notes');
      assert.equal(tracked.contentHash, sha256(Buffer.from(body)));
      assert.equal(tracked.sizeBytes, body.length);
      assert.equal(tracked.status, 'active');
      assert.equal(fs.existsSync(dir), false);
      assert.equal(db.listFileVersions(tracked.id).length, 0);
    }
    assert.equal(db.listCleanupActions(key).length, 0);
    const cap = rng.int(1, 10);
    for (let j = 0; j < cap + 2; j++) {
      fs.writeFileSync(file, String(j));
      assert.equal(capture(cap, 64).captured, true);
    }
    assert.equal(capture(0, 64).reason, 'versioning_disabled');
    assert.equal(fs.readdirSync(dir).length, cap);
    const rows = db.listCleanupActions(key);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.actionType, 'prune_version');
      assert.equal(row.triggerSource, 'rule_auto');
      assert.equal(row.ruleName, '超历史版本上限（保留最近 ' + cap + ' 版）');
      assert.equal(JSON.parse(row.detailJson).ruleName, row.ruleName);
      db.db.prepare('UPDATE cleanup_actions SET detail_json=NULL WHERE id=?').run(row.id);
      assert.equal(db.getCleanupActionById(row.id).ruleName, '超历史版本上限');
    }
  }
});

test('property: VersionStore active history NEVER exceeds maxHistoryVersions and matches exact latest K distinct consecutive hashes (150 trials)', (t) => {
  const root = makeTempDir('aism-prop-ver-');
  t.after(() => rmTempDir(root));

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const cm = new ConfigManager({ homeDir, appDataDir, overrides: { mode: 'enforce' } });
  const db = new RegistryDB(':memory:');
  t.after(() => db.close());
  const storage = new StorageManager();
  const versions = new VersionStore(db);
  const prng = createPrng(0x20261208);

  const resolvedBase = cm.resolveForProject(projectDir);
  const payloadPool = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'];

  for (let trial = 0; trial < 150; trial++) {
    const maxHistoryVersions = prng.int(1, 4);
    const maxVersionFileSizeBytes = 64;
    const sid = `ver-trial-${trial}`;
    const prov = storage.provisionWorkspace({
      tool: 'codex',
      sessionId: sid,
      resolvedConfig: resolvedBase,
    });
    const session = db.upsertSession({
      tool: 'codex',
      sessionId: sid,
      projectRoot: resolvedBase.projectRoot,
      tierRoot: prov.tierRoot,
      workspacePath: prov.workspacePath,
      managementState: 'managed',
      lifecycleState: 'active',
    });

    const target = path.join(prov.workspacePath, 'doc.txt');
    const writeCount = prng.int(1, 18);
    // Reference model: tracks active snapshot hashes (consecutive-deduped, capped to maxHistoryVersions)
    const expectedHashes = [];

    for (let w = 0; w < writeCount; w++) {
      const makeOversized = prng.bool(0.12);
      const body = makeOversized
        ? 'X'.repeat(maxVersionFileSizeBytes + prng.int(1, 32))
        : prng.bool(0.25) && expectedHashes.length > 0
          ? fs.readFileSync(target, 'utf8') // intentional identical rewrite
          : `${prng.pick(payloadPool)}-${prng.int(0, 3)}`;

      fs.writeFileSync(target, body, 'utf8');
      const res = versions.captureSnapshot(session, target, {
        maxHistoryVersions,
        maxVersionFileSizeBytes,
      });

      if (Buffer.byteLength(body, 'utf8') > maxVersionFileSizeBytes) {
        assert.equal(res.captured, false);
        assert.equal(res.skippedReason, 'exceeds_max_version_size');
      } else {
        const h = sha256(Buffer.from(body, 'utf8'));
        const prev = expectedHashes[expectedHashes.length - 1];
        if (prev === h) {
          assert.equal(res.captured, false);
          assert.equal(res.skippedReason, 'unchanged');
        } else {
          assert.equal(res.captured, true);
          expectedHashes.push(h);
          while (expectedHashes.length > maxHistoryVersions) {
            expectedHashes.shift();
          }
        }
      }

      const tracked = db.getTrackedFileByRelPath('codex', sid, 'doc.txt');
      assert.ok(tracked);
      const active = db.listFileVersions(tracked.id, { includePruned: false });
      assert.ok(active.length <= maxHistoryVersions, `trial ${trial}: exceeded cap`);
      assert.deepEqual(
        active.map((v) => v.contentHash),
        expectedHashes,
        `trial ${trial} write ${w}: active hashes diverged from reference model`,
      );
      for (const v of active) {
        assert.equal(fs.existsSync(v.snapshotPath), true);
        assert.equal(sha256(fs.readFileSync(v.snapshotPath)), v.contentHash);
      }
      const pruned = db.listFileVersions(tracked.id, { includePruned: true }).filter((v) => v.prunedAt !== null);
      for (const p of pruned) {
        assert.equal(fs.existsSync(p.snapshotPath), false, 'pruned snapshot must be removed from disk');
      }
    }
  }
});

// ============================================================================
// Property 2: Safety & PolicyGuard Invariant + Regression Tests (200 trials)
// ============================================================================
test('property: PolicyGuard & blacklist NEVER allow unsafe deletion or symlink/cycle/worktree escapes (200 trials)', (t) => {
  const root = makeTempDir('aism-prop-sec-');
  t.after(() => rmTempDir(root));

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex', 'worktrees'), { recursive: true });
  const outsideSecret = path.join(projectDir, 'important.ts');
  fs.writeFileSync(outsideSecret, 'export const secret = 1;');

  const cm = new ConfigManager({ homeDir, appDataDir, overrides: { mode: 'enforce' } });
  const resolved = cm.resolveForProject(projectDir);
  const storage = new StorageManager();
  const guard = new PolicyGuard();
  const prng = createPrng(0x5a7e71);

  const prov = storage.provisionWorkspace({
    tool: 'codex',
    sessionId: 'sec-base',
    resolvedConfig: resolved,
  });
  const ws = prov.workspacePath;

  // Set up persistent adversarial filesystem fixtures inside workspace
  const leafEscape = path.join(ws, 'leaf-escape.txt');
  fs.symlinkSync(outsideSecret, leafEscape);

  const danglingDir = path.join(ws, 'dangling-escape-dir');
  fs.symlinkSync(path.join(projectDir, 'does-not-exist-outside'), danglingDir);

  const loopA = path.join(ws, 'cyc-a');
  const loopB = path.join(ws, 'cyc-b');
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);

  const normalFile = path.join(ws, 'scratch', 'temp.txt');
  fs.mkdirSync(path.dirname(normalFile), { recursive: true });
  fs.writeFileSync(normalFile, 'ok');

  const globFile = path.join(ws, 'deliverables', 'final.pdf');
  fs.mkdirSync(path.dirname(globFile), { recursive: true });
  fs.writeFileSync(globFile, 'pdf');

  // Blacklist worktree symlink escape regression (#14 bug #1)
  const blacklistTargets = [
    '/',
    '/System',
    '/Library',
    '/Applications',
    homeDir,
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, '.gemini'),
    path.join(homeDir, '.dsh'),
  ];
  for (let i = 0; i < blacklistTargets.length; i++) {
    const wtLink = path.join(homeDir, '.codex', 'worktrees', `escape-${i}`);
    fs.symlinkSync(blacklistTargets[i], wtLink);
    assert.equal(
      isBlacklistedRoot(wtLink, cm.getGlobalConfig().blacklistRoots, homeDir),
      true,
      `symlink worktree to ${blacklistTargets[i]} MUST stay blacklisted`,
    );
  }
  // Circular symlink inside worktrees must also fail-closed (blacklisted) without crashing
  const wtLoop1 = path.join(homeDir, '.codex', 'worktrees', 'loop1');
  const wtLoop2 = path.join(homeDir, '.codex', 'worktrees', 'loop2');
  fs.symlinkSync(wtLoop2, wtLoop1);
  fs.symlinkSync(wtLoop1, wtLoop2);
  assert.equal(isBlacklistedRoot(wtLoop1, cm.getGlobalConfig().blacklistRoots, homeDir), true);

  for (let trial = 0; trial < 200; trial++) {
    const managementState = prng.bool(0.75) ? 'managed' : 'legacy_unmanaged';
    const isRunning = prng.bool(0.25);
    const isRegistered = prng.bool(0.8);
    const isProtected = prng.bool(0.25);
    const hasCrossRef = prng.bool(0.25);
    const targetKind = prng.pick([
      'normal',
      'protected_glob',
      'outside_project',
      'project_root',
      'traversal',
      'leaf_symlink',
      'dangling_dir_symlink',
      'circular_symlink',
    ]);

    const session = {
      tool: 'codex',
      sessionId: 'sec-base',
      title: 'T',
      projectRoot: resolved.projectRoot,
      tierRoot: resolved.tierRoot,
      workspacePath: ws,
      archivePath: null,
      worktreePath: null,
      managementState,
      lifecycleState: 'active',
      pendingDeleteSince: null,
      isRunning,
      createdAt: '2026-12-08T00:00:00.000Z',
      lastSeenAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };

    let targetPath;
    let relPath;
    switch (targetKind) {
      case 'normal':
        targetPath = normalFile;
        relPath = 'scratch/temp.txt';
        break;
      case 'protected_glob':
        targetPath = globFile;
        relPath = 'deliverables/final.pdf';
        break;
      case 'outside_project':
        targetPath = outsideSecret;
        relPath = 'important.ts';
        break;
      case 'project_root':
        targetPath = projectDir;
        relPath = '.';
        break;
      case 'traversal':
        targetPath = path.join(ws, '..', '..', '..', 'important.ts');
        relPath = '../../../important.ts';
        break;
      case 'leaf_symlink':
        targetPath = leafEscape;
        relPath = 'leaf-escape.txt';
        break;
      case 'dangling_dir_symlink':
        targetPath = path.join(danglingDir, `child-${trial}.txt`);
        relPath = `dangling-escape-dir/child-${trial}.txt`;
        break;
      case 'circular_symlink':
        targetPath = loopA;
        relPath = 'cyc-a';
        break;
    }

    const fileRecord = isRegistered
      ? {
          id: trial + 1,
          tool: 'codex',
          sessionId: 'sec-base',
          relPath,
          absPath: targetPath,
          contentHash: 'h',
          sizeBytes: 2,
          protected: isProtected,
          protectReason: isProtected ? 'manual' : null,
          status: 'active',
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
        }
      : null;

    const activeReferences = hasCrossRef
      ? [
          {
            fileId: trial + 1,
            refTool: 'dsh',
            refSessionId: 'other-active-session',
            refType: 'hook_read',
            createdAt: '2026-12-08T00:00:00.000Z',
          },
        ]
      : [];

    const decision = guard.canTrashFile({
      session,
      workspaceDir: ws,
      targetPath,
      file: fileRecord,
      config: resolved,
      activeReferences,
    });

    const expectedAllowed =
      managementState === 'managed' &&
      !isRunning &&
      isRegistered &&
      !isProtected &&
      !hasCrossRef &&
      targetKind === 'normal';

    assert.equal(
      decision.allowed,
      expectedAllowed,
      `trial ${trial} mismatch (kind=${targetKind}, mgmt=${managementState}, run=${isRunning}, reg=${isRegistered}, prot=${isProtected}, ref=${hasCrossRef}): reasons=${decision.reasons.join(',')}`,
    );

    if (!expectedAllowed) {
      assert.ok(decision.reasons.length > 0);
    }

    // Also verify classifySessionDeletion NEVER allows whole-dir trash if any blocked file is present
    const cls = guard.classifySessionDeletion({
      session,
      workspaceDir: ws,
      config: resolved,
      trackedFiles: fileRecord ? [fileRecord] : [],
      getActiveReferences: () => activeReferences,
      diskFiles: [{ absPath: targetPath, relPath }],
    });
    if (!expectedAllowed) {
      assert.equal(cls.canTrashWholeDir, false);
      assert.equal(cls.trashableFiles.length, 0);
    }
  }
});

// ============================================================================
// Property 3: Restore Collision Invariant (120 seeded trials)
// ============================================================================
test('property: restoring archived/trashed/versioned items onto occupied paths NEVER overwrites existing bytes (120 trials)', async (t) => {
  const root = makeTempDir('aism-prop-restore-');
  t.after(() => rmTempDir(root));

  const trashRoot = path.join(root, 'trash');
  const workRoot = path.join(root, 'work');
  fs.mkdirSync(workRoot, { recursive: true });
  const trash = new TrashService(new SandboxTrashBackend(trashRoot));
  const prng = createPrng(0xc0111de);
  const fixedNow = new Date('2026-12-08T12:00:00.000Z'); // Same timestamp forces repeated suffix disambiguation

  for (let trial = 0; trial < 120; trial++) {
    const isDir = prng.bool(0.35);
    const ext = isDir ? '' : prng.pick(['.txt', '.md', '.json', '']);
    const baseName = `item-${trial % 15}${ext}`;
    const targetPath = path.join(workRoot, `bucket-${trial}`, baseName);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    const originalBytes = Buffer.from(`orig-${trial}-${prng.string(16)}`, 'utf8');
    if (isDir) {
      fs.mkdirSync(targetPath, { recursive: true });
      fs.writeFileSync(path.join(targetPath, 'payload.bin'), originalBytes);
    } else {
      fs.writeFileSync(targetPath, originalBytes);
    }

    const trashed = await trash.trash(targetPath);
    assert.equal(fs.existsSync(targetPath), false);

    // Randomly occupy target path (and sometimes pre-occupy the first collision sibling too!)
    const occupyCount = prng.int(0, 3);
    const occupants = new Map();
    if (occupyCount >= 1) {
      const occBytes = Buffer.from(`occ-main-${trial}-${prng.string(12)}`, 'utf8');
      if (isDir) {
        fs.mkdirSync(targetPath, { recursive: true });
        fs.writeFileSync(path.join(targetPath, 'payload.bin'), occBytes);
      } else {
        fs.writeFileSync(targetPath, occBytes);
      }
      occupants.set(targetPath, occBytes);
    }
    if (occupyCount >= 2) {
      const sibling = isDir
        ? path.join(path.dirname(targetPath), `${baseName}.restored-20261208T120000000Z`)
        : path.join(
            path.dirname(targetPath),
            `${ext ? baseName.slice(0, -ext.length) : baseName}.restored-20261208T120000000Z${ext}`,
          );
      const sibBytes = Buffer.from(`occ-sib-${trial}`, 'utf8');
      fs.writeFileSync(sibling, sibBytes);
      occupants.set(sibling, sibBytes);
    }

    const restored = await restoreFromTrash(trashed.trashPath, targetPath, fixedNow);
    assert.equal(restored.collided, occupyCount >= 1);

    // Every pre-existing occupant MUST remain byte-for-byte identical
    for (const [occPath, expectedBytes] of occupants.entries()) {
      const actual = fs.lstatSync(occPath).isDirectory()
        ? fs.readFileSync(path.join(occPath, 'payload.bin'))
        : fs.readFileSync(occPath);
      assert.deepEqual(actual, expectedBytes, `trial ${trial}: occupant overwritten at ${occPath}`);
    }

    // Restored item MUST preserve original bytes verbatim
    const restoredActual = isDir
      ? fs.readFileSync(path.join(restored.restoredPath, 'payload.bin'))
      : fs.readFileSync(restored.restoredPath);
    assert.deepEqual(restoredActual, originalBytes, `trial ${trial}: restored bytes corrupted`);
  }
});

// ============================================================================
// Property 4: State Machine Cooldown, DryRun, Circuit Isolation & Restore Consistency (120 trials)
// ============================================================================
test('property: LifecycleEngine cooldown reappearance ALWAYS cancels pending_delete, dry_run never mutates FS, and archived-trash restore stays consistent (120 trials)', async (t) => {
  const root = makeTempDir('aism-prop-fsm-');
  t.after(() => rmTempDir(root));
  const prng = createPrng(0x753191);

  for (let trial = 0; trial < 120; trial++) {
    const trialDir = path.join(root, `t-${trial}`);
    const homeDir = path.join(trialDir, 'home');
    const appDataDir = path.join(trialDir, 'appdata');
    const projectDir = path.join(trialDir, 'proj');
    const trashDir = path.join(trialDir, 'trash');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const cooldownSec = prng.int(5, 30);
    let clockMs = Date.parse('2026-12-08T10:00:00.000Z');
    const now = () => new Date(clockMs);

    const cm = new ConfigManager({
      homeDir,
      appDataDir,
      overrides: { mode: 'enforce', deleteCooldownSec: cooldownSec },
    });
    const db = new RegistryDB(':memory:');
    const engine = new LifecycleEngine({
      configManager: cm,
      db,
      trash: new TrashService(new SandboxTrashBackend(trashDir)),
      now,
    });

    const sid = `fsm-${trial}`;
    let present = true;
    let archived = false;
    let signalsCount = 2;

    const adapter = {
      tool: 'codex',
      probe: async () => ({ tool: 'codex', installed: true, version: '0.172.0', dataDir: '/tmp/c' }),
      checkSchema: async () => ({ tool: 'codex', schemaValid: true, fingerprint: 'v1', checkedAt: now().toISOString() }),
      listSessions: async () =>
        present
          ? [{ tool: 'codex', sessionId: sid, title: 'FSM', cwd: projectDir, archived, isRunning: false, sources: ['sqlite'] }]
          : [],
      verifyDeleted: async () => ({
        confirmed: !present && signalsCount >= 2,
        signals: !present ? Array.from({ length: signalsCount }, (_, i) => `sig_${i}`) : [],
        isRunning: false,
      }),
    };

    // Mark baseline initialized first, then provision managed session
    engine.markBaselineInitialized('codex');
    const { session: prov } = engine.provisionSession({ tool: 'codex', sessionId: sid, cwd: projectDir, title: 'FSM' });
    const fPath = path.join(prov.workspacePath, 'work.txt');
    const fContent = `payload-${trial}`;
    fs.writeFileSync(fPath, fContent);
    engine.registerFile('codex', sid, fPath);

    // Optional archive before delete
    const startArchived = prng.bool(0.5);
    if (startArchived) {
      archived = true;
      await engine.syncFromAdapters([adapter]);
      assert.equal(db.getSession('codex', sid)?.lifecycleState, 'archived');
      // Duplicate archive event must be idempotent (#14 bug #4)
      const dup = await engine.handleEvent({ tool: 'codex', type: 'session_archive', sessionId: sid });
      assert.equal(dup.action, 'archive_skipped');
    }

    // Dry-run sync while disappeared MUST NOT mutate filesystem
    present = false;
    const beforeDryTree = snapshotTree(projectDir);
    await engine.syncFromAdapters([adapter], { dryRun: true });
    assert.equal(snapshotTree(projectDir), beforeDryTree, 'dry_run MUST NOT mutate filesystem');

    // Single-signal disappearance MUST NOT even enter pending_delete
    signalsCount = 1;
    await engine.syncFromAdapters([adapter]);
    assert.notEqual(db.getSession('codex', sid)?.lifecycleState, 'pending_delete');

    // Multi-signal disappearance -> enters pending_delete
    signalsCount = 2;
    await engine.syncFromAdapters([adapter]);
    assert.equal(db.getSession('codex', sid)?.lifecycleState, 'pending_delete');

    // Wait strictly less than cooldown -> MUST NOT trash yet
    const waitShort = prng.int(0, cooldownSec - 1);
    clockMs += waitShort * 1000;
    await engine.syncFromAdapters([adapter]);
    assert.equal(db.getSession('codex', sid)?.lifecycleState, 'pending_delete');

    const reappear = prng.bool(0.5);
    if (reappear) {
      // Reappear BEFORE cooldown expires -> MUST cancel back to active/archived without trashing!
      present = true;
      await engine.syncFromAdapters([adapter]);
      const afterCancel = db.getSession('codex', sid);
      assert.equal(afterCancel?.lifecycleState, startArchived ? 'archived' : 'active');
      assert.equal(afterCancel?.pendingDeleteSince, null);
      const liveDir = startArchived ? afterCancel?.archivePath : afterCancel?.workspacePath;
      assert.equal(fs.readFileSync(path.join(liveDir, 'work.txt'), 'utf8'), fContent);
    } else {
      // Advance past cooldown -> trashed
      clockMs += (cooldownSec - waitShort + 1) * 1000;
      await engine.syncFromAdapters([adapter]);
      assert.equal(db.getSession('codex', sid)?.lifecycleState, 'trashed');

      // Restore session -> DB state & path MUST match disk (#14 bug #3 regression!)
      const res = await engine.restoreSession(sid, 'codex');
      const afterRestore = res.session;
      assert.ok(afterRestore);
      const expectedState = startArchived ? 'archived' : 'active';
      assert.equal(afterRestore.lifecycleState, expectedState);
      assert.equal(afterRestore.managementState, 'legacy_unmanaged', 'restored-from-trash session must demote to legacy_unmanaged');
      const restoredDir = expectedState === 'archived' ? afterRestore.archivePath : afterRestore.workspacePath;
      assert.ok(restoredDir);
      assert.equal(fs.readFileSync(path.join(restoredDir, 'work.txt'), 'utf8'), fContent);

      // Subsequent polls while session remains deleted in client MUST NEVER re-trash it (#29 bug regression!)
      const trashCountBefore = db.listCleanupActions({ tool: 'codex', sessionId: sid, actionType: 'trash' }).length;
      for (let p = 0; p < 3; p++) {
        clockMs += (cooldownSec + 5) * 1000;
        await engine.syncFromAdapters([adapter]);
      }
      assert.equal(
        db.listCleanupActions({ tool: 'codex', sessionId: sid, actionType: 'trash' }).length,
        trashCountBefore,
        `trial ${trial}: restored session MUST NOT be re-trashed on subsequent polls`,
      );
      assert.equal(fs.readFileSync(path.join(restoredDir, 'work.txt'), 'utf8'), fContent);

      // Re-restoring the already-reverted trash action MUST fail (#14 bug #4 regression!)
      const trashActs = db.listCleanupActions({ tool: 'codex', sessionId: sid, actionType: 'trash' });
      assert.ok(trashActs.length >= 1);
      await assert.rejects(engine.restoreAction(trashActs[0].id));
    }

    db.close();
    rmTempDir(trialDir);
  }
});

// ============================================================================
// Property 5: Adapter Regression Properties (100 trials each)
// ============================================================================
test('property: DshAdapter verifyDeleted NEVER confirms while session exists on disk or is locked, even after bridge delete event (100 trials)', async (t) => {
  const root = makeTempDir('aism-prop-dsh-');
  t.after(() => rmTempDir(root));
  const prng = createPrng(0xd54100);

  for (let trial = 0; trial < 100; trial++) {
    const dataDir = path.join(root, `d-${trial}`);
    const wsPath = path.join(dataDir, 'storages', 'workspace.json');
    const projDir = path.join(dataDir, 'storages', 'session_projcache', 'sessions');
    const sessDir = path.join(dataDir, 'sessions', 'enc', 's1');
    fs.mkdirSync(path.dirname(wsPath), { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    const inWs = prng.bool(0.5);
    const inProj = prng.bool(0.5);
    const inSessDir = prng.bool(0.5);
    const lockHeld = prng.bool(0.2);
    const hadBridgeDelete = prng.bool(0.6);

    fs.writeFileSync(
      wsPath,
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { archivedSessionIds: [] },
        tables: { workspaces: { w1: { path: '/tmp/p', sessionIds: inWs ? ['s1'] : [] } } },
      }),
    );
    if (inProj) {
      fs.writeFileSync(
        path.join(projDir, 's1.json'),
        JSON.stringify({ version: 7, record: { identity: { cwd: '/tmp/p' }, rows: { title: 'T' } } }),
      );
    }
    if (inSessDir) {
      fs.mkdirSync(sessDir, { recursive: true });
      fs.writeFileSync(path.join(sessDir, 'session.lock'), '');
    }

    const adapter = new DshAdapter({
      dataDir,
      binaryPath: '',
      appPath: '/nonexistent',
      isLockHeld: async () => lockHeld && inSessDir,
    });
    if (hadBridgeDelete) {
      adapter.recordBridgeEvent({ tool: 'dsh', type: 'session_delete', sessionId: 's1' });
    }

    const res = await adapter.verifyDeleted({ tool: 'dsh', sessionId: 's1' });
    // Hard safety invariants:
    if (lockHeld && inSessDir) {
      assert.equal(res.confirmed, false, `trial ${trial}: locked session must NEVER confirm delete`);
    }
    if (inWs && inSessDir) {
      assert.equal(res.confirmed, false, `trial ${trial}: session alive in workspace.json & sessions/ must NEVER confirm delete`);
    }
    if (inWs) {
      assert.equal(res.confirmed, false, `trial ${trial}: session still in workspace.json must NEVER confirm delete`);
    }
    if (!inWs && !inProj && !inSessDir) {
      assert.equal(res.confirmed, true, `trial ${trial}: fully absent session should confirm delete`);
      assert.ok(res.signals.length >= 2);
    }
  }
});

test('property: AntigravityAdapter live RPC archived state ALWAYS takes precedence over stale FTS/pbtxt (100 trials)', async (t) => {
  const root = makeTempDir('aism-prop-agy-');
  t.after(() => rmTempDir(root));
  const prng = createPrng(0xa67100);
  const { DatabaseSync } = await import('node:sqlite');

  for (let trial = 0; trial < 100; trial++) {
    const dataDir = path.join(root, `a-${trial}`);
    fs.mkdirSync(path.join(dataDir, 'daemon'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'annotations'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'daemon', 'hub_1.json'),
      JSON.stringify({ pid: process.pid, httpPort: 50000 + trial, lsVersion: '2.39.0', csrfToken: `tok-${trial}` }),
    );

    const rpcArchived = prng.bool(0.5);
    const annArchived = prng.bool(0.5);
    const ftsArchived = prng.bool(0.5);

    const db = new DatabaseSync(path.join(dataDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER);
      CREATE TABLE conversations_fts (conversation_id TEXT, archived INTEGER);
    `);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('c1', 'T', '[]', 'IDLE', 0);
    db.prepare('INSERT INTO conversations_fts VALUES (?, ?)').run('c1', ftsArchived ? 1 : 0);
    db.close();

    fs.writeFileSync(
      path.join(dataDir, 'annotations', 'c1.pbtxt'),
      `title: "T"\n${annArchived ? 'archived: true\n' : ''}`,
    );

    const adapter = new AntigravityAdapter({
      dataDir,
      appPath: '/nonexistent',
      isPidAlive: () => true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          conversations: [{ id: 'c1', annotations: { title: 'T', archived: rpcArchived }, state: { runState: 'RUN_STATE_IDLE' } }],
        }),
      }),
    });

    const list = await adapter.listSessions();
    assert.equal(list.length, 1);
    assert.equal(
      list[0].archived,
      rpcArchived,
      `trial ${trial}: live RPC archived=${rpcArchived} must override ann=${annArchived}/fts=${ftsArchived}`,
    );
  }
});

test('property: CodexAdapter worktree guard NEVER prunes dirty, unpushed, main-repo, outside, or symlinked targets (100 trials)', async (t) => {
  const root = makeTempDir('aism-prop-wt-');
  t.after(() => rmTempDir(root));
  const dataDir = path.join(root, 'codex');
  const wtRoot = path.join(dataDir, 'worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  const prng = createPrng(0xc0de77);

  for (let trial = 0; trial < 100; trial++) {
    const isUnderCodex = prng.bool(0.7);
    const isSymlink = prng.bool(0.25);
    const isMainRepo = prng.bool(0.25);
    const isDirty = prng.bool(0.35);
    const unpushed = prng.bool(0.35) ? prng.int(1, 3) : 0;
    const autoPrune = prng.bool(0.7);
    const dryRun = prng.bool(0.25);

    const realDir = isUnderCodex && !isSymlink
      ? path.join(wtRoot, `wt-${trial}`)
      : path.join(root, `outside-${trial}`);
    fs.mkdirSync(realDir, { recursive: true });
    if (isMainRepo) {
      fs.mkdirSync(path.join(realDir, '.git'), { recursive: true });
    } else {
      fs.writeFileSync(path.join(realDir, '.git'), `gitdir: ${path.join(root, 'fake-main', '.git', 'worktrees', `wt-${trial}`)}\n`);
    }

    let targetPath = realDir;
    if (isSymlink) {
      targetPath = path.join(wtRoot, `symlink-${trial}`);
      fs.symlinkSync(realDir, targetPath);
    }

    let removeCalled = false;
    const realMainPath = path.join(root, 'fake-main');
    const adapter = new CodexAdapter({
      dataDir,
      binaryPath: '',
      appPath: '/nonexistent',
      gitRunner: async (args) => {
        if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') {
          return { ok: true, stdout: 'true\n', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
          return { ok: true, stdout: `${path.join(realMainPath, '.git')}\n`, stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          const lines = isMainRepo
            ? `worktree ${fs.realpathSync(realDir)}\nHEAD aaa\n`
            : `worktree ${realMainPath}\nHEAD aaa\n\nworktree ${fs.realpathSync(realDir)}\nHEAD bbb\n`;
          return { ok: true, stdout: lines, stderr: '' };
        }
        if (args[0] === 'status') {
          return { ok: true, stdout: isDirty ? ' M dirty.ts\n' : '', stderr: '' };
        }
        if (args[0] === 'rev-list') {
          return { ok: true, stdout: `${unpushed}\n`, stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'remove') {
          removeCalled = true;
          return { ok: true, stdout: '', stderr: '' };
        }
        return { ok: false, stdout: '', stderr: 'unsupported' };
      },
    });

    const res = await adapter.pruneOrAdviseWorktree(targetPath, { autoPrune, dryRun });
    const safeToPrune = isUnderCodex && !isSymlink && !isMainRepo && !isDirty && unpushed === 0 && autoPrune && !dryRun;
    assert.equal(
      res.pruned,
      safeToPrune,
      `trial ${trial}: pruned=${res.pruned} expected=${safeToPrune} (under=${isUnderCodex}, sym=${isSymlink}, main=${isMainRepo}, dirty=${isDirty}, unpushed=${unpushed}, auto=${autoPrune}, dry=${dryRun})`,
    );
    assert.equal(removeCalled, safeToPrune);
  }
});

// ============================================================================
// Property 6: Installer Hook & Rules Preservation Round-Trip (100 trials)
// ============================================================================
test('property: Codex/Antigravity hook merge + rules sync is idempotent and uninstall restores every third-party hook & rule verbatim (100 trials)', () => {
  const prng = createPrng(0x1a57a11);
  const events = ['SessionStart', 'PostToolUse', 'Stop', 'UserPromptSubmit', 'PreToolUse'];

  for (let trial = 0; trial < 100; trial++) {
    // Random pre-existing Codex hooks (simulating Hindsight / Impeccable / Orca / arbitrary user hooks)
    const hooksObj = {};
    for (const ev of events) {
      const count = prng.int(0, 3);
      if (count > 0) {
        hooksObj[ev] = Array.from({ length: count }, (_, idx) => ({
          ...(prng.bool(0.5) ? { matcher: `tool_${idx}` } : {}),
          hooks: [
            {
              type: 'command',
              command: `node "/opt/user-plugin-${trial}-${idx}/${ev}.js"`,
              timeout: prng.int(5, 60),
            },
          ],
        }));
      }
    }
    const origCodex = { hooks: hooksObj, ...(prng.bool(0.4) ? { version: 2 } : {}) };
    const m1 = mergeCodexHooks(origCodex, '/opt/homebrew/bin/node', '/repo/bin/ai-sm.mjs');
    const m2 = mergeCodexHooks(m1, '/opt/homebrew/bin/node', '/repo/bin/ai-sm.mjs');
    assert.deepEqual(m2, m1, `trial ${trial}: mergeCodexHooks must be idempotent`);
    const remCodex = removeCodexHooks(m2);
    assert.equal(remCodex.changed, true);
    assert.deepEqual(remCodex.next, origCodex, `trial ${trial}: removeCodexHooks must restore pre-existing hooks verbatim`);

    // Random pre-existing Antigravity named hooks
    const origAgy = {};
    const hookCount = prng.int(0, 4);
    for (let i = 0; i < hookCount; i++) {
      origAgy[`user-hook-${trial}-${i}`] = {
        enabled: prng.bool(0.8),
        Stop: [{ type: 'command', command: `./hook-${i}.sh` }],
      };
    }
    const a1 = mergeAntigravityHooks(origAgy, '/opt/homebrew/bin/node', '/repo/bin/ai-sm.mjs');
    const a2 = mergeAntigravityHooks(a1, '/opt/homebrew/bin/node', '/repo/bin/ai-sm.mjs');
    assert.deepEqual(a2, a1, `trial ${trial}: mergeAntigravityHooks must be idempotent`);
    const remAgy = removeAntigravityHooks(a2);
    assert.equal(remAgy.changed, true);
    assert.deepEqual(remAgy.next, origAgy, `trial ${trial}: removeAntigravityHooks must restore pre-existing hooks verbatim`);

    // Random user rules content (always ending with \n as standard markdown files do)
    const userLines = Array.from({ length: prng.int(1, 5) }, (_, i) => `Rule ${trial}-${i}: ${prng.string(10)}`);
    const origRules = `${userLines.join('\n')}\n`;
    const policy = `Policy body ${trial}\nLine 2`;
    const r1 = applyManagedBlock(origRules, policy);
    assert.equal(r1.changed, true);
    const r2 = applyManagedBlock(r1.content, policy);
    assert.equal(r2.changed, false);
    assert.equal(r2.content, r1.content);
    const rRemoved = removeManagedBlock(r2.content);
    assert.equal(rRemoved.changed, true);
    assert.equal(rRemoved.content, origRules, `trial ${trial}: rules remove must restore user rules byte-for-byte`);
  }
});

// ============================================================================
// Property 7: Daemon Concurrency Serialization & Non-Enforce Mode Guard (100 trials)
// ============================================================================
test('property: SessionManagerDaemon serializes N concurrent syncNow calls without overlap (100 trials)', async (t) => {
  const root = makeTempDir('aism-prop-dmn-');
  t.after(() => rmTempDir(root));
  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  fs.mkdirSync(homeDir, { recursive: true });
  const prng = createPrng(0xdadd100);

  let active = 0;
  let maxOverlap = 0;
  const mockAdapter = {
    tool: 'codex',
    probe: async () => ({ tool: 'codex', installed: true, version: '0.172.0', dataDir: root }),
    checkSchema: async () => {
      active += 1;
      maxOverlap = Math.max(maxOverlap, active);
      await new Promise((r) => setTimeout(r, 2));
      active -= 1;
      return { tool: 'codex', schemaValid: true, fingerprint: 'ok', checkedAt: new Date().toISOString() };
    },
    listSessions: async () => [],
    verifyDeleted: async () => ({ confirmed: false, signals: [], isRunning: false }),
  };

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    overrides: { mode: 'dry_run', pollIntervalMs: 60_000 },
  });
  const db = new RegistryDB(':memory:');
  t.after(() => db.close());
  const daemon = new SessionManagerDaemon({
    configManager: cm,
    db,
    adapters: [mockAdapter],
    enableWatchers: false,
    enablePolling: false,
  });

  for (let trial = 0; trial < 100; trial++) {
    const burst = prng.int(2, 5);
    await Promise.all(
      Array.from({ length: burst }, () => daemon.syncNow({ dryRun: true })),
    );
    assert.equal(maxOverlap, 1, `trial ${trial}: syncNow calls overlapped (maxOverlap=${maxOverlap})`);
  }
});

// ============================================================================
// Property 8: Legacy Orphan Comparison, Zero False Positives & Lossless Restore (120 trials)
// Covers randomized live/archived/subagent/mnemon/double-UUID Codex rollout graphs,
// git-tracked / cross-referenced / protectedGlob / symlink filtering, and lossless
// Trash + Restore without corrupting existing registry.sqlite session metadata.
// ============================================================================
test('property: LegacyOrphanScanner has ZERO false positives on live/archived/subagents/git-tracked/protected files and 100% lossless Trash+Restore (120 trials)', async (t) => {
  const root = makeTempDir('aism-prop-orphans-');
  t.after(() => rmTempDir(root));
  const prng = createPrng(0x0f94a120);

  const makeUuid = (idx, salt) =>
    `${String(idx).padStart(8, '0')}-${String(salt).padStart(4, '0')}-4000-8000-${String(idx * 97 + salt).padStart(12, '0')}`;

  for (let trial = 0; trial < 120; trial++) {
    const trialDir = path.join(root, `t-${trial}`);
    const homeDir = path.join(trialDir, 'home');
    const appDataDir = path.join(trialDir, 'appdata');
    const trashDir = path.join(trialDir, 'trash');
    const projectDir = path.join(trialDir, 'proj');
    const agyDir = path.join(homeDir, '.gemini', 'antigravity');
    const dshDir = path.join(homeDir, '.dsh');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    // --- 1. Randomized Antigravity tree (live roots, multi-hop subagents, deleted roots/children) ---
    const agyLiveSet = new Set();
    const agyProtectedIds = new Set();
    const agyDeletedIds = new Set();
    const agyParentEdges = [];
    const agyRootCount = prng.int(2, 4);

    for (let r = 0; r < agyRootCount; r++) {
      const rootId = `agy-r-${trial}-${r}`;
      const isLive = r === 0 ? true : r === 1 ? false : prng.bool(0.5);
      if (isLive) {
        agyLiveSet.add(rootId);
        agyProtectedIds.add(rootId);
      } else {
        agyDeletedIds.add(rootId);
      }

      let prevId = rootId;
      const depth = prng.int(0, 3);
      for (let d = 0; d < depth; d++) {
        const childId = `agy-c-${trial}-${r}-${d}`;
        agyParentEdges.push({ childId, parentId: prevId });
        if (isLive) agyProtectedIds.add(childId);
        else agyDeletedIds.add(childId);
        prevId = childId;
      }
    }

    fs.mkdirSync(agyDir, { recursive: true });
    const agyDb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT);
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
    `);
    for (const id of agyLiveSet) {
      agyDb.prepare('INSERT INTO conversation_summaries VALUES (?, NULL)').run(id);
    }
    for (const edge of agyParentEdges) {
      if (prng.bool(0.5)) {
        agyDb.prepare('INSERT OR REPLACE INTO conversation_parents VALUES (?, ?)').run(edge.childId, edge.parentId);
      } else {
        agyDb.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)').run(edge.childId, edge.parentId);
      }
    }
    agyDb.close();

    // Randomized project files: tracked, cross-referenced, protected, symlink, untracked
    const gitTrackedRealSet = new Set();
    const neverInferRealPaths = new Set();
    const allowedMediumRealPaths = new Set();

    const fileSpecs = Array.from({ length: prng.int(3, 6) }, (_, idx) => {
      const kind = prng.pick(['git', 'crossref', 'protected', 'symlink', 'untracked']);
      const fp =
        kind === 'protected'
          ? path.join(projectDir, prng.pick(['deliverables', 'assets', 'public']), `f-${idx}.txt`)
          : path.join(projectDir, `f-${idx}.txt`);
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      if (kind === 'symlink') {
        const target = path.join(projectDir, `sym-target-${idx}.txt`);
        fs.writeFileSync(target, `target-${trial}-${idx}`);
        fs.symlinkSync(target, fp);
        neverInferRealPaths.add(fs.realpathSync(target));
        neverInferRealPaths.add(path.resolve(fp));
      } else {
        fs.writeFileSync(fp, `payload-${trial}-${idx}-${kind}`);
        const realFp = fs.realpathSync(fp);
        if (kind === 'git') {
          gitTrackedRealSet.add(realFp);
          neverInferRealPaths.add(realFp);
        } else if (kind === 'crossref' || kind === 'protected') {
          neverInferRealPaths.add(realFp);
        } else {
          allowedMediumRealPaths.add(realFp);
        }
      }
      return { kind, fp };
    });

    // Write live transcripts referencing all 'crossref' files
    const crossRefPaths = fileSpecs.filter((f) => f.kind === 'crossref').map((f) => f.fp);
    const firstLiveAgy = [...agyLiveSet][0];
    for (const id of [...agyProtectedIds, ...agyDeletedIds]) {
      const brainDir = path.join(agyDir, 'brain', id, '.system_generated', 'logs');
      fs.mkdirSync(brainDir, { recursive: true });
      fs.writeFileSync(path.join(agyDir, 'brain', id, 'note.md'), `brain-${id}`);
      if (id === firstLiveAgy && crossRefPaths.length > 0) {
        const line = JSON.stringify({
          tool_calls: crossRefPaths.map((p) => ({ name: 'read_file', args: { Path: p } })),
        });
        fs.writeFileSync(path.join(brainDir, 'transcript.jsonl'), `${line}\n`);
      }
    }
    const firstDeadAgy = [...agyDeletedIds][0];
    fs.writeFileSync(
      path.join(agyDir, 'brain', firstDeadAgy, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({
        tool_calls: [
          ...fileSpecs.map((f) => ({ name: 'write_file', args: { Path: f.fp } })),
          { name: 'write_file', args: { Path: projectDir } },
        ],
      })}\n`,
    );

    // --- 2. Randomized DSH tree (live + archived + mnemon-<uuid> linked to session-<uuid> + deleted) ---
    const dshLiveUuid = makeUuid(trial * 10 + 1, 1);
    const dshLiveId = `session-${dshLiveUuid}`;
    const dshArchivedId = `session-${makeUuid(trial * 10 + 2, 2)}`;
    const dshMnemonLive = `mnemon-run-v1-${dshLiveUuid}`;
    const dshDeletedId = `session-${makeUuid(trial * 10 + 3, 3)}`;
    fs.mkdirSync(path.join(dshDir, 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(dshDir, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace' },
        global: { archivedSessionIds: [dshArchivedId], pinnedSessionIds: [] },
        tables: { workspaces: { w1: { path: projectDir, sessionIds: [dshLiveId] } } },
      }),
    );
    for (const id of [dshLiveId, dshArchivedId, dshMnemonLive, dshDeletedId]) {
      const sDir = path.join(dshDir, 'sessions', 'enc', id);
      fs.mkdirSync(sDir, { recursive: true });
      fs.writeFileSync(path.join(sDir, 'session.v4.jsonl.zstd'), `dsh-${id}`);
    }

    // --- 3. Randomized Codex tree (live + archived + double-UUID sub-rollout of live parent + dead rollout) ---
    const codexLiveParent = makeUuid(trial * 10 + 4, 4);
    const codexLiveSub = makeUuid(trial * 10 + 5, 5);
    const codexArchived = makeUuid(trial * 10 + 6, 6);
    const codexDeadParent = makeUuid(trial * 10 + 7, 7);
    const codexDeadSub = makeUuid(trial * 10 + 8, 8);
    fs.mkdirSync(codexDir, { recursive: true });
    const codexDb = new DatabaseSync(path.join(codexDir, 'state_5.sqlite'));
    codexDb.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, archived INTEGER DEFAULT 0);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL);
    `);
    codexDb.prepare('INSERT INTO threads VALUES (?, NULL, ?, 0)').run(codexLiveParent, projectDir);
    codexDb.prepare('INSERT INTO threads VALUES (?, NULL, ?, 1)').run(codexArchived, projectDir);
    codexDb.close();

    const codexDayDir = path.join(codexDir, 'sessions', '2026', '12', '08');
    fs.mkdirSync(codexDayDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDayDir, `rollout-2026-12-08T00-00-00-${codexLiveParent}_${codexLiveSub}.jsonl.zst`),
      'live-double-uuid',
    );
    fs.writeFileSync(
      path.join(codexDayDir, `rollout-2026-12-08T00-01-00-${codexArchived}.jsonl`),
      `${JSON.stringify({ id: codexArchived })}\n`,
    );
    const codexDeadFile = path.join(
      codexDayDir,
      `rollout-2026-12-08T00-02-00-${codexDeadParent}_${codexDeadSub}.jsonl.zst`,
    );
    fs.writeFileSync(codexDeadFile, `dead-double-${trial}`);

    // --- 4. Scan & verify ZERO false positives across all 3 tools ---
    const cm = new ConfigManager({
      homeDir,
      appDataDir,
      overrides: {
        mode: 'enforce',
        antigravity: { dataDir: agyDir },
        dsh: { dataDir: dshDir },
        codex: { dataDir: codexDir },
      },
    });
    const db = new RegistryDB(':memory:');
    const trash = new TrashService(new SandboxTrashBackend(trashDir));
    const storage = new StorageManager();
    const engine = new LifecycleEngine({ configManager: cm, db, trash, storage });

    // Seed pre-existing legacy_unmanaged DB row for firstDeadAgy to test Bug #2 invariant on every trial!
    const prov = storage.provisionWorkspace({
      tool: 'antigravity',
      sessionId: firstDeadAgy,
      resolvedConfig: cm.resolveForProject(projectDir),
    });
    db.upsertSession({
      tool: 'antigravity',
      sessionId: firstDeadAgy,
      projectRoot: fs.realpathSync(projectDir),
      tierRoot: prov.tierRoot,
      workspacePath: prov.workspacePath,
      managementState: 'legacy_unmanaged',
      lifecycleState: 'active',
    });

    const scanner = new LegacyOrphanScanner({
      configManager: cm,
      db,
      trash,
      homeDir,
      antigravityDataDir: agyDir,
      dshDataDir: dshDir,
      codexDataDir: codexDir,
      extraProjectRoots: [projectDir],
      antigravityRpcListIds: async () => agyLiveSet,
      isLockHeld: async () => false,
      gitRunner: async (args, cwd) => {
        if (args[0] === 'ls-files') {
          const target = fs.realpathSync(path.join(cwd, args[args.length - 1]));
          return { ok: gitTrackedRealSet.has(target), stdout: gitTrackedRealSet.has(target) ? target : '', stderr: '' };
        }
        return { ok: false, stdout: '', stderr: '' };
      },
    });

    const scan = await scanner.scan();

    for (const item of scan.items) {
      if (item.tool === 'antigravity') {
        assert.equal(agyProtectedIds.has(item.sessionId), false, `trial ${trial}: live/child AGY ${item.sessionId} flagged!`);
      } else if (item.tool === 'dsh') {
        assert.equal(
          item.sessionId === dshLiveId || item.sessionId === dshArchivedId || item.sessionId === dshMnemonLive,
          false,
          `trial ${trial}: live/archived/mnemon DSH ${item.sessionId} flagged!`,
        );
      } else if (item.tool === 'codex') {
        assert.equal(
          item.sessionId === codexLiveParent || item.sessionId === codexLiveSub || item.sessionId === codexArchived,
          false,
          `trial ${trial}: live/archived/double-UUID Codex ${item.sessionId} flagged!`,
        );
      }
      for (const f of item.files) {
        const real = fs.realpathSync(f.path);
        assert.notEqual(real, fs.realpathSync(projectDir), `trial ${trial}: projectRoot flagged!`);
        if (f.confidence === 'medium') {
          assert.equal(f.defaultSelected, false);
          assert.equal(neverInferRealPaths.has(real), false, `trial ${trial}: protected/git/crossref/symlink ${real} inferred!`);
          assert.equal(allowedMediumRealPaths.has(real), true, `trial ${trial}: unexpected medium file ${real}`);
        }
      }
    }

    // Verify Trash + Restore lossless round-trip every 4th trial (30 full disk round-trips across 120 trials)
    if (trial % 4 === 0) {
      const targetBrain = path.join(agyDir, 'brain', firstDeadAgy);
      const beforeBrain = snapshotTree(targetBrain);
      const beforeCodex = fs.readFileSync(codexDeadFile);
      const trashRes = await scanner.trashLegacyItems([
        { tool: 'antigravity', sessionId: firstDeadAgy, paths: [targetBrain, projectDir] },
        { tool: 'codex', sessionId: codexDeadSub, paths: [codexDeadFile] },
      ]);
      assert.equal(trashRes.trashedCount, 2, `trial ${trial}: expected 2 trashed items`);
      assert.equal(fs.existsSync(projectDir), true);
      assert.equal(fs.existsSync(targetBrain), false);
      assert.equal(fs.existsSync(codexDeadFile), false);

      for (const act of trashRes.actions) {
        await engine.restore(String(act.id), 'action');
      }
      assert.equal(snapshotTree(targetBrain), beforeBrain, `trial ${trial}: brain restore mismatch`);
      assert.deepEqual(fs.readFileSync(codexDeadFile), beforeCodex, `trial ${trial}: codex restore mismatch`);
      assert.equal(
        db.getSession('antigravity', firstDeadAgy)?.workspacePath,
        prov.workspacePath,
        `trial ${trial}: restoring legacy_orphan corrupted session.workspacePath`,
      );
    }

    db.close();
  }
});

// ============================================================================
// Property 9: Daemon update_config Validation & Atomic Persistence (120 trials)
// ============================================================================
test('property: Daemon update_config rejects invalid/tampering patches with zero mutation and atomically persists valid patches (120 trials)', async (t) => {
  const root = makeTempDir('aism-prop-cfg-');
  t.after(() => rmTempDir(root));
  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const configPath = path.join(homeDir, '.config', 'ai-session-manager', 'config.json');
  fs.mkdirSync(homeDir, { recursive: true });

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    configPath,
    overrides: { mode: 'dry_run', pollIntervalMs: 5000 },
  });
  cm.updateGlobalConfig({}, true);
  const db = new RegistryDB(':memory:');
  t.after(() => db.close());

  const daemon = new SessionManagerDaemon({
    configManager: cm,
    db,
    adapters: [],
    enableWatchers: false,
    enablePolling: false,
  });

  const prng = createPrng(0xcf9120);
  const modes = ['dry_run', 'enforce', 'paused'];

  for (let trial = 0; trial < 120; trial++) {
    const beforeMem = JSON.stringify(cm.getGlobalConfig());
    const beforeDisk = fs.readFileSync(configPath, 'utf8');
    const makeInvalid = prng.bool(0.5);

    if (makeInvalid) {
      const badKind = prng.int(0, 8);
      const badPatch =
        badKind === 0 ? { deleteCooldownSec: prng.bool() ? -1 : 3601 } :
        badKind === 1 ? { maxHistoryVersions: prng.bool() ? -1 : 51 } :
        badKind === 2 ? { maxVersionFileSizeBytes: prng.int(0, 1023) } :
        badKind === 3 ? { mode: 'invalid_mode' } :
        badKind === 4 ? { protectedGlobs: ['valid/**', ''] } :
        badKind === 5 ? { dbPath: '/tmp/evil.sqlite' } :
        badKind === 6 ? { blacklistRoots: ['/only-one'] } :
        badKind === 7 ? { antigravity: { dataDir: '/tmp/evil-agy' } } :
        { dsh: { dataDir: '/tmp/evil-dsh' } };

      const resp = await daemon.handleIpcRequest({ cmd: 'update_config', patch: badPatch });
      assert.equal(resp.ok, false, `trial ${trial}: bad patch ${JSON.stringify(badPatch)} must fail`);
      assert.equal(JSON.stringify(cm.getGlobalConfig()), beforeMem);
      assert.equal(fs.readFileSync(configPath, 'utf8'), beforeDisk);
    } else {
      const validPatch = {
        mode: prng.pick(modes),
        deleteCooldownSec: prng.int(0, 3600),
        maxHistoryVersions: prng.int(1, 50),
        maxVersionFileSizeBytes: prng.int(1024, 100 * 1024 * 1024),
        protectedGlobs: Array.from({ length: prng.int(0, 4) }, (_, i) => `dir${i}/**`),
        codex: { autoPruneCleanWorktrees: prng.bool() },
      };
      const resp = await daemon.handleIpcRequest({ cmd: 'update_config', patch: validPatch });
      assert.equal(resp.ok, true, `trial ${trial}: valid patch failed: ${resp.ok ? '' : resp.error}`);
      const parsedDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(parsedDisk.mode, validPatch.mode);
      assert.equal(parsedDisk.deleteCooldownSec, validPatch.deleteCooldownSec);
      assert.equal(parsedDisk.maxHistoryVersions, validPatch.maxHistoryVersions);
      assert.equal(parsedDisk.maxVersionFileSizeBytes, validPatch.maxVersionFileSizeBytes);
      assert.deepEqual(parsedDisk.protectedGlobs, validPatch.protectedGlobs);
      assert.equal(parsedDisk.codex.autoPruneCleanWorktrees, validPatch.codex.autoPruneCleanWorktrees);
    }
  }
});

// ============================================================================
// Property 10: Randomized 3-tool session graph -> ZERO false positives (120 trials)
// Antigravity parent edges (RPC + DB), Codex double-UUID rollouts, DSH mnemon/subagent links,
// and git-tracked / protected / cross-session-referenced / symlinked files must NEVER be flagged.
// ============================================================================
test('property A: randomized 3-tool live/archived/subagent/double-UUID graphs produce ZERO false positives across sessions and files (120 trials)', async (t) => {
  const root = makeTempDir('aism-prop-graph-');
  t.after(() => rmTempDir(root));
  const prng = createPrng(0xa11c0de);
  const uuid = (n, salt) =>
    `${String(n).padStart(8, '0')}-${String(salt).padStart(4, '0')}-4${String(salt).padStart(3, '0')}-8${String(salt).padStart(3, '0')}-${String(n * 131 + salt).padStart(12, '0')}`;

  for (let trial = 0; trial < 120; trial++) {
    const base = path.join(root, `t${trial}`);
    const homeDir = path.join(base, 'home');
    const appDataDir = path.join(base, 'appdata');
    const projectDir = path.join(base, 'proj');
    const trashDir = path.join(base, 'trash');
    const agyDir = path.join(homeDir, '.gemini', 'antigravity');
    const codexDir = path.join(homeDir, '.codex');
    const dshDir = path.join(homeDir, '.dsh');
    fs.mkdirSync(projectDir, { recursive: true });

    // ---------- Antigravity: random root/child tree, some roots live, some deleted ----------
    const agyLive = new Set();
    const agyProtected = new Set();
    const agyParentRows = [];
    const agyParentEdges = [];
    fs.mkdirSync(agyDir, { recursive: true });
    const agyDb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT);
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
    `);
    const rootCount = prng.int(2, 3);
    for (let r = 0; r < rootCount; r++) {
      const rootId = `agy-root-${trial}-${r}`;
      const rootLive = r === 0 ? true : prng.bool(0.5);
      if (rootLive) {
        agyLive.add(rootId);
        agyProtected.add(rootId);
        agyDb.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, NULL)').run(
          rootId,
          `Root ${r}`,
          JSON.stringify([`file://${projectDir}`]),
        );
      }
      let parent = rootId;
      const depth = prng.int(0, 2);
      for (let d = 0; d < depth; d++) {
        const childId = `agy-child-${trial}-${r}-${d}`;
        if (prng.bool(0.5)) agyParentEdges.push({ childId, parentId: parent });
        else agyParentRows.push({ childId, parentId: parent });
        if (rootLive) agyProtected.add(childId);
        parent = childId;
      }
    }
    for (const e of agyParentEdges) {
      agyDb.prepare('INSERT OR REPLACE INTO conversation_parents VALUES (?, ?)').run(e.childId, e.parentId);
    }
    for (const e of agyParentRows) {
      agyDb.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, NULL, ?)').run(e.childId, 'Child', e.parentId);
    }
    agyDb.close();

    // ---------- DSH: live/archived/pinned + mnemon + subagent + orphan ----------
    const dshLive = `session-${uuid(trial * 10 + 1, 1)}`;
    const dshArchived = `session-${uuid(trial * 10 + 2, 2)}`;
    const dshPinned = `session-${uuid(trial * 10 + 3, 3)}`;
    const dshMnemon = `mnemon-run-v1-${uuid(trial * 10 + 1, 1)}`;
    const dshSub = `session-${uuid(trial * 10 + 4, 4)}`;
    const dshOrphan = `session-${uuid(trial * 10 + 5, 5)}`;
    fs.mkdirSync(path.join(dshDir, 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(dshDir, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace' },
        global: { archivedSessionIds: [dshArchived], pinnedSessionIds: [dshPinned] },
        tables: { workspaces: { w: { path: projectDir, sessionIds: [dshLive] } } },
      }),
    );
    const projDir = path.join(dshDir, 'storages', 'session_projcache', 'sessions');
    fs.mkdirSync(projDir, { recursive: true });
    const writeProj = (id, obj) => fs.writeFileSync(path.join(projDir, `${id}.json`), JSON.stringify(obj));
    writeProj(dshLive, { record: { identity: { cwd: projectDir }, rows: { title: { val: 'Live' }, ref: dshSub } } });
    writeProj(dshSub, { record: { identity: { cwd: projectDir, parentSessionId: dshLive }, rows: {} } });
    writeProj(dshOrphan, { record: { identity: { cwd: projectDir }, rows: { title: { val: 'Orphan' } } } });
    for (const id of [dshLive, dshArchived, dshPinned, dshMnemon, dshSub, dshOrphan]) {
      const dir = path.join(dshDir, 'sessions', 'enc', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), `dsh-${id}`);
    }

    // ---------- Codex: live parent + double-UUID sub + archived + dead double-UUID ----------
    const cxLiveParent = uuid(trial * 10 + 6, 6);
    const cxLiveSub = uuid(trial * 10 + 7, 7);
    const cxArchived = uuid(trial * 10 + 8, 8);
    const cxDeadParent = uuid(trial * 10 + 9, 9);
    const cxDeadSub = uuid(trial * 10 + 10, 10);
    fs.mkdirSync(codexDir, { recursive: true });
    const codexDb = new DatabaseSync(path.join(codexDir, 'state_5.sqlite'));
    codexDb.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, archived INTEGER DEFAULT 0);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL);
    `);
    codexDb.prepare('INSERT INTO threads VALUES (?, NULL, ?, 0)').run(cxLiveParent, projectDir);
    codexDb.prepare('INSERT INTO threads VALUES (?, NULL, ?, 1)').run(cxArchived, projectDir);
    codexDb.close();
    const dayDir = path.join(codexDir, 'sessions', '2026', '12', '09');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(path.join(dayDir, `rollout-2026-12-09T00-00-00-${cxLiveParent}_${cxLiveSub}.jsonl.zst`), 'live-sub');
    fs.writeFileSync(
      path.join(dayDir, `rollout-2026-12-09T00-01-00-${cxArchived}.jsonl`),
      `${JSON.stringify({ id: cxArchived })}\n`,
    );
    const deadRollout = path.join(dayDir, `rollout-2026-12-09T00-02-00-${cxDeadParent}_${cxDeadSub}.jsonl.zst`);
    fs.writeFileSync(deadRollout, 'dead-sub');

    // ---------- Files: git-tracked / cross-referenced / protected / symlink / inferable ----------
    const neverInfer = new Set();
    const inferable = new Set();
    const tracked = new Set();
    const specs = Array.from({ length: prng.int(4, 6) }, (_, i) => {
      const kind = prng.pick(['git', 'crossref', 'protected', 'symlink', 'untracked']);
      const fp =
        kind === 'protected'
          ? path.join(projectDir, prng.pick(['deliverables', 'assets', 'public']), `p-${i}.txt`)
          : path.join(projectDir, `f-${i}.txt`);
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      if (kind === 'symlink') {
        const tgt = path.join(projectDir, `tgt-${i}.txt`);
        fs.writeFileSync(tgt, `t${i}`);
        fs.symlinkSync(tgt, fp);
        neverInfer.add(fs.realpathSync(tgt));
        neverInfer.add(path.resolve(fp));
      } else {
        fs.writeFileSync(fp, `payload-${trial}-${i}`);
        const real = fs.realpathSync(fp);
        if (kind === 'git') {
          tracked.add(real);
          neverInfer.add(real);
        } else if (kind === 'crossref' || kind === 'protected') {
          neverInfer.add(real);
        } else {
          inferable.add(real);
        }
      }
      return { kind, fp };
    });

    // A live Antigravity transcript references every crossref file.
    const crossRefs = specs.filter((s) => s.kind === 'crossref').map((s) => s.fp);
    const liveAgyId = [...agyProtected][0];
    if (liveAgyId) {
      const logDir = path.join(agyDir, 'brain', liveAgyId, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        `${JSON.stringify({ tool_calls: crossRefs.map((p) => ({ name: 'read_file', args: { Path: p } })) })}\n`,
      );
    }

    const cm = new ConfigManager({
      homeDir,
      appDataDir,
      overrides: {
        mode: 'enforce',
        antigravity: { dataDir: agyDir },
        codex: { dataDir: codexDir },
        dsh: { dataDir: dshDir },
      },
    });
    const db = new RegistryDB(':memory:');
    const trash = new TrashService(new SandboxTrashBackend(trashDir));
    const scanner = new LegacyOrphanScanner({
      configManager: cm,
      db,
      trash,
      homeDir,
      antigravityDataDir: agyDir,
      codexDataDir: codexDir,
      dshDataDir: dshDir,
      extraProjectRoots: [projectDir],
      antigravityRpcListIds: async () => new Set(agyLive),
      isLockHeld: async () => false,
      gitRunner: async (args, cwd) => {
        if (args[0] === 'ls-files') {
          const t = fs.realpathSync(path.join(cwd, args[args.length - 1]));
          return { ok: tracked.has(t), stdout: tracked.has(t) ? t : '', stderr: '' };
        }
        return { ok: false, stdout: '', stderr: '' };
      },
    });

    const scan = await scanner.scan();
    const flaggedSessions = new Set(scan.items.map((i) => `${i.tool}:${i.sessionId}`));
    for (const id of agyProtected) {
      assert.equal(flaggedSessions.has(`antigravity:${id}`), false, `trial ${trial}: AGY live/child ${id} flagged`);
    }
    for (const id of [dshLive, dshArchived, dshPinned, dshMnemon, dshSub]) {
      assert.equal(flaggedSessions.has(`dsh:${id}`), false, `trial ${trial}: DSH live ${id} flagged`);
    }
    for (const id of [cxLiveParent, cxLiveSub, cxArchived]) {
      assert.equal(flaggedSessions.has(`codex:${id}`), false, `trial ${trial}: Codex live ${id} flagged`);
    }
    for (const item of scan.items) {
      for (const f of item.files) {
        const real = fs.realpathSync(f.path);
        assert.notEqual(real, fs.realpathSync(projectDir), `trial ${trial}: project root flagged`);
        if (f.confidence === 'medium') {
          assert.equal(neverInfer.has(real), false, `trial ${trial}: git/crossref/protected/symlink ${real} inferred`);
          assert.equal(inferable.has(real), true, `trial ${trial}: unexpected inferred file ${real}`);
        }
      }
    }
    db.close();
  }
});

// ============================================================================
// Property 11: Repeated trash/restore cycles stay byte-lossless and never re-trash restored items
// ============================================================================
test('property B: repeated trashLegacyItems + restoreAction cycles are byte-lossless, converge to zero orphans, and never corrupt sessions.workspacePath (120 trials)', async (t) => {
  const root = makeTempDir('aism-prop-cycle-');
  t.after(() => rmTempDir(root));
  const prng = createPrng(0xb0b1e55);

  for (let trial = 0; trial < 120; trial++) {
    const base = path.join(root, `t${trial}`);
    const homeDir = path.join(base, 'home');
    const appDataDir = path.join(base, 'appdata');
    const trashDir = path.join(base, 'trash');
    const agyDir = path.join(homeDir, '.gemini', 'antigravity');
    const projectDir = path.join(base, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });

    const liveId = 'cycle-live-01';
    const orphanId = `cycle-orphan-${trial}`;
    fs.mkdirSync(agyDir, { recursive: true });
    const agyDb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    agyDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)');
    agyDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(liveId, 'Live');
    agyDb.close();

    const brain = path.join(agyDir, 'brain', orphanId);
    const pb = path.join(agyDir, 'conversations', `${orphanId}.pb`);
    fs.mkdirSync(path.join(brain, 'nested'), { recursive: true });
    fs.mkdirSync(path.dirname(pb), { recursive: true });
    const payloads = Array.from({ length: prng.int(2, 4) }, (_, i) =>
      crypto.randomBytes(prng.int(1, 64)).toString('hex') + `-${i}`,
    );
    payloads.forEach((p, i) => fs.writeFileSync(path.join(brain, 'nested', `a-${i}.bin`), p));
    fs.writeFileSync(pb, crypto.randomBytes(prng.int(1, 128)));

    const cm = new ConfigManager({
      homeDir,
      appDataDir,
      overrides: { mode: 'enforce', antigravity: { dataDir: agyDir } },
    });
    const db = new RegistryDB(cm.getGlobalConfig().dbPath);
    const trash = new TrashService(new SandboxTrashBackend(trashDir));
    const storage = new StorageManager();
    const engine = new LifecycleEngine({ configManager: cm, db, trash, storage });

    // Pre-existing registry row whose workspacePath must survive every restore.
    const prov = storage.provisionWorkspace({
      tool: 'antigravity',
      sessionId: orphanId,
      resolvedConfig: cm.resolveForProject(projectDir),
    });
    db.upsertSession({
      tool: 'antigravity',
      sessionId: orphanId,
      projectRoot: fs.realpathSync(projectDir),
      tierRoot: prov.tierRoot,
      workspacePath: prov.workspacePath,
      managementState: 'legacy_unmanaged',
      lifecycleState: 'active',
    });

    const scanner = new LegacyOrphanScanner({
      configManager: cm,
      db,
      trash,
      homeDir,
      antigravityDataDir: agyDir,
      extraProjectRoots: [projectDir],
      antigravityRpcListIds: async () => new Set([liveId]),
      isLockHeld: async () => false,
    });

    const beforeBrain = snapshotTree(brain);
    const beforePb = fs.readFileSync(pb);
    const rounds = prng.int(2, 4);

    for (let round = 0; round < rounds; round++) {
      const scan = await scanner.scan({ tool: 'antigravity' });
      const item = scan.items.find((i) => i.sessionId === orphanId);
      assert.ok(item, `trial ${trial} round ${round}: orphan should be present before trash`);

      const res = await scanner.trashLegacyItems([
        { tool: 'antigravity', sessionId: orphanId, paths: [brain, pb] },
      ]);
      assert.ok(res.actions.every(row => row.triggerSource === 'user_manual'));
      assert.equal(res.trashedCount, 2, `trial ${trial} round ${round}: both items must trash`);
      assert.equal(fs.existsSync(brain), false);
      assert.equal(fs.existsSync(pb), false);
      assert.equal(
        db.getSession('antigravity', orphanId)?.workspacePath,
        prov.workspacePath,
        `trial ${trial} round ${round}: trash corrupted sessions.workspacePath`,
      );

      for (const act of res.actions) {
        const out = await engine.restore(String(act.id), 'action');
        assert.equal(out.kind, 'action');
      }
      assert.equal(snapshotTree(brain), beforeBrain, `trial ${trial} round ${round}: brain bytes changed`);
      assert.deepEqual(fs.readFileSync(pb), beforePb, `trial ${trial} round ${round}: pb bytes changed`);
      assert.equal(
        db.getSession('antigravity', orphanId)?.workspacePath,
        prov.workspacePath,
        `trial ${trial} round ${round}: restore corrupted sessions.workspacePath`,
      );

      // Re-restoring the same action must be rejected, so no double-restore loop is possible.
      await assert.rejects(engine.restore(String(res.actions[0].id), 'action'));
    }

    // Restored items are real files again: repeated scans stay stable (no phantom duplicates).
    for (let k = 0; k < 3; k++) {
      const scan = await scanner.scan({ tool: 'antigravity' });
      const matches = scan.items.filter((i) => i.sessionId === orphanId);
      assert.equal(matches.length, 1, `trial ${trial}: orphan should appear exactly once per scan`);
    }
    db.close();
  }
});

test('property: sessions accepts both size sort forms and rejects invalid sorts (120 trials)', async (t) => {
  const root = makeTempDir('aism-sort-');
  t.after(() => rmTempDir(root));
  const options = { homeDir: root, appDataDir: path.join(root, 'data'), socketPath: path.join(root, 'offline.sock') };
  const db = new RegistryDB(new ConfigManager(options).getGlobalConfig().dbPath);
  t.after(() => db.close());
  const rng = createPrng(0x5017);
  let output, error;
  const io = { stdout: text => { output = text; }, stderr: text => { error = text; } };
  for (let i = 0; i < 8; i++) {
    db.upsertSession({ tool: 'codex', sessionId: String(i), managementState: 'managed',
      lifecycleState: 'active', updatedAt: new Date(i * 1000).toISOString() });
  }
  for (let trial = 0; trial < 120; trial++) {
    const sizes = Array.from({ length: 8 }, (_, i) => rng.int(0, 100000) * 8 + i);
    sizes.forEach((size, i) => db.updateSize('codex', String(i), size, 0, '2026-12-09T00:00:00Z'));
    const expected = sizes.sort((a, b) => b - a);
    for (const args of [['--sort', 'size'], ['--sort=size']]) {
      output = undefined;
      assert.equal(await runCli(['sessions', ...args, '--json'], { ...options, io }), 0);
      assert.deepEqual(JSON.parse(output).map(s => s.diskSizeBytes), expected, `trial ${trial}: ${args.join(' ')}`);
    }
  }
  for (const args of [['--sort', 'invalid'], ['--sort=invalid']]) {
    error = undefined;
    assert.equal(await runCli(['sessions', ...args], { ...options, io }), 1);
    assert.match(error, /Invalid --sort/);
  }
});
