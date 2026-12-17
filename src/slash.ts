// Slash commands, mirroring the opencode 2.6.1 TUI menu (the `slash: {name}` entries of its commands).
// Server-defined commands (init, review, goal, plus custom ones from config) are
// fetched live from GET /api/command and merged in. Regenerate this list when bumping opencode.
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { OpencodeClient } from "./client";
import type { Completion, ModelOption, SlashCommand } from "./protocol";

type Builtin = Omit<SlashCommand, "source">;

/**
 * `run`:
 *   "ui"   – handled in the webview (pickers, history, new tab state)
 *   "host" – handled by the extension host (ChatPanel.runSlash)
 *   "cli"  – exists in the opencode CLI but has no VS Code equivalent yet (shown greyed)
 */
export const BUILTIN_COMMANDS: Builtin[] = [
  { name: "agents", description: "Switch mode (build ↔ plan)", run: "ui" },
  { name: "btw", description: "One-shot answer from the session's context without adding to the conversation", args: true, run: "host" },
  { name: "cd", description: "Change working directory", args: true, run: "host" },
  { name: "clear", description: "Clear session", run: "ui" },
  { name: "compact", description: "Compact session", run: "host" },
  { name: "connect", description: "Connect a model provider (API key or login)", aliases: ["login", "auth"], run: "host" },
  { name: "copy", description: "Copy last assistant message", run: "host" },
  { name: "debug", description: "View debug info", run: "host" },
  { name: "diff", description: "Open diff viewer", run: "host" },
  { name: "editor", description: "Open editor", args: false, run: "host" },
  { name: "exit", description: "Exit the app", aliases: ["quit", "q"], run: "host" },
  { name: "export", description: "Export session transcript", run: "host" },
  { name: "find", description: "Find in session", run: "ui" },
  { name: "fork", description: "Fork session", run: "host" },
  { name: "help", description: "Help", run: "ui" },
  { name: "highlights", description: "Show release highlights", run: "host" },
  { name: "mcps", description: "MCP servers", run: "host" },
  { name: "models", description: "Switch model", run: "ui" },
  { name: "new", description: "New session", run: "ui" },
  { name: "open", description: "Open session or project", aliases: ["projects", "project"], run: "ui" },
  { name: "pair", description: "Pair device", aliases: ["web"], run: "host" },
  { name: "plugins", description: "Plugins", run: "host" },
  { name: "redo", description: "Redo", run: "host" },
  { name: "reload", description: "Reload configuration", run: "host" },
  { name: "rename", description: "Rename session", args: true, run: "host" },
  { name: "restart", description: "Restart service", run: "host" },
  { name: "sessions", description: "Switch session", aliases: ["resume", "continue"], run: "ui" },
  { name: "settings", description: "Open settings", run: "host" },
  { name: "skills", description: "Skills", run: "host" },
  { name: "stats", description: "Usage statistics", run: "host" },
  { name: "status", description: "View status", run: "host" },
  { name: "terminal", description: "New terminal", run: "host" },
  { name: "themes", description: "Switch theme", run: "host" },
  { name: "timeline", description: "Jump to message", run: "host" },
  { name: "undo", description: "Undo previous message", run: "host" },
  { name: "update", description: "Update OpenCode", run: "host" },
  { name: "usage", description: "View usage", run: "host" },
  { name: "variants", description: "Switch model variant", aliases: ["thinking", "effort"], run: "host" },
  { name: "worktrees", description: "Manage workspaces", run: "host" },
  // Extension-specific (the TUI has no /background, only a keybinding for the same thing)
  { name: "background", description: "Move running tools (shell commands, subagent waits) to the background", aliases: ["bg"], run: "host" },
  { name: "worktree", description: "Run a task as a subagent in an isolated git worktree", args: true, run: "host" },
  { name: "delete", description: "Delete this session (or archive it)", aliases: ["rm"], run: "host" },
];

const EXTENSION_ONLY = new Set(["background", "worktree", "delete"]);

export function mergeCommands(server: { name: string; description?: string }[]): SlashCommand[] {
  const out: SlashCommand[] = BUILTIN_COMMANDS.map((c) => ({ ...c, source: EXTENSION_ONLY.has(c.name) ? "extension" : "cli" }));
  for (const s of server) {
    if (out.some((c) => c.name === s.name)) continue;
    out.push({ name: s.name, description: s.description ?? "", args: true, run: "server", source: "server" });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Fixed argument choices for commands whose arguments are a known set of words. */
const STATIC_ARGS: Record<string, [string, string][]> = {
  automation: [
    ["create", "Create an automation (prompt, script or shell command on a schedule or event)"],
    ["list", "List this project's automations"],
    ["pause", "Pause an automation"],
    ["resume", "Resume a paused automation"],
    ["delete", "Delete an automation"],
  ],
};

interface CompleteCtx {
  cwd: string;
  commands: SlashCommand[];
  client?: OpencodeClient;
  sessionID?: string;
  models: ModelOption[];
  current?: { providerID: string; id: string };
}

/** Suggestions for the argument typed so far after "/<name> ". */
export async function completeArgs(name: string, arg: string, ctx: CompleteCtx): Promise<Completion[]> {
  const cmd = ctx.commands.find((c) => c.name === name || c.aliases?.includes(name));
  if (!cmd) return [];
  const prefixFilter = (items: Completion[]) => {
    const q = arg.trim().toLowerCase();
    return items.filter((i) => i.value.toLowerCase().startsWith(q));
  };

  if (cmd.name === "cd") return completeDirectory(arg, ctx.cwd);

  if (STATIC_ARGS[cmd.name]) return prefixFilter(STATIC_ARGS[cmd.name].map(([v, d]) => ({ value: v, label: v, description: d })));

  // Server commands describe their arguments as "[a|b|c]" in the description, e.g. /review, /goal.
  const bracket = /\[([^\]]+\|[^\]]+)\]/.exec(cmd.description);
  if (bracket) {
    const words = bracket[1].split("|").map((w) => w.trim()).filter(Boolean);
    const items: Completion[] = words.map((w) => ({ value: w, label: w }));
    if (cmd.name === "review" && /^branch\b/.test(arg) && ctx.client) {
      // "/review branch <name>": suggest local branches.
      const r = await ctx.client.request<any>("GET", "/api/vcs/branch").catch(() => null);
      const branches = ((r?.data ?? r ?? []) as any[]).map((b) => (typeof b === "string" ? b : b.name)).filter(Boolean);
      const q = arg.replace(/^branch\s*/, "");
      return branches.filter((b) => b.startsWith(q)).slice(0, 50).map((b) => ({ value: `branch ${b}`, label: b, description: "branch" }));
    }
    return prefixFilter(items);
  }
  return [];
}

/** Directory completion like the opencode CLI's /cd: list child directories, keep a trailing "/". */
async function completeDirectory(arg: string, cwd: string): Promise<Completion[]> {
  const expanded = arg.startsWith("~") ? path.join(os.homedir(), arg.slice(1)) : arg;
  const slash = expanded.lastIndexOf("/");
  const dirPart = slash >= 0 ? expanded.slice(0, slash + 1) : "";
  const prefix = slash >= 0 ? expanded.slice(slash + 1) : expanded;
  const base = path.resolve(cwd, dirPart || ".");
  let entries: import("fs").Dirent[];
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const shownDir = slash >= 0 ? arg.slice(0, arg.lastIndexOf("/") + 1) : "";
  const out: Completion[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() && !(e.isSymbolicLink() && (await fs.stat(path.join(base, e.name)).then((s) => s.isDirectory(), () => false)))) continue;
    if (e.name.startsWith(".") && !prefix.startsWith(".")) continue;
    if (!e.name.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    out.push({ value: `${shownDir}${e.name}/`, label: `${e.name}/`, partial: true });
    if (out.length >= 100) break;
  }
  return out;
}
