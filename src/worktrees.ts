// Worktree-isolated subagents.
//
// Flow (opencode 2.5 primitives):
//   1. POST /api/worktree            -> detached worktree under opencode's data dir
//   2. git switch -c ocv/<name>      -> give it a branch we can merge later
//   3. POST /api/session {parentID}  -> child session; opencode delivers the child's final
//                                       reply to the parent as <background-result kind="subagent">
//   4. POST /api/session/:id/move    -> run the child inside the worktree
//   5. POST /api/session/:id/prompt  -> start work
// The extension tracks these in workspaceState and offers diff / merge / discard.
import * as cp from "child_process";
import * as path from "path";
import * as vscode from "vscode";
import type { OpencodeClient } from "./client";
import type { SessionStore } from "./store";

export interface WorktreeAgent {
  sessionID: string;
  parentID?: string;
  name: string;
  task: string;
  branch: string;
  baseCommit: string;
  worktree: string;
  repoRoot: string;
  projectID: string;
  created: number;
  state: "running" | "done" | "failed" | "merged" | "discarded";
}

const STATE_KEY = "opencodeVsc.worktreeAgents";

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    cp.execFile("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(`git ${args.join(" ")}: ${stderr || err.message}`)) : resolve(stdout),
    ),
  );
}

function slug(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "agent"
  );
}

export class WorktreeAgents implements vscode.TreeDataProvider<WorktreeAgent>, vscode.Disposable {
  private agents: WorktreeAgent[];
  private emitter = new vscode.EventEmitter<WorktreeAgent | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private ctx: vscode.ExtensionContext,
    private client: () => OpencodeClient | undefined,
    private store: SessionStore,
    private log: vscode.OutputChannel,
  ) {
    this.agents = ctx.workspaceState.get<WorktreeAgent[]>(STATE_KEY, []);
  }

  list() {
    return this.agents;
  }

  private save() {
    void this.ctx.workspaceState.update(STATE_KEY, this.agents);
    this.emitter.fire(undefined);
  }

  /** Called from the event stream to keep agent status current. */
  onEvent(type: string, sessionID: string | undefined) {
    const a = sessionID && this.agents.find((x) => x.sessionID === sessionID);
    if (!a || (a.state !== "running" && a.state !== "done" && a.state !== "failed")) return;
    if (type === "session.execution.started") a.state = "running";
    else if (type === "session.execution.succeeded" || type === "session.idle") a.state = "done";
    else if (type === "session.execution.failed" || type === "session.execution.interrupted") a.state = "failed";
    else return;
    this.save();
  }

  async spawn(opts: { task: string; name?: string; parentID?: string; agent?: string }): Promise<WorktreeAgent> {
    const c = this.client();
    if (!c) throw new Error("opencode server not running");
    const max = vscode.workspace.getConfiguration("opencodeVsc").get<number>("maxConcurrentAgents", 4);
    if (this.agents.filter((a) => a.state === "running").length >= max)
      throw new Error(`Concurrency limit reached (${max} running worktree agents).`);

    const loc = await c.location();
    const repoRoot = loc.project.directory;
    const name = `${slug(opts.name ?? opts.task)}-${Date.now().toString(36).slice(-4)}`;
    const branch = `ocv/${name}`;
    const baseCommit = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();

    const wt = await c.createWorktree({ projectID: loc.project.id, name });
    await git(wt.directory, ["switch", "-c", branch]);
    this.log.appendLine(`[worktree] ${wt.directory} on ${branch} (base ${baseCommit.slice(0, 8)})`);

    const session = await c.createSession({
      title: `⎇ ${opts.name ?? opts.task.slice(0, 60)}`,
      parentID: opts.parentID,
      agent: opts.agent,
      directory: opts.parentID ? undefined : wt.directory,
    });
    if (opts.parentID) await c.moveSession(session.id, wt.directory);
    this.store.upsertInfo({ ...session, location: { directory: wt.directory } });

    const agent: WorktreeAgent = {
      sessionID: session.id,
      parentID: opts.parentID,
      name,
      task: opts.task,
      branch,
      baseCommit,
      worktree: wt.directory,
      repoRoot,
      projectID: loc.project.id,
      created: Date.now(),
      state: "running",
    };
    this.agents.unshift(agent);
    this.save();

    await c.prompt(session.id, {
      text:
        `${opts.task}\n\n` +
        `<worktree-context>You are working in an isolated git worktree at ${wt.directory} on branch ${branch}. ` +
        `Only modify files inside it. When finished, commit your changes on this branch with a descriptive message ` +
        `and reply with a concise summary of what you changed and anything left undone.</worktree-context>`,
    });
    return agent;
  }

  /** Files changed on the agent branch (committed + uncommitted) relative to its base. */
  async changedFiles(a: WorktreeAgent): Promise<{ status: string; file: string }[]> {
    await git(a.worktree, ["add", "-A", "--intent-to-add"]).catch(() => undefined);
    const out = await git(a.worktree, ["diff", "--name-status", a.baseCommit]);
    return out
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [status, ...rest] = l.split("\t");
        return { status, file: rest[rest.length - 1] };
      });
  }

  async showDiff(a: WorktreeAgent) {
    const files = await this.changedFiles(a);
    if (!files.length) return void vscode.window.showInformationMessage(`${a.name}: no changes yet.`);
    const pick = await vscode.window.showQuickPick(
      files.map((f) => ({ label: f.file, description: f.status, f })),
      { title: `${a.branch}: ${files.length} changed file(s)` },
    );
    if (!pick) return;
    const left = vscode.Uri.from({ scheme: GIT_SCHEME, path: "/" + pick.f.file, query: JSON.stringify({ cwd: a.worktree, ref: a.baseCommit }) });
    const right = vscode.Uri.file(path.join(a.worktree, pick.f.file));
    await vscode.commands.executeCommand("vscode.diff", left, right, `${pick.f.file} (${a.branch})`);
  }

  async merge(a: WorktreeAgent) {
    const files = await this.changedFiles(a);
    const ok = await vscode.window.showWarningMessage(
      `Merge ${a.branch} (${files.length} file(s)) into the current branch of ${a.repoRoot}?`,
      { modal: true },
      "Merge",
    );
    if (ok !== "Merge") return;
    const dirty = (await git(a.worktree, ["status", "--porcelain"])).trim();
    if (dirty) {
      await git(a.worktree, ["add", "-A"]);
      await git(a.worktree, ["commit", "-m", `agent ${a.name}: ${a.task.split("\n")[0].slice(0, 60)}`]);
    }
    try {
      await git(a.repoRoot, ["merge", "--no-ff", "--no-edit", a.branch]);
    } catch (e: any) {
      void vscode.window.showErrorMessage(`Merge failed (resolve in Source Control): ${e.message}`);
      return;
    }
    a.state = "merged";
    this.save();
    const rm = await vscode.window.showInformationMessage(`Merged ${a.branch}. Remove the worktree?`, "Remove", "Keep");
    if (rm === "Remove") await this.removeWorktree(a, false);
  }

  async discard(a: WorktreeAgent) {
    const ok = await vscode.window.showWarningMessage(
      `Discard worktree ${a.name}? This deletes ${a.worktree} and branch ${a.branch}.`,
      { modal: true },
      "Discard",
    );
    if (ok !== "Discard") return;
    await this.client()?.interrupt(a.sessionID).catch(() => undefined);
    await this.removeWorktree(a, true);
    a.state = "discarded";
    this.save();
  }

  private async removeWorktree(a: WorktreeAgent, deleteBranch: boolean) {
    const c = this.client();
    if (c) await c.removeWorktree({ projectID: a.projectID, directory: a.worktree, force: true });
    else await git(a.repoRoot, ["worktree", "remove", "--force", a.worktree]);
    if (deleteBranch) await git(a.repoRoot, ["branch", "-D", a.branch]).catch(() => undefined);
    this.agents = this.agents.filter((x) => x !== a);
    this.save();
  }

  // ---- TreeDataProvider ---------------------------------------------------
  getTreeItem(a: WorktreeAgent): vscode.TreeItem {
    const item = new vscode.TreeItem(a.name, vscode.TreeItemCollapsibleState.None);
    const icon = { running: "sync~spin", done: "check", failed: "error", merged: "git-merge", discarded: "trash" }[a.state];
    item.iconPath = new vscode.ThemeIcon(icon);
    item.description = `${a.state} · ${a.branch}`;
    item.tooltip = new vscode.MarkdownString(`**${a.branch}**\n\n${a.task}\n\n\`${a.worktree}\``);
    item.contextValue = "worktreeAgent";
    item.command = { command: "opencodeVsc.agent.open", title: "Open", arguments: [a] };
    return item;
  }

  getChildren(el?: WorktreeAgent) {
    return el ? [] : this.agents;
  }

  dispose() {
    this.emitter.dispose();
  }
}

/** Serves file contents at a git ref for the left side of diffs. */
export const GIT_SCHEME = "ocv-git";
export class GitRefContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { cwd, ref } = JSON.parse(uri.query);
    try {
      return await git(cwd, ["show", `${ref}:${uri.path.slice(1)}`]);
    } catch {
      return ""; // added file
    }
  }
}
