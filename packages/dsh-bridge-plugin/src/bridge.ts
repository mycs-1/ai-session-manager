import { DEFAULT_SOCKET_TIMEOUT_MS, sendEventToDaemon } from './transport.js';
import type {
  AgentHandleLike,
  AgentLike,
  AgentsServiceLike,
  BridgeConfig,
  BridgeEvent,
  BridgeEventType,
  CordisContextLike,
  SessionHeaderLike,
  SessionLike,
  SessionPersistenceLike,
  SessionProjectionCacheLike,
  SessionsServiceLike,
  WorkspaceRegistryLike,
} from './types.js';

const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const DEFAULT_DEDUPE_WINDOW_MS = 1500;
const MAX_META_CACHE_ENTRIES = 2000;

interface SessionMeta {
  cwd?: string;
  title?: string;
  origin?: string;
}

function unwrapRaw<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    try {
      const original = Reflect.get(value as object, CORDIS_ORIGINAL);
      if (original !== null && typeof original === 'object') {
        return original as T;
      }
    } catch {
      // fall back to value
    }
  }
  return value;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isPromiseLike<T = unknown>(value: unknown): value is PromiseLike<T> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as PromiseLike<T>).then === 'function';
}

function getService<T>(ctx: CordisContextLike, name: string): T | undefined {
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    const service = viaGet !== undefined ? viaGet : ctx[name];
    return service !== undefined ? (unwrapRaw(service) as T) : undefined;
  } catch {
    return undefined;
  }
}

function extractMetaFromHeader(header: unknown): SessionMeta {
  if (!isObject(header)) return {};
  return {
    cwd: nonEmptyString(header.cwd),
    title: nonEmptyString(header.title),
    origin: nonEmptyString(header.origin),
  };
}

function extractSessionAndMeta(input: unknown): { sessionId?: string; meta: SessionMeta } {
  const raw = unwrapRaw(input);
  if (typeof raw === 'string') {
    return { sessionId: nonEmptyString(raw), meta: {} };
  }
  if (!isObject(raw)) return { meta: {} };

  const agent = isObject(raw.agent) ? unwrapRaw(raw.agent as AgentLike) : undefined;
  const session = isObject(raw.session)
    ? unwrapRaw(raw.session as SessionLike)
    : isObject(agent?.session)
      ? unwrapRaw(agent.session as SessionLike)
      : undefined;
  const header = isObject(raw.header)
    ? (raw.header as SessionHeaderLike)
    : isObject(session?.header)
      ? session.header
      : undefined;

  const sessionId =
    nonEmptyString(raw.sessionId) ??
    nonEmptyString(raw.resumeSessionId) ??
    nonEmptyString(agent?.id) ??
    nonEmptyString(session?.id) ??
    nonEmptyString(header?.id) ??
    nonEmptyString(raw.id);

  const headerMeta = extractMetaFromHeader(header);
  return {
    sessionId,
    meta: {
      cwd: nonEmptyString(raw.cwd) ?? nonEmptyString(agent?.cwd) ?? nonEmptyString(session?.cwd) ?? headerMeta.cwd,
      title: nonEmptyString(raw.title) ?? nonEmptyString(agent?.title) ?? nonEmptyString(session?.title) ?? headerMeta.title,
      origin: nonEmptyString(raw.origin) ?? headerMeta.origin,
    },
  };
}

function wrapMethod(
  target: Record<string, unknown>,
  methodName: string,
  factory: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
): (() => void) | null {
  const original = target[methodName];
  if (typeof original !== 'function') return null;

  const hadOwn = Object.prototype.hasOwnProperty.call(target, methodName);
  const ownDesc = hadOwn ? Object.getOwnPropertyDescriptor(target, methodName) : undefined;
  if (ownDesc && !ownDesc.configurable && !ownDesc.writable) return null;

  const originalFn = original as (...args: unknown[]) => unknown;
  const wrapped = factory(originalFn);

  if (ownDesc && !ownDesc.configurable) {
    target[methodName] = wrapped;
  } else {
    Object.defineProperty(target, methodName, {
      configurable: true,
      enumerable: ownDesc?.enumerable ?? false,
      writable: true,
      value: wrapped,
    });
  }

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try {
      // Chain-safe restore: if another plugin (e.g. dsh-archive-manager) wrapped on top of us,
      // leave its wrapper intact; isDisposed() makes our layer a pure transparent pass-through.
      if (target[methodName] !== wrapped) return;
      if (hadOwn && ownDesc) {
        if (ownDesc.configurable) {
          Object.defineProperty(target, methodName, ownDesc);
        } else {
          target[methodName] = originalFn;
        }
      } else {
        delete target[methodName];
      }
    } catch {
      // ignore restore errors on frozen/exotic objects
    }
  };
}

function afterCall<T>(result: T, onSuccess: (value: T) => void): T {
  if (isPromiseLike<T>(result)) {
    return result.then((resolved) => {
      try {
        onSuccess(resolved);
      } catch {
        // strict fail-open
      }
      return resolved;
    }) as unknown as T;
  }
  try {
    onSuccess(result);
  } catch {
    // strict fail-open
  }
  return result;
}

export function installBridge(ctx: CordisContextLike, config?: BridgeConfig): () => void {
  let disposed = false;
  const disposers: Array<() => void> = [];
  const attachedTargets = new WeakSet<object>();
  const metaCache = new Map<string, SessionMeta>();
  const lastEmitted = new Map<string, { type: BridgeEventType; at: number }>();

  const socketPath = config?.socketPath;
  const timeoutMs = config?.timeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS;
  const dedupeWindowMs =
    typeof config?.dedupeWindowMs === 'number' && config.dedupeWindowMs >= 0
      ? config.dedupeWindowMs
      : DEFAULT_DEDUPE_WINDOW_MS;

  const trackDisposer = (fn: (() => unknown) | null | undefined): void => {
    if (typeof fn !== 'function') return;
    disposers.push(() => {
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    });
  };

  const rememberMeta = (sessionId: string, incoming?: SessionMeta): void => {
    if (!incoming) return;
    const prev = metaCache.get(sessionId);
    const cwd = incoming.cwd ?? prev?.cwd;
    const title = incoming.title ?? prev?.title;
    const origin = incoming.origin ?? prev?.origin;
    if (!cwd && !title && !origin) return;

    if (prev) metaCache.delete(sessionId);
    metaCache.set(sessionId, { cwd, title, origin });
    if (metaCache.size > MAX_META_CACHE_ENTRIES) {
      const oldest = metaCache.keys().next().value;
      if (oldest !== undefined) metaCache.delete(oldest);
    }
  };

  const resolveMeta = (sessionId: string, hint?: SessionMeta): SessionMeta => {
    let cwd = hint?.cwd;
    let title = hint?.title;
    let origin = hint?.origin;

    const fillFrom = (meta: SessionMeta): void => {
      if (!cwd && meta.cwd) cwd = meta.cwd;
      if (!title && meta.title) title = meta.title;
      if (!origin && meta.origin) origin = meta.origin;
    };

    try {
      const sessions = getService<SessionsServiceLike>(ctx, 'sessions');
      const live = sessions?.get?.(sessionId);
      if (live) fillFrom(extractSessionAndMeta(live).meta);
    } catch {
      // ignore
    }

    if (!cwd || !title) {
      try {
        const agents = getService<AgentsServiceLike>(ctx, 'agents');
        const liveAgent = agents?.get?.(sessionId);
        if (liveAgent) fillFrom(extractSessionAndMeta(liveAgent).meta);
      } catch {
        // ignore
      }
    }

    if (!cwd || !title) {
      try {
        const registry = getService<WorkspaceRegistryLike>(ctx, 'workspaceRegistry');
        if (registry) {
          const header = registry.headers?.get?.(sessionId);
          if (header) fillFrom(extractMetaFromHeader(header));
          if (!cwd) cwd = nonEmptyString(registry.sessionPaths?.get?.(sessionId));
          if (!cwd && typeof registry.list === 'function') {
            for (const workspace of registry.list()) {
              if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) {
                cwd = nonEmptyString(workspace.path);
                if (cwd) break;
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }

    if (!cwd || !title) {
      try {
        const cache = getService<SessionProjectionCacheLike>(ctx, 'sessionProjectionCache');
        const row = cache?.table?.get?.(sessionId) ?? cache?.get?.(sessionId);
        if (isObject(row)) {
          const identity = isObject(row.identity) ? row.identity : undefined;
          const rows = isObject(row.rows) ? row.rows : undefined;
          if (!cwd) cwd = nonEmptyString(identity?.cwd);
          if (!title) title = nonEmptyString(rows?.title);
        }
      } catch {
        // ignore
      }
    }

    const cached = metaCache.get(sessionId);
    if (cached) fillFrom(cached);

    const resolved: SessionMeta = { cwd, title, origin };
    rememberMeta(sessionId, resolved);
    return resolved;
  };

  const emitBridgeEvent = (
    type: BridgeEventType,
    sessionId: string | undefined,
    hint?: SessionMeta,
    extraMeta?: Record<string, unknown>,
  ): void => {
    if (disposed || !sessionId) return;

    const now = Date.now();
    const prev = lastEmitted.get(sessionId);
    if (prev && prev.type === type && now - prev.at < dedupeWindowMs) {
      return;
    }
    lastEmitted.set(sessionId, { type, at: now });
    if (lastEmitted.size > MAX_META_CACHE_ENTRIES) {
      const oldest = lastEmitted.keys().next().value;
      if (oldest !== undefined) lastEmitted.delete(oldest);
    }

    const resolved = resolveMeta(sessionId, hint);
    const meta: BridgeEvent['meta'] = {
      source: 'cordis-bridge',
      ...(resolved.origin ? { origin: resolved.origin } : {}),
      ...extraMeta,
    };

    const event: BridgeEvent = {
      tool: 'dsh',
      type,
      sessionId,
      ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
      ...(resolved.title ? { title: resolved.title } : {}),
      timestamp: new Date(now).toISOString(),
      meta,
    };

    if (type === 'session_delete') {
      metaCache.delete(sessionId);
    }

    // Async fire-and-forget; never awaited by DSH callers.
    void sendEventToDaemon(event, { socketPath, timeoutMs });
  };

  const attachWorkspaceRegistry = (registry: WorkspaceRegistryLike | undefined): (() => void) => {
    const raw = unwrapRaw(registry);
    if (!raw || typeof raw !== 'object' || attachedTargets.has(raw)) return () => {};
    attachedTargets.add(raw);
    const localDisposers: Array<() => void> = [];

    // Seed metadata cache from already-indexed headers so cold deletions retain cwd/title.
    try {
      if (raw.headers instanceof Map) {
        for (const [sid, header] of raw.headers.entries()) {
          if (metaCache.size >= MAX_META_CACHE_ENTRIES) break;
          if (typeof sid === 'string' && sid.length > 0) {
            rememberMeta(sid, extractMetaFromHeader(header));
          }
        }
      }
    } catch {
      // ignore non-standard headers implementation
    }

    const addWrap = (
      methodName: string,
      factory: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
    ): void => {
      const undo = wrapMethod(raw as Record<string, unknown>, methodName, factory);
      if (undo) localDisposers.push(undo);
    };

    addWrap('archiveSession', (original) => function (this: unknown, ...args: unknown[]) {
      if (disposed) return Reflect.apply(original, this, args);
      const sessionId = nonEmptyString(args[0]);
      if (sessionId) resolveMeta(sessionId);
      return afterCall(Reflect.apply(original, this, args), () => {
        emitBridgeEvent('session_archive', sessionId, undefined, { trigger: 'workspaceRegistry.archiveSession' });
      });
    });

    addWrap('unarchiveSession', (original) => function (this: unknown, ...args: unknown[]) {
      if (disposed) return Reflect.apply(original, this, args);
      const sessionId = nonEmptyString(args[0]);
      if (sessionId) resolveMeta(sessionId);
      return afterCall(Reflect.apply(original, this, args), () => {
        emitBridgeEvent('session_unarchive', sessionId, undefined, { trigger: 'workspaceRegistry.unarchiveSession' });
      });
    });

    addWrap('stopSessionActivity', (original) => function (this: unknown, ...args: unknown[]) {
      if (disposed) return Reflect.apply(original, this, args);
      const sessionId = nonEmptyString(args[0]);
      return afterCall(Reflect.apply(original, this, args), () => {
        emitBridgeEvent('session_stop', sessionId, undefined, { trigger: 'workspaceRegistry.stopSessionActivity' });
      });
    });

    addWrap('deleteSession', (original) => function (this: unknown, ...args: unknown[]) {
      if (disposed) return Reflect.apply(original, this, args);
      const sessionId = nonEmptyString(args[0]);
      // Pre-capture cwd/title before dsh-archive-manager clears headers & workspace accounting.
      const preMeta = sessionId ? resolveMeta(sessionId) : undefined;
      return afterCall(Reflect.apply(original, this, args), (result) => {
        if (isObject(result) && result.deleted === false) return;
        emitBridgeEvent('session_delete', sessionId, preMeta, { trigger: 'workspaceRegistry.deleteSession' });
      });
    });

    addWrap('deleteArchivedSessions', (original) => function (this: unknown, ...args: unknown[]) {
      if (disposed) return Reflect.apply(original, this, args);
      const preMetaById = new Map<string, SessionMeta>();
      try {
        const target = args[0];
        const candidateIds = new Set<string>();
        if (Array.isArray(raw.archivedSessionIds)) {
          for (const id of raw.archivedSessionIds) {
            if (typeof id === 'string' && id.length > 0) candidateIds.add(id);
          }
        }
        if (isObject(target) && Array.isArray(target.sessionIds)) {
          for (const id of target.sessionIds) {
            if (typeof id === 'string' && id.length > 0) candidateIds.add(id);
          }
        }
        for (const id of candidateIds) {
          preMetaById.set(id, resolveMeta(id));
        }
      } catch {
        // ignore pre-snapshot errors
      }
      return afterCall(Reflect.apply(original, this, args), (result) => {
        const deletedIds =
          isObject(result) && Array.isArray(result.deletedSessionIds)
            ? result.deletedSessionIds
            : isObject(args[0]) && Array.isArray(args[0].sessionIds)
              ? args[0].sessionIds
              : [];
        for (const id of deletedIds) {
          const sid = nonEmptyString(id);
          if (sid) {
            emitBridgeEvent('session_delete', sid, preMetaById.get(sid), {
              trigger: 'workspaceRegistry.deleteArchivedSessions',
            });
          }
        }
      });
    });

    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      for (const undo of localDisposers.reverse()) undo();
      attachedTargets.delete(raw);
    };
  };

  const attachSessionPersistence = (persistence: SessionPersistenceLike | undefined): (() => void) => {
    const raw = unwrapRaw(persistence);
    if (!raw || typeof raw !== 'object' || attachedTargets.has(raw)) return () => {};
    attachedTargets.add(raw);
    const localDisposers: Array<() => void> = [];

    const addWrap = (
      methodName: string,
      factory: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
    ): void => {
      const undo = wrapMethod(raw as Record<string, unknown>, methodName, factory);
      if (undo) localDisposers.push(undo);
    };

    addWrap('create', (original) => function (this: unknown, ...args: unknown[]) {
      if (disposed) return Reflect.apply(original, this, args);
      const argExtracted = extractSessionAndMeta(args[0]);
      return afterCall(Reflect.apply(original, this, args), (result) => {
        const resExtracted = extractSessionAndMeta(result);
        const sessionId = resExtracted.sessionId ?? argExtracted.sessionId;
        const meta: SessionMeta = {
          cwd: resExtracted.meta.cwd ?? argExtracted.meta.cwd,
          title: resExtracted.meta.title ?? argExtracted.meta.title,
          origin: resExtracted.meta.origin ?? argExtracted.meta.origin,
        };
        emitBridgeEvent('session_start', sessionId, meta, { trigger: 'sessionPersistence.create' });
      });
    });

    for (const deleteMethod of ['delete', 'remove']) {
      addWrap(deleteMethod, (original) => function (this: unknown, ...args: unknown[]) {
        if (disposed) return Reflect.apply(original, this, args);
        const extracted = extractSessionAndMeta(args[0]);
        const preMeta = extracted.sessionId ? resolveMeta(extracted.sessionId, extracted.meta) : undefined;
        return afterCall(Reflect.apply(original, this, args), () => {
          emitBridgeEvent('session_delete', extracted.sessionId, preMeta, {
            trigger: `sessionPersistence.${deleteMethod}`,
          });
        });
      });
    }

    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      for (const undo of localDisposers.reverse()) undo();
      attachedTargets.delete(raw);
    };
  };

  const attachAgents = (agents: AgentsServiceLike | undefined): (() => void) => {
    const raw = unwrapRaw(agents);
    if (!raw || typeof raw !== 'object' || attachedTargets.has(raw)) return () => {};
    attachedTargets.add(raw);
    const localDisposers: Array<() => void> = [];

    const addWrap = (
      methodName: string,
      factory: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
    ): void => {
      const undo = wrapMethod(raw as Record<string, unknown>, methodName, factory);
      if (undo) localDisposers.push(undo);
    };

    for (const startMethod of ['create', 'resume']) {
      addWrap(startMethod, (original) => function (this: unknown, ...args: unknown[]) {
        if (disposed) return Reflect.apply(original, this, args);
        const argExtracted = extractSessionAndMeta(args[0]);
        return afterCall(Reflect.apply(original, this, args), (result) => {
          const handle = result as AgentHandleLike | undefined;
          const resExtracted = extractSessionAndMeta(handle);
          const sessionId = resExtracted.sessionId ?? argExtracted.sessionId;
          const meta: SessionMeta = {
            cwd: resExtracted.meta.cwd ?? argExtracted.meta.cwd,
            title: resExtracted.meta.title ?? argExtracted.meta.title,
            origin: resExtracted.meta.origin ?? argExtracted.meta.origin,
          };
          emitBridgeEvent('session_start', sessionId, meta, { trigger: `agents.${startMethod}` });
        });
      });
    }

    for (const stopMethod of ['stop', 'dispose']) {
      addWrap(stopMethod, (original) => function (this: unknown, ...args: unknown[]) {
        if (disposed) return Reflect.apply(original, this, args);
        const extracted = extractSessionAndMeta(args[0]);
        return afterCall(Reflect.apply(original, this, args), () => {
          emitBridgeEvent('session_stop', extracted.sessionId, extracted.meta, { trigger: `agents.${stopMethod}` });
        });
      });
    }

    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      for (const undo of localDisposers.reverse()) undo();
      attachedTargets.delete(raw);
    };
  };

  // Subscribe to native DSH Cordis lifecycle events (works regardless of plugin load order).
  const registerEvent = (eventName: string, handler: (...args: unknown[]) => void): void => {
    if (typeof ctx.on !== 'function') return;
    try {
      const unsub = ctx.on(eventName, (...args: unknown[]) => {
        if (disposed) return;
        try {
          handler(...args);
        } catch {
          // strict fail-open: never throw into DSH event dispatchers
        }
      });
      trackDisposer(typeof unsub === 'function' ? unsub : undefined);
    } catch {
      // ignore if event registration is unavailable
    }
  };

  registerEvent('workspace/session-archived', (payload) => {
    const { sessionId, meta } = extractSessionAndMeta(payload);
    emitBridgeEvent('session_archive', sessionId, meta, { trigger: 'event:workspace/session-archived' });
  });

  registerEvent('workspace/session-unarchiving', (payload) => {
    const { sessionId, meta } = extractSessionAndMeta(payload);
    emitBridgeEvent('session_unarchive', sessionId, meta, { trigger: 'event:workspace/session-unarchiving' });
  });

  registerEvent('workspace/session-stop', (payload) => {
    const { sessionId, meta } = extractSessionAndMeta(payload);
    emitBridgeEvent('session_stop', sessionId, meta, { trigger: 'event:workspace/session-stop' });
  });

  registerEvent('api-session/removed', (payload) => {
    const { sessionId, meta } = extractSessionAndMeta(payload);
    emitBridgeEvent('session_delete', sessionId, meta, { trigger: 'event:api-session/removed' });
  });

  registerEvent('agent/created', (payload) => {
    const { sessionId, meta } = extractSessionAndMeta(payload);
    const source = isObject(payload) ? nonEmptyString(payload.source) : undefined;
    emitBridgeEvent('session_start', sessionId, meta, {
      trigger: 'event:agent/created',
      ...(source ? { lifecycle: source } : {}),
    });
  });

  registerEvent('agent/disposed', (payload) => {
    const { sessionId, meta } = extractSessionAndMeta(payload);
    emitBridgeEvent('session_stop', sessionId, meta, { trigger: 'event:agent/disposed' });
  });

  registerEvent('session/created', (session) => {
    const { sessionId, meta } = extractSessionAndMeta(session);
    emitBridgeEvent('session_start', sessionId, meta, { trigger: 'event:session/created' });
  });

  registerEvent('session/disposed', (session) => {
    const { sessionId, meta } = extractSessionAndMeta(session);
    emitBridgeEvent('session_stop', sessionId, meta, { trigger: 'event:session/disposed' });
  });

  // Attach optional service wrappers without blocking startup when a profile omits a service.
  const bindService = <T>(name: string, attach: (service: T | undefined) => () => void): void => {
    if (typeof ctx.inject === 'function') {
      try {
        let activeCleanup: (() => void) | undefined;
        const fiberOrDispose = ctx.inject([name], (subCtx) => {
          if (disposed) return;
          activeCleanup = attach(getService<T>(subCtx, name));
          return () => {
            activeCleanup?.();
            activeCleanup = undefined;
          };
        });
        trackDisposer(() => {
          activeCleanup?.();
          activeCleanup = undefined;
          if (typeof fiberOrDispose === 'function') {
            fiberOrDispose();
          } else if (fiberOrDispose && typeof fiberOrDispose.dispose === 'function') {
            fiberOrDispose.dispose();
          }
        });
        return;
      } catch {
        // fall through to direct lookup
      }
    }
    trackDisposer(attach(getService<T>(ctx, name)));
  };

  bindService<WorkspaceRegistryLike>('workspaceRegistry', attachWorkspaceRegistry);
  bindService<SessionPersistenceLike>('sessionPersistence', attachSessionPersistence);
  bindService<AgentsServiceLike>('agents', attachAgents);

  return () => {
    if (disposed) return;
    disposed = true;
    for (const undo of disposers.splice(0).reverse()) {
      undo();
    }
    metaCache.clear();
    lastEmitted.clear();
  };
}
