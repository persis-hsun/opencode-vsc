// Folds the opencode v2 event stream (plus history from /message) into per-session
// transcripts that the webview renders.
import * as vscode from "vscode";
import type { OcEvent, OpencodeClient, SessionInfo } from "./client";
import { toViews } from "./attachments";
import type { Item, JobView, SessionSummary, SessionView } from "./protocol";

/** Finished jobs stay listed this long. */
const FINISHED_JOB_TTL = 10 * 60_000;

interface SessionState {
  info: SessionInfo;
  busy: boolean;
  items: Item[];
  index: Map<string, number>; // item id -> position
  loaded: boolean;
  /** Tokens the model saw on the last finished step (prompt incl. cache + its output), i.e. the live context size. */
  context?: number;
  /** Item count when the context was last compacted; the breakdown only counts items after it. */
  compactedAt?: number;
  /** Item id of the compaction in progress. */
  compacting?: string;
}

/** How many background requests (context sizes, subagent listings) run at once. */
const BACKGROUND_CONCURRENCY = 2;

export class SessionStore {
  private sessions = new Map<string, SessionState>();
  /** Sessions seen in events but outside this window's scope (other projects on the shared service). */
  private outOfScope = new Set<string>();
  /** When this window's server last emitted an event for each session (for detecting outside changes). */
  readonly lastEventAt = new Map<string, number>();
  /** Background jobs by id, from the job list and experimental.job.updated events. */
  private jobs = new Map<string, JobView>();
  /** When each job was last reported (event or list, as a sequence number), so a list asked for before that doesn't drop it. */
  private jobSeen = new Map<string, number>();
  private jobSeq = 0;
  /** Image data of sent attachments, by AttachmentView.thumbID (served to the webview on request). */
  readonly thumbs = new Map<string, string>();
  private emitter = new vscode.EventEmitter<string>();
  /** Fires with the sessionID that changed. */
  readonly onDidChange = this.emitter.event;

  constructor(private client: () => OpencodeClient | undefined) {}

  /**
   * Which newly created sessions this window takes in. The opencode service is shared with other
   * windows and the TUI, and reports every session created anywhere; without a filter, other
   * projects' sessions would show up here. Default: all (tests, private server).
   */
  scope: (s: { parentID?: string; directory?: string }) => boolean = () => true;

  reset() {
    this.sessions.clear();
    this.outOfScope.clear();
    // Jobs belong to the server we were connected to; a restarted one never reports their end.
    this.jobs.clear();
    this.jobSeen.clear();
  }

  summaries(): SessionSummary[] {
    return [...this.sessions.values()]
      .filter((s) => !(s.info as any).time?.archived)
      .map((s) => summarize(s))
      .sort((a, b) => b.updated - a.updated);
  }

  children(parentID: string): SessionSummary[] {
    return this.summaries().filter((s) => s.parentID === parentID);
  }

  get(id: string) {
    return this.sessions.get(id);
  }

  upsertInfo(info: SessionInfo) {
    const s = this.sessions.get(info.id);
    if (s) s.info = { ...s.info, ...info };
    else this.sessions.set(info.id, { info, busy: (info.time.busy ?? 0) > (info.time.idle ?? 0), items: [], index: new Map(), loaded: false });
    this.emitter.fire(info.id);
  }

  private upsertJob(j: any) {
    this.jobSeen.set(j.id, ++this.jobSeq);
    this.jobs.set(j.id, {
      id: j.id,
      kind: j.kind,
      sessionID: j.sessionID,
      status: j.status,
      title: j.title ?? j.command ?? j.description ?? j.kind,
      started: j.time?.started ?? Date.now(),
      completed: j.time?.completed,
      childSessionID: j.childSessionID,
    });
  }

  /**
   * Active and unconsumed jobs of a session and its descendants (finished ones arrive as events).
   * The server's list is the truth for that tree: a job we still show as running that it no longer
   * has (its end event was missed, or it died with an earlier server) is dropped, so it can't stay
   * "running" for days with nothing behind it.
   */
  async loadJobs(sessionID: string) {
    const c = this.client();
    if (!c) return;
    const asked = this.jobSeq;
    let list: any[];
    try {
      list = (await c.request<{ data: any[] }>("GET", "/api/experimental/job", { query: { sessionID, descendants: "true" } })).data ?? [];
    } catch {
      return; // Experimental endpoint; older/newer servers may not have it.
    }
    const listed = new Set<string>();
    for (const j of list) {
      if (!j?.id) continue;
      listed.add(j.id);
      // An end event that arrived while the list was on its way is newer than the list.
      const had = this.jobs.get(j.id);
      if (had && had.status !== "running" && j.status === "running") continue;
      this.upsertJob(j);
    }
    const tree = new Set([sessionID, ...this.descendants(sessionID)]);
    for (const [id, j] of this.jobs) {
      if (j.status !== "running" || listed.has(id) || !tree.has(j.sessionID)) continue;
      if ((this.jobSeen.get(id) ?? 0) > asked) continue; // reported after the list was asked for
      this.jobs.delete(id);
      this.jobSeen.delete(id);
    }
    this.emitter.fire(sessionID);
  }

  /** Running jobs (by id) of a session and its descendants. */
  runningJobs(sessionID: string): string[] {
    const tree = new Set([sessionID, ...this.descendants(sessionID)]);
    return [...this.jobs.values()].filter((j) => j.status === "running" && tree.has(j.sessionID)).map((j) => j.id);
  }

  job(id: string): JobView | undefined {
    return this.jobs.get(id);
  }

  private descendants(id: string): string[] {
    const out: string[] = [];
    const walk = (p: string) => {
      for (const s of this.sessions.values())
        if (s.info.parentID === p && !out.includes(s.info.id)) {
          out.push(s.info.id);
          walk(s.info.id);
        }
    };
    walk(id);
    return out;
  }

  /** Sessions that own at least one running job. */
  runningJobSessions(): Set<string> {
    const out = new Set<string>();
    for (const j of this.jobs.values()) if (j.status === "running") out.add(j.sessionID);
    return out;
  }

  /** Jobs owned by any of these sessions: running ones, plus recently finished ones. Newest first. */
  jobsFor(sessionIDs: string[]): JobView[] {
    const ids = new Set(sessionIDs);
    const now = Date.now();
    for (const [k, j] of this.jobs)
      if (j.completed && now - j.completed > FINISHED_JOB_TTL) {
        this.jobs.delete(k);
        this.jobSeen.delete(k);
      }
    return [...this.jobs.values()].filter((j) => ids.has(j.sessionID)).sort((a, b) => b.started - a.started);
  }

  view(id: string): SessionView | undefined {
    const s = this.sessions.get(id);
    if (!s) return;
    return {
      id,
      title: titleOf(s),
      directory: s.info.location.directory,
      parentID: s.info.parentID,
      agent: s.info.agent,
      model: s.info.model,
      busy: s.busy,
      tokens: s.info.tokens as any,
      context: s.context,
      compactedAt: s.compactedAt,
      compacting: !!s.compacting,
      items: visibleItems(s),
      children: this.children(id),
    };
  }

  /** Re-fetch info and history (after changes made by another process, e.g. the CLI). */
  async reload(id: string) {
    const c = this.client();
    const s = this.sessions.get(id);
    if (!c || !s) return;
    const [info, msgs] = await Promise.all([c.getSession(id), c.messages(id)]);
    s.info = { ...s.info, ...info };
    const local = s.items.filter((i) => i.id.startsWith("local:"));
    s.items = [];
    s.compactedAt = undefined;
    s.index.clear();
    for (const m of msgs) this.applyHistory(s, m);
    for (const l of local) this.push(s, l);
    await this.loadPending(s);
    // Job ends sent while we weren't listening are lost too.
    await this.loadJobs(id);
    s.loaded = true;
    this.emitter.fire(id);
  }

  /**
   * Fetch the whole subagent tree under a session. Events only tell us about children created
   * while we're connected; older ones (and ones moved into worktrees) come from the session list.
   */
  async loadDescendants(rootID: string) {
    const c = this.client();
    if (!c) return;
    const seen = new Set<string>([rootID]);
    let frontier = [rootID];
    for (let depth = 0; depth < 8 && frontier.length; depth++) {
      const lists = await Promise.all(
        frontier.map((id) => this.background(() => c.listSessions({ parentID: id, limit: 200 }, null)).then((l) => l ?? [])),
      );
      frontier = [];
      for (const info of lists.flat()) {
        if (seen.has(info.id)) continue;
        seen.add(info.id);
        if (!this.sessions.has(info.id)) this.upsertInfo(info);
        frontier.push(info.id);
      }
    }
  }

  /**
   * Clear "working" on sessions whose run died with an earlier server (window reload, extension
   * install, crash). opencode leaves those marked busy with nothing running them, so they would show
   * "Working…" forever and Stop can't end them. Only call this for sessions this window drives:
   * a session missing here may be running on another window's server.
   */
  async reconcileBusy(ids: Iterable<string>): Promise<void> {
    const c = this.client();
    if (!c) return;
    const stale = [...ids].filter((id) => this.sessions.get(id)?.busy);
    if (!stale.length) return;
    const asked = Date.now();
    const active = await c.activeSessions().catch(() => undefined);
    if (!active) return;
    for (const id of stale) {
      const s = this.sessions.get(id);
      // Skip anything that had an event around the request (a run that just started may not be listed yet).
      if (!s?.busy || active.has(id) || (this.lastEventAt.get(id) ?? 0) > asked - 5000) continue;
      s.busy = false;
      for (const it of s.items) {
        if ((it.kind === "text" || it.kind === "reasoning") && it.streaming) it.streaming = false;
        if (it.kind === "tool" && (it.status === "running" || it.status === "pending")) Object.assign(it, { status: "error", error: it.error ?? "Interrupted (the opencode server stopped)" });
      }
      (s.info as any).outcome = "interrupted";
      this.push(s, { kind: "notice", id: `stale:${id}:${s.info.time.busy}`, level: "info", text: "This run ended when the opencode server stopped (window reload or update). Send a message to continue." });
      this.emitter.fire(id);
    }
  }

  /** Drop a session (and its subagents) from the cache after it was deleted. */
  forget(id: string) {
    for (const c of this.children(id)) this.forget(c.id);
    this.sessions.delete(id);
    this.lastEventAt.delete(id);
    this.emitter.fire(id);
  }

  /** Extension-local note in a transcript (not sent to the model, not persisted). */
  addLocalNotice(sessionID: string, text: string, level: "info" | "error") {
    const s = this.sessions.get(sessionID);
    if (!s) return;
    this.push(s, { kind: "notice", id: `local:${Date.now()}:${Math.random()}`, level, text });
    this.emitter.fire(sessionID);
  }

  /** Load history once (subsequent updates come from events). */
  /** History loads in flight, so a session is never fetched twice at once. */
  private loading = new Map<string, Promise<void>>();

  /**
   * Low-priority work (context sizes, subagent listings) runs a couple of requests at a time and
   * pauses while a transcript the user opened is loading, so a large subagent tree never makes
   * opening one subagent wait behind requests for all the others.
   */
  private bg = { queue: [] as (() => Promise<void>)[], running: 0, paused: 0 };

  background<T>(job: () => Promise<T>): Promise<T | undefined> {
    return new Promise((resolve) => {
      this.bg.queue.push(() => job().then(resolve, () => resolve(undefined)));
      this.pump();
    });
  }

  private pump() {
    while (!this.bg.paused && this.bg.running < BACKGROUND_CONCURRENCY && this.bg.queue.length) {
      const job = this.bg.queue.shift()!;
      this.bg.running++;
      void job().finally(() => {
        this.bg.running--;
        this.pump();
      });
    }
  }

  /** Load a transcript the user is opening, ahead of any background work. */
  async open(id: string): Promise<void> {
    this.bg.paused++;
    try {
      await this.ensureLoaded(id);
    } finally {
      this.bg.paused--;
      this.pump();
    }
  }

  ensureLoaded(id: string): Promise<void> {
    if (this.sessions.get(id)?.loaded) return Promise.resolve();
    let p = this.loading.get(id);
    if (!p) {
      p = this.load(id).finally(() => this.loading.delete(id));
      this.loading.set(id, p);
    }
    return p;
  }

  /**
   * Context size of a session whose history isn't loaded, from its newest messages only (the
   * session's own `tokens` is a running total, not the current context). Cheap even for long sessions.
   */
  async loadContext(id: string): Promise<void> {
    const c = this.client();
    const s = this.sessions.get(id);
    if (!c || !s || s.loaded || s.context !== undefined) return;
    const r = await c.request<{ data: any[] }>("GET", `/api/session/${id}/message`, { query: { order: "desc", limit: 10 } });
    for (const m of r.data ?? []) {
      if (m.type === "compaction" && m.status !== "failed") return; // compacted since: unknown until the next step
      const ctx = m.type === "assistant" ? contextOf(m.tokens) : undefined;
      if (ctx) {
        if (!s.loaded && s.context === undefined) {
          s.context = ctx;
          this.emitter.fire(id);
        }
        return;
      }
    }
  }

  private async load(id: string) {
    const c = this.client();
    if (!c) return;
    let s = this.sessions.get(id);
    if (!s) {
      this.upsertInfo(await c.getSession(id));
      s = this.sessions.get(id)!;
    }
    if (s.loaded) return;
    const msgs = await c.messages(id);
    s.items = [];
    s.compactedAt = undefined;
    s.index.clear();
    for (const m of msgs) this.applyHistory(s, m);
    await this.loadPending(s);
    await this.loadJobs(id);
    s.loaded = true;
    this.emitter.fire(id);
  }

  private applyHistory(s: SessionState, m: any) {
    if (m.type === "user") {
      this.push(s, { kind: "user", id: m.id, text: m.text ?? "", time: m.time?.created ?? 0, files: toViews(m.files, m.id, this.thumbs) });
    } else if (m.type === "assistant") {
      const ctx = contextOf(m.tokens);
      if (ctx) s.context = ctx;
      let ord = 0;
      for (const part of m.content ?? []) {
        if (part.type === "text") this.push(s, { kind: "text", id: `${m.id}:t:${ord++}`, text: part.text, streaming: false });
        else if (part.type === "reasoning") this.push(s, { kind: "reasoning", id: `${m.id}:r:${ord++}`, text: part.text, streaming: false });
        else if (part.type === "tool") {
          const st = part.state ?? part;
          const status = st.status === "error" || st.status === "failed" ? "error" : st.status === "completed" || st.status === "success" || st.content || st.output ? "success" : "pending";
          this.push(s, {
            kind: "tool",
            id: part.id,
            name: part.name ?? part.tool ?? "tool",
            input: part.input ?? st.input,
            status,
            output: contentText(st.content ?? part.content ?? st.output),
            error: st.error ? String(st.error?.message ?? st.error) : undefined,
            metadata: st.metadata ?? part.metadata,
          });
        }
      }
      if (m.error) this.push(s, { kind: "notice", id: `${m.id}:err`, level: "error", text: String(m.error?.message ?? m.error) });
    } else if (m.type === "synthetic" && m.text) {
      this.push(s, syntheticItem(m.id, m.text, m.description, m.metadata));
    } else if (m.type === "compaction") {
      const status = m.status === "running" ? "running" : m.status === "failed" || m.status === "error" ? "failed" : "done";
      this.push(s, { kind: "compaction", id: m.id, status, reason: m.reason, text: m.summary ?? "", error: m.error ? errText(m.error) : undefined });
      if (status === "done") s.compactedAt = s.items.length;
    }
  }

  private pushForm(s: SessionState, f: any, state: "pending" | "answered" | "cancelled") {
    if (!f?.id) return;
    this.push(s, {
      kind: "form",
      id: f.id,
      title: f.title ?? "Question",
      fields: f.fields ?? [],
      formKind: f.metadata?.kind,
      toolID: f.metadata?.tool?.id,
      state,
    });
  }

  /**
   * Permission requests and forms that are still waiting. They only arrive as events, so a tab
   * opened (or reloaded) after they were raised would otherwise never show them and the agent
   * would wait forever.
   */
  private async loadPending(s: SessionState) {
    const c = this.client();
    if (!c) return;
    const [perms, forms] = await Promise.all([
      c.pendingPermissions(s.info.id).catch(() => []),
      c.pendingForms(s.info.id).catch(() => []),
    ]);
    for (const p of perms)
      if (!s.index.has(p.id))
        this.push(s, { kind: "permission", id: p.id, action: p.action, resources: p.resources ?? [], message: p.message, save: p.save, state: "pending" });
    for (const f of forms) if (!s.index.has(f.id)) this.pushForm(s, f, "pending");
  }

  private push(s: SessionState, item: Item) {
    const at = s.index.get(item.id);
    if (at !== undefined) s.items[at] = item;
    else {
      s.index.set(item.id, s.items.length);
      s.items.push(item);
    }
  }

  private find<K extends Item["kind"]>(s: SessionState, id: string): Extract<Item, { kind: K }> | undefined {
    const at = s.index.get(id);
    return at === undefined ? undefined : (s.items[at] as any);
  }

  handle(e: OcEvent) {
    const d = e.data ?? {};
    const sid: string | undefined = d.sessionID ?? d.form?.sessionID;

    if (e.type === "session.created") {
      const known = this.sessions.has(d.sessionID);
      const parentKnown = !!d.parentID && this.sessions.has(d.parentID);
      if (!known && !parentKnown && !this.scope({ parentID: d.parentID, directory: (d.location ?? e.location)?.directory })) {
        this.outOfScope.add(d.sessionID);
        return;
      }
      this.upsertInfo({
        id: d.sessionID,
        parentID: d.parentID,
        projectID: d.projectID,
        title: d.title,
        agent: d.agent,
        model: d.model,
        location: d.location ?? e.location,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: e.created ?? Date.now(), updated: e.created ?? Date.now() },
      } as SessionInfo);
      const s = this.sessions.get(d.sessionID)!;
      s.loaded = true; // brand new, nothing to fetch
      return;
    }
    if (e.type === "experimental.job.updated") {
      if (d.info?.id) {
        this.upsertJob(d.info);
        this.emitter.fire(d.info.sessionID);
      }
      return;
    }
    if (!sid) return;
    const s = this.sessions.get(sid);
    if (!s) {
      // Unknown session (e.g. created before we connected): fetch lazily, but only take it in if it
      // belongs here; the shared service streams every project's sessions.
      if (e.type === "session.moved") this.outOfScope.delete(sid); // may have moved into this window's folders
      if (this.outOfScope.has(sid)) return;
      this.outOfScope.add(sid); // also dedupes fetches while this one is in flight
      void this.client()
        ?.getSession(sid)
        .then(
          (i) => {
            const parentKnown = !!i.parentID && this.sessions.has(i.parentID);
            if (!parentKnown && !this.scope({ parentID: i.parentID, directory: i.location?.directory })) return;
            this.outOfScope.delete(sid);
            this.upsertInfo(i);
          },
          () => this.outOfScope.delete(sid),
        );
      return;
    }
    s.info.time.updated = e.created ?? Date.now();
    this.lastEventAt.set(sid, Date.now());

    switch (e.type) {
      case "session.renamed":
        s.info.title = d.title;
        break;
      case "session.moved":
        s.info.location = d.location;
        break;
      case "session.agent.selected":
        s.info.agent = d.agent;
        break;
      case "session.model.selected":
        s.info.model = d.model;
        break;
      case "session.usage.updated":
        s.info.tokens = d.tokens;
        s.info.cost = d.cost;
        break;
      case "session.deleted":
        this.forget(sid);
        break;
      case "session.archived":
        (s.info as any).time.archived = e.created ?? Date.now();
        break;
      case "session.unarchived":
        (s.info as any).time.archived = undefined;
        break;
      case "session.inbox.enqueued":
        if (d.item?.type === "user")
          this.push(s, { kind: "user", id: d.inboxID, text: d.item.payload?.text ?? "", time: e.created ?? Date.now(), files: toViews(d.item.payload?.files, d.inboxID, this.thumbs) });
        // Background results and "moved to background" notes (history has them as synthetic messages).
        else if (d.item?.type === "synthetic" && d.item.payload?.text)
          this.push(s, syntheticItem(d.inboxID, d.item.payload.text, d.item.payload.description, d.item.payload.metadata));
        break;
      case "session.execution.started":
        s.busy = true;
        break;
      case "session.execution.succeeded":
      case "session.execution.interrupted":
        (s.info as any).outcome = e.type === "session.execution.succeeded" ? "succeeded" : "interrupted";
        s.busy = false;
        break;
      case "session.idle":
        s.busy = false;
        break;
      case "session.execution.failed":
        (s.info as any).outcome = "failed";
        s.busy = false;
        this.push(s, { kind: "notice", id: e.id ?? `fail:${Date.now()}`, level: "error", text: errText(d.error) });
        break;
      case "session.step.ended": {
        const ctx = contextOf(d.tokens);
        if (ctx) s.context = ctx;
        break;
      }
      case "session.step.failed":
        this.push(s, { kind: "notice", id: `${d.assistantMessageID}:err`, level: "error", text: errText(d.error) });
        break;
      case "session.retry.scheduled":
        this.push(s, { kind: "notice", id: `${d.assistantMessageID}:retry:${d.attempt}`, level: "info", text: `Retrying (attempt ${d.attempt}): ${errText(d.error)}` });
        break;
      case "session.text.started":
        this.push(s, { kind: "text", id: `${d.assistantMessageID}:t:${d.ordinal}`, text: "", streaming: true });
        break;
      case "session.text.delta": {
        const it = this.find<"text">(s, `${d.assistantMessageID}:t:${d.ordinal}`);
        if (it) it.text += d.delta;
        else this.push(s, { kind: "text", id: `${d.assistantMessageID}:t:${d.ordinal}`, text: d.delta, streaming: true });
        break;
      }
      case "session.text.ended":
        this.push(s, { kind: "text", id: `${d.assistantMessageID}:t:${d.ordinal}`, text: d.text, streaming: false });
        break;
      case "session.reasoning.started":
        this.push(s, { kind: "reasoning", id: `${d.assistantMessageID}:r:${d.ordinal}`, text: "", streaming: true });
        break;
      case "session.reasoning.delta": {
        const it = this.find<"reasoning">(s, `${d.assistantMessageID}:r:${d.ordinal}`);
        if (it) it.text += d.delta;
        break;
      }
      case "session.reasoning.ended":
        this.push(s, { kind: "reasoning", id: `${d.assistantMessageID}:r:${d.ordinal}`, text: d.text, streaming: false });
        break;
      case "session.tool.input.started":
        this.push(s, { kind: "tool", id: d.id, name: d.name, input: undefined, inputText: "", status: "pending" });
        break;
      case "session.tool.input.delta": {
        const it = this.find<"tool">(s, d.id);
        if (it) it.inputText = (it.inputText ?? "") + d.delta;
        break;
      }
      case "session.tool.called": {
        const it = this.find<"tool">(s, d.id);
        if (it) {
          it.input = d.input;
          it.status = "running";
        } else this.push(s, { kind: "tool", id: d.id, name: d.name ?? "tool", input: d.input, status: "running" });
        break;
      }
      case "session.tool.progress": {
        const it = this.find<"tool">(s, d.id);
        if (it) it.metadata = { ...(it.metadata ?? {}), ...(d.metadata ?? {}) };
        break;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const it = this.find<"tool">(s, d.id);
        if (it) {
          it.status = e.type === "session.tool.success" ? "success" : "error";
          it.output = contentText(d.content);
          it.metadata = d.metadata ?? it.metadata;
          if (d.error) it.error = errText(d.error);
        }
        break;
      }
      case "session.compaction.started": {
        // Whatever was streaming was cut off by the compaction; don't leave it looking live ("Thinking…").
        for (const it of s.items) if ((it.kind === "text" || it.kind === "reasoning") && it.streaming) it.streaming = false;
        s.compacting = d.inputID ?? e.id ?? `compact:${Date.now()}`;
        this.push(s, { kind: "compaction", id: s.compacting!, status: "running", reason: d.reason, text: "" });
        break;
      }
      case "session.compaction.delta": {
        const it = s.compacting ? this.find<"compaction">(s, s.compacting) : undefined;
        if (it) it.text += d.text ?? "";
        break;
      }
      case "session.compaction.ended":
      case "session.compaction.failed": {
        const ok = e.type === "session.compaction.ended";
        const id = s.compacting ?? d.inputID ?? e.id ?? `compact:${Date.now()}`;
        const it = this.find<"compaction">(s, id);
        const done = { kind: "compaction" as const, id, status: ok ? ("done" as const) : ("failed" as const), reason: d.reason, text: ok ? d.text ?? it?.text ?? "" : it?.text ?? "", error: ok ? undefined : errText(d.error) };
        if (it) Object.assign(it, done);
        else this.push(s, done);
        s.compacting = undefined;
        if (ok) {
          s.context = undefined; // unknown until the next step reports
          s.compactedAt = s.items.length;
        }
        break;
      }
      case "session.synthetic":
        if (d.text) this.push(s, syntheticItem(e.id ?? `syn:${Date.now()}`, d.text, d.description, d.metadata));
        break;
      case "session.revert.staged":
        s.info.revert = d.revert;
        break;
      case "session.revert.cleared":
        s.info.revert = undefined;
        break;
      case "session.revert.committed":
        s.info.revert = undefined;
        void this.reload(sid);
        break;
      case "permission.asked":
        this.push(s, { kind: "permission", id: d.id, action: d.action, resources: d.resources ?? [], message: d.message, save: d.save, state: "pending" });
        break;
      case "form.created":
        this.pushForm(s, d.form, "pending");
        break;
      case "form.replied": {
        const it = this.find<"form">(s, d.id);
        if (it) {
          it.state = "answered";
          it.answer = d.answer;
        }
        break;
      }
      case "form.cancelled": {
        const it = this.find<"form">(s, d.id);
        if (it) it.state = "cancelled";
        break;
      }
      case "permission.replied": {
        const it = this.find<"permission">(s, d.requestID);
        if (it) it.state = d.reply;
        break;
      }
      default:
        return; // no change worth re-rendering
    }
    this.emitter.fire(sid);
  }

  dispose() {
    this.emitter.dispose();
  }
}

/** Hide messages from a staged revert onward (what /undo removed; /redo brings them back). */
function visibleItems(s: SessionState): Item[] {
  const cut = (s.info as any).revert?.messageID as string | undefined;
  const at = cut ? s.index.get(cut) : undefined;
  const items = at === undefined ? s.items : s.items.slice(0, at);
  // A form replaces the card of the tool call that raised it (e.g. the question tool's raw JSON).
  const formTools = new Set(items.flatMap((i) => (i.kind === "form" && i.toolID ? [i.toolID] : [])));
  return formTools.size ? items.filter((i) => !(i.kind === "tool" && formTools.has(i.id))) : items;
}

/** Synthetic messages: subagent reports and other background results become cards; anything else is a notice. */
function syntheticItem(id: string, text: string, description?: string, metadata?: any): Item {
  const m = /<background-result\b([^>]*)>([\s\S]*?)(?:<\/background-result>\s*)?$/.exec(text.trim());
  const attr = (k: string) => (m ? new RegExp(`${k}="([^"]*)"`).exec(m[1])?.[1] : undefined);
  const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  if (m && attr("kind") && attr("kind") !== "subagent") {
    return {
      kind: "jobResult",
      id,
      jobKind: attr("kind")!,
      jobID: metadata?.jobID ?? attr("id"),
      state: metadata?.state ?? attr("state"),
      title: unescape(attr("command") ?? attr("title") ?? attr("description") ?? description ?? attr("kind")!),
      text: m[2].trim(),
      exit: typeof metadata?.exit === "number" ? metadata.exit : undefined,
    };
  }
  // POST /session/:id/background tells the model what moved; show just the list.
  if (text.startsWith("User requested that active blocking work be moved to the background")) {
    const work = text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
    return { kind: "notice", id, level: "info", text: `Moved to the background: ${work.join(", ") || "running tools"}` };
  }
  const childID = metadata?.childID ?? attr("sessionID");
  if (metadata?.source === "subagent" || (m && attr("kind") === "subagent" && childID)) {
    return {
      kind: "subagentResult",
      id,
      childID,
      agent: metadata?.agent,
      state: metadata?.state ?? attr("state"),
      description: attr("description") ?? description,
      text: (m ? m[2] : text).trim(),
    };
  }
  return { kind: "notice", id, level: "info", text: description ?? text };
}

/** opencode titles new sessions itself (~1 s after the first prompt); until then show the prompt. */
function titleOf(s: SessionState): string {
  if (s.info.title) return s.info.title;
  const first = s.items.find((i) => i.kind === "user") as { text: string } | undefined;
  const t = first?.text.replace(/\s+/g, " ").trim();
  return t ? (t.length > 60 ? t.slice(0, 59) + "…" : t) : "New conversation";
}

function summarize(s: SessionState): SessionSummary {
  return {
    id: s.info.id,
    title: titleOf(s),
    agent: s.info.agent,
    parentID: s.info.parentID,
    directory: s.info.location.directory,
    updated: s.info.time.updated,
    busy: s.busy,
  };
}

function contentText(c: any): string | undefined {
  if (c == null) return undefined;
  if (typeof c === "string") return c;
  if (Array.isArray(c))
    return c
      .map((p) => (p?.type === "text" ? p.text : p?.type ? `[${p.type}]` : JSON.stringify(p)))
      .join("\n");
  return JSON.stringify(c, null, 2);
}

function errText(e: any): string {
  if (!e) return "Unknown error";
  if (typeof e === "string") return e;
  return e.message ?? e.data?.message ?? e._tag ?? JSON.stringify(e);
}

/** Context size implied by one step's usage: everything sent (fresh + cached) plus what it wrote back. */
function contextOf(t: any): number | undefined {
  if (!t) return;
  const n = (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0) + (t.output ?? 0);
  return n > 0 ? n : undefined;
}
