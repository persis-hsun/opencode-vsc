# Changelog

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
