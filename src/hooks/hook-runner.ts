import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AdapterEvent,
  EventHandleResult,
  IpcRequest,
  IpcResponse,
  ToolName,
} from '../types.js';

export type HookTool = Extract<ToolName, 'codex' | 'antigravity'>;
export type HookEventName = 'SessionStart' | 'PreInvocation' | 'PostToolUse' | 'Stop' | string;

export interface HookRunnerOptions {
  socketPath?: string;
  timeoutMs?: number;
  sendIpc?: (req: IpcRequest, socketPath: string, timeoutMs: number) => Promise<IpcResponse | null>;
}

const DEFAULT_SOCKET_TIMEOUT_MS = 1200;
const MAX_SOCKET_TIMEOUT_MS = 1500;

const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'write_to_file',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'create_file',
  'notebook_edit',
  'notebookedit',
  'patch_file',
]);

const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'open_file',
  'cat',
]);

const FILE_PATH_KEYS = [
  'Path',
  'path',
  'TargetFile',
  'target_file',
  'file_path',
  'filePath',
  'AbsolutePath',
  'absolute_path',
  'DestinationPath',
  'destination_path',
  'filename',
  'file',
] as const;

export function getDefaultSocketPath(): string {
  return (
    process.env.AI_SM_SOCKET ||
    path.join(os.homedir(), 'Library', 'Application Support', 'ai-session-manager', 'daemon.sock')
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractSessionId(payload: Record<string, unknown>): string | undefined {
  return firstString(
    payload.conversationId,
    payload.session_id,
    payload.sessionId,
    payload.thread_id,
    payload.threadId,
  );
}

function extractCwd(payload: Record<string, unknown>): string | undefined {
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  return firstString(
    payload.cwd,
    workspacePaths[0],
    payload.workspace_path,
    payload.workspacePath,
    payload.working_directory,
  );
}

function extractTitle(payload: Record<string, unknown>): string | undefined {
  const raw = firstString(payload.title, payload.lastUserInput, payload.prompt);
  if (!raw) return undefined;
  return raw.replace(/\s+/g, ' ').slice(0, 120);
}

function resolveMaybeRelative(filePath: string, cwd?: string): string {
  if (path.isAbsolute(filePath)) return path.normalize(filePath);
  return cwd ? path.resolve(cwd, filePath) : path.resolve(filePath);
}

function extractPatchPaths(patchText: string): string[] {
  const found: string[] = [];
  const regex = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(patchText)) !== null) {
    const candidate = match[1]?.trim();
    if (candidate) found.push(candidate);
  }
  return found;
}

function extractFilePathsFromArgs(args: unknown, cwd?: string): string[] {
  const out = new Set<string>();
  const addPath = (raw: unknown): void => {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      out.add(resolveMaybeRelative(raw.trim(), cwd));
    }
  };

  if (typeof args === 'string') {
    for (const p of extractPatchPaths(args)) addPath(p);
    return [...out];
  }

  const obj = asRecord(args);
  if (!obj) return [];

  for (const key of FILE_PATH_KEYS) {
    addPath(obj[key]);
  }

  for (const listKey of ['files', 'paths', 'file_paths', 'filePaths']) {
    const arr = obj[listKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string') addPath(item);
        else {
          const itemObj = asRecord(item);
          if (itemObj) {
            for (const key of FILE_PATH_KEYS) addPath(itemObj[key]);
          }
        }
      }
    }
  }

  for (const patchKey of ['patch', 'input', 'diff', 'patchText']) {
    if (typeof obj[patchKey] === 'string') {
      for (const p of extractPatchPaths(obj[patchKey])) addPath(p);
    }
  }

  return [...out];
}

export function parseHookEvents(
  tool: HookTool,
  hookEvent: HookEventName,
  payload: Record<string, unknown>,
): AdapterEvent[] {
  const sessionId = extractSessionId(payload);
  if (!sessionId) return [];

  const cwd = extractCwd(payload);
  const title = extractTitle(payload);
  const timestamp = new Date().toISOString();
  const normalizedEvent = hookEvent.trim();

  if (normalizedEvent === 'SessionStart') {
    return [
      {
        tool,
        type: 'session_start',
        sessionId,
        cwd,
        title,
        timestamp,
        meta: { source: 'hook', hookEvent: normalizedEvent },
      },
    ];
  }

  if (normalizedEvent === 'PreInvocation') {
    return [
      {
        tool,
        type: 'session_active',
        sessionId,
        cwd,
        title,
        timestamp,
        meta: {
          source: 'hook',
          hookEvent: normalizedEvent,
          ...(typeof payload.invocationNum === 'number'
            ? { invocationNum: payload.invocationNum }
            : {}),
        },
      },
    ];
  }

  if (normalizedEvent === 'Stop') {
    return [
      {
        tool,
        type: 'session_stop',
        sessionId,
        cwd,
        timestamp,
        meta: {
          source: 'hook',
          hookEvent: normalizedEvent,
          ...(typeof payload.terminationReason === 'string'
            ? { terminationReason: payload.terminationReason }
            : {}),
        },
      },
    ];
  }

  if (normalizedEvent === 'PostToolUse') {
    const toolCall = asRecord(payload.toolCall);
    const toolNameRaw = firstString(toolCall?.name, payload.tool_name, payload.toolName) ?? '';
    const toolName = toolNameRaw.toLowerCase();
    const args = toolCall?.args ?? payload.tool_input ?? payload.toolInput ?? payload.arguments;
    const paths = extractFilePathsFromArgs(args, cwd);

    if (paths.length > 0 && WRITE_TOOL_NAMES.has(toolName)) {
      return paths.map((filePath) => ({
        tool,
        type: 'file_write',
        sessionId,
        cwd,
        filePath,
        timestamp,
        meta: { source: 'hook', hookEvent: normalizedEvent, toolName: toolNameRaw },
      }));
    }

    if (paths.length > 0 && READ_TOOL_NAMES.has(toolName)) {
      return paths.map((filePath) => ({
        tool,
        type: 'file_read',
        sessionId,
        cwd,
        filePath,
        refTool: tool,
        refSessionId: sessionId,
        timestamp,
        meta: { source: 'hook', hookEvent: normalizedEvent, toolName: toolNameRaw },
      }));
    }

    return [
      {
        tool,
        type: 'session_active',
        sessionId,
        cwd,
        timestamp,
        meta: {
          source: 'hook',
          hookEvent: normalizedEvent,
          ...(toolNameRaw ? { toolName: toolNameRaw } : {}),
        },
      },
    ];
  }

  return [
    {
      tool,
      type: 'session_active',
      sessionId,
      cwd,
      title,
      timestamp,
      meta: { source: 'hook', hookEvent: normalizedEvent },
    },
  ];
}

export function sendIpcEvent(
  req: IpcRequest,
  socketPath: string = getDefaultSocketPath(),
  timeoutMs: number = DEFAULT_SOCKET_TIMEOUT_MS,
): Promise<IpcResponse | null> {
  const effectiveTimeout = Math.max(1, Math.min(timeoutMs, MAX_SOCKET_TIMEOUT_MS));

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const finish = (value: IpcResponse | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };

    const socket = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => finish(null), effectiveTimeout);
    timer.unref?.();

    socket.on('error', () => finish(null));
    socket.on('timeout', () => finish(null));
    socket.setTimeout(effectiveTimeout);

    socket.on('connect', () => {
      try {
        socket.write(`${JSON.stringify(req)}\n`);
      } catch {
        finish(null);
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        try {
          finish(JSON.parse(line) as IpcResponse);
        } catch {
          finish(null);
        }
      }
    });

    socket.on('end', () => {
      const trimmed = buffer.trim();
      if (!trimmed) {
        finish(null);
        return;
      }
      try {
        finish(JSON.parse(trimmed) as IpcResponse);
      } catch {
        finish(null);
      }
    });
  });
}

function extractWorkspacePath(res: IpcResponse | null): string | null {
  if (!res || !res.ok) return null;
  const data = asRecord(res.data) as Partial<EventHandleResult> | null;
  if (!data) return null;
  if (typeof data.workspacePath === 'string' && data.workspacePath.length > 0) {
    return data.workspacePath;
  }
  const session = asRecord(data.session);
  if (session && typeof session.workspacePath === 'string' && session.workspacePath.length > 0) {
    return session.workspacePath;
  }
  return null;
}

export async function handleHookPayload(
  tool: HookTool,
  hookEvent: HookEventName,
  payload: Record<string, unknown>,
  options: HookRunnerOptions = {},
): Promise<Record<string, unknown>> {
  const socketPath = options.socketPath ?? getDefaultSocketPath();
  const totalBudgetMs = Math.max(
    1,
    Math.min(options.timeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS, MAX_SOCKET_TIMEOUT_MS),
  );
  const deadline = Date.now() + totalBudgetMs;
  const sender = options.sendIpc ?? sendIpcEvent;

  const events = parseHookEvents(tool, hookEvent, payload);
  let workspacePath: string | null = null;

  for (const event of events) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      const res = await sender({ cmd: 'event', event }, socketPath, remainingMs);
      const candidate = extractWorkspacePath(res);
      if (candidate) workspacePath = candidate;
    } catch {
      // Fail open: never interrupt the user's AI tool if daemon is down.
    }
  }

  if (tool === 'antigravity' && hookEvent === 'PreInvocation') {
    const invocationNum = payload.invocationNum;
    if (typeof invocationNum === 'number' && invocationNum > 0) {
      return {};
    }
    const sessionId = extractSessionId(payload);
    if (sessionId && workspacePath) {
      return {
        injectSteps: [
          {
            ephemeralMessage: `Active managed session workspace for ${sessionId}: ${workspacePath}. Place temporary/working files here; keep formal deliverables in project folders.`,
          },
        ],
      };
    }
    return {};
  }

  return {};
}

async function readStdinSafe(timeoutMs = 500): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

export async function runHookCli(
  toolArg?: string,
  eventArg?: string,
  options: HookRunnerOptions & { stdinText?: string } = {},
): Promise<{ output: Record<string, unknown>; exitCode: number }> {
  try {
    const rawStdin = options.stdinText !== undefined ? options.stdinText : await readStdinSafe();
    let payload: Record<string, unknown> = {};
    if (rawStdin.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawStdin);
        if (asRecord(parsed)) payload = parsed as Record<string, unknown>;
      } catch {
        payload = {};
      }
    }

    const tool: HookTool | null =
      toolArg === 'codex' || toolArg === 'antigravity' ? toolArg : null;
    const hookEvent =
      eventArg ||
      firstString(payload.hookEventName, payload.hook_event_name, payload.event) ||
      'SessionStart';

    if (!tool) {
      return { output: {}, exitCode: 0 };
    }

    const output = await handleHookPayload(tool, hookEvent, payload, options);
    return { output, exitCode: 0 };
  } catch {
    return { output: {}, exitCode: 0 };
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntry()) {
  const [, , toolArg, eventArg] = process.argv;
  runHookCli(toolArg, eventArg)
    .then(({ output }) => {
      process.stdout.write(`${JSON.stringify(output)}\n`);
      process.exit(0);
    })
    .catch(() => {
      process.stdout.write('{}\n');
      process.exit(0);
    });
}
