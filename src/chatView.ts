// Chat UI as editor tabs (like Claude Code): each tab is a WebviewPanel bound to one session.
import * as crypto from "crypto";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { ModelRef, OpencodeClient } from "./client";
import { loadAgentConfig, saveAgentConfig } from "./agentConfig";
import { MAX_ATTACHMENT_BYTES, parseUri, resolveUris, toWire } from "./attachments";
import type { AgentOption, Attachment, HostToWebview, ModelOption, StateMessage, SlashCommand, WebviewToHost } from "./protocol";
import { claim, ownerOf, release } from "./ownership";
import type { Ownership } from "./protocol";
import { buildAgentTree, descendantIDs } from "./agentTree";
import { ModelPrefs } from "./modelPrefs";
import { stateDir } from "./server";
import { StateEncoder } from "./stateDelta";
import { completeArgs, mergeCommands } from "./slash";
import type { SessionStore } from "./store";
import type { WorktreeAgents } from "./worktrees";

export const PANEL_TYPE = "opencodeVsc.chatPanel";

/** Shared state + panel registry. */
export class ChatPanels implements vscode.Disposable {
  connected = false;
  error?: string;
  serverVersion?: string;
  models: ModelOption[] = [];
  agents: AgentOption[] = [];
  /** Models set on agents in opencode's config (agent id -> model); these beat the last-used model. */
  agentModels = new Map<string, ModelRef>();
  defaultModel?: { providerID: string; id: string };
  commands: SlashCommand[] = mergeCommands([]);
  /** Recently used models, shared with the opencode TUI (its model.json). */
  readonly modelPrefs = new ModelPrefs(stateDir(), () => this.scheduleAll(0));
  private panels = new Set<ChatPanel>();
  /** Untitled "/editor" prompt documents -> the tab that opened them. */
  readonly promptDocs = new Map<string, ChatPanel>();
  private lastFocused?: ChatPanel;
  private disposables: vscode.Disposable[] = [];

  constructor(
    readonly ctx: vscode.ExtensionContext,
    readonly client: () => OpencodeClient | undefined,
    readonly store: SessionStore,
    readonly worktrees: WorktreeAgents,
    /** Ensures the server is running; called before the first panel needs it. */
    readonly ensureServer: () => Promise<void>,
    /**
     * True when connected to opencode's shared background service. Every window, the CLI and the
     * TUI then go through one server and see the same events, so tabs don't lock sessions (see
     * ownership.ts) and don't watch the database for changes made elsewhere.
     */
    readonly shared: () => boolean = () => false,
  ) {
    this.modelPrefs.start();
    this.disposables.push(
      this.modelPrefs,
      // Each tab updates as fast as the change matters to it (see ChatPanel.sessionChanged).
      store.onDidChange((id) => {
        for (const p of this.panels) p.sessionChanged(id);
      }),
    );
  }

  /** Ctrl+B in a chat tab: background the focused tab's running tools. */
  async backgroundFocused() {
    await this.lastFocused?.moveToBackground();
  }

  /** Session of the most recently focused tab (fallback parent for IDE tool calls). */
  activeSessionID(): string | undefined {
    return this.lastFocused?.sessionID;
  }

  /** Open a new tab, or focus the tab already showing `sessionID`. */
  async open(sessionID?: string, column?: vscode.ViewColumn): Promise<ChatPanel> {
    // Default: the editor group that currently has focus (also when it's an OpenCode tab),
    // so new chats open as another tab in the same frame instead of splitting.
    column ??= vscode.window.tabGroups.activeTabGroup?.viewColumn ?? vscode.ViewColumn.Active;
    if (sessionID) {
      const existing = [...this.panels].find((p) => p.sessionID === sessionID);
      if (existing) {
        existing.panel.reveal();
        return existing;
      }
    }
    const panel = vscode.window.createWebviewPanel(PANEL_TYPE, "OpenCode", column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.ctx.extensionUri, "dist")],
    });
    return this.adopt(panel, sessionID);
  }

  /** Wire up a panel (new, or restored by the serializer after reload). */
  adopt(panel: vscode.WebviewPanel, sessionID?: string, token?: string): ChatPanel {
    const p = new ChatPanel(this, panel, sessionID, token);
    this.panels.add(p);
    this.lastFocused = p;
    panel.onDidChangeViewState(() => panel.active && (this.lastFocused = p));
    panel.onDidDispose(() => {
      p.disposeTab();
      this.panels.delete(p);
      if (this.lastFocused === p) this.lastFocused = [...this.panels].pop();
    });
    void this.ensureServer().then(async () => {
      if (p.sessionID) await p.selectSession(p.sessionID).catch(() => undefined);
      p.schedule(0);
    });
    return p;
  }

  async refreshCatalog(attempt = 0) {
    const c = this.client();
    if (!c) return;
    // The model catalog loads asynchronously after a location boots; early calls return null.
    if (attempt < 10) {
      const def = await c.defaultModel().catch(() => null);
      if (!def) return void setTimeout(() => void this.refreshCatalog(attempt + 1), 500);
    }
    const [models, agents, def, serverCmds] = await Promise.all([
      c.models(),
      c.agents(),
      c.defaultModel().catch(() => null),
      c.commands().catch(() => []),
    ]);
    this.commands = mergeCommands(serverCmds);
    this.models = models
      // Deprecated models are hidden like the TUI does: e.g. Claude Agent keeps every model it has
      // ever seen in its catalog and marks the ones `claude` no longer offers as deprecated.
      .filter((m) => m.enabled !== false && m.status !== "deprecated" && (m.type ?? "chat") === "chat" && !/embed|bge-|rerank/i.test(`${m.id} ${m.modelID ?? ""}`))
      .map((m) => ({ providerID: m.providerID, id: m.id, name: m.name ?? m.id, variants: (m.variants ?? []).map((v: any) => v.id), context: usableContext(m.limit), input: m.capabilities?.input }));
    this.agents = agents.filter((a) => !a.hidden).map((a) => ({ id: a.id, name: a.name ?? a.id, mode: a.mode, description: a.description }));
    this.agentModels = new Map(
      agents.filter((a) => a.model?.providerID && a.model?.id).map((a) => [a.id, { providerID: a.model.providerID, id: a.model.id, ...(a.model.variant ? { variant: a.model.variant } : {}) }]),
    );
    this.defaultModel = def ? { providerID: def.providerID, id: def.id } : undefined;
    this.scheduleAll(0);
  }

  /** "/editor": send the prompt document's text to the tab that opened it. */
  async sendPromptDoc(doc: vscode.TextDocument) {
    const p = this.promptDocs.get(doc.uri.toString());
    if (!p) throw new Error("This document is not an OpenCode prompt.");
    const text = doc.getText().trim();
    if (!text) throw new Error("The prompt is empty.");
    await p.sendText(text);
    this.promptDocs.delete(doc.uri.toString());
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
    p.panel.reveal();
  }

  /**
   * The event stream reconnected: events sent while it was down are lost, so re-fetch what the
   * tabs show. Quiet: nothing changed outside the tab that the user needs to know about.
   */
  async resync() {
    const ids = new Set<string>();
    for (const p of this.panels) for (const id of p.shownSessions()) ids.add(id);
    await Promise.all([...ids].map((id) => this.store.reload(id).catch(() => undefined)));
    this.scheduleAll(0);
  }

  /** Release ownership of every open tab (extension shutdown). */
  async releaseAll() {
    await Promise.all([...this.panels].map((p) => p.releaseOwnership()));
  }

  /** True if a token belongs to one of this window's tabs. */
  isOurToken(token: string) {
    return [...this.panels].some((p) => p.token === token);
  }

  /** A session was deleted/archived from a tab: reset every tab in this window that shows it. */
  sessionGone(id: string, how: "deleted" | "archived", by: ChatPanel) {
    if (how === "deleted") this.store.forget(id);
    for (const p of this.panels) if (p.showsSession(id)) void p.sessionGone(how, p === by);
    this.scheduleAll(0);
  }

  scheduleAll(delay = 40) {
    for (const p of this.panels) p.schedule(delay);
  }

  dispose() {
    for (const p of this.panels) p.panel.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

/** Commands that read or open things; they don't need ownership. Everything else does. */
const READ_ONLY_COMMANDS = new Set([
  "btw", "copy", "debug", "diff", "export", "fork", "help", "highlights", "mcps", "pair", "plugins", "settings",
  "skills", "stats", "status", "terminal", "themes", "timeline", "usage", "worktrees", "exit", "reload", "restart",
  "connect", "update", "editor",
]);

export class ChatPanel {
  private pending?: NodeJS.Timeout;
  private pendingDue = 0;
  readonly token: string;
  ownership: Ownership = { state: "none" };
  private pendingAgent?: string;
  /** Model picked before the tab has a session; applied when the first message creates it. */
  private pendingModel?: ModelRef;
  /** Subagent session shown in this tab (read-only view; ownership stays with sessionID). */
  private viewID?: string;
  /** A "loadAgentContexts" round is running. */
  private loadingContexts = false;
  private poller: NodeJS.Timeout;
  private lastSeenUpdated?: number;
  private lastOwnWrite = 0;
  private polling = false;
  private lastReconcile = 0;
  private encoder = new StateEncoder();

  constructor(
    private host: ChatPanels,
    readonly panel: vscode.WebviewPanel,
    public sessionID?: string,
    token?: string,
  ) {
    this.token = token ?? crypto.randomUUID();
    this.poller = setInterval(() => void this.poll(), 1000);
    const dist = vscode.Uri.joinPath(host.ctx.extensionUri, "dist");
    this.setTabStatus("idle");
    panel.webview.options = { enableScripts: true, localResourceRoots: [dist] };
    const nonce = crypto.randomBytes(16).toString("base64");
    const js = panel.webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.js"));
    const css = panel.webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.css"));
    panel.webview.html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${panel.webview.cspSource} data:; font-src ${panel.webview.cspSource};">
<link rel="stylesheet" href="${css}"></head><body><div id="root"></div>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
    panel.webview.onDidReceiveMessage((m: WebviewToHost) => void this.onMessage(m).catch((e) => fail(e)));
    panel.onDidChangeViewState(() => {
      // Looking at the tab acknowledges "done".
      if (panel.active) this.unseenDone = false;
      if (panel.visible) this.schedule(0);
    });
  }

  private tabStatus: TabStatus | undefined;
  private wasWorking = false;
  private unseenDone = false;

  /** Editor-tab icon: spinner while generating, amber dot when input is needed, green dot when done (until viewed). */
  private setTabStatus(status: TabStatus) {
    if (status === this.tabStatus) return;
    this.tabStatus = status;
    const m = (f: string) => vscode.Uri.joinPath(this.host.ctx.extensionUri, "media", f);
    this.panel.iconPath =
      status === "idle" ? { light: m("icon-light.svg"), dark: m("icon-dark.svg") } : m(`tab-${status}.svg`);
  }

  private computeTabStatus(): TabStatus {
    const h = this.host;
    if (!this.sessionID) return "idle";
    const ids = [this.sessionID, ...descendantIDs(h.store, this.sessionID)];
    const needsAction = ids.some((id) =>
      h.store.get(id)?.items.some((i) => (i.kind === "permission" || i.kind === "form") && i.state === "pending"),
    );
    const working = ids.some((id) => h.store.get(id)?.busy);
    if (this.wasWorking && !working && !this.panel.active) this.unseenDone = true;
    if (working) this.unseenDone = false;
    this.wasWorking = working;
    if (needsAction) return "action";
    if (working) return "working";
    return this.unseenDone ? "done" : "idle";
  }

  schedule(delay = 40) {
    const due = Date.now() + delay;
    // A pending later update is replaced by a sooner one (never the other way round).
    if (this.pending && this.pendingDue <= due) return;
    if (this.pending) clearTimeout(this.pending);
    this.pendingDue = due;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.post();
    }, delay);
  }

  /**
   * A session changed. Re-sending this tab's state costs the whole transcript, so only its own
   * conversation and the subagent page it shows update at full speed; its subagents (diagram,
   * status lights, jobs) a few times a second; unrelated sessions (the history list) once a second.
   * Without this, many streaming subagents kept every tab busy re-sending and delayed opening one.
   */
  sessionChanged(id: string | undefined) {
    if (!id || id === this.sessionID || id === this.viewID) return this.schedule(40);
    if (this.sessionID && this.isBelow(id, this.sessionID)) return this.schedule(250);
    this.schedule(1000);
  }

  private isBelow(id: string, root: string): boolean {
    let cur = this.host.store.get(id)?.info.parentID;
    for (let i = 0; cur && i < 16; i++) {
      if (cur === root) return true;
      cur = this.host.store.get(cur)?.info.parentID;
    }
    return false;
  }

  private post() {
    const h = this.host;
    const active = this.sessionID ? h.store.view(this.sessionID) : undefined;
    this.panel.title = active ? truncate(active.title, 30) : "OpenCode";
    this.setTabStatus(this.computeTabStatus());
    const msg: StateMessage = {
      type: "state",
      connected: h.connected,
      serverVersion: h.serverVersion,
      error: h.error,
      sessions: h.store.summaries().filter((s) => !s.parentID),
      active,
      models: h.models,
      recentModels: h.modelPrefs.recent.map((r) => ({ providerID: r.providerID, id: r.modelID })),
      agents: h.agents,
      defaultModel: this.sessionID ? h.defaultModel : this.newSessionModel(),
      commands: h.commands,
      ownership: this.sessionID ? this.ownership : { state: "owner" },
      pendingAgent: this.pendingAgent,
      agentTree: this.sessionID ? buildAgentTree(h.store, h.worktrees.list(), this.sessionID) : undefined,
      viewing: this.viewID ? h.store.view(this.viewID) : undefined,
      panelToken: this.token,
      workspaceDirs: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      home: os.homedir(),
      jobs: this.sessionID ? h.store.jobsFor([this.sessionID, ...descendantIDs(h.store, this.sessionID)]) : [],
    };
    // Only what changed since the last message; if one isn't delivered, start over with a full one.
    void this.panel.webview.postMessage(this.encoder.encode(msg)).then(
      (ok) => ok || this.encoder.reset(),
      () => this.encoder.reset(),
    );
  }

  /** The tab's session and the subagent transcript it shows, if any. */
  shownSessions(): string[] {
    return [this.sessionID, this.viewID].filter((x): x is string => !!x);
  }

  showsSession(id: string) {
    return this.sessionID === id;
  }

  /** Confirm, then delete (or archive) a session and its subagents. */
  private async deleteSession(id: string) {
    const h = this.host;
    const c = h.client();
    if (!c) return;
    const info = await c.getSession(id);
    const title = h.store.view(id)?.title ?? info.title ?? "this session";
    const owner = ownerOf(info.metadata);
    const elsewhere = owner && owner.token !== this.token && !h.isOurToken(owner.token) ? `\n\nIt is currently open in ${owner.label}.` : "";
    const subs = countDescendants(h.store, id);
    const detail =
      `"${title}"${subs ? ` and its ${subs} subagent session${subs === 1 ? "" : "s"}` : ""} will be permanently deleted from opencode. ` +
      `Archive hides it from the list but keeps it.${elsewhere}`;
    const pick = await vscode.window.showWarningMessage("Delete this session?", { modal: true, detail }, "Delete", "Archive");
    if (!pick) return;
    // Stop anything still running first so nothing writes into a session that's going away.
    const ids = [id, ...descendantIDs(h.store, id)];
    await Promise.all(ids.filter((x) => h.store.get(x)?.busy).map((x) => c.interrupt(x).catch(() => undefined)));
    if (pick === "Archive") await c.archiveSession(id, true);
    else {
      // Children first, in case the server doesn't cascade.
      for (const x of ids.reverse()) await c.deleteSession(x).catch((e) => (x === id ? Promise.reject(e) : undefined));
    }
    h.sessionGone(id, pick === "Archive" ? "archived" : "deleted", this);
  }

  /** The session this tab shows was deleted or archived (here or elsewhere): start fresh. */
  async sessionGone(how: "deleted" | "archived", byThisTab: boolean) {
    this.sessionID = undefined;
    this.viewID = undefined;
    this.ownership = { state: "none" };
    this.lastSeenUpdated = undefined;
    this.schedule(0);
    if (!byThisTab) void vscode.window.showInformationMessage(`The session open in an OpenCode tab was ${how} elsewhere.`);
  }

  async selectSession(id: string | undefined) {
    if (this.sessionID && this.sessionID !== id) await this.releaseOwnership();
    this.sessionID = id;
    this.viewID = undefined;
    // "checking" until the claim below settles, so the ownership banner doesn't flash on open.
    this.ownership = { state: id ? "checking" : "none" };
    this.lastSeenUpdated = undefined;
    this.schedule(0);
    if (!id) return;
    try {
      await this.host.store.open(id);
      await this.acquire(id);
    } finally {
      if (this.sessionID === id && this.ownership.state === "checking") {
        this.ownership = { state: "none" };
        this.schedule(0);
      }
    }
    await this.host.store.loadDescendants(id).catch(() => undefined);
    this.schedule(0);
    if (this.sessionID === id) await this.reconcile();
  }

  /**
   * Clear "Working…" left on this tab's sessions by a server that stopped mid-run. Only when this tab
   * drives the session: if another window owns it, its server may really be running it.
   */
  private async reconcile(ids?: string[]) {
    const sid = this.sessionID;
    if (!sid || (this.ownership.state !== "owner" && this.ownership.state !== "none")) return;
    this.lastReconcile = Date.now();
    await this.host.store.reconcileBusy(ids ?? [sid, ...descendantIDs(this.host.store, sid)]).catch(() => undefined);
    // Jobs listed as running: check them against the server, whose list drops ones that are gone.
    if (this.host.store.runningJobs(sid).length) await this.host.store.loadJobs(sid);
  }

  // ---- ownership --------------------------------------------------------------

  /** Claim the session if nobody owns it (or we already do); otherwise go read-only. */
  private async acquire(id: string) {
    const c = this.host.client();
    if (!c) return;
    if (this.host.shared()) {
      this.ownership = { state: "owner" };
      return this.schedule(0);
    }
    const owner = ownerOf((await c.getSession(id)).metadata);
    if (!owner || owner.token === this.token) {
      this.lastOwnWrite = Date.now();
      await claim(c, id, this.token);
      this.ownership = { state: "owner" };
    } else {
      this.ownership = { state: "other", ownerLabel: owner.label };
    }
    this.schedule(0);
  }

  async takeOver() {
    const c = this.host.client();
    if (!c || !this.sessionID) return;
    this.lastOwnWrite = Date.now();
    await claim(c, this.sessionID, this.token);
    this.ownership = { state: "owner" };
    await this.host.store.reload(this.sessionID); // pick up whatever the previous owner did
  }

  async releaseOwnership() {
    const c = this.host.client();
    if (!c || !this.sessionID || this.ownership.state !== "owner") return;
    this.lastOwnWrite = Date.now();
    this.ownership = { state: "none" };
    await release(c, this.sessionID, this.token).catch(() => undefined);
  }

  disposeTab() {
    clearInterval(this.poller);
    void this.releaseOwnership();
  }

  /** Throws unless this tab owns its session (checked against the database, not just the cache). */
  private async assertOwner() {
    const c = this.host.client();
    if (!c || !this.sessionID || this.host.shared()) return;
    const owner = ownerOf((await c.getSession(this.sessionID)).metadata);
    if (owner?.token === this.token) return;
    this.ownership = owner ? { state: "other", ownerLabel: owner.label } : { state: "none" };
    this.schedule(0);
    throw new Error(owner ? `This session is active in ${owner.label}. Click "Take over" to continue here.` : `Click "Continue here" to use this session.`);
  }

  /**
   * Every second: notice deleted sessions and clear stale "Working…". With a private server per
   * window, also notice ownership changes and changes made by other processes (other windows, the
   * CLI); on the shared service those arrive as events, and there is no lock.
   */
  private async poll() {
    const c = this.host.client();
    const sid = this.sessionID;
    if (!c || !sid || this.polling || this.ownership.state === "checking" || (!this.panel.visible && this.ownership.state !== "owner")) return;
    this.polling = true;
    try {
      const info = await c.getSession(sid);
      if (sid !== this.sessionID || (this.ownership.state as Ownership["state"]) === "checking" /* may change during the await */) return;
      if (this.host.shared()) {
        if (this.ownership.state !== "owner") {
          this.ownership = { state: "owner" }; // e.g. a tab that was read-only before switching modes
          this.schedule(0);
        }
        if (Date.now() - this.lastReconcile > 10_000) await this.reconcile();
        return;
      }
      const owner = ownerOf(info.metadata);
      const before = JSON.stringify(this.ownership);
      if (this.ownership.state === "owner" && owner?.token !== this.token && Date.now() - this.lastOwnWrite > 1500) {
        // Someone took over. Stop our run so two endpoints never drive the session at once.
        const busy = this.host.store.get(sid)?.busy;
        if (busy) await c.interrupt(sid).catch(() => undefined);
        this.ownership = {
          state: owner ? "other" : "none",
          ownerLabel: owner?.label,
          note: owner ? `Taken over by ${owner.label}${busy ? " — your run was stopped" : ""}` : undefined,
        };
      } else if (this.ownership.state !== "owner") {
        this.ownership = owner
          ? { ...this.ownership, state: owner.token === this.token ? "owner" : "other", ownerLabel: owner.label }
          : { state: "none", note: this.ownership.note };
      }
      // Changes this window's server didn't tell us about came from another process: reload.
      const updated = info.time.updated;
      const quiet = Date.now() - (this.host.store.lastEventAt.get(sid) ?? 0) > 2000 && Date.now() - this.lastOwnWrite > 2000;
      if (this.lastSeenUpdated !== undefined && updated > this.lastSeenUpdated && quiet) {
        await this.host.store.reload(sid);
        if (this.ownership.state === "owner")
          this.host.store.addLocalNotice(sid, "This session was changed outside this tab (for example by the opencode CLI). Reloaded.", "info");
      }
      this.lastSeenUpdated = updated;
      if (JSON.stringify(this.ownership) !== before) this.schedule(0);
      if (Date.now() - this.lastReconcile > 10_000) await this.reconcile();
    } catch (e: any) {
      // Deleted by another window or the CLI.
      if (e?.status === 404 && sid === this.sessionID) {
        this.host.store.forget(sid);
        void this.sessionGone("deleted", false);
      }
      /* otherwise the server is restarting; try again next tick */
    } finally {
      this.polling = false;
    }
  }

  /** Send a prompt from this tab (also used by "/editor"). */
  async sendText(text: string, files?: Attachment[]) {
    const c = this.host.client();
    if (!c) throw new Error("opencode server is not running");
    const tooBig = files?.find((f) => (f.size ?? (f.uri.startsWith("data:") ? f.uri.length * 0.75 : 0)) > MAX_ATTACHMENT_BYTES);
    if (tooBig) throw new Error(`${tooBig.name} is over the 20 MB attachment limit.`);
    if (!this.sessionID) {
      await this.ensureSession(text);
    } else await this.assertOwner();
    const busy = this.host.store.get(this.sessionID!)?.busy;
    await c.prompt(this.sessionID!, { text, files: files?.length ? toWire(files) : undefined, delivery: busy ? "queue" : "steer" });
  }

  /** POST /session/:id/background: running shell commands and subagent waits keep going; the agent continues. */
  async moveToBackground() {
    const c = this.host.client();
    if (!c || !this.sessionID) return;
    await this.assertOwner();
    if (!this.host.store.get(this.sessionID)?.busy) return this.notice("Nothing is running to move to the background.");
    await c.request("POST", `/api/session/${this.sessionID}/background`);
  }

  private postAttachments(r: { files: Attachment[]; errors: string[] }) {
    if (r.files.length || r.errors.length) {
      const msg: HostToWebview = { type: "attachments", files: r.files, errors: r.errors };
      void this.panel.webview.postMessage(msg);
    }
  }

  private configuredModel() {
    const m = vscode.workspace.getConfiguration("opencodeVsc").get<string>("model", "");
    const i = m.indexOf("/");
    return i > 0 ? { providerID: m.slice(0, i), id: m.slice(i + 1) } : undefined;
  }

  /**
   * The model last used, in the extension or the TUI: the most recent one that is still available,
   * with the effort level last used with it.
   */
  private lastUsedModel(): ModelRef | undefined {
    const h = this.host;
    for (const r of h.modelPrefs.recent) {
      const m = h.models.find((x) => x.providerID === r.providerID && x.id === r.modelID);
      if (!m) continue;
      const variant = h.modelPrefs.variant(r);
      return { providerID: m.providerID, id: m.id, ...(variant && m.variants.includes(variant) ? { variant } : {}) };
    }
  }

  /** The model set on the agent a new session would start with, if its config sets one. */
  private agentModel(): ModelRef | undefined {
    const h = this.host;
    // The same default agent the webview shows.
    const primary = h.agents.filter((a) => a.mode !== "subagent");
    const agent = this.pendingAgent ?? (primary.find((a) => a.id === "build") ?? primary[0])?.id;
    return agent ? h.agentModels.get(agent) : undefined;
  }

  /**
   * The model to ask for when creating this tab's session: the tab's pick, then the opencodeVsc.model
   * setting, then (unless the agent has its own model) the last one used. Undefined leaves it to
   * opencode: the agent's model, or its default model.
   */
  private requestedModel(): ModelRef | undefined {
    return this.pendingModel ?? this.configuredModel() ?? (this.agentModel() ? undefined : this.lastUsedModel());
  }

  /** What a new session in this tab will use. */
  private newSessionModel(): ModelRef | undefined {
    return this.requestedModel() ?? this.agentModel() ?? this.host.defaultModel;
  }

  private async onMessage(m: WebviewToHost) {
    const h = this.host;
    const c = h.client();
    switch (m.type) {
      case "ready":
        // (Re)started webview, or it lost track of the changes: send everything.
        this.encoder.reset();
        this.schedule(0);
        return;
      case "newSession":
        return this.selectSession(undefined);
      case "selectSession":
        return this.selectSession(m.id);
      case "send":
        return this.sendText(m.text, m.files);
      case "pickFiles": {
        const root = (this.sessionID && h.store.view(this.sessionID)?.directory) || c?.directory;
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFiles: true,
          canSelectFolders: true,
          openLabel: "Attach",
          title: "Attach files to the prompt",
          defaultUri: root ? vscode.Uri.file(root) : vscode.workspace.workspaceFolders?.[0]?.uri,
        });
        if (picked?.length) this.postAttachments(await resolveUris(picked));
        return;
      }
      case "getThumb": {
        const msg: HostToWebview = { type: "thumb", id: m.id, uri: h.store.thumbs.get(m.id) };
        void this.panel.webview.postMessage(msg);
        return;
      }
      case "loadAgentContexts": {
        if (!this.sessionID || this.loadingContexts) return; // reopening the box doesn't start another round
        this.loadingContexts = true;
        try {
          // A few at a time; each asks only for that subagent's newest messages.
          const ids = descendantIDs(h.store, this.sessionID).filter((id) => h.store.get(id)?.context === undefined && !h.store.get(id)?.loaded);
          // Queued as background work: each asks only for that subagent's newest messages, and the
          // queue steps aside whenever a transcript is being opened.
          await Promise.all(ids.map((id) => h.store.background(() => h.store.loadContext(id))));
        } finally {
          this.loadingContexts = false;
        }
        return;
      }
      case "getAgentConfig": {
        let msg: HostToWebview;
        try {
          if (!c) throw new Error("opencode server is not running");
          msg = { type: "agentConfig", ...(await loadAgentConfig(c)) };
        } catch (e: any) {
          msg = { type: "agentConfig", error: String(e?.message ?? e) };
        }
        void this.panel.webview.postMessage(msg);
        return;
      }
      case "saveAgentConfig": {
        let msg: HostToWebview;
        try {
          if (!c) throw new Error("opencode server is not running");
          const file = await saveAgentConfig(c, m.edits, m.removed);
          await h.refreshCatalog();
          msg = { type: "agentConfigSaved", path: file };
        } catch (e: any) {
          msg = { type: "agentConfigSaved", error: String(e?.message ?? e) };
        }
        void this.panel.webview.postMessage(msg);
        return;
      }
      case "background":
        return this.moveToBackground();
      case "cancelJob": {
        await this.assertOwner();
        if (!c || !this.sessionID) return;
        const sid = this.sessionID;
        // The server answers 204 even for a job it doesn't have (e.g. one that died with an earlier
        // server), so ask it again: a job it no longer lists is dropped from the list.
        await c.request("POST", `/api/experimental/job/${encodeURIComponent(m.id)}/cancel`);
        for (const wait of [300, 1500, 4000]) {
          await new Promise((r) => setTimeout(r, wait));
          await h.store.loadJobs(sid);
          if (h.store.job(m.id)?.status !== "running") return;
        }
        const j = h.store.job(m.id);
        this.notice(`opencode still reports the background ${j?.kind ?? "job"} "${j?.title ?? m.id}" as running after cancelling it. "OpenCode: Restart Server" (restarting the service) stops it, along with every other run in progress.`, "error");
        return;
      }
      case "resolveUris":
        return this.postAttachments(await resolveUris(m.uris.map(parseUri).filter((u): u is vscode.Uri => !!u)));
      case "takeOver":
        return this.takeOver();
      case "viewSession":
        this.viewID = m.id && m.id !== this.sessionID ? m.id : undefined;
        this.schedule(0);
        if (this.viewID) {
          await h.store.open(this.viewID);
          await this.reconcile();
        }
        return;
      case "rename": {
        const title = m.title.trim();
        if (!c || !this.sessionID || !title) return;
        await this.assertOwner();
        await c.request("PATCH", `/api/session/${this.sessionID}`, { body: { title } });
        return;
      }
      case "deleteSession":
        return this.deleteSession(m.id);
      case "interruptSession":
        await this.assertOwner();
        if (c) {
          await c.interrupt(m.id);
          // A run that died with an earlier server can't be interrupted (nothing is running it); clear it here.
          setTimeout(() => void this.reconcile([m.id, ...descendantIDs(h.store, m.id)]), 1500);
        }
        return;
      case "complete": {
        const items = await completeArgs(m.name, m.arg, {
          cwd: (this.sessionID && h.store.view(this.sessionID)?.directory) || c?.directory || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir(),
          commands: h.commands,
          client: c,
          sessionID: this.sessionID,
          models: h.models,
          current: this.sessionID ? h.store.view(this.sessionID)?.model : this.newSessionModel(),
        }).catch(() => []);
        void this.panel.webview.postMessage({ type: "completions", name: m.name, arg: m.arg, items });
        return;
      }
      case "interrupt":
        if (c && this.sessionID) {
          await this.assertOwner();
          await c.interrupt(this.sessionID);
        }
        return;
      case "permission":
        await this.assertOwner();
        if (c) await c.replyPermission(m.sessionID, m.requestID, m.decision);
        return;
      case "formReply":
        await this.assertOwner();
        if (c) await c.replyForm(m.sessionID, m.formID, { answer: m.answer });
        return;
      case "formCancel":
        await this.assertOwner();
        if (c) await c.cancelForm(m.sessionID, m.formID, "The user dismissed the question without answering.");
        return;
      case "openExternal":
        if (/^(https?|mailto):/i.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url));
        return;
      case "setModel": {
        const ref: ModelRef = { providerID: m.providerID, id: m.id, ...(m.variant ? { variant: m.variant } : {}) };
        const prev = this.sessionID ? h.store.view(this.sessionID)?.model : this.newSessionModel();
        if (c && this.sessionID) await this.assertOwner();
        if (c && this.sessionID) await c.switchModel(this.sessionID, ref);
        else this.pendingModel = ref;
        // Shared with the TUI: the model's effort level is remembered, and a different model goes to
        // the front of the recent list (an effort change alone doesn't, as in the TUI). New tabs
        // start from these. Best effort: the switch already happened.
        const changed = prev?.providerID !== ref.providerID || prev?.id !== ref.id;
        void h.modelPrefs.use({ providerID: ref.providerID, modelID: ref.id }, ref.variant, { recent: changed }).catch(() => undefined);
        this.schedule(0);
        return;
      }
      case "setAgent":
        if (c && this.sessionID) await this.assertOwner();
        if (c && this.sessionID) await c.switchAgent(this.sessionID, m.id);
        else this.pendingAgent = m.id; // applied when the first message creates the session
        this.schedule(0);
        return;
      case "compact":
        if (c && this.sessionID) await this.assertOwner();
        if (c && this.sessionID) await c.compact(this.sessionID);
        return;
      case "slash":
        return this.runSlash(m.name, m.args.trim());
      case "openFile": {
        const root = c?.directory ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
        const uri = vscode.Uri.file(path.isAbsolute(m.path) ? m.path : path.join(root, m.path));
        // Open beside the chat tab so the conversation stays visible.
        const ed = await vscode.window.showTextDocument(uri, { preview: true, viewColumn: vscode.ViewColumn.Beside });
        if (m.line) {
          const pos = new vscode.Position(m.line - 1, 0);
          ed.selection = new vscode.Selection(pos, pos);
          ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        }
        return;
      }
      case "openDiff":
        return this.openSessionDiff(m.path);
      case "spawnWorktreeAgent":
        if (this.sessionID) await this.assertOwner();
        await h.worktrees.spawn({ task: m.task, parentID: this.sessionID });
        return;
    }
  }

  private notice(text: string, level: "info" | "error" = "info") {
    if (this.sessionID) this.host.store.addLocalNotice(this.sessionID, text, level);
    else void (level === "error" ? vscode.window.showErrorMessage(text) : vscode.window.showInformationMessage(text));
  }

  /** Creates the tab's session on first use. No title: opencode generates one from the first prompt. */
  private async ensureSession(_firstPrompt: string): Promise<string> {
    const c = this.host.client();
    if (!c) throw new Error("opencode server is not running");
    if (!this.sessionID) {
      const s = await c.createSession({ model: this.requestedModel(), agent: this.pendingAgent, directory: c.directory });
      this.host.store.upsertInfo(s);
      this.sessionID = s.id;
      if (!this.host.shared()) {
        this.lastOwnWrite = Date.now();
        await claim(c, s.id, this.token);
      }
      this.ownership = { state: "owner" };
    }
    return this.sessionID;
  }

  /** Slash commands that need the extension host (see src/slash.ts). */
  private async runSlash(name: string, args: string) {
    const h = this.host;
    const c = h.client();
    if (!c) throw new Error("opencode server is not running");
    const cmd = h.commands.find((x) => x.name === name || x.aliases?.includes(name));
    const needSession = () => {
      if (!this.sessionID) throw new Error(`/${name} needs an active session`);
      return this.sessionID;
    };
    if (!cmd) throw new Error(`Unknown command /${name}`);
    if (this.sessionID && !READ_ONLY_COMMANDS.has(cmd.name)) await this.assertOwner();
    if (cmd.run === "server") {
      const sid = await this.ensureSession(`/${cmd.name} ${args}`);
      await c.request("POST", `/api/session/${sid}/command`, { body: { name: cmd.name, text: args } });
      return;
    }
    switch (cmd.name) {
      case "btw": {
        const sid = needSession();
        if (!args) throw new Error("Usage: /btw <question>");
        h.store.addLocalNotice(sid, `/btw ${args}`, "info");
        const r = await c.request<any>("POST", `/api/session/${sid}/generate`, {
          body: {
            prompt:
              "The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions.\n\n" +
              args,
          },
        });
        const text = r?.data?.text ?? r?.text ?? (typeof r?.data === "string" ? r.data : JSON.stringify(r?.data ?? r));
        h.store.addLocalNotice(sid, text, "info");
        return;
      }
      case "background":
        return this.moveToBackground();
      case "cd": {
        const sid = needSession();
        if (!args) throw new Error("Usage: /cd <directory>");
        const dir = path.isAbsolute(args) ? args : path.resolve(h.store.view(sid)?.directory ?? c.directory, args);
        await c.moveSession(sid, dir);
        this.notice(`Moved session to ${dir}`);
        return;
      }
      case "compact":
        await c.compact(needSession());
        return;
      case "copy": {
        const v = h.store.view(needSession());
        const last = [...(v?.items ?? [])].reverse().find((i) => i.kind === "text");
        if (!last || last.kind !== "text") throw new Error("No assistant message to copy");
        await vscode.env.clipboard.writeText(last.text);
        void vscode.window.setStatusBarMessage("OpenCode: copied last assistant message", 2500);
        return;
      }
      case "debug":
      case "status": {
        const info = await c.info();
        const loc = await c.location().catch(() => undefined);
        const mcp = await c.request<any>("GET", "/api/mcp").catch(() => ({ data: [] }));
        this.notice(
          [
            `opencode ${info.version} (pid ${info.pid}) at ${c.baseUrl}`,
            `project: ${loc?.project.directory ?? "?"}`,
            `session: ${this.sessionID ?? "(none)"}`,
            `default model: ${h.defaultModel ? `${h.defaultModel.providerID}/${h.defaultModel.id}` : "(none)"}`,
            `MCP servers: ${(mcp.data ?? []).map((m: any) => `${m.name ?? m.id} (${m.status?.status ?? "?"})`).join(", ") || "none"}`,
          ].join("\n"),
        );
        if (cmd.name === "debug") void vscode.commands.executeCommand("opencodeVsc.showLog");
        return;
      }
      case "diff": {
        const diffs = await c.diff(needSession());
        if (!diffs.length) return this.notice("No changes in this session.");
        const doc = await vscode.workspace.openTextDocument({ content: diffs.map((d) => d.patch).join("\n"), language: "diff" });
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
        return;
      }
      case "exit":
        this.panel.dispose();
        return;
      case "export": {
        const r = await c.request<any>("GET", `/api/experimental/session/${needSession()}/export`);
        const doc = await vscode.workspace.openTextDocument({ content: JSON.stringify(r.data ?? r, null, 2), language: "json" });
        await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside });
        return;
      }
      case "fork": {
        const r = await c.request<any>("POST", `/api/session/${needSession()}/fork`, { body: {} });
        h.store.upsertInfo(r.data);
        await h.open(r.data.id);
        return;
      }
      case "mcps":
        return manageMcps(c);
      case "redo":
        await c.request("DELETE", `/api/session/${needSession()}/revert`);
        return;
      case "reload":
        await c.request("POST", "/api/location/reload");
        await h.refreshCatalog();
        this.notice("Configuration reloaded.");
        return;
      case "rename": {
        const sid = needSession();
        const title = args || (await vscode.window.showInputBox({ title: "Rename session", value: h.store.view(sid)?.title }));
        if (!title) return;
        await c.request("PATCH", `/api/session/${sid}`, { body: { title } });
        return;
      }
      case "restart":
        await vscode.commands.executeCommand("opencodeVsc.restartServer");
        return;
      case "settings":
        await vscode.commands.executeCommand("workbench.action.openSettings", "opencodeVsc.");
        return;
      case "skills": {
        const r = await c.request<any>("GET", "/api/skill");
        const list = (r.data ?? r) as any[];
        await vscode.window.showQuickPick(
          list.map((s) => ({ label: s.name ?? s.id, description: s.id, detail: s.description })),
          { title: "Skills (the model loads these on demand)" },
        );
        return;
      }
      case "terminal": {
        const cwd = this.sessionID ? h.store.view(this.sessionID)?.directory : c.directory;
        vscode.window.createTerminal({ name: "OpenCode", cwd }).show();
        return;
      }
      case "themes":
        await vscode.commands.executeCommand("workbench.action.selectTheme");
        return;
      case "undo": {
        const sid = needSession();
        const lastUser = [...(h.store.view(sid)?.items ?? [])].reverse().find((i) => i.kind === "user");
        if (!lastUser) throw new Error("Nothing to undo");
        await c.request("POST", `/api/session/${sid}/revert/stage`, { body: { messageID: lastUser.id, files: true } });
        this.notice("Undid the last message and its file changes. /redo to restore.");
        return;
      }
      case "usage": {
        const t = h.store.view(needSession())?.tokens;
        this.notice(t ? `Tokens — input ${t.input}, output ${t.output}, reasoning ${t.reasoning}, cache read ${t.cache.read}, cache write ${t.cache.write}` : "No usage yet.");
        return;
      }
      case "delete":
      case "rm":
        if (!this.sessionID) return this.notice("Nothing to delete: this tab has no session yet.");
        return this.deleteSession(this.sessionID);
      case "worktree": {
        if (!args) throw new Error("Usage: /worktree <task>");
        const a = await h.worktrees.spawn({ task: args, parentID: this.sessionID });
        this.notice(`Spawned worktree agent ${a.name} on ${a.branch}`);
        return;
      }
      case "worktrees":
        await vscode.commands.executeCommand("opencodeVsc.agents.focus");
        return;
      case "connect":
        return connectIntegration(c);
      case "editor": {
        const n = h.promptDocs.size + 1;
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(`untitled:opencode-prompt-${Date.now().toString(36)}.md`));
        h.promptDocs.set(doc.uri.toString(), this);
        const ed = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside });
        if (args) await ed.edit((e) => e.insert(new vscode.Position(0, 0), args));
        void vscode.window.setStatusBarMessage(`OpenCode: write your prompt, then click "Send to OpenCode" in the editor title bar (prompt ${n})`, 6000);
        return;
      }
      case "highlights": {
        const v = h.serverVersion ?? "";
        await vscode.env.openExternal(vscode.Uri.parse(`https://github.com/anomalyco/opencode/releases/tag/v${v}`));
        return;
      }
      case "pair": {
        const r = await c.request<{ code: string; expires_in: number }>("POST", "/api/pair", { directory: null });
        const local = vscode.Uri.parse(`${c.baseUrl}/auth/connect/${r.code}`);
        const external = await vscode.env.asExternalUri(local); // forwards the port when on Remote-SSH
        const pick = await vscode.window.showInformationMessage(
          `Pairing link (single use, expires in ${Math.round(r.expires_in / 60) || 1} min). It connects a browser to this window's opencode server.`,
          "Open in browser",
          "Copy link",
        );
        if (pick === "Open in browser") await vscode.env.openExternal(external);
        if (pick === "Copy link") await vscode.env.clipboard.writeText(external.toString());
        return;
      }
      case "plugins": {
        const r = await c.request<any>("GET", "/api/plugin");
        const list = (r.data ?? []) as any[];
        if (!list.length) return this.notice("No plugins enabled.");
        const items = list.map((p) => ({
          label: p.id ?? p.source?.name ?? p.source?.package ?? JSON.stringify(p.source),
          description: typeof p.state === "string" ? p.state : p.state?.status ?? "",
          p,
        }));
        const pick = await vscode.window.showQuickPick([{ label: "$(sync) Check all for updates", p: null as any }, ...items], { title: "Plugins" });
        if (!pick) return;
        if (!pick.p) {
          const chk = await c.request<any>("POST", "/api/plugin/check", { body: {} });
          const upd = ((chk.data ?? []) as any[]).filter((p) => JSON.stringify(p.state).includes("update"));
          if (!upd.length) return this.notice("All plugins are up to date.");
          const go = await vscode.window.showInformationMessage(`${upd.length} plugin update(s) available.`, "Update all");
          if (go) await c.request("POST", "/api/plugin/update", { body: { targets: upd.map((p) => p.id) } });
        }
        return;
      }
      case "stats": {
        const r = await c.request<any>("GET", "/api/experimental/session/stats", {
          query: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
        });
        const st = r.data ?? r;
        const fmtN = (n: number) => (n ?? 0).toLocaleString();
        const lines = [
          `# OpenCode usage statistics`,
          ``,
          st.range ? `Range: ${new Date(st.range.from).toLocaleString()} – ${new Date(st.range.to).toLocaleString()}` : "",
          ``,
          `| | |`,
          `|---|---|`,
          `| Sessions | ${fmtN(st.sessions)} |`,
          `| Subagents | ${fmtN(st.subagents)} |`,
          `| Prompts | ${fmtN(st.prompts)} |`,
          `| Steps | ${fmtN(st.steps)} |`,
          `| Active days | ${fmtN(st.activeDays)} |`,
          `| Input tokens | ${fmtN(st.tokens?.input)} |`,
          `| Output tokens | ${fmtN(st.tokens?.output)} |`,
          `| Reasoning tokens | ${fmtN(st.tokens?.reasoning)} |`,
          `| Cache read | ${fmtN(st.tokens?.cache?.read)} |`,
          `| Cost (USD) | ${st.cost ?? 0} |`,
          ``,
          `## Raw`,
          "```json",
          JSON.stringify(st, null, 2),
          "```",
        ];
        const doc = await vscode.workspace.openTextDocument({ content: lines.join("\n"), language: "markdown" });
        await vscode.commands.executeCommand("markdown.showPreview", doc.uri).then(undefined, () => vscode.window.showTextDocument(doc));
        return;
      }
      case "timeline": {
        const v = h.store.view(needSession());
        const users = (v?.items ?? []).filter((i) => i.kind === "user") as { id: string; text: string; time: number }[];
        if (!users.length) return this.notice("No messages yet.");
        const pick = await vscode.window.showQuickPick(
          users.map((u, i) => ({ label: `${i + 1}. ${u.text.split("\n")[0].slice(0, 100)}`, description: u.time ? new Date(u.time).toLocaleTimeString() : "", id: u.id })),
          { title: "Jump to message" },
        );
        if (pick) void this.panel.webview.postMessage({ type: "scrollTo", id: pick.id });
        return;
      }
      case "update": {
        const pinned = (h.ctx.extension.packageJSON as any).opencode;
        const installed = h.serverVersion ?? "?";
        const pick = await vscode.window.showQuickPick(
          [
            { label: `Install opencode ${pinned.version}`, description: "the version this extension supports", target: pinned.version },
            { label: "Upgrade to the latest opencode", description: "the extension will refuse to start until rebuilt with npm run gen:api", target: "" },
          ],
          { title: `Update OpenCode (installed: ${installed}, supported: ${pinned.range})` },
        );
        if (!pick) return;
        const t = vscode.window.createTerminal({ name: "opencode upgrade" });
        t.show();
        t.sendText(`opencode upgrade ${pick.target}`.trim());
        void vscode.window.showInformationMessage("When the upgrade finishes, run OpenCode: Restart Server.");
        return;
      }
      case "variants": {
        const sid = needSession();
        const cur = h.store.view(sid)?.model ?? h.defaultModel;
        const m = cur && h.models.find((x) => x.providerID === cur.providerID && x.id === cur.id);
        if (!m || !m.variants.length) return this.notice(`The current model${cur ? ` (${cur.providerID}/${cur.id})` : ""} has no variants.`);
        const pick = await vscode.window.showQuickPick(
          m.variants.map((v) => ({ label: v, description: (cur as any)?.variant === v ? "current" : "" })),
          { title: `Variant for ${m.name}` },
        );
        if (pick) await c.request("POST", `/api/session/${sid}/model`, { body: { model: { providerID: m.providerID, id: m.id, variant: pick.label } } });
        return;
      }
      default:
        throw new Error(`/${cmd.name} is not supported in the extension`);
    }
  }

  /** Show the session's cumulative patch for one file. */
  private async openSessionDiff(file: string) {
    const c = this.host.client();
    if (!c || !this.sessionID) return;
    const diffs = await c.diff(this.sessionID);
    const rel = (p: string) => (path.isAbsolute(p) ? path.relative(c.directory, p) : p);
    const d = diffs.find((x) => rel(x.file) === rel(file));
    const target = vscode.Uri.file(path.isAbsolute(file) ? file : path.join(c.directory, file));
    if (!d) return void vscode.window.showTextDocument(target, { viewColumn: vscode.ViewColumn.Beside });
    const doc = await vscode.workspace.openTextDocument({ content: d.patch, language: "diff" });
    await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
  }
}

/** Restores chat tabs after a window reload (the webview persists {sessionID} via setState). */
export class ChatPanelSerializer implements vscode.WebviewPanelSerializer {
  constructor(private panels: ChatPanels) {}
  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: any) {
    this.panels.adopt(panel, state?.sessionID, state?.panelToken);
  }
}

function fail(e: any) {
  void vscode.window.showErrorMessage(`OpenCode: ${e?.message ?? String(e)}`);
}

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** "/connect": pick an integration and a method (API key, OAuth, login command, external). */
/**
 * /connect — log in to a model provider (API key, OAuth or external command), like the opencode CLI.
 * opencode 2.5 calls providers "integrations"; the catalog (~340 entries from models.dev) loads a few
 * seconds after the server starts, so wait for it instead of showing an empty list.
 */
const MCP_ICON: Record<string, string> = {
  connected: "$(pass-filled)",
  failed: "$(error)",
  needs_auth: "$(key)",
  pending: "$(sync~spin)",
  disabled: "$(circle-slash)",
};

/**
 * "/mcps": list MCP servers with their status. Picking one acts on it: failed / disabled / pending
 * servers are (re)connected, connected ones can be reconnected or disconnected, and servers that need
 * auth start their integration's login. The list reopens with the new status until dismissed.
 */
async function manageMcps(c: OpencodeClient) {
  const fetchList = async () => ((await c.request<any>("GET", "/api/mcp")).data ?? []) as any[];
  let focus: string | undefined;
  for (;;) {
    const list = await fetchList();
    if (!list.length) return void vscode.window.showInformationMessage("No MCP servers configured.");
    const items = list.map((m) => {
      const st: string = m.status?.status ?? "unknown";
      const action = st === "connected" ? "click for options" : st === "needs_auth" ? "click to log in" : st === "pending" ? "connecting… click to retry" : "click to connect";
      return {
        label: `${MCP_ICON[st] ?? "$(question)"} ${m.title ?? m.name}`,
        description: `${st.replace("_", " ")} · ${action}`,
        detail: m.status?.error ? String(m.status.error).replace(/\s+/g, " ").slice(0, 300) : undefined,
        m,
      };
    });
    const qp = vscode.window.createQuickPick<(typeof items)[number]>();
    qp.title = "MCP servers";
    qp.placeholder = "Pick a server to connect, retry or disconnect it";
    qp.matchOnDetail = true;
    qp.items = items;
    const pre = items.find((i) => i.m.name === focus);
    if (pre) qp.activeItems = [pre];
    const pick = await new Promise<(typeof items)[number] | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]));
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    qp.dispose();
    if (!pick) return;
    const m = pick.m;
    const name: string = m.name;
    focus = name;
    const st: string = m.status?.status ?? "";
    const path = `/api/experimental/mcp/${encodeURIComponent(name)}`;
    const connect = () =>
      vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Connecting MCP server ${m.title ?? name}…` }, async () => {
        await c.request("POST", `${path}/connect`);
        // connect answers once the attempt is started; wait for it to settle.
        for (let i = 0; i < 30; i++) {
          const now = (await fetchList()).find((x) => x.name === name)?.status;
          if (now && now.status !== "pending") return now;
          await new Promise((r) => setTimeout(r, 500));
        }
        return { status: "pending" };
      });
    try {
      if (st === "needs_auth") {
        if (m.integrationID) await connectIntegration(c, m.integrationID);
        else void vscode.window.showWarningMessage(`${m.title ?? name} needs authentication: ${m.status?.error ?? ""}`);
        continue;
      }
      if (st === "connected") {
        const act = await vscode.window.showQuickPick(["$(refresh) Reconnect", "$(debug-disconnect) Disconnect"], { title: `${m.title ?? name} (connected)` });
        if (!act) continue;
        await c.request("POST", `${path}/disconnect`);
        if (act.includes("Disconnect")) {
          void vscode.window.showInformationMessage(`Disconnected ${m.title ?? name} (until it's reconnected or opencode restarts).`);
          continue;
        }
      }
      const res: any = await connect();
      if (res?.status === "connected") void vscode.window.showInformationMessage(`Connected ${m.title ?? name}.`);
      else if (res?.status === "needs_auth") void vscode.window.showWarningMessage(`${m.title ?? name} needs authentication. Pick it again to log in.`);
      else void vscode.window.showErrorMessage(`${m.title ?? name}: ${res?.status ?? "failed"}${res?.error ? ` — ${res.error}` : ""}`);
    } catch (e: any) {
      void vscode.window.showErrorMessage(`${m.title ?? name}: ${e?.message ?? e}`);
    }
  }
}

async function connectIntegration(c: OpencodeClient, preselect?: string) {
  const fetchList = async () => ((await c.request<any>("GET", "/api/integration")).data ?? []) as any[];
  let list = await fetchList();
  if (!list.length)
    list = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Loading the provider list from opencode…" },
      async () => {
        for (let i = 0; i < 30 && !list.length; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          list = await fetchList();
        }
        return list;
      },
    );
  if (!list.length) return void vscode.window.showWarningMessage("opencode returned no providers. Check its network access (the catalog comes from models.dev) and try again.");
  const pre = preselect ? list.find((i) => i.id === preselect) : undefined;
  const integ = pre
    ? { label: pre.name ?? pre.id, i: pre }
    : await vscode.window.showQuickPick(
    list
      .map((i) => ({
        label: i.name ?? i.id,
        description: i.connections?.length ? "$(check) connected" : "",
        detail: (i.methods ?? []).map((m: any) => m.label ?? m.type).join(" · "),
        i,
      }))
      .sort((a, b) => Number(!!b.i.connections?.length) - Number(!!a.i.connections?.length)),
    { title: "Connect a provider", matchOnDetail: true, placeHolder: `Search ${list.length} providers… (connected ones are listed first)` },
  );
  if (!integ) return;
  const existing = ((integ.i.connections ?? []) as any[]).map((x) => x.label ?? x.id);
  if (existing.length) {
    const again = await vscode.window.showWarningMessage(
      `${integ.label} is already connected (${existing.join(", ")}). Connect another account?`,
      { modal: true },
      "Connect another",
    );
    if (again !== "Connect another") return;
  }
  const methods = ((integ.i.methods ?? []) as any[]).filter((m) => m.type !== "env");
  const envNames = ((integ.i.methods ?? []) as any[]).filter((m) => m.type === "env").flatMap((m) => m.names);
  if (!methods.length)
    return void vscode.window.showInformationMessage(`${integ.label} is configured through environment variables: ${envNames.join(", ")}`);
  const method =
    methods.length === 1
      ? methods[0]
      : (await vscode.window.showQuickPick(methods.map((m) => ({ label: m.label ?? m.type, m })), { title: `${integ.label}: how to connect?` }))?.m;
  if (!method) return;
  const id = encodeURIComponent(integ.i.id);
  const answer = await askForm(method.form);
  if (answer === null) return;

  if (method.type === "key") {
    const key = await vscode.window.showInputBox({ title: `${integ.label} API key`, password: true, ignoreFocusOut: true, placeHolder: envNames.length ? `(or set ${envNames.join(", ")})` : "" });
    if (!key) return;
    await c.request("POST", `/api/integration/${id}/connect/key`, { body: { key, ...(answer ? { answer } : {}) } });
    return void vscode.window.showInformationMessage(`Connected ${integ.label}.`);
  }
  if (method.type === "external") {
    // Runs the external login (e.g. `claude auth login`) server-side and answers 204 when it's stored.
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Connecting ${integ.label}…` }, () =>
      c.request("POST", `/api/integration/${id}/connect/external`, { body: { methodID: method.id, ...(answer ? { answer } : {}) } }),
    );
    return void vscode.window.showInformationMessage(`Connected ${integ.label}.`);
  }
  if (method.type === "oauth") {
    const a = await c.request<any>("POST", `/api/integration/${id}/connect/oauth`, { body: { methodID: method.id, ...(answer ? { answer } : {}) } });
    const att = a?.data ?? a;
    if (!att?.attemptID) throw new Error(`Connecting ${integ.label}: the server didn't start a login attempt.`);
    if (att.url) await vscode.env.openExternal(vscode.Uri.parse(att.url));
    if (att.mode === "code" || att.paste) {
      const code = await vscode.window.showInputBox({ title: `${integ.label}: paste the code`, prompt: att.instructions, ignoreFocusOut: true });
      if (!code) return;
      await c.request("POST", `/api/integration/${id}/connect/oauth/${att.attemptID}/complete`, { body: { code } });
      return void vscode.window.showInformationMessage(`Connected ${integ.label}.`);
    }
    return pollAttempt(c, `/api/integration/${id}/connect/oauth/${att.attemptID}`, integ.label, att.instructions);
  }
  if (method.type === "command") {
    const a = await c.request<any>("POST", `/api/integration/${id}/connect/command`, { body: { methodID: method.id } });
    const att = a?.data ?? a;
    if (!att?.attemptID) throw new Error(`Connecting ${integ.label}: the server didn't start a login attempt.`);
    return pollAttempt(c, `/api/integration/${id}/connect/command/${att.attemptID}`, integ.label, (method.command ?? []).join(" "));
  }
}

async function pollAttempt(c: OpencodeClient, path: string, label: string, instructions?: string) {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Connecting ${label}…`, cancellable: true },
    async (progress, token) => {
      if (instructions) progress.report({ message: instructions });
      for (let i = 0; i < 600 && !token.isCancellationRequested; i++) {
        const st = await c.request<any>("GET", path).catch(() => null);
        const status = (st?.data ?? st)?.status;
        if (status === "complete") return void vscode.window.showInformationMessage(`Connected ${label}.`);
        if (status && status !== "pending") return void vscode.window.showErrorMessage(`Connecting ${label} failed: ${JSON.stringify(st?.data ?? st)}`);
        if ((st?.data ?? st)?.message) progress.report({ message: (st.data ?? st).message });
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (token.isCancellationRequested) await c.request("DELETE", path).catch(() => undefined);
    },
  );
}

/** Ask each field of an integration's form with an input box. Returns null if cancelled. */
async function askForm(fields: any[] | undefined): Promise<Record<string, string> | undefined | null> {
  if (!fields?.length) return undefined;
  const answer: Record<string, string> = {};
  for (const f of fields) {
    const key = f.key ?? f.id ?? f.name;
    const label = f.label ?? f.title ?? key;
    if (Array.isArray(f.options) && f.options.length) {
      const pick = await vscode.window.showQuickPick<{ label: string; value: string }>(
        f.options.map((o: any) => ({ label: o.label ?? String(o.value ?? o), value: String(o.value ?? o.label ?? o) })),
        { title: label },
      );
      if (!pick) return null;
      answer[key] = pick.value;
    } else {
      const v = await vscode.window.showInputBox({ title: label, prompt: f.description, value: f.default ?? "", ignoreFocusOut: true, password: /secret|token|key|password/i.test(key) });
      if (v === undefined) return null;
      answer[key] = v;
    }
  }
  return answer;
}

type TabStatus = "idle" | "working" | "action" | "done";

function countDescendants(store: SessionStore, id: string): number {
  return descendantIDs(store, id).length;
}

/** The context window opencode 2.6 actually fills before compacting: the input limit when a model
 *  has one (e.g. GPT models' long-context pricing threshold), capped by the context limit. Mirrors
 *  the server's own calculation, so the context bar's percentage matches when compaction happens. */
export function usableContext(limit?: { context?: number; input?: number }): number | undefined {
  const { context, input } = limit ?? {};
  return (input && context ? Math.min(input, context) : input || context) || undefined;
}
