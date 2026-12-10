import * as vscode from "vscode";
import { ChatPanels, ChatPanelSerializer, PANEL_TYPE } from "./chatView";
import { ClientMcpBridge } from "./clientMcp";
import { ServerManager, type PinnedVersion } from "./server";
import { SessionStore } from "./store";
import { GIT_SCHEME, GitRefContentProvider, WorktreeAgents, type WorktreeAgent } from "./worktrees";

let releaseAll: (() => Promise<void>) | undefined;

export async function activate(ctx: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel("OpenCode");
  const pinned = (ctx.extension.packageJSON as any).opencode as PinnedVersion;
  const server = new ServerManager(log, pinned);
  const store = new SessionStore(() => server.client);
  const worktrees = new WorktreeAgents(ctx, () => server.client, store, log);
  let events: AbortController | undefined;
  let mcp: ClientMcpBridge | undefined;
  let starting: Promise<void> | undefined;

  // The server starts lazily, when the first chat tab opens.
  const ensureServer = () => (starting ??= start());
  const panels = new ChatPanels(ctx, () => server.client, store, worktrees, ensureServer);
  releaseAll = () => panels.releaseAll();

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.text = "$(comment-discussion) OpenCode";
  status.tooltip = "Open an OpenCode chat tab (Ctrl+Alt+O)";
  status.command = "opencodeVsc.open";
  status.show();

  ctx.subscriptions.push(
    log,
    server,
    store,
    worktrees,
    panels,
    status,
    vscode.window.registerWebviewPanelSerializer(PANEL_TYPE, new ChatPanelSerializer(panels)),
    vscode.window.registerTreeDataProvider("opencodeVsc.agents", worktrees),
    vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, new GitRefContentProvider()),
    { dispose: () => events?.abort() },
    { dispose: () => mcp?.dispose() },
  );

  async function start() {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      panels.error = "Open a folder (File → Open Folder) to use OpenCode.";
      panels.scheduleAll(0);
      starting = undefined;
      return;
    }
    try {
      panels.error = undefined;
      status.text = "$(sync~spin) OpenCode";
      const client = await server.start(folder.uri.fsPath);
      panels.serverVersion = server.version;
      events = new AbortController();
      void client.subscribe(
        (e) => {
          store.handle(e);
          worktrees.onEvent(e.type, e.data?.sessionID);
          if (e.type === "permission.asked" && e.data?.sessionID !== panels.activeSessionID()) {
            void vscode.window
              .showInformationMessage(`OpenCode agent needs permission: ${e.data.action} ${e.data.resources?.join(", ")}`, "Show")
              .then((r) => r && panels.open(e.data.sessionID));
          }
          const form = e.type === "form.created" ? e.data?.form : undefined;
          if (form && form.sessionID !== panels.activeSessionID()) {
            const q = form.fields?.[0]?.description ?? form.fields?.[0]?.title ?? form.title;
            void vscode.window
              .showInformationMessage(`OpenCode agent is asking: ${q}`, "Answer")
              .then((r) => r && panels.open(form.sessionID));
          }
          if (["model.updated", "agent.updated", "config.updated", "provider.updated"].includes(e.type)) void panels.refreshCatalog();
        },
        events.signal,
        (ok) => {
          panels.connected = ok;
          status.text = ok ? "$(comment-discussion) OpenCode" : "$(debug-disconnect) OpenCode";
          panels.scheduleAll(0);
        },
      );
      for (const s of await client.listSessions({ directory: folder.uri.fsPath, archived: "false" })) store.upsertInfo(s);
      await panels.refreshCatalog();
      if (vscode.workspace.getConfiguration("opencodeVsc").get<boolean>("exposeIdeTools", true)) {
        mcp = new ClientMcpBridge(client, worktrees, () => panels.activeSessionID(), log);
        mcp.connect();
      }
    } catch (e: any) {
      panels.error = e?.message ?? String(e);
      status.text = "$(error) OpenCode";
      log.appendLine(`[error] ${panels.error}`);
      panels.scheduleAll(0);
      starting = undefined; // allow retry
    }
  }

  function stop() {
    events?.abort();
    mcp?.dispose();
    mcp = undefined;
    server.stop();
    store.reset();
    panels.connected = false;
    starting = undefined;
  }

  const pick = async (): Promise<WorktreeAgent | undefined> => {
    const items = worktrees.list().map((a) => ({ label: a.name, description: `${a.state} · ${a.branch}`, a }));
    return (await vscode.window.showQuickPick(items, { title: "Worktree agent" }))?.a;
  };
  const withAgent = (fn: (a: WorktreeAgent) => unknown) => async (a?: WorktreeAgent) => {
    const target = a ?? (await pick());
    if (target) {
      try {
        await fn(target);
      } catch (e: any) {
        void vscode.window.showErrorMessage(`OpenCode: ${e?.message ?? e}`);
      }
    }
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand("opencodeVsc.open", () => panels.open()),
    vscode.commands.registerCommand("opencodeVsc.openBeside", () => panels.open(undefined, vscode.ViewColumn.Beside)),
    vscode.commands.registerCommand("opencodeVsc.restartServer", async () => {
      stop();
      await ensureServer();
      panels.scheduleAll(0);
    }),
    vscode.commands.registerCommand("opencodeVsc.showLog", () => log.show()),
    vscode.commands.registerCommand("opencodeVsc.background", () => panels.backgroundFocused().catch((e) => vscode.window.showErrorMessage(String(e?.message ?? e)))),
    vscode.commands.registerCommand("opencodeVsc.sendPromptDoc", async (uri?: vscode.Uri) => {
      const doc = uri ? await vscode.workspace.openTextDocument(uri) : vscode.window.activeTextEditor?.document;
      if (!doc) return;
      try {
        await panels.sendPromptDoc(doc);
      } catch (e: any) {
        void vscode.window.showErrorMessage(`OpenCode: ${e?.message ?? e}`);
      }
    }),
    vscode.commands.registerCommand("opencodeVsc.spawnWorktreeAgent", async () => {
      const task = await vscode.window.showInputBox({ title: "Task for the worktree agent", placeHolder: "Implement …", ignoreFocusOut: true });
      if (!task) return;
      try {
        await ensureServer();
        const a = await worktrees.spawn({ task, parentID: panels.activeSessionID() });
        void vscode.window.showInformationMessage(`Spawned ${a.name} on ${a.branch}`, "Open").then((r) => r && panels.open(a.sessionID));
      } catch (e: any) {
        void vscode.window.showErrorMessage(`OpenCode: ${e?.message ?? e}`);
      }
    }),
    vscode.commands.registerCommand("opencodeVsc.agent.open", withAgent((a) => panels.open(a.sessionID))),
    vscode.commands.registerCommand(
      "opencodeVsc.agent.openWorktree",
      withAgent((a) => vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(a.worktree), { forceNewWindow: true })),
    ),
    vscode.commands.registerCommand("opencodeVsc.agent.diff", withAgent((a) => worktrees.showDiff(a))),
    vscode.commands.registerCommand("opencodeVsc.agent.merge", withAgent((a) => worktrees.merge(a))),
    vscode.commands.registerCommand("opencodeVsc.agent.discard", withAgent((a) => worktrees.discard(a))),
  );
}

/** Release session ownership so other endpoints don't see a stale "active in …" banner. */
export async function deactivate() {
  await releaseAll?.().catch(() => undefined);
}
