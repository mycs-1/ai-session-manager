import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { IpcRequest, IpcResponse } from '../types.js';

export type IpcRequestHandler = (request: IpcRequest) => Promise<IpcResponse> | IpcResponse;

export interface IpcServerOptions {
  socketPath?: string;
  handler: IpcRequestHandler;
  maxLineBytes?: number;
  clientIdleTimeoutMs?: number;
  onError?: (err: unknown) => void;
}

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_CLIENT_IDLE_TIMEOUT_MS = 10_000;
const STALE_PROBE_TIMEOUT_MS = 300;

export function resolveDefaultSocketPath(override?: string): string {
  if (override && override.trim().length > 0) return override;
  const envPath = process.env.AI_SM_SOCKET;
  if (envPath && envPath.trim().length > 0) return envPath;
  return path.join(os.homedir(), 'Library', 'Application Support', 'ai-session-manager', 'daemon.sock');
}

function isSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(alive);
    };
    const sock = net.createConnection({ path: socketPath });
    sock.setTimeout(STALE_PROBE_TIMEOUT_MS);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function isValidIpcRequest(value: unknown): value is IpcRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).cmd === 'string' &&
    ((value as Record<string, unknown>).cmd as string).length > 0
  );
}

export class IpcServer {
  readonly socketPath: string;
  private readonly handler: IpcRequestHandler;
  private readonly maxLineBytes: number;
  private readonly clientIdleTimeoutMs: number;
  private readonly onError?: (err: unknown) => void;
  private server: net.Server | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private ownedSocket = false;

  constructor(options: IpcServerOptions) {
    this.socketPath = resolveDefaultSocketPath(options.socketPath);
    this.handler = options.handler;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.clientIdleTimeoutMs = options.clientIdleTimeoutMs ?? DEFAULT_CLIENT_IDLE_TIMEOUT_MS;
    this.onError = options.onError;
  }

  async start(): Promise<void> {
    if (this.server) return;

    const dir = path.dirname(this.socketPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    await this.cleanStaleSocket();

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });

    fs.chmodSync(this.socketPath, 0o600);
    this.server = server;
    this.ownedSocket = true;
    server.on('error', (err) => this.onError?.(err));
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;

    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    if (this.ownedSocket) {
      this.ownedSocket = false;
      this.unlinkSocketIfOwned();
    }
  }

  private async cleanStaleSocket(): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.socketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }

    if (!stat.isSocket()) {
      throw new Error(`Refusing to overwrite non-socket file at IPC path: ${this.socketPath}`);
    }

    const alive = await isSocketAlive(this.socketPath);
    if (alive) {
      const err = new Error(`Another ai-session-manager daemon is already listening on ${this.socketPath}`) as NodeJS.ErrnoException;
      err.code = 'EADDRINUSE';
      throw err;
    }

    try {
      fs.unlinkSync(this.socketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private unlinkSocketIfOwned(): void {
    try {
      const stat = fs.lstatSync(this.socketPath);
      if (stat.isSocket()) {
        fs.unlinkSync(this.socketPath);
      }
    } catch {
      // Ignore missing socket on shutdown.
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.activeSockets.add(socket);
    socket.setEncoding('utf8');
    socket.setTimeout(this.clientIdleTimeoutMs);

    let buffer = '';
    let chain = Promise.resolve();
    let aborted = false;
    let inFlight = 0;

    const writeResponse = (res: IpcResponse) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(res)}\n`);
      }
    };

    const enqueueLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;

      chain = chain.then(async () => {
        if (socket.destroyed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeResponse({ ok: false, error: 'Invalid JSON request', code: 'BAD_REQUEST' });
          return;
        }

        if (!isValidIpcRequest(parsed)) {
          writeResponse({ ok: false, error: 'Request must be a JSON object with a non-empty "cmd"', code: 'BAD_REQUEST' });
          return;
        }

        inFlight += 1;
        socket.setTimeout(0);
        try {
          const response = await this.handler(parsed);
          writeResponse(response);
        } catch (err) {
          this.onError?.(err);
          const msg = err instanceof Error ? err.message : String(err);
          writeResponse({ ok: false, error: msg, code: 'INTERNAL_ERROR' });
        } finally {
          inFlight = Math.max(0, inFlight - 1);
          if (inFlight === 0 && !socket.destroyed) {
            socket.setTimeout(this.clientIdleTimeoutMs);
          }
        }
      });
    };

    socket.on('data', (chunk: string) => {
      if (aborted) return;
      buffer += chunk;

      if (Buffer.byteLength(buffer, 'utf8') > this.maxLineBytes && !buffer.includes('\n')) {
        aborted = true;
        writeResponse({ ok: false, error: 'Request exceeds maximum line size', code: 'PAYLOAD_TOO_LARGE' });
        socket.end();
        return;
      }

      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
          writeResponse({ ok: false, error: 'Request exceeds maximum line size', code: 'PAYLOAD_TOO_LARGE' });
        } else {
          enqueueLine(line);
        }
        nl = buffer.indexOf('\n');
      }
    });

    socket.on('end', () => {
      if (!aborted && buffer.trim().length > 0) {
        enqueueLine(buffer);
        buffer = '';
      }
      void chain.finally(() => {
        if (!socket.destroyed) socket.end();
      });
    });

    socket.on('timeout', () => {
      socket.destroy();
    });

    socket.on('error', () => {
      // Client disconnects are routine; avoid propagating socket errors.
    });

    socket.on('close', () => {
      this.activeSockets.delete(socket);
    });
  }
}

export function sendIpcRequest<T = unknown>(
  socketPath: string,
  request: IpcRequest,
  timeoutMs = 2000,
): Promise<IpcResponse<T>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const sock = net.createConnection({ path: socketPath });
    sock.setEncoding('utf8');
    sock.setTimeout(timeoutMs);

    const finish = (err: Error | null, res?: IpcResponse<T>) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(res as IpcResponse<T>);
    };

    const tryParseLine = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        finish(new Error('Empty IPC response from daemon'));
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as IpcResponse<T>;
        finish(null, parsed);
      } catch (err) {
        finish(new Error(`Malformed IPC response: ${err instanceof Error ? err.message : String(err)}`));
      }
    };

    sock.once('connect', () => {
      sock.write(`${JSON.stringify(request)}\n`);
    });

    sock.on('data', (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        tryParseLine(buffer.slice(0, nl));
      }
    });

    sock.once('end', () => {
      if (!settled) {
        tryParseLine(buffer);
      }
    });

    sock.once('timeout', () => {
      const err = new Error(`IPC request timed out after ${timeoutMs}ms (${request.cmd})`) as NodeJS.ErrnoException;
      err.code = 'ETIMEDOUT';
      finish(err);
    });

    sock.once('error', (err) => {
      finish(err);
    });
  });
}
