import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDefaultAppDataDir, getDefaultConfig, getDefaultConfigPath, saveGlobalConfig } from './config.js';
import { syncGlobalRules, type RulesSyncResult } from './rules-sync.js';
import type { RunMode } from './types.js';

export const DAEMON_LAUNCHD_LABEL = 'com.aisessionmanager.daemon';
export const MENUBAR_LAUNCHD_LABEL = 'com.aisessionmanager.menubar';
export const DSH_BRIDGE_PACKAGE_NAME = '@ai-session-manager/dsh-bridge';
export const LEGACY_LAUNCHD_LABELS: string[] = [];
export const LEGACY_DSH_BRIDGE_PACKAGE_NAME = '';
export const DSH_BRIDGE_CORDIS_ID = 'ai-session-manager-bridge';
export const ANTIGRAVITY_HOOK_NAME = 'ai-session-manager';

const DSH_PATCH_MARKER_BEGIN = '# ai-session-manager:begin';
const DSH_PATCH_MARKER_END = '# ai-session-manager:end';

export interface LaunchctlRunner {
  load(plistPath: string, label: string): void;
  unload(plistPath: string, label: string): void;
}

export interface DshCliRunner {
  add(profile: string, pluginDir: string): void;
  remove(profile: string, packageName: string): void;
}

export interface InstallerOptions {
  homeDir?: string;
  repoRoot?: string;
  nodePath?: string;
  localBinDir?: string;
  configPath?: string;
  appDataDir?: string;
  codexHooksPath?: string;
  antigravityHooksPath?: string;
  dshProfilesDir?: string;
  dshBridgePluginDir?: string;
  dshBinaryPath?: string | null;
  dshMountStrategy?: 'auto' | 'cli' | 'direct';
  dshCli?: DshCliRunner;
  menubarSourceApp?: string;
  applicationsDir?: string;
  launchAgentsDir?: string;
  launchctl?: LaunchctlRunner;
  dryRun?: boolean;
  mode?: RunMode;
  skipDshPlugin?: boolean;
  skipMenubar?: boolean;
  skipLaunchd?: boolean;
  skipRules?: boolean;
  keepData?: boolean;
  now?: () => Date;
}

export interface InstallStepResult {
  step: string;
  status: 'installed' | 'updated' | 'removed' | 'unchanged' | 'skipped' | 'planned';
  target?: string;
  backupPath?: string | null;
  detail?: string;
}

export interface InstallSummary {
  action: 'install' | 'uninstall';
  dryRun: boolean;
  steps: InstallStepResult[];
  rulesResult?: RulesSyncResult;
}

interface ResolvedInstallPaths {
  homeDir: string;
  repoRoot: string;
  binEntryPath: string;
  nodePath: string;
  localBinDir: string;
  symlinkPath: string;
  configPath: string;
  appDataDir: string;
  codexHooksPath: string;
  antigravityHooksPath: string;
  dshProfilesDir: string;
  dshBridgePluginDir: string;
  menubarSourceApp: string;
  applicationsDir: string;
  menubarDestApp: string;
  launchAgentsDir: string;
  daemonPlistPath: string;
  menubarPlistPath: string;
  isLiveHome: boolean;
}

export function resolveRepoRoot(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '..'),
    path.resolve(moduleDir, '../..'),
    process.cwd(),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return candidates[0]!;
}

export function detectNodeBinary(preferred?: string): string {
  if (preferred && preferred.trim()) return preferred;
  return resolveNodeBinary();
}

export function resolveNodeBinary(): string {
  const executable = (p: string) => {
    try { fs.accessSync(p,fs.constants.X_OK); return path.isAbsolute(p) && fs.statSync(p).isFile(); } catch { return false; }
  };
  if (executable(process.execPath)) return process.execPath;
  let which = '';
  try { which = execFileSync('which',['node'],{encoding:'utf8'}).trim(); } catch {}
  const home = os.homedir();
  const versions = (dir: string, suffix: string) => {
    try { return fs.readdirSync(dir).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true})).map(v=>path.join(dir,v,suffix)); } catch { return []; }
  };
  const result = [which,'/opt/homebrew/bin/node','/usr/local/bin/node',...versions(path.join(home,'.nvm/versions/node'),'bin/node'),
    path.join(home,'.volta/bin/node'),...versions(path.join(home,'.local/share/fnm/node-versions'),'installation/bin/node'),
    ...versions(path.join(home,'Library/Application Support/fnm/node-versions'),'installation/bin/node')].find(executable);
  if (!result) throw Error('No executable Node.js installation found');
  return result;
}

function resolvePaths(options: InstallerOptions): ResolvedInstallPaths {
  const realHome = path.resolve(os.userInfo().homedir);
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const sourceRoot = path.resolve(options.repoRoot ?? resolveRepoRoot());
  const embeddedApp = sourceRoot.endsWith('.app/Contents/Resources/runtime') ? path.resolve(sourceRoot,'../../..') : undefined;
  const localBinDir = path.resolve(options.localBinDir ?? path.join(homeDir, '.local', 'bin'));
  const appDataDir = path.resolve(
    options.appDataDir ??
      (homeDir === realHome
        ? getDefaultAppDataDir(homeDir)
        : path.join(homeDir, 'Library', 'Application Support', 'ai-session-manager')),
  );
  const configPath = path.resolve(
    options.configPath ??
      (homeDir === realHome
        ? getDefaultConfigPath(homeDir)
        : path.join(homeDir, '.config', 'ai-session-manager', 'config.json')),
  );
  const applicationsDir = path.resolve(options.applicationsDir ?? path.join(homeDir, 'Applications'));
  const repoRoot = embeddedApp && !options.skipMenubar
    ? path.join(applicationsDir,'AI Session Manager.app/Contents/Resources/runtime') : sourceRoot;
  const launchAgentsDir = path.resolve(
    options.launchAgentsDir ?? path.join(homeDir, 'Library', 'LaunchAgents'),
  );

  return {
    homeDir,
    repoRoot,
    binEntryPath: path.join(repoRoot, 'bin', 'ai-sm.mjs'),
    nodePath: detectNodeBinary(options.nodePath),
    localBinDir,
    symlinkPath: path.join(localBinDir, 'ai-sm'),
    configPath,
    appDataDir,
    codexHooksPath: path.resolve(
      options.codexHooksPath ?? path.join(homeDir, '.codex', 'hooks.json'),
    ),
    antigravityHooksPath: path.resolve(
      options.antigravityHooksPath ?? path.join(homeDir, '.gemini', 'config', 'hooks.json'),
    ),
    dshProfilesDir: path.resolve(options.dshProfilesDir ?? path.join(homeDir, '.dsh', 'profiles')),
    dshBridgePluginDir: path.resolve(
      options.dshBridgePluginDir ?? path.join(repoRoot, 'packages', 'dsh-bridge-plugin'),
    ),
    menubarSourceApp: path.resolve(
      options.menubarSourceApp ?? embeddedApp ?? path.join(repoRoot, 'menubar', 'build', 'AI Session Manager.app'),
    ),
    applicationsDir,
    menubarDestApp: path.join(applicationsDir, 'AI Session Manager.app'),
    launchAgentsDir,
    daemonPlistPath: path.join(launchAgentsDir, `${DAEMON_LAUNCHD_LABEL}.plist`),
    menubarPlistPath: path.join(launchAgentsDir, `${MENUBAR_LAUNCHD_LABEL}.plist`),
    isLiveHome: homeDir === realHome,
  };
}

function formatBackupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function findExistingBackup(filePath: string): string | null {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.bak.`;
  if (!fs.existsSync(dir)) return null;
  try {
    const match = fs.readdirSync(dir).find((name) => name.startsWith(prefix));
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}

export function createBackupBeforeFirstEdit(filePath: string, now: () => Date): string | null {
  if (!fs.existsSync(filePath)) return null;
  if (findExistingBackup(filePath)) return null;
  const ts = formatBackupTimestamp(now());
  let backupPath = `${filePath}.bak.${ts}`;
  let suffix = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = `${filePath}.bak.${ts}.${suffix}`;
    suffix += 1;
  }
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildDaemonPlist(paths: ResolvedInstallPaths): string {
  const logsDir = path.join(paths.appDataDir, 'logs');
  const outLog = path.join(logsDir, 'launchd-daemon.out.log');
  const errLog = path.join(logsDir, 'launchd-daemon.err.log');
  const pathEnv = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(DAEMON_LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(paths.nodePath)}</string>
    <string>--max-semi-space-size=4</string>
    <string>${xmlEscape(paths.binEntryPath)}</string>
    <string>daemon</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(paths.repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(paths.homeDir)}</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(errLog)}</string>
</dict>
</plist>
`;
}

export function buildMenubarPlist(paths: ResolvedInstallPaths): string {
  const logsDir = path.join(paths.appDataDir, 'logs');
  const outLog = path.join(logsDir, 'launchd-menubar.out.log');
  const errLog = path.join(logsDir, 'launchd-menubar.err.log');
  const binaryPath = path.join(
    paths.menubarDestApp,
    'Contents',
    'MacOS',
    'ai-session-manager-menubar',
  );

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(MENUBAR_LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(binaryPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(paths.homeDir)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(errLog)}</string>
</dict>
</plist>
`;
}

function createSystemLaunchctl(): LaunchctlRunner {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const domain = `gui/${uid}`;

  const tryExec = (args: string[]): boolean => {
    try {
      execFileSync('/bin/launchctl', args, { stdio: 'pipe', timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  };

  return {
    load(plistPath: string, label: string): void {
      tryExec(['bootout', `${domain}/${label}`]);
      tryExec(['bootout', domain, plistPath]);
      if (!tryExec(['bootstrap', domain, plistPath])) {
        tryExec(['load', '-w', plistPath]);
      }
    },
    unload(plistPath: string, label: string): void {
      if (!tryExec(['bootout', `${domain}/${label}`])) {
        if (!tryExec(['bootout', domain, plistPath])) {
          tryExec(['unload', plistPath]);
        }
      }
    },
  };
}

function isOurCodexHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  return (
    (command.includes('ai-sm.mjs') && command.includes('hook codex')) ||
    (command.includes('ai-sm') && command.includes('hook codex')) ||
    (command.includes('hook-runner.js') && command.includes('codex'))
  );
}

function buildHookCommand(nodePath: string, binEntryPath: string, tool: 'codex' | 'antigravity', event: string): string {
  return `"${nodePath}" "${binEntryPath}" hook ${tool} ${event}`;
}

function readJsonObjectStrict(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function stripOurCodexHooksFromEventList(entries: unknown[]): unknown[] {
  const kept: unknown[] = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      kept.push(item);
      continue;
    }
    const group = item as Record<string, unknown>;
    if (Array.isArray(group.hooks)) {
      const remaining = group.hooks.filter((h) => {
        if (!h || typeof h !== 'object' || Array.isArray(h)) return true;
        return !isOurCodexHookCommand((h as Record<string, unknown>).command);
      });
      if (remaining.length > 0) {
        kept.push({ ...group, hooks: remaining });
      }
      continue;
    }
    if (!isOurCodexHookCommand(group.command)) {
      kept.push(item);
    }
  }
  return kept;
}

export function mergeCodexHooks(
  existing: Record<string, unknown>,
  nodePath: string,
  binEntryPath: string,
): Record<string, unknown> {
  const existingHooks =
    existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks)
      ? ({ ...(existing.hooks as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  const eventSpecs: Array<{ event: string; matcher?: string }> = [
    { event: 'SessionStart' },
    { event: 'PostToolUse', matcher: '.*' },
    { event: 'Stop' },
  ];

  for (const spec of eventSpecs) {
    const rawList = Array.isArray(existingHooks[spec.event])
      ? (existingHooks[spec.event] as unknown[])
      : [];
    const cleaned = stripOurCodexHooksFromEventList(rawList);
    const handler = {
      type: 'command',
      command: buildHookCommand(nodePath, binEntryPath, 'codex', spec.event),
      timeout: 5,
    };
    const group = spec.matcher
      ? { matcher: spec.matcher, hooks: [handler] }
      : { hooks: [handler] };
    existingHooks[spec.event] = [...cleaned, group];
  }

  return { ...existing, hooks: existingHooks };
}

export function removeCodexHooks(existing: Record<string, unknown>): {
  next: Record<string, unknown>;
  changed: boolean;
} {
  if (!existing.hooks || typeof existing.hooks !== 'object' || Array.isArray(existing.hooks)) {
    return { next: existing, changed: false };
  }
  const origStr = JSON.stringify(existing);
  const hooksCopy: Record<string, unknown> = { ...(existing.hooks as Record<string, unknown>) };

  for (const eventName of ['SessionStart', 'PostToolUse', 'Stop']) {
    const rawList = hooksCopy[eventName];
    if (!Array.isArray(rawList)) continue;
    const cleaned = stripOurCodexHooksFromEventList(rawList);
    if (cleaned.length > 0) {
      hooksCopy[eventName] = cleaned;
    } else {
      delete hooksCopy[eventName];
    }
  }

  const next = { ...existing, hooks: hooksCopy };
  return { next, changed: JSON.stringify(next) !== origStr };
}

export function mergeAntigravityHooks(
  existing: Record<string, unknown>,
  nodePath: string,
  binEntryPath: string,
): Record<string, unknown> {
  const entry = {
    enabled: true,
    SessionStart: [
      {
        type: 'command',
        command: buildHookCommand(nodePath, binEntryPath, 'antigravity', 'SessionStart'),
        timeout: 5,
      },
    ],
    PreInvocation: [
      {
        type: 'command',
        command: buildHookCommand(nodePath, binEntryPath, 'antigravity', 'PreInvocation'),
        timeout: 5,
      },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: buildHookCommand(nodePath, binEntryPath, 'antigravity', 'PostToolUse'),
            timeout: 5,
          },
        ],
      },
    ],
    Stop: [
      {
        type: 'command',
        command: buildHookCommand(nodePath, binEntryPath, 'antigravity', 'Stop'),
        timeout: 5,
      },
    ],
  };

  return {
    ...existing,
    [ANTIGRAVITY_HOOK_NAME]: entry,
  };
}

export function removeAntigravityHooks(existing: Record<string, unknown>): {
  next: Record<string, unknown>;
  changed: boolean;
} {
  if (!(ANTIGRAVITY_HOOK_NAME in existing)) {
    return { next: existing, changed: false };
  }
  const next = { ...existing };
  delete next[ANTIGRAVITY_HOOK_NAME];
  return { next, changed: true };
}

function writeJsonWithBackup(
  filePath: string,
  data: Record<string, unknown>,
  dryRun: boolean,
  now: () => Date,
): { changed: boolean; backupPath: string | null } {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  if (fs.existsSync(filePath)) {
    const prev = fs.readFileSync(filePath, 'utf8');
    if (prev === serialized) {
      return { changed: false, backupPath: null };
    }
  }
  if (dryRun) {
    return { changed: true, backupPath: null };
  }
  const backupPath = createBackupBeforeFirstEdit(filePath, now);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, serialized, 'utf8');
  return { changed: true, backupPath };
}

function writeTextWithBackup(
  filePath: string,
  content: string,
  dryRun: boolean,
  now: () => Date,
): { changed: boolean; backupPath: string | null } {
  if (fs.existsSync(filePath)) {
    const prev = fs.readFileSync(filePath, 'utf8');
    if (prev === content) {
      return { changed: false, backupPath: null };
    }
  }
  if (dryRun) {
    return { changed: true, backupPath: null };
  }
  const backupPath = createBackupBeforeFirstEdit(filePath, now);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return { changed: true, backupPath };
}

function removeLegacyBridge(profileDir: string, dryRun: boolean, now: () => Date): void {
  const name = LEGACY_DSH_BRIDGE_PACKAGE_NAME;
  if (!name) return;
  const pkgPath = path.join(profileDir,'package.json');
  const pkg = readJsonObjectStrict(pkgPath);
  const deps = pkg.dependencies as Record<string,unknown> | undefined;
  const profile = (pkg.dsh as {profile?: {bundles?: unknown[]}} | undefined)?.profile;
  if (deps && typeof deps === 'object' && Object.hasOwn(deps,name) || Array.isArray(profile?.bundles) && profile.bundles.includes(name)) {
    if (deps && typeof deps === 'object') delete deps[name];
    if (Array.isArray(profile?.bundles)) profile.bundles = profile.bundles.filter(b => b !== name);
    writeJsonWithBackup(pkgPath,pkg,dryRun,now);
  }
  const link = path.join(profileDir,'node_modules',name);
  if (!dryRun && fs.lstatSync(link,{throwIfNoEntry:false})?.isSymbolicLink() &&
      fs.realpathSync.native(path.dirname(link)) === path.join(fs.realpathSync.native(profileDir),'node_modules',path.dirname(name))) fs.unlinkSync(link);
}

function mountDshProfileDirect(
  profileDir: string,
  pluginDir: string,
  dryRun: boolean,
  now: () => Date,
): InstallStepResult {
  const pkgPath = path.join(profileDir, 'package.json');
  const pkg = readJsonObjectStrict(pkgPath);

  const deps =
    pkg.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
      ? ({ ...(pkg.dependencies as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  deps[DSH_BRIDGE_PACKAGE_NAME] = `file:${pluginDir}`;

  const dshObj =
    pkg.dsh && typeof pkg.dsh === 'object' && !Array.isArray(pkg.dsh)
      ? ({ ...(pkg.dsh as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const profileObj =
    dshObj.profile && typeof dshObj.profile === 'object' && !Array.isArray(dshObj.profile)
      ? ({ ...(dshObj.profile as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const rawBundles = Array.isArray(profileObj.bundles)
    ? (profileObj.bundles as unknown[]).filter((b): b is string => typeof b === 'string')
    : [];
  const bundles = rawBundles.includes(DSH_BRIDGE_PACKAGE_NAME)
    ? rawBundles
    : [...rawBundles, DSH_BRIDGE_PACKAGE_NAME];

  const updatedPkg: Record<string, unknown> = {
    ...pkg,
    dsh: {
      ...dshObj,
      profile: {
        ...profileObj,
        bundles,
      },
    },
    dependencies: deps,
  };

  const symlinkPath = path.join(profileDir, 'node_modules', DSH_BRIDGE_PACKAGE_NAME);
  const symlinkDir = path.dirname(symlinkPath);

  const link = fs.lstatSync(symlinkPath, {throwIfNoEntry:false});
  if (link && !link.isSymbolicLink()) throw new Error('DSH bridge destination already exists: ' + symlinkPath);
  const linkNeedsUpdate = !link || path.resolve(symlinkDir,fs.readlinkSync(symlinkPath)) !== pluginDir;

  const pkgWrite = writeJsonWithBackup(pkgPath, updatedPkg, dryRun, now);

  if (!dryRun && linkNeedsUpdate) {
    fs.mkdirSync(symlinkDir, { recursive: true });
    if (link) fs.unlinkSync(symlinkPath);
    fs.symlinkSync(pluginDir, symlinkPath);
  }

  const changed = pkgWrite.changed || linkNeedsUpdate;
  return {
    step: `dsh-plugin:${path.basename(profileDir)}`,
    status: dryRun ? (changed ? 'planned' : 'unchanged') : changed ? 'installed' : 'unchanged',
    target: pkgPath,
    backupPath: pkgWrite.backupPath,
    detail: 'direct bundle mount',
  };
}

function unmountDshProfileDirect(
  profileDir: string,
  dryRun: boolean,
  now: () => Date,
): InstallStepResult {
  const pkgPath = path.join(profileDir, 'package.json');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const symlinkPath = path.join(profileDir, 'node_modules', DSH_BRIDGE_PACKAGE_NAME);
  const symlinkDir = path.dirname(symlinkPath);

  let changed = false;
  let backupPath: string | null = null;

  if (fs.existsSync(pkgPath)) {
    const pkg = readJsonObjectStrict(pkgPath);
    const origStr = JSON.stringify(pkg);
    const nextPkg: Record<string, unknown> = { ...pkg };

    if (nextPkg.dependencies && typeof nextPkg.dependencies === 'object' && !Array.isArray(nextPkg.dependencies)) {
      const deps = { ...(nextPkg.dependencies as Record<string, unknown>) };
      if (DSH_BRIDGE_PACKAGE_NAME in deps) {
        delete deps[DSH_BRIDGE_PACKAGE_NAME];
        nextPkg.dependencies = deps;
      }
    }

    if (nextPkg.dsh && typeof nextPkg.dsh === 'object' && !Array.isArray(nextPkg.dsh)) {
      const dshObj = { ...(nextPkg.dsh as Record<string, unknown>) };
      if (dshObj.profile && typeof dshObj.profile === 'object' && !Array.isArray(dshObj.profile)) {
        const profileObj = { ...(dshObj.profile as Record<string, unknown>) };
        if (Array.isArray(profileObj.bundles)) {
          profileObj.bundles = (profileObj.bundles as unknown[]).filter(
            (b) => b !== DSH_BRIDGE_PACKAGE_NAME,
          );
          dshObj.profile = profileObj;
          nextPkg.dsh = dshObj;
        }
      }
    }

    if (JSON.stringify(nextPkg) !== origStr) {
      const res = writeJsonWithBackup(pkgPath, nextPkg, dryRun, now);
      changed = changed || res.changed;
      backupPath = res.backupPath;
    }
  }

  // Also strip marker block from cordis.patch.yml if it was ever mounted there.
  if (fs.existsSync(patchPath)) {
    const raw = fs.readFileSync(patchPath, 'utf8');
    const startIdx = raw.indexOf(DSH_PATCH_MARKER_BEGIN);
    if (startIdx !== -1) {
      const endIdx = raw.indexOf(DSH_PATCH_MARKER_END, startIdx);
      if (endIdx !== -1) {
        const before = raw.slice(0, startIdx).trimEnd();
        const after = raw.slice(endIdx + DSH_PATCH_MARKER_END.length).trimStart();
        const remaining = [before, after].filter(Boolean).join('\n');
        const nextYaml = remaining.length > 0 ? `${remaining}\n` : '[]\n';
        writeTextWithBackup(patchPath, nextYaml, dryRun, now);
        changed = true;
      }
    }
  }

  let hasLink = false;
  try {
    hasLink = fs.lstatSync(symlinkPath).isSymbolicLink();
  } catch {
    hasLink = false;
  }
  if (hasLink) {
    changed = true;
    if (!dryRun) {
      fs.unlinkSync(symlinkPath);
      try {
        if (fs.readdirSync(symlinkDir).length === 0) {
          fs.rmdirSync(symlinkDir);
        }
      } catch {
        // Ignore non-empty scope dir.
      }
    }
  }

  return {
    step: `dsh-plugin:${path.basename(profileDir)}`,
    status: dryRun ? (changed ? 'planned' : 'unchanged') : changed ? 'removed' : 'unchanged',
    target: pkgPath,
    backupPath,
  };
}

function createDefaultDshCli(binaryPath: string): DshCliRunner {
  return {
    add(profile: string, pluginDir: string): void {
      execFileSync(binaryPath, ['plugin', '--profile', profile, 'add', `file:${pluginDir}`], {
        stdio: 'pipe',
        timeout: 30_000,
      });
    },
    remove(profile: string, packageName: string): void {
      execFileSync(binaryPath, ['plugin', '--profile', profile, 'remove', packageName], {
        stdio: 'pipe',
        timeout: 30_000,
      });
    },
  };
}

function findDshBinary(explicit?: string | null): string | null {
  if (explicit === null) return null;
  if (explicit && fs.existsSync(explicit)) return explicit;
  for (const candidate of ['/usr/local/bin/dsh', '/opt/homebrew/bin/dsh']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function listEligibleDshProfiles(dshProfilesDir: string): string[] {
  const candidates = ['desktop', 'web'];
  const found: string[] = [];
  for (const name of candidates) {
    const pkgPath = path.join(dshProfilesDir, name, 'package.json');
    if (fs.existsSync(pkgPath)) {
      found.push(name);
    }
  }
  return found;
}

export function installAll(options: InstallerOptions = {}): InstallSummary {
  const dryRun = options.dryRun === true;
  const now = options.now ?? (() => new Date());
  const paths = resolvePaths(options);
  const steps: InstallStepResult[] = [];

  // 7. Copy built AI Session Manager.app to ~/Applications/
  let menubarInstalled = false;
  if (options.skipMenubar) {
    steps.push({ step: 'menubar-app', status: 'skipped', detail: '--skip-menubar' });
  } else if (!fs.existsSync(paths.menubarSourceApp)) {
    steps.push({
      step: 'menubar-app',
      status: 'skipped',
      target: paths.menubarSourceApp,
      detail: 'Built menubar app bundle not found',
    });
  } else {
    menubarInstalled = true;
    if (!dryRun && fs.realpathSync(paths.menubarSourceApp) !== (fs.existsSync(paths.menubarDestApp) ? fs.realpathSync(paths.menubarDestApp) : paths.menubarDestApp)) {
      fs.mkdirSync(paths.applicationsDir, { recursive: true });
      fs.rmSync(paths.menubarDestApp, { recursive: true, force: true });
      fs.cpSync(paths.menubarSourceApp, paths.menubarDestApp, {
        recursive: true,
        preserveTimestamps: true,
      });
    }
    steps.push({
      step: 'menubar-app',
      status: dryRun ? 'planned' : 'installed',
      target: paths.menubarDestApp,
    });
  }

  // 1. CLI symlink ~/.local/bin/ai-sm -> bin/ai-sm.mjs
  if (fs.existsSync(paths.binEntryPath)) {
    let linkChanged = true;
    let backupPath: string | null = null;
    try {
      const stat = fs.lstatSync(paths.symlinkPath);
      if (
        stat.isSymbolicLink() &&
        path.resolve(path.dirname(paths.symlinkPath), fs.readlinkSync(paths.symlinkPath)) ===
          paths.binEntryPath
      ) {
        linkChanged = false;
      } else if (!stat.isSymbolicLink() && !dryRun) {
        backupPath = createBackupBeforeFirstEdit(paths.symlinkPath, now);
      }
    } catch {
      linkChanged = true;
    }

    if (!dryRun) {
      fs.chmodSync(paths.binEntryPath, 0o755);
      if (linkChanged) {
        fs.mkdirSync(paths.localBinDir, { recursive: true });
        try {
          fs.unlinkSync(paths.symlinkPath);
        } catch {
          // Ignore missing link.
        }
        fs.symlinkSync(paths.binEntryPath, paths.symlinkPath);
      }
    }

    steps.push({
      step: 'cli-symlink',
      status: dryRun
        ? linkChanged
          ? 'planned'
          : 'unchanged'
        : linkChanged
          ? 'installed'
          : 'unchanged',
      target: paths.symlinkPath,
      backupPath,
      detail: `-> ${paths.binEntryPath}`,
    });
  } else {
    steps.push({
      step: 'cli-symlink',
      status: 'skipped',
      target: paths.symlinkPath,
      detail: `Missing entrypoint: ${paths.binEntryPath}`,
    });
  }

  // 2. Global config ~/.config/ai-session-manager/config.json
  const configExists = fs.existsSync(paths.configPath);
  if (!configExists) {
    if (!dryRun) {
      const cfg = getDefaultConfig({ homeDir: paths.homeDir, appDataDir: paths.appDataDir });
      if (options.mode) cfg.mode = options.mode;
      saveGlobalConfig(cfg, paths.configPath);
    }
    steps.push({
      step: 'global-config',
      status: dryRun ? 'planned' : 'installed',
      target: paths.configPath,
      detail: `mode=${options.mode ?? 'dry_run'}`,
    });
  } else if (options.mode) {
    const existing = readJsonObjectStrict(paths.configPath);
    if (existing.mode !== options.mode) {
      const res = writeJsonWithBackup(
        paths.configPath,
        { ...existing, mode: options.mode },
        dryRun,
        now,
      );
      steps.push({
        step: 'global-config',
        status: dryRun ? 'planned' : 'updated',
        target: paths.configPath,
        backupPath: res.backupPath,
        detail: `mode=${options.mode}`,
      });
    } else {
      steps.push({
        step: 'global-config',
        status: 'unchanged',
        target: paths.configPath,
      });
    }
  } else {
    steps.push({
      step: 'global-config',
      status: 'unchanged',
      target: paths.configPath,
    });
  }

  // 3. Codex hooks (~/.codex/hooks.json) — preserve all existing Hindsight/Impeccable hooks!
  {
    const existing = readJsonObjectStrict(paths.codexHooksPath);
    const merged = mergeCodexHooks(existing, paths.nodePath, paths.binEntryPath);
    const res = writeJsonWithBackup(paths.codexHooksPath, merged, dryRun, now);
    steps.push({
      step: 'codex-hooks',
      status: dryRun
        ? res.changed
          ? 'planned'
          : 'unchanged'
        : res.changed
          ? 'installed'
          : 'unchanged',
      target: paths.codexHooksPath,
      backupPath: res.backupPath,
    });
  }

  // 4. Antigravity hooks (~/.gemini/config/hooks.json)
  {
    const existing = readJsonObjectStrict(paths.antigravityHooksPath);
    const merged = mergeAntigravityHooks(existing, paths.nodePath, paths.binEntryPath);
    const res = writeJsonWithBackup(paths.antigravityHooksPath, merged, dryRun, now);
    steps.push({
      step: 'antigravity-hooks',
      status: dryRun
        ? res.changed
          ? 'planned'
          : 'unchanged'
        : res.changed
          ? 'installed'
          : 'unchanged',
      target: paths.antigravityHooksPath,
      backupPath: res.backupPath,
    });
  }

  // 5. DSH Cordis bridge plugin mount (desktop, and web if present)
  if (options.skipDshPlugin) {
    steps.push({ step: 'dsh-plugin', status: 'skipped', detail: '--skip-dsh-plugin' });
  } else if (!fs.existsSync(path.join(paths.dshBridgePluginDir, 'package.json'))) {
    steps.push({
      step: 'dsh-plugin',
      status: 'skipped',
      target: paths.dshBridgePluginDir,
      detail: 'DSH bridge plugin package not found',
    });
  } else {
    const profiles = listEligibleDshProfiles(paths.dshProfilesDir);
    if (profiles.length === 0) {
      steps.push({
        step: 'dsh-plugin',
        status: 'skipped',
        target: paths.dshProfilesDir,
        detail: 'No DSH desktop/web profiles detected',
      });
    } else {
      const strategy = options.dshMountStrategy ?? 'auto';
      const dshBin = findDshBinary(options.dshBinaryPath);
      const cliRunner =
        options.dshCli ??
        (strategy === 'cli' || (strategy === 'auto' && paths.isLiveHome && dshBin)
          ? dshBin
            ? createDefaultDshCli(dshBin)
            : null
          : null);

      for (const profile of profiles) {
        const profileDir = path.join(paths.dshProfilesDir, profile);
      removeLegacyBridge(profileDir,dryRun,now);
        const pkgPath = path.join(profileDir, 'package.json');
        if (cliRunner && strategy !== 'direct') {
          if (dryRun) {
            steps.push({
              step: `dsh-plugin:${profile}`,
              status: 'planned',
              target: pkgPath,
              detail: `dsh plugin --profile ${profile} add file:${paths.dshBridgePluginDir}`,
            });
            continue;
          }
          const backupPath = createBackupBeforeFirstEdit(pkgPath, now);
          try {
            cliRunner.add(profile, paths.dshBridgePluginDir);
            steps.push({
              step: `dsh-plugin:${profile}`,
              status: 'installed',
              target: pkgPath,
              backupPath,
              detail: 'dsh plugin CLI mount',
            });
            continue;
          } catch {
            // Fall back to direct bundle mount so offline/non-CLI environments still succeed cleanly.
          }
        }
        steps.push(mountDshProfileDirect(profileDir, paths.dshBridgePluginDir, dryRun, now));
      }
    }
  }

  // 6. Sync global agent rules (AGENTS.md / GEMINI.md)
  let rulesResult: RulesSyncResult | undefined;
  if (options.skipRules) {
    steps.push({ step: 'rules-sync', status: 'skipped', detail: '--skip-rules' });
  } else {
    rulesResult = syncGlobalRules({
      homeDir: paths.homeDir,
      dryRun,
      remove: false,
      now,
    });
    const changedAny = rulesResult.results.some((r) => r.changed);
    steps.push({
      step: 'rules-sync',
      status: dryRun ? (changedAny ? 'planned' : 'unchanged') : changedAny ? 'updated' : 'unchanged',
      detail: rulesResult.results.map((r) => `${r.tool}:${r.action}`).join(', '),
    });
  }



  // 8. Generate & load macOS LaunchAgents
  if (options.skipLaunchd) {
    steps.push({ step: 'launchd', status: 'skipped', detail: '--skip-launchd' });
  } else {
    const launchctl =
      options.launchctl ??
      (process.platform === 'darwin' && paths.isLiveHome ? createSystemLaunchctl() : null);
    for (const label of LEGACY_LAUNCHD_LABELS) {
      const file = path.join(paths.launchAgentsDir,label+'.plist');
      if (!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()) continue;
      if (!dryRun) { launchctl?.unload(file,label); fs.unlinkSync(file); }
      steps.push({step:'legacy-launchd',target:file,status:dryRun?'planned':'removed'});
    }

    if (!dryRun) {
      fs.mkdirSync(path.join(paths.appDataDir, 'logs'), { recursive: true });
    }

    const daemonPlist = buildDaemonPlist(paths);
    const daemonWrite = writeTextWithBackup(paths.daemonPlistPath, daemonPlist, dryRun, now);
    if (!dryRun && launchctl) {
      launchctl.load(paths.daemonPlistPath, DAEMON_LAUNCHD_LABEL);
    }
    steps.push({
      step: 'launchd-daemon',
      status: dryRun
        ? daemonWrite.changed
          ? 'planned'
          : 'unchanged'
        : daemonWrite.changed
          ? 'installed'
          : 'unchanged',
      target: paths.daemonPlistPath,
      backupPath: daemonWrite.backupPath,
      detail: launchctl ? 'loaded via launchctl' : 'plist written (sandbox/non-live)',
    });

    if (!options.skipMenubar && (menubarInstalled || fs.existsSync(paths.menubarDestApp))) {
      const menubarPlist = buildMenubarPlist(paths);
      const menubarWrite = writeTextWithBackup(paths.menubarPlistPath, menubarPlist, dryRun, now);
      if (!dryRun && launchctl) {
        launchctl.load(paths.menubarPlistPath, MENUBAR_LAUNCHD_LABEL);
      }
      steps.push({
        step: 'launchd-menubar',
        status: dryRun
          ? menubarWrite.changed
            ? 'planned'
            : 'unchanged'
          : menubarWrite.changed
            ? 'installed'
            : 'unchanged',
        target: paths.menubarPlistPath,
        backupPath: menubarWrite.backupPath,
        detail: launchctl ? 'loaded via launchctl' : 'plist written (sandbox/non-live)',
      });
    } else {
      steps.push({
        step: 'launchd-menubar',
        status: 'skipped',
        target: paths.menubarPlistPath,
        detail: 'menubar app skipped or unavailable',
      });
    }
  }

  return {
    action: 'install',
    dryRun,
    steps,
    rulesResult,
  };
}

export function uninstallAll(options: InstallerOptions = {}): InstallSummary {
  const dryRun = options.dryRun === true;
  const now = options.now ?? (() => new Date());
  const paths = resolvePaths(options);
  const steps: InstallStepResult[] = [];

  // 1. Unload & remove LaunchAgents
  if (!options.skipLaunchd) {
    const launchctl =
      options.launchctl ??
      (process.platform === 'darwin' && paths.isLiveHome ? createSystemLaunchctl() : null);
    for (const label of LEGACY_LAUNCHD_LABELS) {
      const file = path.join(paths.launchAgentsDir,label+'.plist');
      if (!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()) continue;
      if (!dryRun) { launchctl?.unload(file,label); fs.unlinkSync(file); }
      steps.push({step:'legacy-launchd',target:file,status:dryRun?'planned':'removed'});
    }

    for (const item of [
      { step: 'launchd-menubar', label: MENUBAR_LAUNCHD_LABEL, plistPath: paths.menubarPlistPath },
      { step: 'launchd-daemon', label: DAEMON_LAUNCHD_LABEL, plistPath: paths.daemonPlistPath },
    ]) {
      const exists = fs.existsSync(item.plistPath);
      if (!dryRun && launchctl) {
        launchctl.unload(item.plistPath, item.label);
      }
      if (exists && !dryRun) {
        fs.unlinkSync(item.plistPath);
      }
      steps.push({
        step: item.step,
        status: exists ? (dryRun ? 'planned' : 'removed') : 'unchanged',
        target: item.plistPath,
      });
    }
  }

  // 2. Remove Codex hooks (preserving Hindsight/Impeccable and all other hooks!)
  if (fs.existsSync(paths.codexHooksPath)) {
    const existing = readJsonObjectStrict(paths.codexHooksPath);
    const { next, changed } = removeCodexHooks(existing);
    if (changed) {
      const res = writeJsonWithBackup(paths.codexHooksPath, next, dryRun, now);
      steps.push({
        step: 'codex-hooks',
        status: dryRun ? 'planned' : 'removed',
        target: paths.codexHooksPath,
        backupPath: res.backupPath,
      });
    } else {
      steps.push({ step: 'codex-hooks', status: 'unchanged', target: paths.codexHooksPath });
    }
  } else {
    steps.push({ step: 'codex-hooks', status: 'unchanged', target: paths.codexHooksPath });
  }

  // 3. Remove Antigravity hooks (preserving any other named hooks!)
  if (fs.existsSync(paths.antigravityHooksPath)) {
    const existing = readJsonObjectStrict(paths.antigravityHooksPath);
    const { next, changed } = removeAntigravityHooks(existing);
    if (changed) {
      const res = writeJsonWithBackup(paths.antigravityHooksPath, next, dryRun, now);
      steps.push({
        step: 'antigravity-hooks',
        status: dryRun ? 'planned' : 'removed',
        target: paths.antigravityHooksPath,
        backupPath: res.backupPath,
      });
    } else {
      steps.push({
        step: 'antigravity-hooks',
        status: 'unchanged',
        target: paths.antigravityHooksPath,
      });
    }
  } else {
    steps.push({
      step: 'antigravity-hooks',
      status: 'unchanged',
      target: paths.antigravityHooksPath,
    });
  }

  // 4. Unmount DSH Cordis bridge plugin from desktop/web profiles
  if (!options.skipDshPlugin) {
    const profiles = listEligibleDshProfiles(paths.dshProfilesDir);
    const strategy = options.dshMountStrategy ?? 'auto';
    const dshBin = findDshBinary(options.dshBinaryPath);
    const cliRunner =
      options.dshCli ??
      (strategy === 'cli' || (strategy === 'auto' && paths.isLiveHome && dshBin)
        ? dshBin
          ? createDefaultDshCli(dshBin)
          : null
        : null);

    for (const profile of profiles) {
      const profileDir = path.join(paths.dshProfilesDir, profile);
      removeLegacyBridge(profileDir,dryRun,now);
      let cliRemoved = false;
      if (cliRunner && strategy !== 'direct' && !dryRun) {
        try {
          cliRunner.remove(profile, DSH_BRIDGE_PACKAGE_NAME);
          cliRemoved = true;
        } catch {
          // Proceed with direct cleanup check below.
        }
      }
      const res = unmountDshProfileDirect(profileDir, dryRun, now);
      if (cliRemoved && res.status === 'unchanged') {
        res.status = 'removed';
        res.detail = 'dsh plugin CLI unmount';
      }
      steps.push(res);
    }
  }

  // 5. Remove managed rule blocks from AGENTS.md / GEMINI.md
  let rulesResult: RulesSyncResult | undefined;
  if (!options.skipRules) {
    rulesResult = syncGlobalRules({
      homeDir: paths.homeDir,
      dryRun,
      remove: true,
      now,
    });
    const changedAny = rulesResult.results.some((r) => r.changed);
    steps.push({
      step: 'rules-sync',
      status: dryRun ? (changedAny ? 'planned' : 'unchanged') : changedAny ? 'removed' : 'unchanged',
      detail: rulesResult.results.map((r) => `${r.tool}:${r.action}`).join(', '),
    });
  }

  // 6. Remove installed Menubar .app bundle
  if (fs.existsSync(paths.menubarDestApp)) {
    if (!dryRun) {
      fs.rmSync(paths.menubarDestApp, { recursive: true, force: true });
    }
    steps.push({
      step: 'menubar-app',
      status: dryRun ? 'planned' : 'removed',
      target: paths.menubarDestApp,
    });
  } else {
    steps.push({
      step: 'menubar-app',
      status: 'unchanged',
      target: paths.menubarDestApp,
    });
  }

  // 7. Remove CLI symlink (only if symlink points to our CLI)
  let removedLink = false;
  try {
    const stat = fs.lstatSync(paths.symlinkPath);
    if (stat.isSymbolicLink()) {
      const target = path.resolve(path.dirname(paths.symlinkPath), fs.readlinkSync(paths.symlinkPath));
      if (target === paths.binEntryPath || target.startsWith(`${paths.repoRoot}${path.sep}`)) {
        removedLink = true;
        if (!dryRun) fs.unlinkSync(paths.symlinkPath);
      }
    }
  } catch {
    removedLink = false;
  }
  steps.push({
    step: 'cli-symlink',
    status: removedLink ? (dryRun ? 'planned' : 'removed') : 'unchanged',
    target: paths.symlinkPath,
  });

  // 8. Optionally clean runtime state/config (NEVER touches user ~/AI-Sessions or project .ai-sessions!)
  if (options.keepData) {
    steps.push({
      step: 'runtime-data',
      status: 'skipped',
      target: paths.appDataDir,
      detail: '--keep-data enabled',
    });
  } else {
    for (const [step, target] of [
      ['runtime-data', paths.appDataDir],
      ['global-config', paths.configPath],
    ] as const) {
      if (fs.existsSync(target)) {
        if (!dryRun) {
          fs.rmSync(target, { recursive: true, force: true });
        }
        steps.push({ step, status: dryRun ? 'planned' : 'removed', target });
      } else {
        steps.push({ step, status: 'unchanged', target });
      }
    }
  }

  return {
    action: 'uninstall',
    dryRun,
    steps,
    rulesResult,
  };
}

export function formatInstallSummary(summary: InstallSummary): string {
  const prefix = summary.dryRun ? `[dry-run ${summary.action}]` : `[${summary.action}]`;
  const lines = [prefix];
  for (const step of summary.steps) {
    const target = step.target ? ` -> ${step.target}` : '';
    const bak = step.backupPath ? ` (backup: ${step.backupPath})` : '';
    const detail = step.detail ? ` [${step.detail}]` : '';
    lines.push(`- ${step.step}: ${step.status}${target}${bak}${detail}`);
  }
  return lines.join('\n');
}
