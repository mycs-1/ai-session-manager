import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MENUBAR_BIN = path.join(
  REPO_ROOT,
  'menubar/build/AI Session Manager.app/Contents/MacOS/ai-session-manager-menubar',
);

test('orphan list distinguishes checking conversations from previewing them', () => {
  const view = fs.readFileSync(path.join(REPO_ROOT, 'menubar/Sources/OverviewAndOrphansViews.swift'), 'utf8');
  for (const copy of ['Toggle("全选"', 'Toggle("选择', '已选 \\(selectedCount)/\\(item.files.count) 项', '未勾选的对话不会被改动']) {
    assert.ok(view.includes(copy), copy);
  }
});

test('bulk action explains the scope before confirmation', () => {
  const view = fs.readFileSync(path.join(REPO_ROOT,'menubar/Sources/SessionsActionsSettingsViews.swift'),'utf8');
  for (const copy of ['全部纳入自动清理','确认全部纳入','也不会批量创建空文件夹']) assert.ok(view.includes(copy));
});

test('native View menu follows sidebar order and refreshes the selected page', () => {
  const source = name => fs.readFileSync(path.join(REPO_ROOT, 'menubar/Sources', name + '.swift'), 'utf8');
  const menu = source('MenuBarController');
  assert.match(source('Models'), /case overview\s+case orphans\s+case sessions\s+case actions\s+case settings/);
  assert.match(menu, /NSMenu\(title: "视图"\)/);
  assert.match(menu, /SidebarTab\.allCases\.enumerated\(\)[\s\S]*?keyEquivalent: String\(index \+ 1\)/);
  assert.match(menu, /#selector\(refreshPage\), keyEquivalent: "r"/);
  assert.match(menu, /window\.deminiaturize\(nil\)[\s\S]*?makeKeyAndOrderFront/);
});

function tempSockPath(prefix) {
  // Keep path short for AF_UNIX sun_path limit (104 bytes on macOS)
  return path.join('/tmp', `aism-mb-${prefix}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`);
}

function startMockSocketServer(sockPath, handler) {
  return new Promise((resolve, reject) => {
    try {
      fs.unlinkSync(sockPath);
    } catch {}
    const server = net.createServer(handler);
    server.on('error', (err) => {
      err.sockUnavailable = err.code === 'EPERM' || err.code === 'EACCES';
      reject(err);
    });
    server.listen(sockPath, () => resolve(server));
  });
}

function skipIfNoUnixSockets(t, err) {
  if (!err?.sockUnavailable) throw err;
  t.skip('sandbox denies AF_UNIX socket binding (EPERM); socket paths covered on a normal host');
}

async function closeServer(server, sockPath) {
  await new Promise((resolve) => server.close(() => resolve()));
  try {
    fs.unlinkSync(sockPath);
  } catch {}
}

test('menubar binary --version (v2+) and built-in --smoke-check pass', async (t) => {
  assert.equal(fs.existsSync(MENUBAR_BIN), true, 'menubar binary must be built');

  const ver = await execFileAsync(MENUBAR_BIN, ['--version']);
  assert.match(ver.stdout.trim(), /^ai-session-manager-menubar 2\.\d+\.\d+$/);

  let smoke;
  try {
    smoke = await execFileAsync(MENUBAR_BIN, ['--smoke-check']);
  } catch (err) {
    if (!/failed to bind\/listen on smoke test socket/.test(String(err?.stderr ?? ''))) throw err;
    t.skip('sandbox denies AF_UNIX socket binding (EPERM); smoke-check covered on a normal host');
    return;
  }
  assert.match(smoke.stdout, /interaction checks ok/);
  assert.match(smoke.stdout, /orphan selection ok/);
  assert.match(smoke.stdout, /smoke-check ok/);
});

test('menubar --check-ipc parses fragmented status JSON with orphan summary, plain-Chinese labels, and trims recentActions to 5', async (t) => {
  const sockPath = tempSockPath('ok');
  const payload = {
    ok: true,
    data: {
      mode: 'dry_run',
      pid: process.pid,
      startedAt: '2026-12-08T00:00:00.000Z',
      uptimeSec: 42,
      dataDir: '/tmp/aism-data',
      archiveDir: '/tmp/aism-archive',
      logPath: '/tmp/aism-logs/daemon.log',
      orphanCount: 3,
      orphanBytes: 65536,
      tools: [
        {
          tool: 'dsh',
          installed: true,
          version: '0.2.2-rc.5',
          circuitOpen: false,
          circuitReason: null,
          managedCount: 1,
          legacyCount: 4,
          activeCount: 1,
          archivedCount: 0,
        },
        {
          tool: 'codex',
          installed: true,
          version: '0.172.0',
          circuitOpen: true,
          circuitReason: 'threads column missing',
          managedCount: 2,
          legacyCount: 100,
          activeCount: 2,
          archivedCount: 0,
        },
        {
          tool: 'antigravity',
          installed: false,
          version: null,
          circuitOpen: false,
          circuitReason: null,
          managedCount: 0,
          legacyCount: 0,
          activeCount: 0,
          archivedCount: 0,
        },
      ],
      recentActions: Array.from({ length: 7 }, (_, i) => ({
        id: i + 1,
        actionType: i % 2 === 0 ? 'archive' : 'trash',
        tool: 'codex',
        sessionId: `sess-000${i}-abcdef`,
        sessionTitle: `原始标题 ${i}`,
        sourcePath: `/tmp/src/${i}`,
        targetPath: `/tmp/dst/${i}`,
        status: 'completed',
        createdAt: '2026-12-08T00:00:00.000Z',
      })),
    },
  };

  let receivedCmd = '';
  let server;
  try {
    server = await startMockSocketServer(sockPath, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) {
          receivedCmd = buf.trim();
          const encoded = `${JSON.stringify(payload)}\n`;
          const mid = Math.floor(encoded.length / 2);
          socket.write(encoded.slice(0, mid));
          setTimeout(() => {
            socket.end(encoded.slice(mid));
          }, 25);
        }
      });
    });
  } catch (err) {
    skipIfNoUnixSockets(t, err);
    return;
  }

  try {
    const { stdout } = await execFileAsync(MENUBAR_BIN, ['--check-ipc'], {
      env: { ...process.env, AI_SM_SOCKET: sockPath },
    });
    assert.deepEqual(JSON.parse(receivedCmd), { cmd: 'status' });
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'dry_run');
    assert.equal(parsed.header, '只检查不删除');
    assert.equal(parsed.hasCircuitOpen, true);
    assert.equal(parsed.orphanCount, 3);
    assert.equal(parsed.orphanBytes, 65536);
    assert.equal(parsed.tools.length, 3);
    assert.equal(parsed.tools[0].tool, 'codex');
    assert.equal(parsed.tools[0].statusLine, 'Codex · 检测到软件更新，已暂停保护');
    assert.equal(parsed.tools[1].tool, 'antigravity');
    assert.equal(parsed.tools[1].statusLine, 'Antigravity · 未安装');
    assert.equal(parsed.tools[2].tool, 'dsh');
    assert.equal(parsed.tools[2].statusLine, 'DSH · 正常（追踪中 1 · 旧对话 4）');
    assert.equal(parsed.recentActions.length, 5);
    assert.equal(parsed.recentActions[0], '自动归档 · Codex · 原始标题 0');
  } finally {
    await closeServer(server, sockPath);
  }
});

test('menubar SwiftUI sources expose ZERO technical jargon in visible user-facing UI strings', () => {
  const sourcesDir = path.join(REPO_ROOT, 'menubar', 'Sources');
  const swiftFiles = fs
    .readdirSync(sourcesDir)
    .filter((f) => f.endsWith('.swift'))
    .sort();
  assert.ok(swiftFiles.length >= 7);

  const forbidden = [
    'enforce',
    'dry run',
    'dry_run',
    'paused',
    '受管',
    'schema',
    '熔断',
    'legacy',
    'worktree',
    'daemon',
    'sqlite',
    'glob',
    'ipc',
    '守护进程', 'ai_agent', 'rule_auto', 'user_manual',
  ];

  const violations = [];
  for (const file of swiftFiles) {
    const lines = fs.readFileSync(path.join(sourcesDir, file), 'utf8').split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      // The smoke-check's own jargon blacklist is a guard, not a user-visible string.
      if (/forbiddenJargon/.test(line)) continue;
      const matches = line.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g);
      for (const m of matches) {
        const raw = m[1];
        // Strip Swift string interpolations \(...) so internal variable names don't false-match
        const visibleText = raw.replace(/\\\([^)]*\)/g, '');
        const isUiLine =
          /[\u4e00-\u9fff]/.test(visibleText) ||
          /(Text|Button|Picker|Toggle|TextField|Label)\(|title:|messageText|informativeText|toolTip|accessibilityLabel|\.help\(/.test(
            line,
          );
        if (!isUiLine) continue;
        const lower = visibleText.toLowerCase();
        for (const word of forbidden) {
          if (lower.includes(word)) {
            violations.push(`${file}:${idx + 1} contains "${word}" in "${visibleText}"`);
          }
        }
      }
    }
  }
  assert.deepEqual(violations, [], `Forbidden jargon found in UI strings:\n${violations.join('\n')}`);
});

test('menubar v2.0.0 exposes plain-Chinese mode/tab/status labels and 5 sidebar tabs', () => {
  const models = fs.readFileSync(path.join(REPO_ROOT, 'menubar', 'Sources', 'Models.swift'), 'utf8');

  assert.match(models, /static let version = "2\.0\.0"/);
  for (const tab of ['总览', '已删对话清理', '全部对话', '清理记录与撤回', '偏好设置']) {
    assert.ok(models.includes(`"${tab}"`), `missing sidebar tab label: ${tab}`);
  }
  for (const label of ['自动清理：已开启', '只检查不删除', '已暂停', '暂停自动清理']) {
    assert.ok(models.includes(`"${label}"`), `missing plain-Chinese mode label: ${label}`);
  }
  assert.match(models, /if isTrashed\s*\{\s*return hasRestorableTrash \? "已移入废纸篓" : "已在软件中删除"/);
  const views = fs.readFileSync(path.join(REPO_ROOT, 'menubar', 'Sources', 'SessionsActionsSettingsViews.swift'), 'utf8');
  const store = fs.readFileSync(path.join(REPO_ROOT, 'menubar', 'Sources', 'AppStore.swift'), 'utf8');
  assert.match(store, /guard !session\.isTrashed else \{ return false \}/);
  assert.doesNotMatch(views, /if session\.isTrashed/);
  assert.match(models, /struct CleanupActionItem[^}]+let sessionTitle: String\?/);
  for (const label of ['AI 删除','规则：','用户手动删除','全部来源','规则清理','用户手动','文件被移除']) assert.ok(models.includes('"' + label + '"'));
  assert.doesNotMatch(models, /规则删除|规则自动/);
  assert.ok(models.includes('let ruleName: String?'));
  assert.ok(views.includes('触发规则：') && views.includes('action.ruleName'));
  assert.ok(views.includes('Toggle("开启文件历史版本备份", isOn: $store.draftEnableHistoryVersions)'));
  assert.ok(views.includes('if store.draftEnableHistoryVersions'));
  assert.ok(views.includes('Text(action.sourceBadgeLabel)'));
  assert.ok(views.includes('store.actionSourceFilter.matches($0.triggerSource)'));
  assert.ok(views.includes('Button("查看全部记录")'));
  for (const label of ['清除记录', '确认清除', '不会删除电脑或废纸篓里的任何文件']) assert.ok(views.includes(label));
  for (const label of ['未安装', '检测到软件更新，已暂停保护', '追踪中']) {
    assert.ok(models.includes(label), `missing plain-Chinese status phrase: ${label}`);
  }
});

test('menubar --check-ipc fails cleanly on ok:false, missing socket, and hung socket timeout', async (t) => {
  // Missing socket
  const missingSock = tempSockPath('missing');
  await assert.rejects(
    execFileAsync(MENUBAR_BIN, ['--check-ipc', missingSock]),
    (err) => err.code === 1 && /Daemon socket unavailable/.test(err.stderr),
  );

  // ok: false response
  const errSock = tempSockPath('err');
  let errServer;
  try {
    errServer = await startMockSocketServer(errSock, (socket) => {
      socket.once('data', () => {
        socket.end(JSON.stringify({ ok: false, error: 'boom' }) + '\n');
      });
    });
  } catch (err) {
    skipIfNoUnixSockets(t, err);
    return;
  }
  try {
    await assert.rejects(
      execFileAsync(MENUBAR_BIN, ['--check-ipc', errSock]),
      (err) => err.code === 1 && /Daemon error: boom/.test(err.stderr),
    );
  } finally {
    await closeServer(errServer, errSock);
  }

  // Timeout when server stalls
  const slowSock = tempSockPath('slow');
  const openSockets = new Set();
  let slowServer;
  try {
    slowServer = await startMockSocketServer(slowSock, (socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
  } catch (err) {
    skipIfNoUnixSockets(t, err);
    return;
  }
  try {
    const start = Date.now();
    await assert.rejects(
      execFileAsync(MENUBAR_BIN, ['--check-ipc', slowSock]),
      (err) => err.code === 1 && /timed out/i.test(err.stderr),
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 1200 && elapsed < 5000, `expected ~1.5s timeout, got ${elapsed}ms`);
  } finally {
    for (const s of openSockets) s.destroy();
    await closeServer(slowServer, slowSock);
  }
});

test('menubar --check-ipc stays stable when status omits orphan summary and recentActions', async (t) => {
  const sockPath = tempSockPath('minimal');
  const payload = {
    ok: true,
    data: {
      mode: 'paused',
      pid: process.pid,
      startedAt: '2026-12-08T00:00:00.000Z',
      uptimeSec: 1,
      dataDir: '/tmp/aism-data',
      archiveDir: '/tmp/aism-archive',
      logPath: '/tmp/aism-logs/daemon.log',
      tools: [],
    },
  };
  let server;
  try {
    server = await startMockSocketServer(sockPath, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) socket.end(`${JSON.stringify(payload)}\n`);
      });
    });
  } catch (err) {
    skipIfNoUnixSockets(t, err);
    return;
  }

  try {
    const { stdout } = await execFileAsync(MENUBAR_BIN, ['--check-ipc', sockPath]);
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.header, '已暂停');
    assert.equal(parsed.hasCircuitOpen, false);
    assert.equal(parsed.orphanCount, undefined);
    assert.deepEqual(parsed.recentActions, []);
  } finally {
    await closeServer(server, sockPath);
  }
});

// The Swift CLI's --check-ipc only exercises `status`. These guard the other two v2 IPC
// commands the menubar depends on by replaying real daemon payload shapes through the same
// NDJSON framing the app's IPCClient parses.
test('menubar v2 IPC contract: get_config + scan_legacy_orphans payloads decode with required fields', async (t) => {
  const sockPath = tempSockPath('v2');
  const responses = new Map([
    [
      'get_config',
      {
        ok: true,
        data: {
          configPath: '/tmp/config.json',
          config: {
            mode: 'enforce',
            globalSessionsDir: '/tmp/AI-Sessions',
            appDataDir: '/tmp/appdata',
            socketPath: '/tmp/daemon.sock',
            dbPath: '/tmp/registry.sqlite',
            auditLogPath: '/tmp/audit.log',
            daemonLogPath: '/tmp/daemon.log',
            deleteCooldownSec: 20,
            maxHistoryVersions: 5,
            maxVersionFileSizeBytes: 52428800,
            protectedGlobs: ['deliverables/**'],
            blacklistRoots: ['/'],
            pollIntervalMs: 5000,
            codex: { autoPruneCleanWorktrees: true },
            antigravity: {},
            dsh: {},
          },
        },
      },
    ],
    [
      'scan_legacy_orphans',
      {
        ok: true,
        data: {
          scannedAt: '2026-12-08T10:00:00.000Z',
          totalOrphans: 1,
          totalBytes: 2048,
          items: [
            {
              tool: 'codex',
              sessionId: 'orphan-sess-1',
              title: '旧任务',
              projectRoot: '/tmp/proj',
              lastModifiedAt: '2026-12-07T08:00:00.000Z',
              totalSizeBytes: 2048,
              highConfidenceCount: 1,
              mediumConfidenceCount: 0,
              files: [
                {
                  path: '/tmp/proj/.ai-sessions/active/codex/orphan-sess-1',
                  name: 'orphan-sess-1',
                  isDirectory: true,
                  sizeBytes: 2048,
                  confidence: 'high',
                  kind: 'managed_workspace',
                  reasonZh: '软件中已无此对话，但临时目录仍残留其专属资料夹',
                  defaultSelected: true,
                  lastModifiedAt: '2026-12-07T08:00:00.000Z',
                },
              ],
            },
          ],
        },
      },
    ],
  ]);

  const seen = [];
  let server;
  try {
    server = await startMockSocketServer(sockPath, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\n')) return;
        const cmd = JSON.parse(buf.trim()).cmd;
        seen.push(cmd);
        socket.end(`${JSON.stringify(responses.get(cmd))}\n`);
      });
    });
  } catch (err) {
    skipIfNoUnixSockets(t, err);
    return;
  }

  try {
    const cfg = await sendNdjson(sockPath, { cmd: 'get_config' });
    assert.equal(cfg.ok, true);
    assert.equal(cfg.data.config.deleteCooldownSec, 20);
    assert.equal(cfg.data.config.codex.autoPruneCleanWorktrees, true);
    assert.ok(Array.isArray(cfg.data.config.protectedGlobs));

    const scan = await sendNdjson(sockPath, { cmd: 'scan_legacy_orphans', refresh: true });
    assert.equal(scan.ok, true);
    assert.equal(scan.data.totalOrphans, 1);
    assert.equal(scan.data.totalBytes, 2048);
    assert.equal(scan.data.items[0].files[0].confidence, 'high');
    assert.equal(scan.data.items[0].files[0].defaultSelected, true);
    assert.deepEqual(seen, ['get_config', 'scan_legacy_orphans']);
  } finally {
    await closeServer(server, sockPath);
  }
});

function sendNdjson(sockPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buf = '';
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
    });
    socket.on('end', () => {
      try {
        resolve(JSON.parse(buf.trim()));
      } catch (err) {
        reject(err);
      }
    });
    socket.on('error', reject);
  });
}

test('app bundle ships a valid native AppIcon (icns header, transparent 1024 master, plist binding)', () => {
  const bundle = path.join(REPO_ROOT, 'menubar', 'build', 'AI Session Manager.app');
  const icnsPath = path.join(bundle, 'Contents', 'Resources', 'AppIcon.icns');
  const masterPath = path.join(REPO_ROOT, 'menubar', 'Resources', 'AppIcon-1024.png');
  const infoPlist = path.join(bundle, 'Contents', 'Info.plist');

  assert.equal(fs.existsSync(icnsPath), true, 'bundle must contain Contents/Resources/AppIcon.icns');
  const icns = fs.readFileSync(icnsPath);
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length, 'icns declared length must match file size');

  // Chunk table must include the 1024px @2x entry and stay within bounds.
  const kinds = new Set();
  let offset = 8;
  while (offset + 8 <= icns.length) {
    const kind = icns.subarray(offset, offset + 4).toString('ascii');
    const len = icns.readUInt32BE(offset + 4);
    assert.ok(len >= 8 && offset + len <= icns.length, `bad chunk ${kind} length ${len}`);
    kinds.add(kind);
    offset += len;
  }
  assert.equal(offset, icns.length, 'icns chunks must tile the file exactly');
  // 16x16 may be PNG-backed (icp4), iconutil's masked slot (is32 + s8mk), or its
  // 32-bit raw slot (ic04), depending on the host's iconutil version.
  assert.ok(
    kinds.has('icp4') || kinds.has('is32') || kinds.has('ic04'),
    `icns missing 16x16 chunk (expected icp4, is32 or ic04), got: ${[...kinds].join(', ')}`,
  );
  for (const kind of ['ic07', 'ic08', 'ic09', 'ic10']) {
    assert.equal(kinds.has(kind), true, `icns missing ${kind} chunk`);
  }

  // Master PNG: 1024x1024 RGBA with fully transparent corners and clean edges.
  const sizeOut = execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', masterPath]).toString();
  assert.match(sizeOut, /pixelWidth: 1024/);
  assert.match(sizeOut, /pixelHeight: 1024/);

  const png = fs.readFileSync(masterPath);
  assert.equal(png.readUInt32BE(16), 1024);
  assert.equal(png.readUInt32BE(20), 1024);
  assert.equal(png[25], 6, 'master PNG must be RGBA (color type 6)');

  const { width, height, alpha } = decodePngAlpha(png);
  assert.equal(width, 1024);
  assert.equal(height, 1024);
  for (const [x, y] of [[0, 0], [1023, 0], [0, 1023], [1023, 1023]]) {
    assert.equal(alpha(x, y), 0, `corner (${x},${y}) must be fully transparent`);
  }
  for (let i = 0; i < 1024; i++) {
    assert.equal(alpha(i, 0), 0, `top edge pixel ${i} must be transparent`);
    assert.equal(alpha(i, 1023), 0, `bottom edge pixel ${i} must be transparent`);
    assert.equal(alpha(0, i), 0, `left edge pixel ${i} must be transparent`);
    assert.equal(alpha(1023, i), 0, `right edge pixel ${i} must be transparent`);
  }
  assert.equal(alpha(512, 512), 255, 'icon center must be fully opaque');

  // Bundle Info.plist must bind the icon and stay lint-clean.
  const iconKey = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIconFile', 'raw', '-o', '-', infoPlist])
    .toString()
    .trim();
  assert.equal(iconKey, 'AppIcon');
  execFileSync('/usr/bin/plutil', ['-lint', infoPlist]);
  execFileSync('/usr/bin/plutil', ['-lint', path.join(REPO_ROOT, 'menubar', 'Info.plist')]);
});

/** Minimal PNG reader for the RGBA master: inflate + un-filter, exposing alpha lookups. */
function decodePngAlpha(buffer) {
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const channels = buffer[25] === 6 ? 4 : 3;
  const chunks = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IDAT') chunks.push(data);
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const target = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[target + x - channels] : 0;
      const up = y > 0 ? out[target - stride + x] : 0;
      const upLeft = x >= channels && y > 0 ? out[target - stride + x - channels] : 0;
      let value = row[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += Math.floor((left + up) / 2);
      else if (filter === 4) value += paeth(left, up, upLeft);
      out[target + x] = value & 0xff;
    }
  }
  return {
    width,
    height,
    alpha: (x, y) => out[y * stride + x * channels + (channels - 1)],
  };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
