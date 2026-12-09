import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply, inject, sendEventToDaemon } from '../lib/index.js';

const CORDIS_ORIGINAL = Symbol.for('cordis.original');

async function startMockDaemon() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-bridge-test-'));
  const socketPath = path.join(dir, 'daemon.sock');
  const received = [];

  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          received.push(JSON.parse(line));
          conn.write('{"ok":true,"data":{"handled":true}}\n');
        }
      }
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
  } catch (err) {
    err.socketUnavailable = err.code === 'EPERM' || err.code === 'EACCES';
    throw err;
  }

  return {
    socketPath,
    received,
    async waitForCount(expected, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (received.length < expected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(received.length, expected, `expected ${expected} events, got ${received.length}`);
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

function createTraceProxy(raw) {
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === CORDIS_ORIGINAL) return target;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function createMockCordis(services) {
  const listeners = new Map();
  const childDisposers = [];
  const proxied = {};
  for (const [k, v] of Object.entries(services)) {
    proxied[k] = v ? createTraceProxy(v) : undefined;
  }

  const ctx = {
    ...proxied,
    get(name) {
      return proxied[name];
    },
    on(event, fn) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => set.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
    inject(deps, cb) {
      const list = Array.isArray(deps) ? deps : Object.keys(deps);
      if (list.every((name) => proxied[name] !== undefined)) {
        const cleanup = cb(ctx);
        if (typeof cleanup === 'function') childDisposers.push(cleanup);
        return {
          dispose() {
            if (typeof cleanup === 'function') cleanup();
          },
        };
      }
      return { dispose() {} };
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0;
    },
  };

  return ctx;
}

class MockWorkspaceRegistry {
  constructor() {
    this.archivedSessionIds = [];
    this.headers = new Map();
    this.sessionPaths = new Map();
    this.workspaces = [];
  }
  list() {
    return this.workspaces;
  }
  async archiveSession(sessionId, opts) {
    if (opts?.fail) throw new Error('session active');
    if (!this.archivedSessionIds.includes(sessionId)) {
      this.archivedSessionIds.push(sessionId);
    }
  }
  async unarchiveSession(sessionId) {
    this.archivedSessionIds = this.archivedSessionIds.filter((id) => id !== sessionId);
  }
}

/** Mimics @michengai/dsh-archive-manager's exact overlay semantics. */
function installMockArchiveManager(registry, ctx) {
  const originalUnarchive = registry.unarchiveSession;
  const unarchiveDesc = Object.getOwnPropertyDescriptor(registry, 'unarchiveSession');
  const hadOwnDelete = Object.hasOwn(registry, 'deleteSession');
  const prevDelete = registry.deleteSession;

  Object.defineProperty(registry, 'unarchiveSession', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: async function (sessionId) {
      await originalUnarchive.call(this, sessionId);
      return { archivedSessionIds: [...this.archivedSessionIds] };
    },
  });

  registry.deleteSession = async function (sessionId) {
    this.archivedSessionIds = this.archivedSessionIds.filter((id) => id !== sessionId);
    this.headers.delete(sessionId);
    this.sessionPaths.delete(sessionId);
    ctx.emit('api-session/removed', sessionId);
    return { deleted: true };
  };

  registry.deleteArchivedSessions = async function (target) {
    const ids = target?.sessionIds ?? [...this.archivedSessionIds];
    for (const id of ids) {
      await this.deleteSession(id);
    }
    return {
      requestedSessionIds: ids,
      deletedSessionIds: ids,
      skippedSessionIds: [],
      failures: [],
    };
  };

  return () => {
    if (unarchiveDesc) Object.defineProperty(registry, 'unarchiveSession', unarchiveDesc);
    else delete registry.unarchiveSession;
    if (hadOwnDelete) registry.deleteSession = prevDelete;
    else delete registry.deleteSession;
    delete registry.deleteArchivedSessions;
  };
}

test('emits NDJSON events for full lifecycle, dedupes dual signals, and restores cleanly on dispose', async (t) => {
  let daemon;
  try {
    daemon = await startMockDaemon();
  } catch (err) {
    if (!err.socketUnavailable) throw err;
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); bridge transport covered on a normal host');
    return;
  }
  try {
    const rawRegistry = new MockWorkspaceRegistry();
    rawRegistry.headers.set('sess-1', { id: 'sess-1', cwd: '/tmp/proj-a', title: 'Demo Chat' });
    rawRegistry.sessionPaths.set('sess-1', '/tmp/proj-a');

    const rawPersistence = {
      async create(header) {
        rawRegistry.headers.set(header.id, header);
        return { header };
      },
    };
    const rawAgents = {
      async create(options) {
        return { agent: { id: options.sessionId, session: { id: options.sessionId, header: options } } };
      },
      async resume(options) {
        return { agent: { id: options.resumeSessionId, session: { id: options.resumeSessionId } } };
      },
    };

    const origPersistCreate = rawPersistence.create;
    const origAgentsCreate = rawAgents.create;
    const origAgentsResume = rawAgents.resume;

    const ctx = createMockCordis({
      workspaceRegistry: rawRegistry,
      sessionPersistence: rawPersistence,
      agents: rawAgents,
    });
    const uninstallArchiveMgr = installMockArchiveManager(rawRegistry, ctx);
    const archiveMgrUnarchive = rawRegistry.unarchiveSession;
    const archiveMgrDelete = rawRegistry.deleteSession;

    assert.deepEqual(inject, []);
    const dispose = apply(ctx, { socketPath: daemon.socketPath, timeoutMs: 500 });

    // 1. session_start via agents.create (+ duplicate agent/created event should dedupe to 1)
    await rawAgents.create({ sessionId: 'sess-1', cwd: '/tmp/proj-a', title: 'Demo Chat' });
    ctx.emit('agent/created', { agent: { id: 'sess-1', session: { header: { cwd: '/tmp/proj-a', title: 'Demo Chat' } } } });

    // 2. failed archive must NOT emit
    await assert.rejects(() => rawRegistry.archiveSession('sess-1', { fail: true }), /session active/);

    // 3. archive -> unarchive -> archive rapid transitions must all emit
    await rawRegistry.archiveSession('sess-1');
    ctx.emit('workspace/session-archived', { sessionId: 'sess-1' }); // duplicate within window

    const unarchiveRes = await rawRegistry.unarchiveSession('sess-1');
    assert.deepEqual(unarchiveRes, { archivedSessionIds: [] });

    await rawRegistry.archiveSession('sess-1');

    // 4. session_stop via Cordis event
    ctx.emit('agent/disposed', { agent: { id: 'sess-1' } });

    // 5. permanent delete via archive-manager wrapper (+ api-session/removed inside it dedupes to 1)
    const delRes = await rawRegistry.deleteSession('sess-1');
    assert.deepEqual(delRes, { deleted: true });

    await daemon.waitForCount(6);
    const types = daemon.received.map((m) => m.event.type);
    assert.deepEqual(types, [
      'session_start',
      'session_archive',
      'session_unarchive',
      'session_archive',
      'session_stop',
      'session_delete',
    ]);

    for (const msg of daemon.received) {
      assert.equal(msg.cmd, 'event');
      assert.equal(msg.event.tool, 'dsh');
      assert.equal(msg.event.sessionId, 'sess-1');
      assert.equal(msg.event.cwd, '/tmp/proj-a');
      assert.equal(msg.event.title, 'Demo Chat');
      assert.equal(msg.event.meta.source, 'cordis-bridge');
    }

    // Dispose bridge and verify clean restoration without breaking archive-manager
    dispose();
    dispose(); // idempotent

    assert.equal(Object.hasOwn(rawRegistry, 'archiveSession'), false);
    assert.equal(rawRegistry.unarchiveSession, archiveMgrUnarchive);
    assert.equal(rawRegistry.deleteSession, archiveMgrDelete);
    assert.equal(rawPersistence.create, origPersistCreate);
    assert.equal(rawAgents.create, origAgentsCreate);
    assert.equal(rawAgents.resume, origAgentsResume);
    assert.equal(ctx.listenerCount('api-session/removed'), 0);
    assert.equal(ctx.listenerCount('workspace/session-archived'), 0);

    // Further actions after dispose must emit ZERO events while archive-manager still works
    await rawRegistry.archiveSession('sess-2');
    const afterRes = await rawRegistry.unarchiveSession('sess-2');
    assert.deepEqual(afterRes, { archivedSessionIds: [] });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(daemon.received.length, 6);

    uninstallArchiveMgr();
  } finally {
    await daemon.close();
  }
});

test('coexists when bridge loads BEFORE dsh-archive-manager and unloads first', async (t) => {
  let daemon;
  try {
    daemon = await startMockDaemon();
  } catch (err) {
    if (!err.socketUnavailable) throw err;
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); bridge coexistence covered on a normal host');
    return;
  }
  try {
    const rawRegistry = new MockWorkspaceRegistry();
    rawRegistry.headers.set('sess-cold', { id: 'sess-cold', cwd: '/tmp/proj-b', title: 'Cold Session' });

    const ctx = createMockCordis({ workspaceRegistry: rawRegistry });

    // Bridge loads BEFORE archive-manager
    const disposeBridge = apply(ctx, { socketPath: daemon.socketPath, timeoutMs: 500 });
    const uninstallArchiveMgr = installMockArchiveManager(rawRegistry, ctx);

    // Archive-manager methods still emit via wrapper (unarchive) and api-session/removed (delete)
    await rawRegistry.archiveSession('sess-cold');
    const res = await rawRegistry.unarchiveSession('sess-cold');
    assert.deepEqual(res, { archivedSessionIds: [] });
    await rawRegistry.deleteSession('sess-cold');

    await daemon.waitForCount(3);
    assert.deepEqual(
      daemon.received.map((m) => m.event.type),
      ['session_archive', 'session_unarchive', 'session_delete'],
    );
    // Cold session retained cwd/title on delete via header pre-seeding!
    assert.equal(daemon.received[2].event.cwd, '/tmp/proj-b');
    assert.equal(daemon.received[2].event.title, 'Cold Session');

    // Unload bridge while archive-manager stays mounted
    disposeBridge();

    // Archive-manager's unarchive wrapper stays intact and emits zero bridge events
    rawRegistry.archivedSessionIds.push('sess-after');
    const resAfter = await rawRegistry.unarchiveSession('sess-after');
    assert.deepEqual(resAfter, { archivedSessionIds: [] });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(daemon.received.length, 3);

    // Uninstalling archive-manager restores prototype cleanly
    uninstallArchiveMgr();
    assert.equal(typeof rawRegistry.unarchiveSession, 'function');
  } finally {
    await daemon.close();
  }
});

test('strict fail-open when daemon socket is missing or unresponsive', async (t) => {
  const missingSock = path.join(os.tmpdir(), `nonexistent-${Date.now()}.sock`);
  const t0 = Date.now();
  const okMissing = await sendEventToDaemon(
    { tool: 'dsh', type: 'session_start', sessionId: 's-missing', meta: { source: 'cordis-bridge' } },
    { socketPath: missingSock, timeoutMs: 300 },
  );
  assert.equal(okMissing, false);
  assert.ok(Date.now() - t0 < 300);

  // Unresponsive server that accepts connection but never replies or closes
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-bridge-hang-'));
  const hangSock = path.join(dir, 'hang.sock');
  const sockets = [];
  const server = net.createServer((conn) => {
    sockets.push(conn);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(hangSock, resolve);
    });
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    await fs.rm(dir, { recursive: true, force: true });
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); fail-open timing covered on a normal host');
    return;
  }

  try {
    const start = Date.now();
    const okHang = await sendEventToDaemon(
      { tool: 'dsh', type: 'session_stop', sessionId: 's-hang', meta: { source: 'cordis-bridge' } },
      { socketPath: hangSock, timeoutMs: 120 },
    );
    const elapsed = Date.now() - start;
    // Written to kernel buffer before server timeout -> resolves cleanly within timeout window
    assert.equal(typeof okHang, 'boolean');
    assert.ok(elapsed < 400, `expected bounded completion, took ${elapsed}ms`);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
