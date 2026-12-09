import { installBridge } from './bridge.js';
import type { BridgeConfig, CordisContextLike } from './types.js';

export const BRIDGE_PLUGIN_NAME = '@ai-session-manager/dsh-bridge';
export const BRIDGE_CORDIS_ENTRY_ID = 'ai-session-manager-bridge';

export const CORDIS_PATCH_ENTRY = Object.freeze({
  insert: [
    {
      id: BRIDGE_CORDIS_ENTRY_ID,
      name: BRIDGE_PLUGIN_NAME,
    },
  ],
});

export const name = BRIDGE_CORDIS_ENTRY_ID;

// Empty top-level inject so the plugin activates in every DSH profile (desktop/web/tui/headless)
// and binds workspaceRegistry, sessionPersistence, and agents independently via ctx.inject().
export const inject: readonly string[] = [];

export function apply(ctx: CordisContextLike, config?: BridgeConfig): () => void {
  return installBridge(ctx, config);
}

export default {
  name,
  inject,
  apply,
};

export { installBridge } from './bridge.js';
export { DEFAULT_SOCKET_TIMEOUT_MS, resolveSocketPath, sendEventToDaemon } from './transport.js';
export type {
  AgentHandleLike,
  AgentLike,
  AgentsServiceLike,
  BridgeConfig,
  BridgeEvent,
  BridgeEventType,
  CordisContextLike,
  CordisDisposableLike,
  SessionHeaderLike,
  SessionLike,
  SessionPersistenceLike,
  SessionProjectionCacheLike,
  SessionsServiceLike,
  WorkspaceEntityLike,
  WorkspaceRegistryLike,
} from './types.js';
