import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ConfigManager,
  isBlacklistedRoot,
  RegistryDB,
  PolicyGuard,
  VersionStore,
  StorageManager,
  ensureGitInfoExclude,
  TrashService,
  MacOSTrashBackend,
  SandboxTrashBackend,
  restoreFromTrash,
  LifecycleEngine,
} from '../../dist/index.js';
import { makeTempDir, rmTempDir, snapshotTree } from '../helpers/prng.mjs';

function makeHarness(t, overrides = {}) {
  const root = makeTempDir('aism-core-');
  t.after(() => rmTempDir(root));
  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const projectDir = path.join(root, 'workspace', 'demo-project');
  const trashDir = path.join(root, 'sandbox-trash');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const configManager = new ConfigManager({
    homeDir,
    appDataDir,
    configPath: path.join(homeDir, '.config', 'ai-session-manager', 'config.json'),
    overrides: {
      mode: 'enforce',
      deleteCooldownSec: 15,
      maxHistoryVersions: 3,
      ...overrides,
    },
  });
  const db = new RegistryDB(configManager.getGlobalConfig().dbPath);
  t.after(() => db.close());

  let clockMs = Date.parse('2026-12-08T10:00:00.000Z');
  const now = () => new Date(clockMs);
  const advanceSec = (sec) => {
    clockMs += sec * 1000;
  };

  const trash = new TrashService(new SandboxTrashBackend(trashDir));
  const alerts = [];
  const engine = new LifecycleEngine({
    configManager,
    db,
    trash,
    now,
    onAlert: (a) => alerts.push(a),
  });

  return { root, homeDir, appDataDir, projectDir, trashDir, configManager, db, trash, engine, alerts, now, advanceSec };
}

test('bulk adoption binds only existing directories and keeps directoryless transitions lazy', async t => {
  const { db, engine, projectDir, configManager, advanceSec } = makeHarness(t);
  const base = { tool: 'dsh', projectRoot: projectDir, managementState: 'legacy_unmanaged', lifecycleState: 'active' };
  const tier = configManager.resolveForProject(projectDir).tierRoot;
  for (let i = 0; i < 1024; i++) db.upsertSession({ ...base, sessionId: String(i) });
  for (const [bucket, id] of [['active', '0'], ['archive', '1']]) {
    const dir = path.join(tier, bucket, 'dsh', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'note'), 'original');
  }
  db.upsertTrackedFile({ tool: 'dsh', sessionId: '2', relPath: 'saved', absPath: path.join(projectDir, 'saved'),
    protected: true, protectReason: 'restored_from_trash' });
  const before = snapshotTree(projectDir);
  assert.deepEqual(engine.adoptAllLegacySessions(), { adoptedCount: 1023, boundExistingCount: 2, skippedRestoredCount: 1, totalEligible: 1024 });
  assert.equal(snapshotTree(projectDir), before);
  for (const id of ['0', '1']) assert.equal(db.listTrackedFiles({tool:'dsh', sessionId:id})[0].relPath, 'note');
  assert.equal(db.getSession('dsh', '2').managementState, 'legacy_unmanaged');
  const event = (type, id, extra = {}) => engine.handleEvent({ ...extra, type, tool: 'dsh', sessionId: id });
  for (const [type, state] of [['session_archive','archived'], ['session_unarchive','active'], ['session_delete','pending_delete']]) {
    assert.equal((await event(type, '3')).session.lifecycleState, state);
    assert.equal(snapshotTree(projectDir), before);
  }
  advanceSec(16);
  engine.markBaselineInitialized('dsh');
  await engine.syncFromAdapters([{
    tool: 'dsh', probe: async () => ({ tool:'dsh', installed:true }),
    checkSchema: async () => ({schemaValid:true, fingerprint:'ok'}), listSessions: async () => [],
    verifyDeleted: async s => ({confirmed:s.sessionId === '3', signals:['a','b'], isRunning:false}),
  }]);
  assert.equal(db.getSession('dsh', '3').lifecycleState, 'trashed');
  assert.equal(snapshotTree(projectDir), before);
  const firstWrite = path.join(tier, 'active', 'dsh', '7', 'first.txt');
  fs.mkdirSync(path.dirname(firstWrite), { recursive: true });
  fs.writeFileSync(firstWrite, 'first write');
  assert.equal((await event('file_write', '7', {filePath:firstWrite})).file.relPath, 'first.txt');
  for (const [type,id] of [['session_start','4'], ['session_active','5'], ['file_write','6']]) {
    await event(type,id,{filePath:path.join(projectDir,'outside')});
    assert.ok(fs.statSync(db.getSession('dsh',id).workspacePath).isDirectory());
    assert.equal(db.listTrackedFiles({tool:'dsh',sessionId:id}).length, 0);
  }
});

test('ConfigManager merges global + project config, preserves protectedGlobs union, and enforces blacklist fallback', (t) => {
  const { homeDir, appDataDir, projectDir } = makeHarness(t);
  const globalCfgPath = path.join(homeDir, '.config', 'ai-session-manager', 'config.json');
  fs.mkdirSync(path.dirname(globalCfgPath), { recursive: true });
  fs.writeFileSync(
    globalCfgPath,
    JSON.stringify({
      mode: 'dry_run',
      deleteCooldownSec: 20,
      maxHistoryVersions: 3,
      protectedGlobs: ['deliverables/**', 'assets/**'],
    }),
  );
  fs.writeFileSync(
    path.join(projectDir, '.ai-session-manager.json'),
    JSON.stringify({
      deleteCooldownSec: 7,
      maxHistoryVersions: 2,
      protectedGlobs: ['reports/**'],
      codex: { autoPruneCleanWorktrees: true },
    }),
  );

  const cm = new ConfigManager({ homeDir, appDataDir, configPath: globalCfgPath });
  const resolved = cm.resolveForProject(projectDir);
  assert.equal(resolved.isProjectScoped, true);
  assert.equal(resolved.tierRoot, path.join(fs.realpathSync(projectDir), '.ai-sessions'));
  assert.equal(resolved.deleteCooldownSec, 7);
  assert.equal(resolved.maxHistoryVersions, 2);
  assert.equal(resolved.codex.autoPruneCleanWorktrees, true);
  // Project globs must union with global globs (never weaken defaults)
  assert.ok(resolved.protectedGlobs.includes('deliverables/**'));
  assert.ok(resolved.protectedGlobs.includes('assets/**'));
  assert.ok(resolved.protectedGlobs.includes('reports/**'));

  // System / root blacklist fallback to ~/AI-Sessions
  for (const blocked of [
    '/',
    homeDir,
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Downloads'),
    '/tmp',
    '/Applications',
    '/System',
    '/Library',
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.gemini'),
    path.join(homeDir, '.gemini', 'antigravity'),
    path.join(homeDir, '.dsh'),
  ]) {
    const fb = cm.resolveForProject(blocked);
    assert.equal(fb.isProjectScoped, false, `expected blacklist fallback for ${blocked}`);
    assert.equal(fb.tierRoot, path.join(homeDir, 'AI-Sessions'));
  }

  // Real concrete Codex worktree under ~/.codex/worktrees/<id> is allowed
  const wtDir = path.join(homeDir, '.codex', 'worktrees', 'wt-123');
  fs.mkdirSync(wtDir, { recursive: true });
  assert.equal(isBlacklistedRoot(wtDir, cm.getGlobalConfig().blacklistRoots, homeDir), false);

  // Symlink inside ~/.codex/worktrees/ pointing to /System or homeDir MUST still be blacklisted!
  const evilWt = path.join(homeDir, '.codex', 'worktrees', 'evil-link');
  fs.symlinkSync('/System', evilWt);
  assert.equal(isBlacklistedRoot(evilWt, cm.getGlobalConfig().blacklistRoots, homeDir), true);
});

test('RegistryDB WAL mode, CRUD across all tables, nested savepoints, and cross-session reference fail-safe', (t) => {
  const { db } = makeHarness(t);

  const tool = db.upsertTool({
    tool: 'codex',
    installed: true,
    version: '0.172.0',
    schemaFingerprint: 'abc123',
  });
  assert.equal(tool.tool, 'codex');
  assert.equal(tool.circuitOpen, false);

  db.setToolCircuit('codex', true, 'missing column');
  assert.equal(db.getTool('codex')?.circuitOpen, true);
  db.setToolCircuit('codex', false, null);
  assert.equal(db.getTool('codex')?.circuitOpen, false);

  db.upsertSession({
    tool: 'codex',
    sessionId: 's1',
    title: 'First',
    managementState: 'managed',
    lifecycleState: 'active',
  });
  db.upsertSession({
    tool: 'dsh',
    sessionId: 's2',
    title: 'Second',
    managementState: 'managed',
    lifecycleState: 'active',
  });

  const file = db.upsertTrackedFile({
    tool: 'codex',
    sessionId: 's1',
    relPath: 'notes.md',
    absPath: '/tmp/notes.md',
    contentHash: 'h1',
    sizeBytes: 12,
  });
  // Self reference ignored by listActiveCrossSessionReferences
  db.addFileReference(file.id, 'codex', 's1', 'hook_read');
  assert.equal(db.listActiveCrossSessionReferences(file.id, 'codex', 's1').length, 0);

  // Active cross-session reference blocks deletion
  db.addFileReference(file.id, 'dsh', 's2', 'hook_read');
  assert.equal(db.listActiveCrossSessionReferences(file.id, 'codex', 's1').length, 1);

  // Once referencing session is trashed, reference is no longer active
  db.updateSession('dsh', 's2', { lifecycleState: 'trashed' });
  assert.equal(db.listActiveCrossSessionReferences(file.id, 'codex', 's1').length, 0);

  // Unknown referencing session (not in sessions table) is fail-safe active
  db.addFileReference(file.id, 'antigravity', 'unknown-sess', 'manual');
  assert.equal(db.listActiveCrossSessionReferences(file.id, 'codex', 's1').length, 1);

  // Nested savepoint rollback leaves outer transaction intact
  db.transaction(() => {
    db.setMeta('outer', 'kept');
    assert.throws(() => {
      db.transaction(() => {
        db.setMeta('inner', 'rolled-back');
        throw new Error('rollback inner');
      });
    });
  });
  assert.equal(db.getMeta('outer'), 'kept');
  assert.equal(db.getMeta('inner'), null);
});

test('PolicyGuard blocks escapes, dangling/circular symlinks, protected flags/globs, cross-session refs, legacy, running, and unregistered files', (t) => {
  const { projectDir, engine, db, configManager } = makeHarness(t);
  const { session } = engine.provisionSession({
    tool: 'codex',
    sessionId: 'sess-safe',
    cwd: projectDir,
    title: 'Policy Test',
  });
  const ws = session.workspacePath;
  const resolved = configManager.resolveForProject(projectDir);
  const guard = new PolicyGuard();

  // Regular tracked file -> allowed
  const okFile = path.join(ws, 'scratch.txt');
  fs.writeFileSync(okFile, 'temp');
  const trackedOk = engine.registerFile('codex', 'sess-safe', okFile).file;
  assert.ok(trackedOk);
  assert.equal(
    guard.canTrashFile({ session, workspaceDir: ws, targetPath: okFile, file: trackedOk, config: resolved, activeReferences: [] }).allowed,
    true,
  );

  // Outside workspace / project root / traversal -> blocked
  const outsideFile = path.join(projectDir, 'README.md');
  fs.writeFileSync(outsideFile, 'important');
  assert.equal(guard.checkPathInsideWorkspace(outsideFile, ws, session).allowed, false);
  assert.equal(guard.checkPathInsideWorkspace(projectDir, ws, session).allowed, false);
  assert.equal(guard.checkPathInsideWorkspace(path.join(ws, '..', '..', '..', 'README.md'), ws, session).allowed, false);

  // Leaf symlink escaping workspace -> blocked
  const leafEscape = path.join(ws, 'escape.txt');
  fs.symlinkSync(outsideFile, leafEscape);
  assert.equal(guard.checkPathInsideWorkspace(leafEscape, ws, session).allowed, false);

  // Dangling intermediate directory symlink escaping workspace -> MUST be blocked
  const danglingDir = path.join(ws, 'dangling-dir');
  fs.symlinkSync(path.join(projectDir, 'nonexistent-outside-dir'), danglingDir);
  assert.equal(guard.checkPathInsideWorkspace(path.join(danglingDir, 'child.txt'), ws, session).allowed, false);

  // Circular symlinks -> MUST NOT crash with stack overflow and MUST be blocked
  const loopA = path.join(ws, 'loop-a');
  const loopB = path.join(ws, 'loop-b');
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  const loopRes = guard.checkPathInsideWorkspace(loopA, ws, session);
  assert.equal(loopRes.allowed, false);

  // Protected glob (`deliverables/**`) -> blocked
  const deliv = path.join(ws, 'deliverables', 'final.pdf');
  fs.mkdirSync(path.dirname(deliv), { recursive: true });
  fs.writeFileSync(deliv, 'pdf');
  const trackedDeliv = engine.registerFile('codex', 'sess-safe', deliv).file;
  const globDecision = guard.canTrashFile({
    session,
    workspaceDir: ws,
    targetPath: deliv,
    file: trackedDeliv,
    config: resolved,
    activeReferences: [],
  });
  assert.equal(globDecision.allowed, false);
  assert.ok(globDecision.reasons.some((r) => r.startsWith('protected_glob:')));

  // Protected flag, unregistered, running, legacy_unmanaged, cross-session ref -> all blocked
  assert.equal(
    guard.canTrashFile({
      session,
      workspaceDir: ws,
      targetPath: okFile,
      file: { ...trackedOk, protected: true },
      config: resolved,
      activeReferences: [],
    }).allowed,
    false,
  );
  assert.equal(
    guard.canTrashFile({ session, workspaceDir: ws, targetPath: okFile, file: null, config: resolved, activeReferences: [] }).allowed,
    false,
  );
  assert.equal(
    guard.canTrashFile({
      session: { ...session, isRunning: true },
      workspaceDir: ws,
      targetPath: okFile,
      file: trackedOk,
      config: resolved,
      activeReferences: [],
    }).allowed,
    false,
  );
  assert.equal(
    guard.canTrashFile({
      session: { ...session, managementState: 'legacy_unmanaged' },
      workspaceDir: ws,
      targetPath: okFile,
      file: trackedOk,
      config: resolved,
      activeReferences: [],
    }).allowed,
    false,
  );
  assert.equal(
    guard.canTrashFile({
      session,
      workspaceDir: ws,
      targetPath: okFile,
      file: trackedOk,
      config: resolved,
      activeReferences: [{ fileId: trackedOk.id, refTool: 'dsh', refSessionId: 'other', refType: 'hook_read', createdAt: new Date().toISOString() }],
    }).allowed,
    false,
  );
  // Ensure DB still accessible
  assert.ok(db.getSession('codex', 'sess-safe'));
});

test('VersionStore retains latest 3 history snapshots, skips unchanged & oversized (>50MB), and restores collision-safely', (t) => {
  const { projectDir, engine, db, configManager } = makeHarness(t, {
    maxHistoryVersions: 3,
    maxVersionFileSizeBytes: 1024, // 1KB for fast test
  });
  const { session } = engine.provisionSession({ tool: 'antigravity', sessionId: 'ver-s1', cwd: projectDir });
  const target = path.join(session.workspacePath, 'draft.md');
  const resolved = configManager.resolveForProject(projectDir);
  const store = engine.versions;

  // 5 distinct writes + duplicate write -> only latest 3 kept
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(target, `content-v${i}`);
    const cap = store.captureSnapshot(session, target, resolved);
    assert.equal(cap.captured, true);
    if (i === 3) {
      // Identical write must be skipped
      const dup = store.captureSnapshot(session, target, resolved);
      assert.equal(dup.captured, false);
      assert.equal(dup.skippedReason, 'unchanged');
    }
  }

  const tracked = db.getTrackedFileByRelPath('antigravity', 'ver-s1', 'draft.md');
  assert.ok(tracked);
  const active = db.listFileVersions(tracked.id, { includePruned: false });
  assert.equal(active.length, 3);
  assert.deepEqual(
    active.map((v) => fs.readFileSync(v.snapshotPath, 'utf8')),
    ['content-v3', 'content-v4', 'content-v5'],
  );

  // Pruned versions were removed from disk and recorded in cleanup_actions
  const all = db.listFileVersions(tracked.id, { includePruned: true });
  const pruned = all.filter((v) => v.prunedAt !== null);
  assert.equal(pruned.length, 2);
  for (const p of pruned) {
    assert.equal(fs.existsSync(p.snapshotPath), false);
  }
  const pruneActions = db.listCleanupActions({ tool: 'antigravity', sessionId: 'ver-s1', actionType: 'prune_version' });
  assert.equal(pruneActions.length, 2);

  // Oversized file skipped without corrupting tracked record
  const bigFile = path.join(session.workspacePath, 'huge.bin');
  fs.writeFileSync(bigFile, Buffer.alloc(2048, 0x41));
  const bigRes = store.captureSnapshot(session, bigFile, resolved);
  assert.equal(bigRes.captured, false);
  assert.equal(bigRes.skippedReason, 'exceeds_max_version_size');
  assert.ok(bigRes.file);

  // Collision-safe restore of v3 preserves current v5 verbatim
  const restored = store.restoreVersion(active[0].id);
  assert.equal(restored.collided, true);
  assert.notEqual(restored.restoredPath, target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'content-v5');
  assert.equal(fs.readFileSync(restored.restoredPath, 'utf8'), 'content-v3');
});

test('StorageManager handles .git/info/exclude (regular repo + worktree), by-title symlinks, and collision-safe unarchive', (t) => {
  const { root, projectDir, configManager } = makeHarness(t);
  // Init real git repo + git worktree
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectDir });
  fs.writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(projectDir, 'a.txt'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: projectDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: projectDir });

  const wtDir = path.join(root, 'wt-branch');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-test', wtDir], { cwd: projectDir });

  // Provision inside regular repo -> .git/info/exclude updated idempotently, .gitignore untouched!
  const storage = new StorageManager();
  const resolved = configManager.resolveForProject(projectDir);
  const prov = storage.provisionWorkspace({ tool: 'codex', sessionId: 'sid-12345678', resolvedConfig: resolved, title: 'My Draft / Plan' });
  assert.equal(prov.gitExcludeUpdated, true);
  assert.equal(fs.readFileSync(path.join(projectDir, '.gitignore'), 'utf8'), 'node_modules/\n');
  const excludePath = path.join(projectDir, '.git', 'info', 'exclude');
  assert.match(fs.readFileSync(excludePath, 'utf8'), /^\.ai-sessions\/$/m);
  // Second call is idempotent (no duplicate line)
  assert.equal(ensureGitInfoExclude(projectDir).updated, false);
  // Worktree points to shared common .git/info/exclude
  assert.equal(ensureGitInfoExclude(wtDir).excludePath, fs.realpathSync(excludePath));

  // Verify by-title symlink resolves to physical active dir, then tracks archive & unarchive collision!
  assert.equal(fs.realpathSync(prov.symlinkPath), fs.realpathSync(prov.workspacePath));
  fs.writeFileSync(path.join(prov.workspacePath, 'work.txt'), 'archived-bytes');

  const fakeSession = {
    tool: 'codex',
    sessionId: 'sid-12345678',
    title: 'My Draft / Plan',
    projectRoot: resolved.projectRoot,
    tierRoot: resolved.tierRoot,
    workspacePath: prov.workspacePath,
    archivePath: null,
    worktreePath: null,
    managementState: 'managed',
    lifecycleState: 'active',
    pendingDeleteSince: null,
    isRunning: false,
    createdAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const archived = storage.archiveWorkspace(fakeSession);
  assert.equal(fs.existsSync(prov.workspacePath), false);
  assert.equal(fs.realpathSync(archived.symlinkPath), fs.realpathSync(archived.targetPath));

  // Occupy original active path before unarchive -> collision-safe rename preserves BOTH
  fs.mkdirSync(prov.workspacePath, { recursive: true });
  fs.writeFileSync(path.join(prov.workspacePath, 'new-occupant.txt'), 'new-bytes');

  const unarchived = storage.unarchiveWorkspace({ ...fakeSession, archivePath: archived.targetPath, lifecycleState: 'archived' });
  assert.equal(unarchived.collided, true);
  assert.equal(fs.readFileSync(path.join(prov.workspacePath, 'new-occupant.txt'), 'utf8'), 'new-bytes');
  assert.equal(fs.readFileSync(path.join(unarchived.targetPath, 'work.txt'), 'utf8'), 'archived-bytes');
});

test('TrashService real macOS NSFileManager.trashItem round-trip in /tmp sandbox + collision-safe restore', async (t) => {
  const sandbox = makeTempDir('aism-mactrash-');
  t.after(() => rmTempDir(sandbox));

  const targetFile = path.join(sandbox, 'mac-trash-roundtrip.txt');
  fs.writeFileSync(targetFile, 'original-trashed-payload');

  const macTrash = new TrashService(new MacOSTrashBackend());
  let trashed;
  try {
    trashed = await macTrash.trash(targetFile);
  } catch (err) {
    // Sandboxed/TCC-restricted hosts deny ~/.Trash access (EPERM/NSCocoaErrorDomain 513).
    // Prove the backend fails closed instead of silently deleting, then skip the round-trip.
    assert.match(String(err?.stderr ?? err?.message ?? err), /permission|EPERM|513/i);
    assert.equal(fs.existsSync(targetFile), true, 'failed trash must never delete the source');
    t.skip('macOS Trash unavailable in this sandbox (TCC/EPERM); round-trip covered by SandboxTrashBackend tests');
    return;
  }
  assert.equal(fs.existsSync(targetFile), false);
  assert.ok(trashed.trashPath.includes('.Trash'), `expected ~/.Trash path, got ${trashed.trashPath}`);

  // Place an occupant at targetFile to prove restore never overwrites
  fs.writeFileSync(targetFile, 'new-occupant-payload');
  const restored = await macTrash.restore(trashed.trashPath, targetFile);
  assert.equal(restored.collided, true);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), 'new-occupant-payload');
  assert.equal(fs.readFileSync(restored.restoredPath, 'utf8'), 'original-trashed-payload');

  // Verify restoreFromTrash throws clearly if trash item missing
  await assert.rejects(restoreFromTrash(path.join(sandbox, 'missing'), targetFile));
});

test('LifecycleEngine dry_run zero FS mutations, per-tool schema circuit breaker isolation, partial-trash protection, and archived-then-trashed restore', async (t) => {
  const { projectDir, engine, db, alerts, advanceSec } = makeHarness(t, { mode: 'dry_run', deleteCooldownSec: 15 });

  let codexSchemaValid = true;
  let dshSessions = [{ tool: 'dsh', sessionId: 'd1', title: 'Legacy DSH', cwd: projectDir, archived: false, isRunning: false, sources: ['workspace.json'] }];
  let dshDeleted = false;

  const codexAdapter = {
    tool: 'codex',
    probe: async () => ({ tool: 'codex', installed: true, version: '0.172.0', dataDir: '/tmp/c' }),
    checkSchema: async () => ({ tool: 'codex', schemaValid: codexSchemaValid, fingerprint: codexSchemaValid ? 'ok' : 'drift', reason: codexSchemaValid ? undefined : 'column dropped', checkedAt: new Date().toISOString() }),
    listSessions: async () => [{ tool: 'codex', sessionId: 'c-legacy', title: 'Old', cwd: projectDir, archived: false, isRunning: false, sources: ['sqlite'] }],
    verifyDeleted: async () => ({ confirmed: false, signals: [], isRunning: false }),
  };

  const dshAdapter = {
    tool: 'dsh',
    probe: async () => ({ tool: 'dsh', installed: true, version: '0.2.2', dataDir: '/tmp/d' }),
    checkSchema: async () => ({ tool: 'dsh', schemaValid: true, fingerprint: 'ok', checkedAt: new Date().toISOString() }),
    listSessions: async () => dshSessions,
    verifyDeleted: async () =>
      dshDeleted
        ? { confirmed: true, signals: ['missing_from_workspace_json', 'missing_session_dir'], isRunning: false }
        : { confirmed: false, signals: [], isRunning: false },
  };

  // Baseline scan in dry_run -> marks pre-existing sessions legacy_unmanaged with ZERO FS mutations
  const beforeProjectTree = snapshotTree(projectDir);
  const baseSummary = await engine.syncFromAdapters([codexAdapter, dshAdapter]);
  assert.equal(baseSummary.baselineInitialized, true);
  assert.equal(baseSummary.discoveredLegacy, 2);
  assert.equal(snapshotTree(projectDir), beforeProjectTree);
  assert.equal(db.getSession('codex', 'c-legacy')?.managementState, 'legacy_unmanaged');
  assert.equal(db.getSession('dsh', 'd1')?.managementState, 'legacy_unmanaged');

  // New DSH session in dry_run -> planned action, STILL ZERO FS mutations
  dshSessions.push({ tool: 'dsh', sessionId: 'd-new', title: 'New DSH', cwd: projectDir, archived: false, isRunning: false, sources: ['workspace.json'] });
  const drySummary = await engine.syncFromAdapters([codexAdapter, dshAdapter]);
  assert.equal(drySummary.plannedActions.length, 1);
  assert.equal(snapshotTree(projectDir), beforeProjectTree);

  // Switch to enforce + trip Codex schema drift -> ONLY Codex trips, DSH continues normally!
  engine.setMode('enforce', false);
  codexSchemaValid = false;
  const enfSummary = await engine.syncFromAdapters([codexAdapter, dshAdapter]);
  assert.equal(enfSummary.circuitTripped.length, 1);
  assert.equal(enfSummary.circuitTripped[0].tool, 'codex');
  assert.equal(alerts.some((a) => a.kind === 'circuit_open' && a.tool === 'codex'), true);
  assert.equal(db.getTool('codex')?.circuitOpen, true);
  assert.equal(db.getTool('dsh')?.circuitOpen, false);
  const managedDsh = db.getSession('dsh', 'd-new');
  assert.equal(managedDsh?.managementState, 'managed');
  assert.ok(managedDsh?.workspacePath && fs.existsSync(managedDsh.workspacePath));

  // Add one trashable file + one protected file + one unregistered file inside managed DSH workspace
  const tempFile = path.join(managedDsh.workspacePath, 'temp.txt');
  const protFile = path.join(managedDsh.workspacePath, 'deliverables', 'report.md');
  const unregFile = path.join(managedDsh.workspacePath, 'mystery.txt');
  fs.mkdirSync(path.dirname(protFile), { recursive: true });
  fs.writeFileSync(tempFile, 'temp-data');
  fs.writeFileSync(protFile, 'keep-report');
  fs.writeFileSync(unregFile, 'do-not-blind-delete');
  engine.registerFile('dsh', 'd-new', tempFile);
  engine.registerFile('dsh', 'd-new', protFile);

  // Delete DSH session -> enters pending_delete -> after 15s cooldown trashes ONLY tempFile!
  dshSessions = dshSessions.filter((s) => s.sessionId !== 'd-new');
  dshDeleted = true;
  await engine.syncFromAdapters([dshAdapter]);
  assert.equal(db.getSession('dsh', 'd-new')?.lifecycleState, 'pending_delete');
  assert.equal(fs.existsSync(tempFile), true);

  advanceSec(16);
  await engine.syncFromAdapters([dshAdapter]);
  assert.equal(fs.existsSync(tempFile), false, 'trashable file should be trashed');
  assert.equal(fs.existsSync(protFile), true, 'protected glob file MUST survive');
  assert.equal(fs.existsSync(unregFile), true, 'unregistered file MUST survive');
  assert.equal(alerts.some((a) => a.kind === 'unregistered_file'), true);

  // Archived -> Deleted -> Trashed -> restoreSession keeps DB state consistent with disk
  const { session: archSess } = engine.provisionSession({ tool: 'dsh', sessionId: 'd-arch', cwd: projectDir, title: 'Arch Test' });
  const archFile = path.join(archSess.workspacePath, 'note.txt');
  fs.writeFileSync(archFile, 'arch-note');
  engine.registerFile('dsh', 'd-arch', archFile);

  await engine.handleEvent({ tool: 'dsh', type: 'session_archive', sessionId: 'd-arch' });
  const afterArch = db.getSession('dsh', 'd-arch');
  assert.equal(afterArch?.lifecycleState, 'archived');
  assert.ok(afterArch?.archivePath && fs.existsSync(path.join(afterArch.archivePath, 'note.txt')));

  // Duplicate archive event must be idempotent
  const dupArch = await engine.handleEvent({ tool: 'dsh', type: 'session_archive', sessionId: 'd-arch' });
  assert.equal(dupArch.action, 'archive_skipped');

  // Trash archived session
  await engine.handleEvent({ tool: 'dsh', type: 'session_delete', sessionId: 'd-arch' });
  advanceSec(16);
  await engine.syncFromAdapters([dshAdapter]);
  assert.equal(db.getSession('dsh', 'd-arch')?.lifecycleState, 'trashed');

  // Restore archived-then-trashed session -> DB lifecycleState & path MUST match actual restored location on disk!
  const restored = await engine.restoreSession('d-arch', 'dsh');
  const sRestored = restored.session;
  assert.ok(sRestored);
  const effectiveDir = sRestored.lifecycleState === 'archived' ? sRestored.archivePath : sRestored.workspacePath;
  assert.ok(effectiveDir && fs.existsSync(path.join(effectiveDir, 'note.txt')), 'DB state must point to existing restored directory on disk');
});
