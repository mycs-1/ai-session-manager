import { execFile } from 'node:child_process';
import type { ToolName } from '../types.js';

export type NotifyKind = 'circuit_tripped' | 'critical_error';

export interface NotificationPayload {
  tool: ToolName | 'daemon';
  kind: NotifyKind;
  title: string;
  subtitle: string;
  message: string;
}

export type NotificationSender = (payload: NotificationPayload) => Promise<void> | void;

export interface NotifierOptions {
  cooldownMs?: number;
  sender?: NotificationSender;
  now?: () => number;
  onError?: (err: unknown) => void;
}

const TOOL_LABELS: Record<ToolName | 'daemon', string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DSH',
  daemon: '守护进程',
};

const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_MESSAGE_LEN = 200;

function sanitizeText(input: string, maxLen = MAX_MESSAGE_LEN): string {
  const cleaned = input.replace(/[\r\n\t\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function sendViaOsascript(payload: NotificationPayload): Promise<void> {
  if (process.platform !== 'darwin' || process.env.AI_SM_DISABLE_NOTIFICATIONS === '1') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    execFile(
      'osascript',
      [
        '-e',
        'on run argv',
        '-e',
        'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
        '-e',
        'end run',
        '--',
        payload.message,
        payload.title,
        payload.subtitle,
      ],
      { timeout: 3000 },
      (err) => {
        if (err) reject(err);
        else resolve();
      },
    );
  });
}

export class MacNotifier {
  private readonly cooldownMs: number;
  private readonly sender: NotificationSender;
  private readonly now: () => number;
  private readonly onError?: (err: unknown) => void;
  private readonly lastSent = new Map<string, number>();

  constructor(options: NotifierOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.sender = options.sender ?? sendViaOsascript;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
  }

  async notifyCircuitTripped(tool: ToolName, reason: string): Promise<boolean> {
    const label = TOOL_LABELS[tool];
    return this.send({
      tool,
      kind: 'circuit_tripped',
      title: 'AI Session Manager',
      subtitle: `${label} 结构变更已熔断`,
      message: sanitizeText(reason || `${label} 数据结构校验失败，已暂停自动清理。`),
    });
  }

  async notifyCriticalError(tool: ToolName | 'daemon', message: string): Promise<boolean> {
    const label = TOOL_LABELS[tool];
    return this.send({
      tool,
      kind: 'critical_error',
      title: 'AI Session Manager',
      subtitle: `${label} 清理异常`,
      message: sanitizeText(message || '执行清理操作时发生严重错误，请查看日志。'),
    });
  }

  resetRateLimit(tool?: ToolName | 'daemon'): void {
    if (!tool) {
      this.lastSent.clear();
      return;
    }
    const prefix = `${tool}:`;
    for (const key of this.lastSent.keys()) {
      if (key.startsWith(prefix)) {
        this.lastSent.delete(key);
      }
    }
  }

  private async send(payload: NotificationPayload): Promise<boolean> {
    const key = `${payload.tool}:${payload.kind}`;
    const now = this.now();
    const prev = this.lastSent.get(key);
    if (prev !== undefined && now - prev < this.cooldownMs) {
      return false;
    }
    this.lastSent.set(key, now);
    try {
      await this.sender(payload);
      return true;
    } catch (err) {
      this.onError?.(err);
      return false;
    }
  }
}
