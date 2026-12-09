import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BridgeEvent } from './types.js';

export const DEFAULT_SOCKET_TIMEOUT_MS = 500;

export function resolveSocketPath(override?: string): string {
  const candidate =
    typeof override === 'string' && override.trim().length > 0
      ? override.trim()
      : process.env.AI_SM_SOCKET?.trim();
  if (candidate) return candidate;
  return path.join(os.homedir(), 'Library', 'Application Support', 'ai-session-manager', 'daemon.sock');
}

export interface SendEventOptions {
  socketPath?: string;
  timeoutMs?: number;
}

/**
 * Fire-and-forget NDJSON event dispatch over the local Unix domain socket.
 * Strict fail-open: never rejects and never stalls DSH past timeoutMs.
 */
export function sendEventToDaemon(event: BridgeEvent, options?: SendEventOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const socketPath = resolveSocketPath(options?.socketPath);
    const timeoutMs =
      typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_SOCKET_TIMEOUT_MS;

    let settled = false;
    let written = false;
    let socket: net.Socket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (socket !== undefined) {
        socket.removeAllListeners();
        try {
          socket.destroy();
        } catch {
          // ignore socket cleanup errors
        }
        socket = undefined;
      }
      resolve(ok);
    };

    try {
      const payload = `${JSON.stringify({ cmd: 'event', event })}\n`;
      timer = setTimeout(() => finish(written), timeoutMs);
      timer.unref?.();

      socket = net.createConnection({ path: socketPath });
      socket.unref?.();
      socket.setTimeout(timeoutMs);

      socket.once('error', () => finish(written));
      socket.once('timeout', () => finish(written));
      socket.once('close', () => finish(written));

      socket.once('connect', () => {
        if (settled || socket === undefined) return;
        try {
          socket.write(payload, 'utf8', (err) => {
            if (err) {
              finish(false);
              return;
            }
            written = true;
            if (settled || socket === undefined) return;
            // Allow daemon to send its 1-line NDJSON ack without RST, bounded by timeoutMs.
            socket.once('data', () => finish(true));
            socket.once('end', () => finish(true));
            try {
              socket.end();
            } catch {
              finish(true);
            }
          });
        } catch {
          finish(false);
        }
      });
    } catch {
      finish(false);
    }
  });
}
