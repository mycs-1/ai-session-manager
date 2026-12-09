export type BridgeEventType =
  | 'session_start'
  | 'session_archive'
  | 'session_unarchive'
  | 'session_delete'
  | 'session_stop';

export interface BridgeEvent {
  tool: 'dsh';
  type: BridgeEventType;
  sessionId: string;
  cwd?: string;
  title?: string;
  timestamp?: string;
  meta: {
    source: 'cordis-bridge';
    [key: string]: unknown;
  };
}

export interface BridgeConfig {
  socketPath?: string;
  timeoutMs?: number;
  dedupeWindowMs?: number;
}

export interface SessionHeaderLike {
  id?: string;
  cwd?: string;
  title?: string;
  origin?: string;
  [key: string]: unknown;
}

export interface SessionLike {
  id?: string;
  title?: string;
  cwd?: string;
  header?: SessionHeaderLike;
  [key: string]: unknown;
}

export interface AgentLike {
  id?: string;
  cwd?: string;
  title?: string;
  session?: SessionLike;
  [key: string]: unknown;
}

export interface AgentHandleLike {
  agent?: AgentLike;
  dispose?: () => unknown;
  [key: string]: unknown;
}

export interface WorkspaceEntityLike {
  id?: string;
  path?: string;
  title?: string;
  sessionIds?: readonly string[];
  [key: string]: unknown;
}

export interface WorkspaceRegistryLike {
  archivedSessionIds?: readonly string[];
  headers?: Map<string, SessionHeaderLike>;
  sessionPaths?: Map<string, string>;
  list?: () => WorkspaceEntityLike[];
  archiveSession?: (sessionId: string, options?: unknown) => Promise<unknown> | unknown;
  unarchiveSession?: (sessionId: string) => Promise<unknown> | unknown;
  deleteSession?: (sessionId: string) => Promise<unknown> | unknown;
  deleteArchivedSessions?: (target: unknown) => Promise<unknown> | unknown;
  stopSessionActivity?: (sessionId: string) => Promise<unknown> | unknown;
  [key: string]: unknown;
}

export interface SessionPersistenceLike {
  create?: (header: SessionHeaderLike, options?: unknown) => Promise<unknown> | unknown;
  delete?: (sessionId: string, options?: unknown) => Promise<unknown> | unknown;
  remove?: (sessionId: string, options?: unknown) => Promise<unknown> | unknown;
  [key: string]: unknown;
}

export interface AgentsServiceLike {
  get?: (sessionId: string) => AgentLike | undefined;
  create?: (options?: Record<string, unknown>, ...args: unknown[]) => Promise<AgentHandleLike> | AgentHandleLike;
  resume?: (options?: Record<string, unknown>, ...args: unknown[]) => Promise<AgentHandleLike> | AgentHandleLike;
  stop?: (sessionId: string, ...args: unknown[]) => Promise<unknown> | unknown;
  dispose?: (sessionId: string, ...args: unknown[]) => Promise<unknown> | unknown;
  [key: string]: unknown;
}

export interface SessionsServiceLike {
  get?: (sessionId: string) => SessionLike | undefined;
  [key: string]: unknown;
}

export interface SessionProjectionCacheLike {
  table?: { get?: (sessionId: string) => unknown };
  requireTable?: () => { get?: (sessionId: string) => unknown };
  get?: (sessionId: string) => unknown;
  [key: string]: unknown;
}

export interface CordisDisposableLike {
  dispose?: () => unknown;
}

export interface CordisContextLike {
  workspaceRegistry?: WorkspaceRegistryLike;
  sessionPersistence?: SessionPersistenceLike;
  agents?: AgentsServiceLike;
  sessions?: SessionsServiceLike;
  sessionProjectionCache?: SessionProjectionCacheLike;
  get?: (name: string) => unknown;
  inject?: (
    deps: readonly string[] | Record<string, unknown>,
    callback: (ctx: CordisContextLike) => (() => unknown) | void,
  ) => CordisDisposableLike | (() => unknown) | void;
  on?: (event: string, listener: (...args: unknown[]) => unknown) => (() => unknown) | void;
  logger?: {
    debug?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
  };
  [key: string]: unknown;
}
