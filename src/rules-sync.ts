import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolName } from './types.js';

export const MARKER_BEGIN = '<!-- AI-SESSION-MANAGER:BEGIN -->';
export const MARKER_END = '<!-- AI-SESSION-MANAGER:END -->';

export interface RuleTarget {
  tool: ToolName;
  filePath: string;
}

export interface RulesSyncOptions {
  policyPath?: string;
  targets?: RuleTarget[];
  homeDir?: string;
  dryRun?: boolean;
  remove?: boolean;
  now?: () => Date;
}

export type RuleSyncAction =
  | 'created'
  | 'appended'
  | 'updated'
  | 'unchanged'
  | 'removed'
  | 'skipped';

export interface RuleSyncFileResult {
  tool: ToolName;
  filePath: string;
  action: RuleSyncAction;
  backupPath: string | null;
  changed: boolean;
  preview?: string;
}

export interface RulesSyncResult {
  dryRun: boolean;
  remove: boolean;
  policyPath: string;
  results: RuleSyncFileResult[];
}

const DEFAULT_POLICY_FALLBACK = [
  '## AI Session & File Lifecycle Policy / AI 会话文件归属规范',
  '',
  '- Write intermediate, draft, and scratch files into the current session workspace (`<project>/.ai-sessions/active/<tool>/<session-id>/` or `~/AI-Sessions/active/<tool>/<session-id>/`).',
  '- Place formal deliverables and user-requested outputs in standard project directories.',
  '- Never delete protected/shared files (`deliverables/**`, `assets/**`, `public/**`) or files outside the active session workspace.',
  '- Respect cross-session references; promote reusable files to project directories or protect them with `ai-sm protect`.',
].join('\n');

export function resolveDefaultPolicyPath(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '../config/agent-file-policy.md'),
    path.resolve(moduleDir, '../../config/agent-file-policy.md'),
    path.resolve(process.cwd(), 'config/agent-file-policy.md'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

export function getDefaultRuleTargets(homeDir: string = os.homedir()): RuleTarget[] {
  return [
    { tool: 'codex', filePath: path.join(homeDir, '.codex', 'AGENTS.md') },
    { tool: 'antigravity', filePath: path.join(homeDir, '.gemini', 'config', 'GEMINI.md') },
    { tool: 'dsh', filePath: path.join(homeDir, '.dsh', 'AGENTS.md') },
  ];
}

export function loadPolicyTemplate(policyPath?: string): { path: string; content: string } {
  const resolved = policyPath ? path.resolve(policyPath) : resolveDefaultPolicyPath();
  if (fs.existsSync(resolved)) {
    return { path: resolved, content: fs.readFileSync(resolved, 'utf8').trim() };
  }
  if (policyPath) {
    throw new Error(`Policy template not found: ${resolved}`);
  }
  return { path: resolved, content: DEFAULT_POLICY_FALLBACK };
}

export function buildManagedBlock(policyContent: string): string {
  return `${MARKER_BEGIN}\n${policyContent.trim()}\n${MARKER_END}`;
}

export function applyManagedBlock(
  existing: string,
  policyContent: string,
): { content: string; action: 'created' | 'appended' | 'updated' | 'unchanged'; changed: boolean } {
  const block = buildManagedBlock(policyContent);
  const startIdx = existing.indexOf(MARKER_BEGIN);
  if (startIdx !== -1) {
    const endIdx = existing.indexOf(MARKER_END, startIdx + MARKER_BEGIN.length);
    if (endIdx === -1) {
      throw new Error(`Unclosed ${MARKER_BEGIN} marker without matching ${MARKER_END}`);
    }
    const existingBlock = existing.slice(startIdx, endIdx + MARKER_END.length);
    if (existingBlock === block) {
      return { content: existing, action: 'unchanged', changed: false };
    }
    // Preserve every byte before startIdx and after endIdx verbatim.
    const next = existing.slice(0, startIdx) + block + existing.slice(endIdx + MARKER_END.length);
    return { content: next, action: 'updated', changed: true };
  }

  if (existing.length === 0) {
    return { content: `${block}\n`, action: 'created', changed: true };
  }

  const separator = existing.endsWith('\n\n')
    ? ''
    : existing.endsWith('\n')
      ? '\n'
      : '\n\n';
  return { content: `${existing}${separator}${block}\n`, action: 'appended', changed: true };
}

export function removeManagedBlock(existing: string): { content: string; changed: boolean } {
  const startIdx = existing.indexOf(MARKER_BEGIN);
  if (startIdx === -1) {
    return { content: existing, changed: false };
  }
  const endIdx = existing.indexOf(MARKER_END, startIdx + MARKER_BEGIN.length);
  if (endIdx === -1) {
    throw new Error(`Unclosed ${MARKER_BEGIN} marker without matching ${MARKER_END}`);
  }

  const before = existing.slice(0, startIdx);
  let after = existing.slice(endIdx + MARKER_END.length);

  if (after.length === 0 || /^\r?\n$/.test(after)) {
    if (before.length === 0) {
      return { content: '', changed: true };
    }
    // Strip the single blank separator line inserted when appending at EOF.
    const trimmedBefore = before.endsWith('\n\n')
      ? before.slice(0, -1)
      : before.endsWith('\r\n\r\n')
        ? before.slice(0, -2)
        : before;
    return { content: trimmedBefore, changed: true };
  }

  if (after.startsWith('\r\n')) {
    after = after.slice(2);
  } else if (after.startsWith('\n')) {
    after = after.slice(1);
  }
  return { content: `${before}${after}`, changed: true };
}

function formatBackupTimestamp(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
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

function createBackupBeforeFirstEdit(filePath: string, now: () => Date): string | null {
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

export function syncGlobalRules(options: RulesSyncOptions = {}): RulesSyncResult {
  const dryRun = options.dryRun === true;
  const remove = options.remove === true;
  const now = options.now ?? (() => new Date());
  const targets = options.targets ?? getDefaultRuleTargets(options.homeDir);
  const policy = remove
    ? { path: options.policyPath ?? resolveDefaultPolicyPath(), content: '' }
    : loadPolicyTemplate(options.policyPath);

  const results: RuleSyncFileResult[] = [];

  for (const target of targets) {
    const filePath = path.resolve(target.filePath);
    const exists = fs.existsSync(filePath);

    if (remove) {
      if (!exists) {
        results.push({
          tool: target.tool,
          filePath,
          action: 'skipped',
          backupPath: null,
          changed: false,
        });
        continue;
      }

      const existing = fs.readFileSync(filePath, 'utf8');
      const removed = removeManagedBlock(existing);
      if (!removed.changed) {
        results.push({
          tool: target.tool,
          filePath,
          action: 'unchanged',
          backupPath: null,
          changed: false,
        });
        continue;
      }

      let backupPath: string | null = null;
      if (!dryRun) {
        backupPath = createBackupBeforeFirstEdit(filePath, now);
        fs.writeFileSync(filePath, removed.content, 'utf8');
      }
      results.push({
        tool: target.tool,
        filePath,
        action: 'removed',
        backupPath,
        changed: true,
        ...(dryRun ? { preview: removed.content } : {}),
      });
      continue;
    }

    const existing = exists ? fs.readFileSync(filePath, 'utf8') : '';
    const applied = applyManagedBlock(existing, policy.content);
    const action: RuleSyncAction = !exists ? 'created' : applied.action;

    if (!applied.changed) {
      results.push({
        tool: target.tool,
        filePath,
        action: 'unchanged',
        backupPath: null,
        changed: false,
      });
      continue;
    }

    let backupPath: string | null = null;
    if (!dryRun) {
      if (exists) {
        backupPath = createBackupBeforeFirstEdit(filePath, now);
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, applied.content, 'utf8');
    }

    results.push({
      tool: target.tool,
      filePath,
      action,
      backupPath,
      changed: true,
      ...(dryRun ? { preview: applied.content } : {}),
    });
  }

  return {
    dryRun,
    remove,
    policyPath: policy.path,
    results,
  };
}

export function formatRulesSyncReport(result: RulesSyncResult): string {
  const modeLabel = result.remove ? 'remove' : 'sync';
  const prefix = result.dryRun ? `[dry-run ${modeLabel}]` : `[${modeLabel}]`;
  const lines = [`${prefix} policy: ${result.policyPath}`];
  for (const item of result.results) {
    const bak = item.backupPath ? ` (backup: ${item.backupPath})` : '';
    lines.push(`- ${item.tool}: ${item.action} -> ${item.filePath}${bak}`);
  }
  return lines.join('\n');
}
