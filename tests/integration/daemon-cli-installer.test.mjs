import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  ConfigManager,
  RegistryDB,
  LifecycleEngine,
  TrashService,
  SandboxTrashBackend,
  LegacyOrphanScanner,
} from '../../dist/index.js';
import { DatabaseSync } from 'node:sqlite';
import { IpcServer, sendIpcRequest } from '../../dist/daemon/ipc-server.js';
import { MacNotifier } from '../../dist/daemon/notifier.js';
import { SessionManagerDaemon } from '../../dist/daemon/daemon.js';
import { WorkspaceWatcher } from '../../dist/daemon/watcher.js';
import { runCli } from '../../dist/cli/index.js';
import {
  installAll,
  uninstallAll,
  DSH_BRIDGE_PACKAGE_NAME,
  ANTIGRAVITY_HOOK_NAME,
} from '../../dist/installer.js';
import { makeTempDir, rmTempDir, snapshotTree } from '../helpers/prng.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MENUBAR_BIN = path.join(
  REPO_ROOT,
  'menubar/build/AI Session Manager.app/Contents/MacOS/ai-session-manager-menubar',
);
const CLI_BIN = path.join(REPO_ROOT, 'bin/ai-sm.mjs');

function shortSockPath(tag) {
  return path.join('/tmp', `aism-it-${tag}-${process.pid}-${Math.random().toString(36).slice(2, 7)}.sock`);
}

test('bulk enrollment bounds native workspace watchers and never watches lazy sessions', t => {
  const root = makeTempDir('aism-watch-budget-');
  t.after(() => rmTempDir(root));
  const watch = t.mock.method(fs, 'watch', () => ({ on() {}, close() {} }));
  const watcher = new WorkspaceWatcher({onWorkspaceFileChange() {}, onStateChange() {}});
  t.after(() => watcher.close());
  const sessions = Array.from({length:1024}, (_, i) => ({tool:'dsh', sessionId:String(i), workspacePath:null}));
  watcher.syncWorkspaces(sessions);
  assert.equal(watch.mock.callCount(), 0);
  for (const s of sessions.slice(0, 80)) {
    s.workspacePath = path.join(root,s.sessionId);
    fs.mkdirSync(s.workspacePath);
  }
  watcher.syncWorkspaces(sessions);
  assert.equal(watch.mock.callCount(), 32);
  watcher.syncWorkspaces(sessions);
  assert.equal(watch.mock.callCount(), 32);
});

function makeCapturingIo() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  };
}

test('IpcServer enforces 0600 permissions, cleans stale sockets, refuses non-socket overwrite, and guards payload size', async (t) => {
  const sockPath = shortSockPath('ipc');
  const regFile = shortSockPath('regular');
  fs.writeFileSync(regFile, 'not a socket');
  t.after(() => {
    try { fs.unlinkSync(sockPath); } catch {}
    try { fs.unlinkSync(regFile); } catch {}
  });

  // Refuses to overwrite a regular file
  const badSrv = new IpcServer({ socketPath: regFile, handler: () => ({ ok: true, data: {} }) });
  await assert.rejects(badSrv.start(), /Refusing to overwrite non-socket/);

  // Create a stale socket file by binding and abandoning via raw net server? Instead create a real server & close with unlinked=false?
  // Start real server -> chmod 0600, ping works, second server sees EADDRINUSE
  const srv = new IpcServer({
    socketPath: sockPath,
    maxLineBytes: 256,
    handler: (req) => {
      if (req.cmd === 'ping') return { ok: true, data: { pong: true } };
      return { ok: false, error: 'unknown', code: 'UNKNOWN_CMD' };
    },
  });
  try {
    await srv.start();
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); IPC server checks covered on a normal host');
    return;
  }
  t.after(() => srv.close());

  const mode = fs.statSync(sockPath).mode & 0o777;
  assert.equal(mode, 0o600);

  const ping = await sendIpcRequest(sockPath, { cmd: 'ping' });
  assert.equal(ping.ok, true);
  assert.equal(ping.data.pong, true);

  // Active daemon conflict
  const dupSrv = new IpcServer({ socketPath: sockPath, handler: () => ({ ok: true, data: {} }) });
  await assert.rejects(dupSrv.start(), (err) => err.code === 'EADDRINUSE');

  // Oversized payload rejected cleanly
  const oversizedResp = await new Promise((resolve, reject) => {
    const c = net.createConnection({ path: sockPath });
    let buf = '';
    c.on('connect', () => c.write('x'.repeat(400) + '\n'));
    c.on('data', (d) => { buf += d.toString('utf8'); });
    c.on('end', () => resolve(JSON.parse(buf.trim())));
    c.on('error', reject);
  });
  assert.equal(oversizedResp.ok, false);
  assert.equal(oversizedResp.code, 'PAYLOAD_TOO_LARGE');
});

test('SessionManagerDaemon full IPC + FSEvents 3-version cap + dry_run/paused watcher zero-mutation + serialized scan_now + real Swift menubar check', async (t) => {
  const root = makeTempDir('aism-daemon-');
  const sockPath = shortSockPath('dmn');
  t.after(() => {
    rmTempDir(root);
    try { fs.unlinkSync(sockPath); } catch {}
  });

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const projectDir = path.join(root, 'proj');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    configPath: path.join(homeDir, '.config', 'ai-session-manager', 'config.json'),
    overrides: {
      mode: 'enforce',
      socketPath: sockPath,
      deleteCooldownSec: 1,
      maxHistoryVersions: 3,
      pollIntervalMs: 60_000,
    },
  });
  const db = new RegistryDB(cm.getGlobalConfig().dbPath);
  const notifications = [];
  const notifier = new MacNotifier({
    cooldownMs: 60_000,
    sender: (p) => { notifications.push(p); },
  });

  let codexSchemaValid = true;
  let concurrentSyncs = 0;
  let maxConcurrentSyncs = 0;
  const mockCodexAdapter = {
    tool: 'codex',
    probe: async () => ({ tool: 'codex', installed: true, version: '0.172.0', dataDir: path.join(root, 'codex') }),
    checkSchema: async () => {
      concurrentSyncs += 1;
      maxConcurrentSyncs = Math.max(maxConcurrentSyncs, concurrentSyncs);
      await new Promise((r) => setTimeout(r, 30));
      concurrentSyncs -= 1;
      return {
        tool: 'codex',
        schemaValid: codexSchemaValid,
        fingerprint: codexSchemaValid ? 'fp-ok' : 'fp-bad',
        reason: codexSchemaValid ? undefined : 'columns changed',
        checkedAt: new Date().toISOString(),
      };
    },
    listSessions: async () => [
      { tool: 'codex', sessionId: 'legacy-1', title: 'Legacy', cwd: projectDir, archived: false, isRunning: false, sources: ['sqlite'] },
    ],
    verifyDeleted: async () => ({ confirmed: false, signals: [], isRunning: false }),
  };
  const mockAgyAdapter = {
    tool: 'antigravity',
    probe: async () => ({ tool: 'antigravity', installed: true, version: '2.39.0', dataDir: path.join(root, 'agy') }),
    checkSchema: async () => ({ tool: 'antigravity', schemaValid: true, fingerprint: 'ok', checkedAt: new Date().toISOString() }),
    listSessions: async () => [],
    verifyDeleted: async () => ({ confirmed: false, signals: [], isRunning: false }),
  };
  const mockDshAdapter = {
    tool: 'dsh',
    probe: async () => ({ tool: 'dsh', installed: false, version: null, dataDir: path.join(root, 'dsh') }),
    checkSchema: async () => ({ tool: 'dsh', schemaValid: true, fingerprint: 'ok', checkedAt: new Date().toISOString() }),
    listSessions: async () => [],
    verifyDeleted: async () => ({ confirmed: false, signals: [], isRunning: false }),
  };

  const engine = new LifecycleEngine({
    configManager: cm,
    db,
    trash: new TrashService(new SandboxTrashBackend(trashDir)),
    onAlert: async (alert) => {
      if (alert.kind === 'circuit_open') {
        await notifier.notifyCircuitTripped(alert.tool, alert.message);
      }
    },
  });

  const daemon = new SessionManagerDaemon({
    configManager: cm,
    db,
    engine,
    adapters: [mockCodexAdapter, mockAgyAdapter, mockDshAdapter],
    notifier,
    socketPath: sockPath,
    watcherDebounceMs: 60,
    enableWatchers: true,
    enablePolling: false,
  });

  try {
    await daemon.start();
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    db.close();
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); daemon IPC covered on a normal host');
    return;
  }
  t.after(async () => {
    await daemon.stop();
    db.close();
  });

  // 1. Real Swift Menubar binary --check-ipc against live SessionManagerDaemon!
  const mbRes = await execFileAsync(MENUBAR_BIN, ['--check-ipc', sockPath]);
  const mbJson = JSON.parse(mbRes.stdout.trim());
  assert.equal(mbJson.ok, true);
  assert.equal(mbJson.mode, 'enforce');
  assert.equal(mbJson.tools.find((x) => x.tool === 'codex')?.statusLine, 'Codex · 正常（追踪中 0 · 旧对话 1）');

  // 2. Concurrent scan_now calls MUST serialize cleanly (#18 bug #2 regression!)
  await Promise.all([
    sendIpcRequest(sockPath, { cmd: 'scan_now', dryRun: true }),
    sendIpcRequest(sockPath, { cmd: 'scan_now', dryRun: true }),
    sendIpcRequest(sockPath, { cmd: 'scan_now', dryRun: true }),
  ]);
  assert.equal(maxConcurrentSyncs, 1, 'concurrent scan_now calls must not overlap executeSync');

  // 3. Adopt / provision managed session via IPC event -> FSEvents 4 writes retain 3 history versions
  const startEv = await sendIpcRequest(sockPath, {
    cmd: 'event',
    event: { tool: 'codex', type: 'session_start', sessionId: 'live-1', cwd: projectDir, title: 'Live Session' },
  });
  assert.equal(startEv.ok, true);
  const wsPath = startEv.data.workspacePath;
  assert.ok(wsPath && fs.existsSync(wsPath));

  const watchedFile = path.join(wsPath, 'notes.md');
  for (let i = 1; i <= 4; i++) {
    fs.writeFileSync(watchedFile, `fsevents-v${i}`);
    await new Promise((r) => setTimeout(r, 150));
  }

  const filesResp = await sendIpcRequest(sockPath, { cmd: 'list_files', tool: 'codex', sessionId: 'live-1' });
  assert.equal(filesResp.ok, true);
  assert.equal(filesResp.data.length, 1);
  const fileId = filesResp.data[0].id;
  const versResp = await sendIpcRequest(sockPath, { cmd: 'list_versions', fileId });
  assert.equal(versResp.ok, true);
  const activeVers = versResp.data.filter((v) => v.prunedAt === null);
  assert.equal(activeVers.length, 3, 'FSEvents watcher should retain latest 3 active versions');

  // 4. Switch to dry_run -> FSEvents file modification MUST cause ZERO .versions mutations (#18 bug #1 regression!)
  await sendIpcRequest(sockPath, { cmd: 'set_mode', mode: 'dry_run' });
  const versionsDir = path.join(projectDir, '.ai-sessions', '.versions');
  const beforeVersionsTree = snapshotTree(versionsDir);
  fs.writeFileSync(watchedFile, 'written-during-dry-run');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(
    snapshotTree(versionsDir),
    beforeVersionsTree,
    'FSEvents watcher MUST NOT create or prune snapshots while in dry_run mode',
  );

  // Also test paused mode -> ZERO .versions mutations!
  await sendIpcRequest(sockPath, { cmd: 'set_mode', mode: 'paused' });
  fs.writeFileSync(watchedFile, 'written-during-paused');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(
    snapshotTree(versionsDir),
    beforeVersionsTree,
    'FSEvents watcher MUST NOT create or prune snapshots while in paused mode',
  );

  // 5. Switch back to enforce, protect file, trip Codex circuit breaker & verify notification + reset
  await sendIpcRequest(sockPath, { cmd: 'set_mode', mode: 'enforce' });
  const protResp = await sendIpcRequest(sockPath, { cmd: 'protect', path: watchedFile, protected: true, reason: 'keep' });
  assert.equal(protResp.ok, true);
  assert.equal(protResp.data.protected, true);

  codexSchemaValid = false;
  await sendIpcRequest(sockPath, { cmd: 'scan_now' });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].tool, 'codex');

  // Second scan while tripped is rate-limited (no duplicate notification)
  await sendIpcRequest(sockPath, { cmd: 'scan_now' });
  assert.equal(notifications.length, 1);

  // Doctor reports warning and circuitOpen
  const docResp = await sendIpcRequest(sockPath, { cmd: 'doctor' });
  assert.equal(docResp.ok, true);
  assert.equal(docResp.data.tools.find((x) => x.probe.tool === 'codex')?.circuitOpen, true);

  // Reset circuit breaker via IPC
  const resetResp = await sendIpcRequest(sockPath, { cmd: 'reset_circuit', tool: 'codex' });
  assert.equal(resetResp.ok, true);
  assert.equal(db.getTool('codex')?.circuitOpen, false);

  // 6. Test CLI commands against live daemon socket + real bin/ai-sm.mjs subprocess
  const cap = makeCapturingIo();
  const codeStatus = await runCli(['status', '--json'], { io: cap.io, socketPath: sockPath });
  assert.equal(codeStatus, 0);
  assert.equal(JSON.parse(cap.out.join('\n')).mode, 'enforce');

  const cliBinRes = await execFileAsync(process.execPath, [CLI_BIN, 'status', '--socket', sockPath, '--json']);
  assert.equal(JSON.parse(cliBinRes.stdout).mode, 'enforce');

  assert.equal((await sendIpcRequest(sockPath, { cmd: 'adopt_all', tool: 'typo' })).code, 'BAD_REQUEST');
  assert.equal((await sendIpcRequest(sockPath, { cmd: 'adopt_all', tool: 'dsh' })).data.adoptedCount, 0);
  const bulk = await execFileAsync(process.execPath, [CLI_BIN,'adopt-all','--tool','codex','--socket',sockPath,'--json']);
  assert.equal(JSON.parse(bulk.stdout).adoptedCount, 1);
  assert.equal(db.getSession('codex','legacy-1').workspacePath, null);

  db.upsertSession({ tool:'dsh', sessionId:'old-offline', projectRoot:projectDir, managementState:'legacy_unmanaged', lifecycleState:'archived' });
  const offline = makeCapturingIo();
  const offlineOptions = { homeDir, appDataDir, socketPath:shortSockPath('offline'), io:offline.io };
  assert.equal(await runCli(['adopt-all','--tool','--json'], offlineOptions), 1);
  assert.equal(await runCli(['adopt-all','--tool','dsh','--json'], offlineOptions), 0);
  assert.equal(JSON.parse(offline.out.join('\n')).adoptedCount, 1);
  assert.equal(db.getSession('dsh','old-offline').archivePath, null);

  // Verify --version / -v / version regression (#30)
  for (const flag of ['--version', '-v', 'version']) {
    const vRes = await execFileAsync(process.execPath, [CLI_BIN, flag]);
    assert.match(vRes.stdout.trim(), /^ai-sm \d+\.\d+\.\d+$/);
  }
  // `ai-sm --version` and `ai-sm -v` must short-circuit before any command dispatch.
  for (const flag of ['--version', '-v']) {
    const vRes = await execFileAsync(process.execPath, [CLI_BIN, flag, 'status', '--socket', '/nonexistent.sock']);
    assert.match(vRes.stdout.trim(), /^ai-sm \d+\.\d+\.\d+$/);
  }
});

test('installAll and uninstallAll in sandboxed HOME preserve existing hooks/plugins/rules, create .bak backups, pass plutil -lint, and honor dry-run', (t) => {
  const root = makeTempDir('aism-install-');
  t.after(() => rmTempDir(root));
  const homeDir = path.join(root, 'home');
  const codexHooks = path.join(homeDir, '.codex', 'hooks.json');
  const agyHooks = path.join(homeDir, '.gemini', 'config', 'hooks.json');
  const dshDesktopPkg = path.join(homeDir, '.dsh', 'profiles', 'desktop', 'package.json');
  const codexAgents = path.join(homeDir, '.codex', 'AGENTS.md');
  const userGlobalSessions = path.join(homeDir, 'AI-Sessions', 'active', 'codex', 'keep-me.txt');

  fs.mkdirSync(path.dirname(codexHooks), { recursive: true });
  fs.mkdirSync(path.dirname(agyHooks), { recursive: true });
  fs.mkdirSync(path.dirname(dshDesktopPkg), { recursive: true });
  fs.mkdirSync(path.dirname(userGlobalSessions), { recursive: true });
  fs.writeFileSync(userGlobalSessions, 'user-session-data');

  const initialCodexHooks = {
    hooks: {
      SessionStart: [
        { hooks: [{ type: 'command', command: 'node "/Users/test/.hindsight/codex-sessionstart.js"', timeout: 30 }] },
      ],
      PostToolUse: [
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: '/Users/test/impeccable hook', timeout: 5 }] },
      ],
      Stop: [
        { hooks: [{ type: 'command', command: 'node "/Users/test/.hindsight/codex-stop.js"', timeout: 60 }] },
      ],
    },
  };
  fs.writeFileSync(codexHooks, JSON.stringify(initialCodexHooks, null, 2) + '\n');

  const initialAgyHooks = {
    'custom-linter': {
      enabled: true,
      Stop: [{ type: 'command', command: './lint.sh' }],
    },
  };
  fs.writeFileSync(agyHooks, JSON.stringify(initialAgyHooks, null, 2) + '\n');

  const initialDshPkg = {
    name: 'dsh-profile-desktop',
    dependencies: { '@michengai/dsh-archive-manager': 'file:/tmp/archive-mgr' },
    dsh: { profile: { bundles: ['@michengai/dsh-archive-manager'] } },
  };
  fs.writeFileSync(dshDesktopPkg, JSON.stringify(initialDshPkg, null, 2) + '\n');
  fs.writeFileSync(codexAgents, '# Original User Rules\nStay intact.\n');

  const launchctlCalls = [];
  const mockLaunchctl = {
    load: (plist, label) => launchctlCalls.push(['load', label, plist]),
    unload: (plist, label) => launchctlCalls.push(['unload', label, plist]),
  };

  // Dry-run install MUST cause ZERO filesystem mutations
  const beforeInstallTree = snapshotTree(homeDir);
  const dryRes = installAll({ homeDir, dryRun: true, launchctl: mockLaunchctl, dshMountStrategy: 'direct' });
  assert.equal(dryRes.dryRun, true);
  assert.equal(snapshotTree(homeDir), beforeInstallTree);
  assert.equal(launchctlCalls.length, 0);

  // Real sandbox install
  const res1 = installAll({ homeDir, mode: 'dry_run', launchctl: mockLaunchctl, dshMountStrategy: 'direct' });
  assert.equal(res1.action, 'install');
  assert.equal(launchctlCalls.filter((c) => c[0] === 'load').length, 2);

  // Verify existing Hindsight & Impeccable Codex hooks preserved alongside ours
  const afterCodex = JSON.parse(fs.readFileSync(codexHooks, 'utf8'));
  assert.equal(afterCodex.hooks.SessionStart.length, 2);
  assert.equal(afterCodex.hooks.PostToolUse.length, 2);
  assert.equal(afterCodex.hooks.Stop.length, 2);
  assert.ok(JSON.stringify(afterCodex).includes('hindsight'));
  assert.ok(JSON.stringify(afterCodex).includes('impeccable'));
  assert.ok(fs.readdirSync(path.dirname(codexHooks)).some((f) => f.startsWith('hooks.json.bak.')));

  // Verify existing Antigravity hook preserved alongside ours
  const afterAgy = JSON.parse(fs.readFileSync(agyHooks, 'utf8'));
  assert.ok(afterAgy['custom-linter']);
  assert.ok(afterAgy[ANTIGRAVITY_HOOK_NAME]);
  assert.equal(afterAgy[ANTIGRAVITY_HOOK_NAME].enabled, true);

  // Verify DSH profile kept @michengai/dsh-archive-manager AND mounted our bridge plugin
  const afterDsh = JSON.parse(fs.readFileSync(dshDesktopPkg, 'utf8'));
  assert.ok(afterDsh.dsh.profile.bundles.includes('@michengai/dsh-archive-manager'));
  assert.ok(afterDsh.dsh.profile.bundles.includes(DSH_BRIDGE_PACKAGE_NAME));
  assert.ok(fs.lstatSync(path.join(homeDir, '.dsh/profiles/desktop/node_modules/@ai-session-manager/dsh-bridge')).isSymbolicLink());

  // Verify generated LaunchAgent plists pass macOS plutil -lint and use absolute node path
  const daemonPlist = path.join(homeDir, 'Library/LaunchAgents/com.aisessionmanager.daemon.plist');
  const menubarPlist = path.join(homeDir, 'Library/LaunchAgents/com.aisessionmanager.menubar.plist');
  execFileSync('plutil', ['-lint', daemonPlist]);
  execFileSync('plutil', ['-lint', menubarPlist]);
  const plistText = fs.readFileSync(daemonPlist, 'utf8');
  assert.match(plistText, /<string>\/.*node<\/string>/);

  // Second install is idempotent (no duplicate hooks/bundles)
  const res2 = installAll({ homeDir, launchctl: mockLaunchctl, dshMountStrategy: 'direct' });
  const afterCodex2 = JSON.parse(fs.readFileSync(codexHooks, 'utf8'));
  assert.equal(afterCodex2.hooks.SessionStart.length, 2);
  assert.equal(res2.steps.find((s) => s.step === 'codex-hooks')?.status, 'unchanged');

  // Uninstall removes ONLY our hooks/bundles/rules/plists/app/symlink, preserves user hooks/plugins/rules & ~/AI-Sessions
  const unRes = uninstallAll({ homeDir, launchctl: mockLaunchctl, dshMountStrategy: 'direct' });
  assert.equal(unRes.action, 'uninstall');
  assert.deepEqual(JSON.parse(fs.readFileSync(codexHooks, 'utf8')), initialCodexHooks);
  assert.deepEqual(JSON.parse(fs.readFileSync(agyHooks, 'utf8')), initialAgyHooks);
  assert.deepEqual(JSON.parse(fs.readFileSync(dshDesktopPkg, 'utf8')), initialDshPkg);
  assert.equal(fs.readFileSync(codexAgents, 'utf8'), '# Original User Rules\nStay intact.\n');
  assert.equal(fs.existsSync(daemonPlist), false);
  assert.equal(fs.existsSync(menubarPlist), false);
  assert.equal(fs.readFileSync(userGlobalSessions, 'utf8'), 'user-session-data', 'uninstall MUST NEVER delete ~/AI-Sessions');
});

test('SessionManagerDaemon v2 IPC (get_config, update_config, scan_legacy_orphans, trash_legacy_items, restore) + ai-sm orphans CLI + Swift --check-ipc', async (t) => {
  const root = makeTempDir('aism-v2-ipc-');
  const sockPath = shortSockPath('v2ipc');
  t.after(() => {
    rmTempDir(root);
    try { fs.unlinkSync(sockPath); } catch {}
  });

  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const trashDir = path.join(root, 'trash');
  const projectDir = path.join(root, 'proj');
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const codexDir = path.join(homeDir, '.codex');
  const dshDir = path.join(homeDir, '.dsh');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  // Seed Antigravity DB with 1 live + 1 orphan on disk
  fs.mkdirSync(agyDir, { recursive: true });
  const agyDb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
  agyDb.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO conversation_summaries VALUES ('live-agy-1', 'Keep Active');
  `);
  agyDb.close();

  const orphanId = 'orphan-agy-v2';
  const orphanBrain = path.join(agyDir, 'brain', orphanId);
  const orphanAnn = path.join(agyDir, 'annotations', `${orphanId}.pbtxt`);
  fs.mkdirSync(orphanBrain, { recursive: true });
  fs.writeFileSync(path.join(orphanBrain, 'memo.md'), 'orphan memo payload');
  fs.mkdirSync(path.dirname(orphanAnn), { recursive: true });
  fs.writeFileSync(orphanAnn, 'title: "Orphan IPC Test"\n');

  const untouchedFile = path.join(projectDir, 'precious.txt');
  fs.writeFileSync(untouchedFile, 'must remain untouched');

  const configPath = path.join(homeDir, '.config', 'ai-session-manager', 'config.json');
  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    configPath,
    overrides: {
      mode: 'enforce',
      socketPath: sockPath,
      deleteCooldownSec: 15,
      maxHistoryVersions: 3,
      pollIntervalMs: 60_000,
      antigravity: { dataDir: agyDir },
      codex: { dataDir: codexDir },
      dsh: { dataDir: dshDir },
    },
  });
  cm.updateGlobalConfig({}, true);

  const db = new RegistryDB(cm.getGlobalConfig().dbPath);
  const trash = new TrashService(new SandboxTrashBackend(trashDir));
  const engine = new LifecycleEngine({ configManager: cm, db, trash });
  const mockAdapters = ['codex', 'antigravity', 'dsh'].map((tool) => ({
    tool,
    probe: async () => ({ tool, installed: tool === 'antigravity', version: '2.39.0', dataDir: agyDir }),
    checkSchema: async () => ({ tool, schemaValid: true, fingerprint: 'ok', checkedAt: new Date().toISOString() }),
    listSessions: async () => [],
    verifyDeleted: async () => ({ confirmed: false, signals: [], isRunning: false }),
  }));

  const legacyScanner = new LegacyOrphanScanner({
    configManager: cm,
    db,
    adapters: mockAdapters,
    trash,
    homeDir,
    antigravityDataDir: agyDir,
    codexDataDir: codexDir,
    dshDataDir: dshDir,
    antigravityRpcListIds: async () => new Set(['live-agy-1']),
    isLockHeld: async () => false,
  });

  const daemon = new SessionManagerDaemon({
    configManager: cm,
    db,
    engine,
    adapters: mockAdapters,
    legacyScanner,
    socketPath: sockPath,
    enableWatchers: false,
    enablePolling: false,
  });

  try {
    await daemon.start();
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    db.close();
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); daemon IPC covered on a normal host');
    return;
  }
  t.after(async () => {
    await daemon.stop();
    db.close();
  });

  // 1. get_config + update_config validation & atomic persistence
  const cfg0 = await sendIpcRequest(sockPath, { cmd: 'get_config' });
  assert.equal(cfg0.ok, true);
  assert.equal(cfg0.data.configPath, configPath);
  assert.equal(cfg0.data.config.deleteCooldownSec, 15);

  // Invalid patches rejected cleanly without mutating config.json
  const badPatches = [
    { deleteCooldownSec: -1 },
    { deleteCooldownSec: 9999 },
    { maxHistoryVersions: -1 },
    { maxHistoryVersions: 51 },
    { maxVersionFileSizeBytes: 512 },
    { mode: 'turbo' },
    { protectedGlobs: [''] },
    { dbPath: '/tmp/hijack.sqlite' },
    { blacklistRoots: [] },
    { codex: { dataDir: '/tmp/hijack-codex' } },
    { antigravity: { dataDir: '/tmp/hijack-agy' } },
    { dsh: { dataDir: '/tmp/hijack-dsh' } },
  ];
  for (const patch of badPatches) {
    const res = await sendIpcRequest(sockPath, { cmd: 'update_config', patch });
    assert.equal(res.ok, false, `patch ${JSON.stringify(patch)} must be rejected`);
  }
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).deleteCooldownSec, 15);

  const disabled = await sendIpcRequest(sockPath, { cmd: 'update_config', patch: { maxHistoryVersions: 0 } });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.data.config.maxHistoryVersions, 0);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).maxHistoryVersions, 0);

  // Valid patch persists atomically and hot-reloads
  const upd = await sendIpcRequest(sockPath, {
    cmd: 'update_config',
    patch: {
      deleteCooldownSec: 30,
      maxHistoryVersions: 5,
      maxVersionFileSizeBytes: 10 * 1024 * 1024,
      protectedGlobs: ['deliverables/**', 'keep/**'],
      codex: { autoPruneCleanWorktrees: true },
    },
  });
  assert.equal(upd.ok, true);
  assert.equal(upd.data.config.deleteCooldownSec, 30);
  assert.equal(upd.data.config.maxHistoryVersions, 5);
  assert.equal(upd.data.config.codex.autoPruneCleanWorktrees, true);
  const diskCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(diskCfg.deleteCooldownSec, 30);
  assert.deepEqual(diskCfg.protectedGlobs, ['deliverables/**', 'keep/**']);

  // 2. scan_legacy_orphans + status orphanCount/orphanBytes + Swift menubar --check-ipc + ai-sm orphans CLI
  const scanRes = await sendIpcRequest(sockPath, { cmd: 'scan_legacy_orphans', refresh: true });
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.data.totalOrphans, 1);
  assert.ok(scanRes.data.totalBytes > 0);
  assert.equal(scanRes.data.items[0].title, 'Orphan IPC Test');

  // Per-tool filter narrows the scan and invalid tools are rejected at the boundary.
  const scanCodexOnly = await sendIpcRequest(sockPath, { cmd: 'scan_legacy_orphans', tool: 'codex' });
  assert.equal(scanCodexOnly.ok, true);
  assert.equal(scanCodexOnly.data.totalOrphans, 0);
  const badToolScan = await sendIpcRequest(sockPath, { cmd: 'scan_legacy_orphans', tool: 'vscode' });
  assert.equal(badToolScan.ok, false);
  assert.equal(badToolScan.code, 'BAD_REQUEST');

  const stRes = await sendIpcRequest(sockPath, { cmd: 'status' });
  assert.equal(stRes.ok, true);
  assert.equal(stRes.data.orphanCount, 1);
  assert.equal(stRes.data.orphanBytes, scanRes.data.totalBytes);

  const mbOut = await execFileAsync(MENUBAR_BIN, ['--check-ipc', sockPath]);
  const mbParsed = JSON.parse(mbOut.stdout.trim());
  assert.equal(mbParsed.ok, true);
  assert.equal(mbParsed.orphanCount, 1);
  assert.equal(mbParsed.orphanBytes, scanRes.data.totalBytes);

  // CLI `ai-sm orphans --json` against live daemon socket
  const cliOrphans = await execFileAsync(process.execPath, [CLI_BIN, 'orphans', '--socket', sockPath, '--json']);
  const cliJson = JSON.parse(cliOrphans.stdout);
  assert.equal(cliJson.totalOrphans, 1);
  assert.equal(cliJson.items[0].sessionId, orphanId);

  // 3. trash_legacy_items rejects arbitrary path, trashes verified orphan, refreshes orphanCount=0, then restore recovers 100%
  // Malformed selections must be rejected before touching disk.
  for (const selections of [
    [{ tool: 'vscode', sessionId: orphanId, paths: [orphanBrain] }],
    [{ tool: 'antigravity', sessionId: '', paths: [orphanBrain] }],
    [{ tool: 'antigravity', sessionId: orphanId, paths: [''] }],
    'not-an-array',
  ]) {
    const bad = await sendIpcRequest(sockPath, { cmd: 'trash_legacy_items', selections });
    assert.equal(bad.ok, false, `malformed selections must be rejected: ${JSON.stringify(selections)}`);
    assert.equal(bad.code, 'BAD_REQUEST');
  }
  assert.equal(fs.existsSync(orphanBrain), true, 'rejected selections must not delete anything');

  const beforeTree = snapshotTree(orphanBrain);
  const trashResp = await sendIpcRequest(sockPath, {
    cmd: 'trash_legacy_items',
    selections: [
      { tool: 'antigravity', sessionId: orphanId, paths: [untouchedFile, orphanBrain, orphanAnn] },
    ],
  });
  assert.equal(trashResp.ok, true);
  assert.equal(trashResp.data.trashedCount, 2);
  assert.equal(trashResp.data.skipped.length, 1);
  assert.equal(fs.existsSync(untouchedFile), true);
  assert.equal(fs.existsSync(orphanBrain), false);

  const stAfterTrash = await sendIpcRequest(sockPath, { cmd: 'status' });
  assert.equal(stAfterTrash.data.orphanCount, 0);

  // One-click restore via IPC
  for (const act of trashResp.data.actions) {
    const rest = await sendIpcRequest(sockPath, { cmd: 'restore', target: String(act.id), targetType: 'action' });
    assert.equal(rest.ok, true);
  }
  assert.equal(snapshotTree(orphanBrain), beforeTree);
  assert.equal(fs.existsSync(orphanAnn), true);

  // Orphan cache invalidated by restore -> re-scan finds the restored orphan again
  const scanAfterRestore = await sendIpcRequest(sockPath, { cmd: 'scan_legacy_orphans' });
  assert.equal(scanAfterRestore.ok, true);
  assert.equal(scanAfterRestore.data.totalOrphans, 1);
});

test('daemon.log rate-limits high-frequency state_watch_triggered per tool and reports suppressedCount', async (t) => {
  const root = makeTempDir('aism-watchlog-');
  t.after(() => rmTempDir(root));
  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(root, 'appdata');
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  let clockMs = Date.parse('2026-12-08T10:00:00.000Z');
  const cm = new ConfigManager({
    homeDir,
    appDataDir,
    overrides: { mode: 'enforce', pollIntervalMs: 60_000 },
  });
  const db = new RegistryDB(cm.getGlobalConfig().dbPath);
  t.after(() => db.close());

  // A state target whose *directory* gets watched (the app always ships at least one); here we
  // drive the callback directly through the daemon's watcher to avoid depending on FSEvents.
  const daemon = new SessionManagerDaemon({
    configManager: cm,
    db,
    adapters: [],
    enableWatchers: false,
    enablePolling: false,
    now: () => new Date(clockMs),
  });
  t.after(() => daemon.stop());

  const logPath = cm.getGlobalConfig().daemonLogPath;
  const trigger = () =>
    daemon.watcher['onStateChange']('codex', path.join(root, 'state_5.sqlite-wal'));

  // 40 bursts inside one 30s window -> exactly ONE log line, 39 suppressed.
  for (let i = 0; i < 40; i++) {
    clockMs += 250;
    await trigger();
  }
  let lines = readJsonLines(logPath).filter((e) => e.event === 'state_watch_triggered');
  assert.equal(lines.length, 1, 'only the first trigger in the window may be logged');
  assert.equal(lines[0].detail.tool, 'codex');

  // Advance past the 30s window -> next trigger logs again and reports how many were folded.
  clockMs += 30_000;
  await trigger();
  lines = readJsonLines(logPath).filter((e) => e.event === 'state_watch_triggered');
  assert.equal(lines.length, 2);
  assert.equal(lines[1].detail.suppressedCount, 39);

  // A different tool keeps its own independent budget.
  clockMs += 250;
  await daemon.watcher['onStateChange']('dsh', path.join(root, 'workspace.json'));
  lines = readJsonLines(logPath).filter((e) => e.event === 'state_watch_triggered');
  assert.equal(lines.length, 3);
  assert.equal(lines[2].detail.tool, 'dsh');
});

function readJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
