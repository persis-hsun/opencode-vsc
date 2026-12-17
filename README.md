# OpenCode VSC (unofficial)

> **Unofficial.** A community extension, not made by or affiliated with the opencode project. It's a front end for the [opencode](https://github.com/anomalyco/opencode) server you install yourself.

[MIT License](LICENSE) · [Changelog](CHANGELOG.md) · [Issues](https://github.com/persis-hsun/opencode-vsc/issues)

A chat panel for VS Code and VSCodium that uses a local **opencode** server as its agent backend: chat tabs, tool cards, a live subagent diagram, background jobs, worktree agents, file and image attachments, and a reasoning-effort slider. It works with any model opencode supports, including self-hosted models behind LiteLLM or vLLM.

## Requirements

- **opencode 2.6.x**, installed separately: `curl -fsSL https://opencode.ai/install | bash`, then check `opencode --version`. The extension doesn't work without it.
- At least one model configured in `~/.config/opencode/opencode.json` (see [Model config](#model-config)), or a provider connected with `/connect`.
- VS Code or VSCodium 1.100 or later. Remote-SSH works: install the extension on the remote side, where opencode runs.

## Install

- **From the Extensions view:** search for **OpenCode VSC** (VSCodium and other editors that use Open VSX).
- **From a file:** download `opencode-vsc-<version>.vsix` from the [latest release](https://github.com/persis-hsun/opencode-vsc/releases/latest), then run `codium --install-extension opencode-vsc-<version>.vsix` (or `code …`), or use **Extensions → ⋯ → Install from VSIX…**.

Then open a folder and click the OpenCode icon in the editor title bar, or press `Ctrl+Alt+O`.

> Upgrading from a build before 0.10.0? Those used the ID `local.opencode-vsc`; uninstall it first, since the two would clash. Settings carry over. The **Agents & Worktrees** list starts empty under the new ID; the worktrees themselves are untouched.

## What it does on your machine

- **Uses opencode's background service:** the same per-user server the opencode CLI and TUI use (`opencode service`), on 127.0.0.1 with a password only you can read (`~/.local/state/opencode/service.json`). The extension starts it if it isn't running. All windows share it, and it keeps running when a window closes or reloads, so subagents and other work in progress carry on; reopen the session to pick it up again. **OpenCode: Restart Server** reconnects the window, or restarts the service (after `opencode upgrade`, for example; this stops runs everywhere). Set `opencodeVsc.serverMode` to `window` for the old behaviour (a private `opencode serve` per window, stopped with the window), or `opencodeVsc.serverUrl` to use a server you run yourself.
- **Offers IDE tools to the model** (`ide_get_diagnostics`, `ide_get_editor_context`, `ide_spawn_worktree_agent`) while a window is open, for sessions in that window's folder. With the shared service that includes TUI sessions in the same folder; turn it off with `opencodeVsc.exposeIdeTools`.
- **Reads your opencode config** like the opencode CLI does. Models, providers, agents and permissions are shared with it.
- **Shares recently used models with the opencode TUI.** The model menu lists them first under **Recent**, and a model picked in either the TUI or the extension moves to the top in both. New sessions start with the model last used in either, at the effort level last used with it (unless `opencodeVsc.model` or the agent's config sets a model).
- **Writes files only when you ask:** the subagent editor saves to your opencode config or agent Markdown files and keeps the previous version as `.bak`; worktree agents create git branches (`ocv/<name>`) and worktrees.
- **No telemetry.** The extension sends nothing anywhere except to the opencode server; where your prompts go is decided by the models you configure in opencode.

## Using it

Open a chat tab with the status-bar **OpenCode** button, the editor title-bar icon, `Ctrl+Alt+O`, or **OpenCode: Open Chat in New Tab** from the command palette. Each tab is its own conversation. Worktree agents are listed under **Source Control → OpenCode Agents & Worktrees**.

If a session's folder isn't the folder open in VS Code (after `/cd`, or for a worktree agent), the folder is shown beside the title in the top bar.

### Configuring subagents

The subagents pill under the input box is always shown: a green light and "N active" while subagents are working or waiting on background work, otherwise a grey light. Click it for the subagent diagram (each node shows its state and context use), then **⚙ Configure**, to edit the subagents opencode can start (`agents` in `opencode.json`):
- **What you can set:** model, effort, description (the main agent reads it to decide when to use the subagent), instructions (system prompt), mode, max steps, colour, hidden and disabled.
- **Adding and removing:** add a new subagent, delete a custom one, or reset a built-in one (`general`, `explore`) to opencode's defaults.
- **Saving:** **Save** writes the changes to the highest-priority config file the server reads, keeps the previous file as `.bak`, reloads opencode and goes back. **‹** (or Esc) goes back without saving.
- **Markdown agents:** agents defined as files in `agent/` or `agents/` inside a config folder (e.g. `~/.config/opencode/agents/*.md`, or a project's `.opencode/agents/`) are edited in their own file, since a Markdown file overrides `opencode.json`.
  - Only the changed frontmatter lines and the body (the instructions) are rewritten. Permissions, comments and other keys are kept as they are, and the previous file is kept as `.md.bak`.
  - Symlinks are followed, as opencode does (e.g. `agents` → `~/opencode-plugins/agents`), and edits write through them, so links stay links.
  - Deleting or resetting a Markdown agent renames its file, or the symlink to it, to `.md.bak`; nothing is deleted, and a symlink's target isn't touched.
  - Files you can't write are shown read-only.
- **Permission rules** aren't editable here; existing ones are kept.
- **Nested subagents** (a subagent starting its own subagents) are off by default in opencode: the nesting depth is 1, and the built-in `general` and `explore` subagents may not start subagents. To allow one level more, raise the depth and give that subagent the permission in `opencode.json`:
  ```json
  "experimental": { "subagent_depth": 2 },
  "agents": { "general": { "permissions": [{ "action": "subagent", "resource": "*", "effect": "allow" }] } }
  ```
  Nested subagents appear in the diagram as a further column. A subagent that hands work to its own subagent may report back twice: once when it hands the work over, then with the final answer.
- **When changes apply:** to subagents started after saving.

### Reasoning effort

Open the model menu. The **Effort** slider at the bottom sets low / medium / high / xhigh / max for the current session; the level is shown next to the model name. Levels are opencode model *variants*, sent to the model as `reasoningEffort` (OpenAI-compatible providers send it as `reasoning_effort`). Levels the model doesn't offer are greyed out, and **Default** uses the model's own default. Switching models keeps the level when the new model offers it.

opencode gives OpenAI-compatible providers (LiteLLM, vLLM) only low/medium/high. To add xhigh and max, list all five variants on each model in `opencode.json`. A configured list replaces the defaults, so include all five:

```json
"variants": [
  { "id": "low", "settings": { "reasoningEffort": "low" } },
  { "id": "medium", "settings": { "reasoningEffort": "medium" } },
  { "id": "high", "settings": { "reasoningEffort": "high" } },
  { "id": "xhigh", "settings": { "reasoningEffort": "xhigh" } },
  { "id": "max", "settings": { "reasoningEffort": "max" } }
]
```

### Background tasks

- While a tool is running (e.g. a long shell command or a subagent the agent is waiting on), click **⤓ Move to background** under the running tool card, press **Ctrl+B** (Cmd+B on macOS) in the chat tab, or type `/background` (`/bg`). The work keeps running and the agent continues; it's notified with the output when the work finishes.
- The **⚙ N running** pill under the input box (next to the subagents pill) lists the background jobs of this session and its subagents, with elapsed time and **Cancel**. Jobs are grouped by the subagent that owns them: this session's jobs at the top, then one expandable group per subagent, nested like the subagents themselves. Each subagent appears once, in place of the job that launched it, and its header shows the subagent's own state (working, done or failed). Groups with running jobs start expanded. Only running jobs are listed; the pill hides when nothing is running in the background. Click a subagent job to open its transcript.
- A backgrounded tool card shows "running in background", then "finished in background". The result arrives as a **Background shell finished** card containing the output.
- Uses opencode's experimental job API (`/api/experimental/job`), which may change in a later opencode version.

### Attaching files and images

- **📎 → Upload from this computer…:** pick files on the machine you're sitting at (your laptop, even in a Remote-SSH window). Their contents are uploaded inline.
- **📎 → Attach from workspace / server…:** pick files or folders where the opencode server runs. They're sent as `file:` URIs and the server reads them itself.
- **Paste** an image (e.g. a screenshot) into the input box.
- **Drag and drop:** hold **Shift** while dropping anywhere on the chat panel (without Shift, VS Code takes the drop and opens the file instead). A "Drop to attach" overlay shows the drop is being received. Files from your OS file manager are uploaded; files from the Explorer are attached by path.
- An attachment is attached only if a chip shows above the input. Files outside the open workspace show their folder (e.g. `~/notes/`) beside the chip.
- Each attachment is limited to 20 MB. Folders are sent as a listing.
- If the selected model's `capabilities.input` doesn't include `image`, image attachments are flagged with ⚠.
- Sent attachments appear on the prompt. Click a file to open it.

## How it works

```
Chat tabs (Preact)⇄ postMessage ⇄  Extension host  ⇄ HTTP + SSE ⇄  opencode background service (shared)
 chat, tool cards,                  ServerManager       Basic auth          │
 permissions, model/agent           SessionStore        (random password)   ├─ LiteLLM / vLLM
 pickers, subagent list             WorktreeAgents                          └─ MCP, LSP, tools
                                    ClientMcpBridge ⇄ WebSocket (client-mcp): IDE tools for the model
```

| File | Role |
|---|---|
| `src/binary.ts` | Finds the opencode binary and enforces the pinned version range |
| `src/server.ts` | Attaches to opencode's background service (starting it if needed, following it if it restarts or moves), or starts a private `opencode serve` per window, or attaches to a configured server |
| `src/client.ts` | Typed v2 API client (`/api/*`, `location[directory]` query) and SSE subscription with reconnect |
| `src/store.ts` | Turns the v2 event stream and `/message` history into per-session transcripts |
| `src/chatView.ts` | Chat as editor tabs (one session per tab, restored after reload): prompts, steer/queue, interrupt, permissions, model/agent switching, selection attachment |
| `src/worktrees.ts` | Worktree subagents: create, branch, child session, move, prompt; diff, merge and discard; "Agents & Worktrees" tree |
| `src/clientMcp.ts` | MCP server hosted in the extension: `spawn_worktree_agent`, `get_diagnostics`, `get_editor_context` |
| `webview/` | Chat UI |
| `scripts/smoke.ts` | Headless integration test against a real server |

### Session ownership (one endpoint at a time, private servers only)

With opencode's background service (the default), there is no lock: a session can be open in several windows, the CLI and the TUI at once. They all go through the same server, which queues or steers prompts sent while a run is going, and every window sees the others' changes as they happen. If the connection to the service drops, the open sessions are re-fetched when it comes back.

With a private server per window (`opencodeVsc.serverMode: "window"`) or a configured `opencodeVsc.serverUrl`, two servers could drive the same session without seeing each other, so each session has one owner. Each chat tab is an endpoint with a token that survives window reloads. The owner is stored in the session's metadata (`opencodeVsc.owner`) in opencode's database, which every opencode process for the user reads.

- Opening a session that has no owner, or that this tab already owns, claims it. Otherwise the tab is read-only and shows **"Active in user@host · VSCodium · folder — Take over"**.
- Taking over overwrites the owner. Within about a second the previous owner stops any run it had in progress and shows the banner.
- Closing a tab or the window releases ownership. If a window crashes, its claim stays until someone clicks Take over.
- Changing the model or agent, `/undo`, `/compact` and other changing commands check ownership against the database first. Read-only commands (`/find`, `/timeline`, `/copy`, `/diff`…) work without it.
- The opencode CLI doesn't know about the lock. If something outside the tab changes the session, the tab reloads it and says so, but it can't stop the CLI.

### Subagents and worktrees

opencode 2.6 provides the building blocks:
- `POST /api/session {parentID}` creates a child session. When the child finishes, its final reply goes back to the parent as a `<background-result kind="subagent">` message, which wakes the parent.
- `POST /api/worktree` creates a detached worktree under `~/.local/share/opencode/worktree/<project>/<name>`.
- `POST /api/session/:id/move` moves a session into the worktree directory.

The extension adds a branch (`ocv/<name>`), state tracking, a review UI (diff, merge with `--no-ff`, discard) and the model-callable tool `ide_spawn_worktree_agent`. The tool identifies its caller through `_meta["ai.opencode/sessionID"]`. Users can also run the **OpenCode: Spawn Agent in Worktree** command or type `/worktree <task>` in the chat.

## Version pinning

The extension is built against one specific opencode version, recorded in `package.json`:

```json
"opencode": { "version": "2.6.1", "range": "~2.6.0", "schema": "schema/opencode-2.6.1.openapi.json" }
```

- At startup the extension refuses to run against an opencode version outside `range`. You can turn this off with `opencodeVsc.enforceVersion`.
- To move to a new opencode version: upgrade opencode, run `npm run gen:api`, then `npm run typecheck`. The update script fetches `/openapi.json` from the installed binary, regenerates `src/gen/opencode-api.ts` and updates the pin. Type errors show where the API changed. Then run the smoke test.
- The npm `@opencode-ai/sdk` only goes up to 1.19.x (the v1 API), which is why the types are generated from the installed server's spec.

## Model config

The extension has no model config of its own: the opencode server reads your normal opencode config (`~/.config/opencode/opencode.json`), so models, providers, agents and permissions are shared with the opencode CLI.

opencode 2.6 uses `providers` / `package` / `settings` / `agents`. The 1.x keys (`provider` / `npm` / `options` / `agent`) are **silently ignored**, and custom models need `modelID`. Example for an OpenAI-compatible gateway such as LiteLLM or vLLM:

```json
{
  "providers": {
    "litellm": {
      "package": "@ai-sdk/openai-compatible",
      "settings": { "baseURL": "http://localhost:4000/v1", "apiKey": "{env:LITELLM_API_KEY}" },
      "models": { "my-model": { "modelID": "my-model", "name": "My model" } }
    }
  },
  "model": "litellm/my-model"
}
```

## Develop

```bash
npm install
npm run build          # or: npm run watch
npm run typecheck
# End-to-end test of the host logic against real models (connectivity, attachments, nested subagents,
# markdown agents, background jobs, interrupt, compaction). Run it against an ISOLATED opencode, or the
# test sessions land in your real session list:
npx esbuild scripts/e2e.ts --bundle --platform=node --target=node20 --alias:vscode=./scripts/vscode-stub.ts --outfile=/tmp/ocv-e2e.js
T=$(mktemp -d)  # put a copy of your opencode.json in $T/cfg/opencode/
XDG_CONFIG_HOME=$T/cfg XDG_DATA_HOME=$T/data XDG_STATE_HOME=$T/state XDG_CACHE_HOME=$T/cache \
  node /tmp/ocv-e2e.js /path/to/git/repo $T/out [connect,attach,subagents,config,background,interrupt,compact]
# Package (vsce needs Node >= 20; VSCodium's bundled node works):
npx @vscode/vsce package --no-dependencies
codium --install-extension opencode-vsc-<version>.vsix --force
```

Or press F5 in this folder to open an Extension Development Host on `/tmp/ocv-smoke-repo`.

## Status

Preview. Tested against opencode 2.6.1 with self-hosted models behind LiteLLM (and against 2.5.0 with OpenAI-compatible GPT models and the Claude Agent provider). Report problems on [GitHub](https://github.com/persis-hsun/opencode-vsc/issues).

## Roadmap

1. **Hardening:** check the UI by hand, render history tool parts, handle reconnects after a server restart.
2. **Review UX:** inline diff decorations per edit (from `session.tool.success` metadata or the `/diff` patch), accept/revert per turn via `session.revert.*`, a checkpoint timeline.
3. **Composer:** `@file` and `@agent` mentions, slash commands from `/api/command`, a queued-message indicator.
4. **Agents:** per-agent token and cost display, auto-commit on finish, a merge-conflict helper.
5. **Policy:** disable opencode's hosted `opencode/*` free models when code must stay on-prem (see below), and a team LiteLLM gateway with per-user keys.

> ⚠️ opencode 2.6 always lists its own hosted `opencode/*` models, which send prompts to opencode.ai. Only your configured default is used unless someone picks one of those in the model menu. Hide or deny them if code must stay on-prem (`policies` with `provider.use` deny in config).
