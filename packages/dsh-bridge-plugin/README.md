# `@ai-session-manager/dsh-bridge`

Non-invasive DeepSeek Harness (DSH `>=0.2.2-rc.1 <1.0.0`) Cordis event bridge plugin for **AI Session Manager**.

- Zero modifications to DSH core source code.
- Zero external runtime dependencies (Node built-ins `node:net`, `node:os`, `node:path` only; installs offline via `file:`).
- Fully coexists with `@michengai/dsh-archive-manager` in any load or unload order.
- Strict fail-open transport (500ms socket timeout; silently ignores missing/unresponsive daemon sockets so DSH never stalls or throws).

## Observed Events & NDJSON Wire Contract

Emits one NDJSON line per lifecycle event to `process.env.AI_SM_SOCKET || ~/Library/Application Support/ai-session-manager/daemon.sock`:

```json
{"cmd":"event","event":{"tool":"dsh","type":"session_archive","sessionId":"<id>","cwd":"<cwd?>","title":"<title?>","timestamp":"<iso>","meta":{"source":"cordis-bridge","trigger":"..."}}}
```

| Event `type` | DSH Cordis Event(s) | Defensive Service Wrapper(s) |
| :--- | :--- | :--- |
| `session_start` | `agent/created`, `session/created` | `agents.create`, `agents.resume`, `sessionPersistence.create` |
| `session_archive` | `workspace/session-archived` | `workspaceRegistry.archiveSession` |
| `session_unarchive` | `workspace/session-unarchiving` | `workspaceRegistry.unarchiveSession` |
| `session_delete` | `api-session/removed` | `workspaceRegistry.deleteSession`, `workspaceRegistry.deleteArchivedSessions`, `sessionPersistence.delete` / `remove` |
| `session_stop` | `workspace/session-stop`, `agent/disposed`, `session/disposed` | `workspaceRegistry.stopSessionActivity`, `agents.stop` / `dispose` |

## Installer Mount / Unmount Specification (for `ai-sm install` / `uninstall`)

- **Package name**: `@ai-session-manager/dsh-bridge`
- **Package directory**: `<repo>/packages/dsh-bridge-plugin`
- **Cordis entry id**: `ai-session-manager-bridge`
- **Bundle patch file** (declared in `package.json` under `dsh.bundle.patch`): `./cordis.patch.yml`

```yaml
- insert:
    - id: ai-session-manager-bridge
      name: "@ai-session-manager/dsh-bridge"
```

### Method 1: Official DSH Plugin CLI (Recommended for live profiles)

Install (automatically links the package and appends `@ai-session-manager/dsh-bridge` to `dsh.profile.bundles` in `<profile>/package.json` without editing the user's `cordis.patch.yml`):

```bash
dsh plugin --profile desktop add "file:$PWD/packages/dsh-bridge-plugin"
# Optional if web profile is initialized:
dsh plugin --profile web add "file:$PWD/packages/dsh-bridge-plugin"
```

Uninstall:

```bash
dsh plugin --profile desktop remove @ai-session-manager/dsh-bridge
```

### Method 2: Direct Profile Mount (Sandboxed / Offline Installer Fallback)

When mounting without invoking `dsh plugin` (e.g., unit/integration sandboxes):

1. Back up `<profile>/package.json` (and `<profile>/cordis.patch.yml` if touched) with a `.bak` copy before first edit.
2. Symlink `<profile>/node_modules/@ai-session-manager/dsh-bridge` -> `<absPathTo>/packages/dsh-bridge-plugin`.
3. Choose **one** (never both, to avoid duplicate entry IDs):
   - **Preferred (matches Method 1)**: Add `"@ai-session-manager/dsh-bridge": "file:<absPath>"` under `<profile>/package.json` `dependencies` and append `"@ai-session-manager/dsh-bridge"` to `dsh.profile.bundles`.
   - **Or `cordis.patch.yml` mount**: Insert the entry below into `<profile>/cordis.patch.yml` (note: if the file currently contains `[]`, replace `[]` with the YAML array item rather than appending after `[]`):

```yaml
# ai-session-manager:begin
- insert:
    - id: ai-session-manager-bridge
      name: "@ai-session-manager/dsh-bridge"
# ai-session-manager:end
```

To unmount cleanly, remove only our entry (`@ai-session-manager/dsh-bridge` / `ai-session-manager-bridge`) and the symlink under `<profile>/node_modules/@ai-session-manager/`, leaving `@michengai/dsh-archive-manager` and all other user entries untouched.

## Build & Self-Check

```bash
npm --prefix packages/dsh-bridge-plugin run build
npm --prefix packages/dsh-bridge-plugin test
```
