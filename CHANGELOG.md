# Changelog

## 0.12.2

- **Easier-to-read transcripts.** Each block now has a dot in a left gutter, like a timeline: a plain dot for the assistant's replies, the status light for tool calls (glowing green while running, red on error) and a hollow dot for thinking. Tool calls and thinking are dimmer and grouped tightly, so the replies stand out.
- Back-to-back thinking shows as one **Thought** row (**Thinking…** while it streams), and it only opens when there is text to show. Thinking text is no longer in a monospace font.
- Tool calls read as a short label plus what they act on, for example **Bash** `pytest -q` or **Read** `src/loader.py`, with paths relative to the workspace. Hover to see the full command and its description; the open and diff links appear on hover. An expanded shell call shows the command itself instead of JSON.
- **The message box floats over the conversation**, which fades out as it scrolls behind and beside the box instead of ending at a line. The subagents button, background jobs and the context meter are now inside the box, along its bottom edge.

## 0.12.1

- Fixed: **the context bar measured against the wrong limit for some models.** opencode 2.6 compacts based on a model's input limit when it has one that is smaller than its context window (for example GPT models with long-context pricing, or OpenCode Zen's Big Pickle: 200k context, 160k input). The bar and the subagent diagram used the full context window, so they could read well under 100% when the context was already full and opencode was about to compact. They now use the same limit opencode does.

## 0.12.0

- **Requires opencode 2.6.x.** The extension is now built and tested against opencode 2.6.1 and no longer starts with 2.5.x. Update with `opencode upgrade`, then run `opencode service restart` so the background service (shared with the TUI) runs the new version too. (To keep using 2.5 for now, stay on 0.11.4, or turn off `opencodeVsc.enforceVersion` at your own risk.)
- `/background` is now marked as a VS Code command in the slash menu: the opencode 2.6 TUI no longer has it as a slash command, only as a key binding. It works as before.

## 0.11.4

- Fixed: **Save in Configure subagents could silently do nothing.** When a changed subagent wasn't valid yet (a new one without a description, or a name with a space or dot), Save was disabled, but it looked exactly like an enabled button and the reason was only in a tooltip. Save now always responds: it jumps to the subagent that needs fixing and says what's wrong, and the problem is shown under the field and marked in the list. Disabled buttons now look disabled throughout the panel.
- Fixed: unsaved subagent edits were thrown away by Esc (including Esc on the model, effort or mode dropdown, which now only closes the dropdown), by clicking outside the dialog, or by the mouse's back button. With unsaved changes, these now ask whether to discard them.
- Fixed: **background jobs that could never be stopped.** A job stayed listed as running forever if the server never reported its end, for example after restarting the service or a dropped connection, and Cancel did nothing because opencode had already forgotten it. The jobs list is now checked against opencode (when reconnecting, every few seconds while jobs are running, and after Cancel), so jobs that are gone disappear. If opencode still reports a job as running after you cancel it, you're told so.
- Background subagents in the jobs list now have a **Cancel** button.

## 0.11.3

- Fixed: session history showed sessions from other projects. On the shared service, any session that was active while a window was open (for example one running in the TUI from your home folder) got added to that window's history. Now a window only takes in sessions from its own folders, plus subagents of those, as intended in 0.11.0.

## 0.11.2

- **Recent models, shared with the TUI.** The model menu now starts with a **Recent** group, the same list the opencode TUI shows (it lives in opencode's `model.json`). Picking a model in either one moves it to the top in both; changing only the effort level doesn't. As in the TUI, a recent model is listed only under Recent, with its provider shown next to it.
- **New sessions start with the model you used last**, here or in the TUI, at the effort level last used with that model (each model's level is remembered, shared with the TUI). Before, they started with opencode's default model. The `opencodeVsc.model` setting and a model set on the agent still take priority.
- The model picker no longer lists models opencode marks as deprecated, matching the TUI. Claude Agent in particular keeps every model `claude` has ever offered; the old ones no longer crowd the list (or show up twice under the same name).
- The model list now also refreshes when a plugin or integration changes, so it no longer lags after one reloads.

## 0.11.1

- **No more "Take over" on the shared service.** With opencode's background service (the default), a session can be open in several windows at once and you can work in any of them; opening it elsewhere no longer stops a run in progress. The lock, the read-only banner and Take over remain only for `serverMode: "window"` and `serverUrl`, where separate servers could otherwise drive the same session.
- Fixed: "This session was changed outside this tab… Reloaded." appeared now and then when nothing had changed. On the shared service the tab no longer watches the database for outside changes, since they arrive as events; instead, the open sessions are re-fetched quietly whenever the connection to the server comes back.

## 0.11.0

- **One shared server, and work keeps going when a window closes.** The extension now uses opencode's background service, the same per-user server the opencode CLI and TUI use, instead of starting a server per window. All windows share it, closing or reloading a window no longer stops anything, and subagents carry on; reopen the session to see their progress. The extension starts the service if it isn't running, reconnects if it restarts, and follows it if its port changes.
- A window only shows sessions from its own folders (and their subagents), and only asks for permissions for those, even though the service reports sessions from every window and the TUI.
- **OpenCode: Restart Server** now asks whether to reconnect this window or restart the service, and warns that restarting stops runs in every window and the TUI.
- New setting `opencodeVsc.serverMode`: `service` (default) or `window` for the previous private server per window. `opencodeVsc.serverUrl` still takes priority.

## 0.10.2

- Going back from a subagent's transcript returns the conversation to where you left it (or to the end, if you were following it or that part is gone), instead of sometimes jumping to the top. Each subagent page also remembers its place.

## 0.10.1

- Much less lag with many subagents, especially over Remote-SSH: each update to a tab now carries only what changed (the items that changed, plus model, agent and session lists only when they change) instead of the whole conversation and the open subagent page. With 8–12 subagents streaming this cut traffic to the tab from 1.4–3.6 MB/s to 45–100 KB/s. Clicks, page switches and replies no longer wait behind that backlog, and the tab redraws only the transcript items that changed.
- Fixed: a subagent (or session) whose run was cut off by a window reload, extension update or server crash kept showing **Working…** for good, and Stop did nothing because nothing was running. The extension now checks with opencode which sessions are really running (when you open a session or subagent, every 10 s, and after Stop) and marks the cut-off ones as interrupted with a note. Sessions driven by another window are left alone, since its server may still be running them.
- Always-visible compaction indicator: while opencode compacts, the context meter under the input becomes a **Compacting context…** pill, and the input explains that a message sent now is queued.
- Large subagent trees no longer slow things down:
  - Opening a subagent's transcript goes first: the background lookups for the other subagents (context sizes, nested subagent lists) run two at a time and wait while it loads.
  - A tab re-sends its state at full speed only for its own conversation or the subagent page it shows; subagent changes update it a few times a second, unrelated sessions once a second. With 20 subagents streaming, the main tab is re-sent about 3× less often.
  - ⚙ Configure opens at once: the subagent configuration is fetched when the Subagents box opens and shown from there, then refreshed quietly (never over edits you've started).

## 0.10.0

First Open VSX release. The extension ID is now `persis-hsun.opencode-vsc`; uninstall the old `local.opencode-vsc` build first.

- Marked as unofficial; new icon, store metadata and README.
- Subagent diagram shows each subagent's context use instead of "working"/"idle", and the subagent page shows its context too.
- Subagents waiting on their own background work show **waiting** and keep the green light.
- Subagent pill: "N active" while anything is working or waiting, otherwise just a grey light. The diagram header counts working, waiting, idle and failed separately.
- Compaction shows as **Compacting context…** with the summary streaming in, then a collapsible **Context compacted** card.
- **Move to background** button sits under the running tool card.
- Faster subagent pages and configuration: context sizes come from each subagent's newest messages instead of its whole history, histories are never fetched twice at once, and reads time out after a minute.
- Fixed: saving a Markdown subagent rewrote unchanged frontmatter lines (`mode: subagent` became `mode: "subagent"`); unchanged lines and instructions now stay exactly as written.
- Fixed: every transcript load made an extra, empty history request.
- Fixed: pinned prompts could stack, leaving the bottom of an earlier, longer prompt showing under a shorter later one. Each prompt now stays pinned only while its own answer is on screen, then scrolls away.
- README: how to allow nested subagents (`experimental.subagent_depth`).
- Smaller download (minified build).

## 0.9.1
Markdown and symlinked subagent definitions, actionable `/mcps` list (click a failed server to retry), transcript scroll fix, background jobs list shows only running jobs.

## 0.9.0
Reasoning-effort slider, subagent configuration editor, background jobs grouped by subagent, `/connect` fix for integrations without a key.

## 0.8.1
Same status dots for tool calls and subagents (green while running, grey when done, red when failed).

## 0.8.0
Move running tasks to the background; background jobs list.

## 0.7.0
File and image attachments (including drag and drop over Remote-SSH); session folder shown beside the title.

## 0.6.x
Subagent tree diagram, history dropdown, prompt pinning, tab status, context counter, copy buttons, and the first release (0.6.0).
