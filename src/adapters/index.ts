import type { GlobalConfig, ToolAdapter, ToolName } from '../types.js';
import { AntigravityAdapter, type AntigravityAdapterOptions } from './antigravity.js';
import { CodexAdapter, type CodexAdapterOptions } from './codex.js';
import { DshAdapter, type DshAdapterOptions } from './dsh.js';

export {
  CodexAdapter,
  inspectWorktree,
  type CodexAdapterOptions,
  type CodexAppServerClient,
  type CodexAppServerSnapshot,
  type CodexAppServerThread,
  type GitCommandResult,
  type WorktreeActionResult,
  type WorktreeInspection,
} from './codex.js';
export {
  AntigravityAdapter,
  parseAnnotationPbtxt,
  type AntigravityAdapterOptions,
} from './antigravity.js';
export { DshAdapter, type DshAdapterOptions } from './dsh.js';

export interface CreateAdaptersOptions {
  config?: Partial<Pick<GlobalConfig, 'codex' | 'antigravity' | 'dsh'>>;
  codex?: CodexAdapterOptions;
  antigravity?: AntigravityAdapterOptions;
  dsh?: DshAdapterOptions;
}

export interface AdapterMap extends Record<ToolName, ToolAdapter> {
  codex: CodexAdapter;
  antigravity: AntigravityAdapter;
  dsh: DshAdapter;
}

export function createAdapters(options: CreateAdaptersOptions = {}): AdapterMap {
  return {
    codex: new CodexAdapter({
      ...options.config?.codex,
      ...options.codex,
    }),
    antigravity: new AntigravityAdapter({
      ...options.config?.antigravity,
      ...options.antigravity,
    }),
    dsh: new DshAdapter({
      ...options.config?.dsh,
      ...options.dsh,
    }),
  };
}
