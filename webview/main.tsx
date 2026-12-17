import { Component, createContext, Fragment, render, type ComponentChildren } from "preact";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import "katex/dist/katex.min.css";
import { renderMarkdown } from "./markdown";
import type { AgentConfigEdit, AgentConfigView, AgentNode, Attachment, AttachmentView, Completion, JobView, FormAnswer, FormField, FormValue, HostToWebview, Item, SessionSummary, SessionView, SlashCommand, StateMessage, WebviewToHost } from "../src/protocol";
import { StateDecoder } from "../src/stateDelta";
import "./style.css";

declare function acquireVsCodeApi(): { postMessage(m: WebviewToHost): void; getState(): any; setState(s: any): void };
const vscode = acquireVsCodeApi();
const send = (m: WebviewToHost) => vscode.postMessage(m);
const saveState = (patch: Record<string, unknown>) => vscode.setState({ ...(vscode.getState() ?? {}), ...patch });

type State = StateMessage;

/** Copy text from the webview; falls back to execCommand when the async clipboard API is unavailable. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

// Ctrl/Cmd+C on selected transcript text. VS Code normally forwards copy into webviews, but that
// doesn't reliably reach this view, so copy the selection ourselves (inputs keep native behaviour).
window.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "c" || e.shiftKey || e.altKey) return;
  if ((e.target as HTMLElement)?.closest?.("input, textarea")) return;
  const text = window.getSelection()?.toString() ?? "";
  if (text) void copyText(text);
});

function App() {
  const [st, setSt] = useState<State | null>(null);
  const [history, setHistory] = useState(false);
  const [help, setHelp] = useState(false);
  const [find, setFind] = useState<{ query: string; idx: number } | null>(null);
  const [jump, setJump] = useState<string | null>(null);
  // Page stack: chat → subagent tree → subagent transcript (→ its subagents …). Back pops.
  const [pages, setPages] = useState<Page[]>([{ kind: "chat" }]);
  const page = pages[pages.length - 1];
  const push = (p: Page) => setPages((ps) => [...ps, p]);
  const back = () => setPages((ps) => (ps.length > 1 ? ps.slice(0, -1) : ps));
  const home = () => setPages([{ kind: "chat" }]);
  // Tell the host which subagent transcript to stream into this tab.
  const viewID = page.kind === "agent" ? page.id : undefined;
  useEffect(() => send({ type: "viewSession", id: viewID }), [viewID]);
  // A different session: start from its chat, except that a subagent configuration with unsaved
  // edits stays open (it isn't tied to the session).
  useEffect(() => setPages((ps) => (leaveGuard && ps[ps.length - 1].kind === "agentConfig" ? [{ kind: "chat" }, ps[ps.length - 1]] : [{ kind: "chat" }])), [st?.active?.id]);
  useEffect(() => {
    if (pages.length < 2) return;
    const on = (e: KeyboardEvent | MouseEvent) => {
      // Esc in a field (including closing a dropdown) belongs to the field, not to navigation.
      const typing = (e.target as HTMLElement)?.closest?.("input, textarea, select");
      if (e instanceof KeyboardEvent ? (e.key === "Escape" && !typing) || (e.altKey && e.key === "ArrowLeft") : e.button === 3) {
        e.preventDefault();
        if (leaveGuard) leaveGuard();
        else back();
      }
    };
    window.addEventListener("keydown", on);
    window.addEventListener("mouseup", on);
    return () => {
      window.removeEventListener("keydown", on);
      window.removeEventListener("mouseup", on);
    };
  }, [pages.length]);
  useEffect(() => {
    const on = (e: MessageEvent<HostToWebview>) => {
      if (e.data?.type === "scrollTo") return setJump(e.data.id);
      if (e.data?.type === "openFind") return setFind((f) => f ?? { query: "", idx: 0 });
      if (e.data?.type !== "state") return;
      const full = decoder.decode(e.data);
      if (!full) {
        // Missed a change: ask once for everything, ignoring updates until it arrives.
        if (!resyncing) send({ type: "ready" });
        resyncing = true;
        return;
      }
      resyncing = false;
      setSt(full);
      const env = JSON.stringify([full.workspaceDirs, full.home, full.jobs]);
      if (env !== lastEnv) {
        lastEnv = env;
        itemEnvRev++;
        pathCtx = { roots: full.workspaceDirs, home: full.home };
        jobsById = new Map(full.jobs.map((j) => [j.id, j]));
      }
      // Persist the session and this tab's ownership token so both survive a window reload.
      saveState({ sessionID: full.active?.id, panelToken: full.panelToken });
    };
    const decoder = new StateDecoder();
    let resyncing = false;
    window.addEventListener("message", on);
    send({ type: "ready" });
    return () => window.removeEventListener("message", on);
  }, []);
  // The transcript scrolls under the floating dock: pad it by the dock's height, and keep it at the
  // end when the dock grows (a longer draft, attachments) if it was there.
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const app = dock?.parentElement;
    if (!dock || !app) return;
    const apply = () => {
      const t = app.querySelector<HTMLElement>(".transcript");
      const atEnd = t ? t.scrollHeight - t.scrollTop - t.clientHeight < 8 : false;
      app.style.setProperty("--dock-h", `${dock.offsetHeight}px`);
      if (t && atEnd) t.scrollTop = t.scrollHeight;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(dock);
    return () => ro.disconnect();
  }, [dock]);
  if (!st) return <div class="center muted">Starting OpenCode…</div>;

  const pickSession = (id?: string) => {
    setHistory(false);
    id ? send({ type: "selectSession", id }) : send({ type: "newSession" });
  };

  const openAgent = (id: string) => (id === st.active?.id ? home() : push({ kind: "agent", id }));

  if (page.kind === "agent") {
    const node = findNode(st.agentTree, page.id);
    const v = st.viewing?.id === page.id ? st.viewing : undefined;
    return (
      <div class="app">
        <PageHeader
          onBack={back}
          crumbs={crumbs(pages, st)}
          title={v?.title ?? node?.title ?? "Subagent"}
          status={node ? { busy: node.busy || !!v?.busy, waiting: node.waiting } : v && { busy: v.busy }}
          tags={[node?.agent ?? v?.agent, node?.branch].filter(Boolean) as string[]}
          action={
            (v?.busy || node?.busy) && st.ownership.state === "owner" ? (
              <button class="secondary" onClick={() => send({ type: "interruptSession", id: page.id })} title="Stop this subagent">
                ■ Stop
              </button>
            ) : undefined
          }
        />
        {v ? (
          <AgentCtx.Provider value={{ tree: st.agentTree, open: openAgent }}>
            <Transcript s={v} find={null} jump={null} onJumped={() => {}} nested onOpenAgent={openAgent} />
          </AgentCtx.Provider>
        ) : (
          <div class="center muted">Loading transcript…</div>
        )}
        <div class="column">
          <div class="muted small subagent-foot">
            <span>Subagents work on their own; their final reply is delivered to the parent conversation.</span>
            <span class="spacer" />
            {v && <ContextLine view={v} limit={contextLimit(st, v.model)} />}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div class="app docked">
      <TopBar
        st={st}
        historyOpen={history}
        setHistoryOpen={setHistory}
        onPick={pickSession}
        onNew={() => pickSession()}
      />
      {st.error && (
        <div class="column">
          <div class="banner error">{st.error}</div>
        </div>
      )}
      {st.active && find && <FindBar s={st.active} find={find} setFind={setFind} />}
      {st.active ? (
        <AgentCtx.Provider value={{ tree: st.agentTree, open: openAgent }}>
          <Transcript s={st.active} find={find} jump={jump} onJumped={() => setJump(null)} onOpenAgent={openAgent} canBackground={st.ownership.state === "owner"} />
        </AgentCtx.Provider>
      ) : <Welcome st={st} onPick={pickSession} />}
      {/* Floats over the bottom of the transcript, which fades out behind and beside it. */}
      <div class="dock" ref={setDock}>
      {st.active && (st.ownership.state === "other" || st.ownership.state === "none") && <OwnershipBanner st={st} />}
      <Composer st={st} onOpenAgent={openAgent} onAgents={() => push({ kind: "agents" })} onHistory={() => setHistory(true)} onHelp={() => setHelp(!help)} onFind={() => setFind({ query: "", idx: 0 })} />
      </div>
      {help && <HelpOverlay st={st} onClose={() => setHelp(false)} />}
      {page.kind === "agents" && (
        <AgentsModal tree={st.agentTree} limitOf={(m) => contextLimit(st, m)} onOpen={openAgent} onClose={back} onConfigure={() => push({ kind: "agentConfig" })} />
      )}
      {page.kind === "agentConfig" && <AgentConfigModal st={st} onBack={back} />}
    </div>
  );
}

function TopBar({
  st,
  historyOpen,
  setHistoryOpen,
  onPick,
  onNew,
}: {
  st: State;
  historyOpen: boolean;
  setHistoryOpen: (o: boolean) => void;
  onPick: (id?: string) => void;
  onNew: () => void;
}) {
  return (
    <div class="topbar">
      <div class="column tb-row">
      {!st.connected && <span class="dot bad" title="Not connected to opencode" />}
      <EditableTitle st={st} />
      <SessionDir dir={st.active?.directory} />
      <span class="spacer" />
      <HistoryDropdown st={st} open={historyOpen} setOpen={setHistoryOpen} onPick={onPick} />
      <button class="icon-btn" onClick={onNew} title="New conversation" aria-label="New conversation">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
          <path d="M8 3v10M3 8h10" />
        </svg>
      </button>
      </div>
    </div>
  );
}

/** The session's folder beside the title, when it isn't the folder open in VS Code (e.g. after /cd or in a worktree). */
function SessionDir({ dir }: { dir?: string }) {
  const norm = (x: string) => (x.length > 1 ? x.replace(/\/+$/, "") : x);
  if (!dir || pathCtx.roots.some((r) => norm(r) === norm(dir))) return null;
  return (
    <span class="tb-dir" title={`Session folder: ${dir}${pathCtx.roots.length ? `\nOpen workspace: ${pathCtx.roots.join(", ")}` : ""}`}>
      <bdi>{tildify(norm(dir))}</bdi>
    </span>
  );
}

function tildify(p: string) {
  const h = pathCtx.home.replace(/\/+$/, "");
  return h && (p === h || p.startsWith(h + "/")) ? "~" + p.slice(h.length) : p;
}

/** Session title in the top bar; click to rename (Enter saves, Esc cancels). */
function EditableTitle({ st }: { st: State }) {
  const title = st.active ? st.active.title : "New conversation";
  const canEdit = !!st.active && st.ownership.state === "owner";
  const [draft, setDraft] = useState(title);
  const [focused, setFocused] = useState(false);
  // Follow renames from elsewhere (e.g. opencode's generated title) unless the user is typing.
  useEffect(() => {
    if (!focused) setDraft(title);
  }, [title, focused]);
  if (!canEdit)
    return (
      <span class="tb-title" title={st.active?.directory}>
        {st.active?.parentID && <span class="pill">subagent</span>}
        {title}
      </span>
    );
  const commit = () => {
    const t = draft.trim();
    if (t && t !== title) send({ type: "rename", title: t });
    else setDraft(title);
  };
  // A real input styled as text: hover shows the edit box, a single click puts the caret where you clicked.
  return (
    <input
      class="tb-title-input"
      value={draft}
      spellcheck={false}
      title={`${st.active?.directory ?? ""}\nClick to rename · Enter to save · Esc to cancel`}
      onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        commit();
      }}
      onKeyDown={(e) => {
        const el = e.target as HTMLInputElement;
        if (e.key === "Enter") el.blur();
        if (e.key === "Escape") {
          e.stopPropagation();
          setDraft(title);
          requestAnimationFrame(() => el.blur());
        }
      }}
    />
  );
}

function ago(t: number) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function SessionList({ sessions, activeID, onPick, limit }: { sessions: SessionSummary[]; activeID?: string; onPick: (id: string) => void; limit?: number }) {
  if (!sessions.length) return <div class="muted">No conversations yet.</div>;
  return (
    <div class="slist">
      {sessions.slice(0, limit ?? sessions.length).map((s) => (
        <div class={`srow ${s.id === activeID ? "active" : ""}`} onClick={() => onPick(s.id)}>
          {s.busy && <span class="dot busy" />}
          <span class="stitle">{s.title}</span>
          <span class="muted">{ago(s.updated)}</span>
          <button
            class="srow-del"
            title="Delete or archive…"
            onClick={(e) => {
              e.stopPropagation();
              send({ type: "deleteSession", id: s.id });
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
              <path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  );
}

/** History as a dropdown under its top-bar button: search, date groups, keyboard navigation, delete. */
function HistoryDropdown({ st, open, setOpen, onPick }: { st: State; open: boolean; setOpen: (o: boolean) => void; onPick: (id?: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  useEffect(() => {
    if (!open) return;
    setQ("");
    setSel(0);
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);
  const query = q.trim().toLowerCase();
  const list = st.sessions.filter((s) => !query || s.title.toLowerCase().includes(query));
  const groups = groupByDate(list);
  const flat = groups.flatMap(([, items]) => items);
  const cur = Math.min(sel, Math.max(0, flat.length - 1));
  const pick = (id?: string) => {
    setOpen(false);
    onPick(id);
  };
  return (
    <div class="hist-dd" ref={ref}>
      <button class={`icon-btn ${open ? "on" : ""}`} onClick={() => setOpen(!open)} title="Past conversations" aria-label="Past conversations">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" />
          <path d="M2.5 2.5v2.5H5" />
          <path d="M8 5v3.2l2.2 1.3" />
        </svg>
      </button>
      {open && (
        <div class="hist-menu">
          <input
            class="hist-search"
            autoFocus
            placeholder="Search conversations…"
            value={q}
            onInput={(e) => {
              setQ((e.target as HTMLInputElement).value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
                e.preventDefault();
                setSel((cur + 1) % Math.max(1, flat.length));
              } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
                e.preventDefault();
                setSel((cur - 1 + flat.length) % Math.max(1, flat.length));
              } else if (e.key === "Enter" && flat[cur]) {
                e.preventDefault();
                pick(flat[cur].id);
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setOpen(false);
              }
            }}
          />
          <div class="hist-list">
            {flat.length === 0 && <div class="muted hist-empty">{query ? "No matching conversations." : "No conversations yet."}</div>}
            {groups.map(([label, items]) => (
              <div class="hist-group">
                <div class="dd-label">{label}</div>
                {items.map((s) => {
                  const i = flat.indexOf(s);
                  return (
                    <div
                      class={`srow ${s.id === st.active?.id ? "active" : ""} ${i === cur ? "sel" : ""}`}
                      onMouseEnter={() => setSel(i)}
                      onClick={() => pick(s.id)}
                      title={s.directory}
                    >
                      {s.busy ? <span class="agent-dot on" title="Working" /> : <span class="hist-gap" />}
                      <span class="stitle">{s.title}</span>
                      <span class="muted small">{ago(s.updated)}</span>
                      <button
                        class="srow-del"
                        title="Delete or archive…"
                        onClick={(e) => {
                          e.stopPropagation();
                          send({ type: "deleteSession", id: s.id });
                        }}
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function groupByDate(list: SessionSummary[]): [string, SessionSummary[]][] {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const today = day.getTime();
  const yesterday = today - 86400000;
  const week = today - 6 * 86400000;
  const buckets: [string, SessionSummary[]][] = [["Today", []], ["Yesterday", []], ["Previous 7 days", []], ["Older", []]];
  for (const s of list) buckets[s.updated >= today ? 0 : s.updated >= yesterday ? 1 : s.updated >= week ? 2 : 3][1].push(s);
  return buckets.filter(([, items]) => items.length);
}

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
      <path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5" />
    </svg>
  );
}

function Welcome({ st, onPick }: { st: State; onPick: (id?: string) => void }) {
  const model = st.defaultModel ? `${st.defaultModel.providerID}/${st.defaultModel.id}` : "no default model";
  return (
    <div class="transcript">
      <div class="column welcome">
        <div class="logo">&gt;_</div>
        <h2>What should we build?</h2>
        <p class="muted">
          {st.connected ? `opencode ${st.serverVersion ?? ""} · ${model}` : "Connecting to opencode…"}
        </p>
        <div class="tips">
          <div><kbd>Enter</kbd> send · <kbd>Shift+Enter</kbd> newline · <kbd>Esc</kbd> stop · <kbd>Shift+Tab</kbd> switch mode</div>
          <div><code>/worktree &lt;task&gt;</code> run a task in an isolated git worktree</div>
          <div><code>/</code> opens the command menu (same commands as the opencode CLI)</div>
        </div>
        {st.sessions.length > 0 && (
          <div class="recent">
            <div class="label">Recent</div>
            <SessionList sessions={st.sessions} onPick={onPick} limit={6} />
          </div>
        )}
      </div>
    </div>
  );
}

function itemText(it: Item): string {
  switch (it.kind) {
    case "user":
    case "text":
    case "reasoning":
    case "notice":
      return it.text;
    case "tool":
      return `${toolSummary(it.name, it.input).title}\n${it.output ?? ""}\n${it.error ?? ""}`;
    case "permission":
      return `${it.action} ${it.resources.join(" ")} ${it.message ?? ""}`;
    case "subagentResult":
      return `${it.description ?? ""}\n${it.text}`;
    case "jobResult":
      return `${it.title}\n${it.text}`;
    case "compaction":
      return `context compacted\n${it.text}`;
    case "form":
      return [it.title, ...it.fields.flatMap((f) => [f.title, f.description, ...(f.options ?? []).map((o) => o.label)])].filter(Boolean).join("\n");
  }
}

function findHits(s: SessionView, query: string): string[] {
  const q = query.trim().toLowerCase();
  return q ? s.items.filter((it) => itemText(it).toLowerCase().includes(q)).map((it) => it.id) : [];
}

function FindBar({ s, find, setFind }: { s: SessionView; find: { query: string; idx: number }; setFind: (f: { query: string; idx: number } | null) => void }) {
  const hits = findHits(s, find.query);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const step = (d: number) => hits.length && setFind({ ...find, idx: (find.idx + d + hits.length) % hits.length });
  return (
    <div class="findbar">
      <div class="column tb-row">
        <input
          ref={ref}
          placeholder="Find in session"
          value={find.query}
          onInput={(e) => setFind({ query: (e.target as HTMLInputElement).value, idx: 0 })}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            }
            if (e.key === "Escape") setFind(null);
          }}
        />
        <span class="muted small">{find.query ? (hits.length ? `${Math.min(find.idx, hits.length - 1) + 1} of ${hits.length}` : "No results") : ""}</span>
        <button class="ghost" title="Previous (Shift+Enter)" onClick={() => step(-1)}>↑</button>
        <button class="ghost" title="Next (Enter)" onClick={() => step(1)}>↓</button>
        <button class="ghost" title="Close (Esc)" onClick={() => setFind(null)}>✕</button>
      </div>
    </div>
  );
}

/** Lets transcript cards look up live subagent status and open a subagent's page. */
const AgentCtx = createContext<{ tree?: AgentNode; open: (id: string) => void }>({ open: () => {} });

type Page = { kind: "chat" } | { kind: "agents" } | { kind: "agentConfig" } | { kind: "agent"; id: string };

/** Working, or waiting on its own background jobs: either way it isn't done, so it keeps the green light. */
function live(n: { busy: boolean; waiting?: boolean }) {
  return n.busy || !!n.waiting;
}
function stateOf(n: AgentNode, doneWord = "idle") {
  return n.busy ? "working" : n.waiting ? "waiting" : n.failed ? "failed" : doneWord;
}
const WAITING_TIP = "Waiting for its background tasks to finish before its final reply";

function flatten(n: AgentNode | undefined): AgentNode[] {
  return n ? n.children.flatMap((c) => [c, ...flatten(c)]) : [];
}
function findNode(n: AgentNode | undefined, id: string): AgentNode | undefined {
  if (!n) return;
  if (n.id === id) return n;
  for (const c of n.children) {
    const hit = findNode(c, id);
    if (hit) return hit;
  }
}
function crumbs(pages: Page[], st: State): string[] {
  return pages.slice(0, -1).map((p) =>
    p.kind === "chat"
      ? st.active?.title ?? "Chat"
      : p.kind === "agents"
        ? "Subagents"
        : p.kind === "agentConfig"
          ? "Configure subagents"
          : findNode(st.agentTree, p.id)?.title ?? "Subagent",
  );
}

function AgentsIcon() {
  return (
    <svg class="agents-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
      <circle cx="8" cy="3.2" r="2" />
      <circle cx="3.2" cy="12.6" r="2" />
      <circle cx="12.8" cy="12.6" r="2" />
      <path d="M8 5.2v3M8 8.2L4.2 10.8M8 8.2l3.8 2.6" />
    </svg>
  );
}

/** Top-bar button: subagent count with a green light while any is working, grey when all are idle. */
function AgentsButton({ tree, onClick }: { tree?: AgentNode; onClick: () => void }) {
  const all = flatten(tree);
  const active = all.filter(live).length;
  const working = all.filter((a) => a.busy).length;
  return (
    <button
      class={`ghost agents-btn ${active ? "active" : ""}`}
      onClick={onClick}
      title={
        active
          ? `${working} working · ${active - working} waiting — click for the subagent overview`
          : `No subagent is active (${all.length} in this conversation) — click for the subagent overview`
      }
    >
      <span class={`agent-dot ${active ? "on" : ""}`} />
      <AgentsIcon />
      {active > 0 && (
        <>
          <span class="agents-count">{active}</span>
          <span class="muted agents-label">active</span>
        </>
      )}
    </button>
  );
}

function PageHeader({
  onBack,
  crumbs,
  title,
  status,
  tags,
  action,
}: {
  onBack: () => void;
  crumbs: string[];
  title: string;
  status?: { busy: boolean; waiting?: boolean };
  tags?: string[];
  action?: any;
}) {
  return (
    <div class="topbar page-header">
      <div class="column tb-row">
        <button class="ghost back-btn" onClick={onBack} title="Back (Esc or Alt+←)">
          ← Back
        </button>
        <div class="ph-main">
          <div class="crumbs muted">
            {crumbs.map((c, i) => (
              <span>
                {i > 0 && <span class="sep">›</span>}
                {truncate(c, 40)}
              </span>
            ))}
          </div>
          <div class="ph-title">
            {status && <span class={`agent-dot ${live(status) ? "on" : ""}`} title={status.busy ? "Working" : status.waiting ? WAITING_TIP : "Idle"} />}
            {status?.waiting && !status.busy && <span class="tag waiting" title={WAITING_TIP}>waiting</span>}
            <span class="tb-title">{title}</span>
            {tags?.map((t) => (
              <span class="tag">{t}</span>
            ))}
          </div>
        </div>
        {action}
      </div>
    </div>
  );
}

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** Centered window with the subagent tree drawn as a diagram (cards joined by connector lines). */
type LimitOf = (m?: { providerID: string; id: string }) => number | undefined;

function AgentsModal({
  tree,
  limitOf,
  onOpen,
  onClose,
  onConfigure,
}: {
  tree?: AgentNode;
  limitOf: LimitOf;
  onOpen: (id: string) => void;
  onClose: () => void;
  onConfigure: () => void;
}) {
  const all = flatten(tree);
  // Subagents whose history isn't loaded have no context size yet; have the host load them.
  useEffect(() => {
    send({ type: "loadAgentContexts" });
    send({ type: "getAgentConfig" }); // warms the cache so ⚙ Configure opens at once
  }, []);
  const working = all.filter((a) => a.busy).length;
  const waiting = all.filter((a) => !a.busy && a.waiting).length;
  const failed = all.filter((a) => !live(a) && a.failed).length;
  const idle = all.length - working - waiting - failed;
  return (
    <div class="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal agents-modal" role="dialog" aria-label="Subagents">
        <div class="modal-head">
          <AgentsIcon />
          <span class="modal-title">Subagents</span>
          <span class="muted small">
            <span class="agents-states">
              <span><span class="agent-dot on" /> {working} working</span>
              <span><span class="agent-dot on" /> {waiting} waiting</span>
              <span><span class="agent-dot" /> {idle} idle</span>
              <span><span class="agent-dot failed" /> {failed} failed</span>
            </span>
          </span>
          <span class="spacer" />
          <button class="secondary" onClick={onConfigure} title="Configure the subagents opencode can use (opencode.json)">
            ⚙ Configure
          </button>
          <button class="ghost modal-close" onClick={onClose} title="Close (Esc)">
            ✕
          </button>
        </div>
        <div class="modal-body">
          {tree && all.length ? (
            <div class="otree">
              <ul>
                <TreeNode n={tree} onOpen={onOpen} limitOf={limitOf} root />
              </ul>
            </div>
          ) : (
            <div class="center muted">No subagents in this conversation yet. Use ⚙ Configure to set up the subagents opencode can start.</div>
          )}
        </div>
        <div class="modal-foot muted small">
          <span><span class="agent-dot on" /> working / waiting</span>
          <span><span class="agent-dot" /> idle</span>
          <span><span class="agent-dot failed" /> failed</span>
          <span>Click a node to open its transcript</span>
        </div>
      </div>
    </div>
  );
}

type AgentDraft = AgentConfigView & { isNew?: boolean; removed?: boolean };

const editable = (a: AgentDraft): AgentConfigEdit => ({
  id: a.id,
  model: a.model || undefined,
  variant: a.model ? a.variant || undefined : undefined,
  description: a.description || undefined,
  system: a.system || undefined,
  mode: a.mode || undefined,
  steps: a.steps || undefined,
  color: a.color || undefined,
  hidden: a.hidden || undefined,
  disabled: a.disabled || undefined,
});

/** Edit `agents.<id>` in opencode.json: model, effort, description, instructions, mode, steps, color, flags. */
/**
 * The last subagent configuration the host sent. Fetched when the Subagents box opens, so ⚙ Configure
 * shows it at once (even while the extension is busy with many streaming subagents) and refreshes it.
 */
let agentConfigCache: { path?: string; agents: AgentConfigView[] } | undefined;
/**
 * Set while the subagent configuration has unsaved edits: going back (Esc, mouse back button,
 * clicking outside, ‹) asks before throwing them away instead of leaving.
 */
let leaveGuard: (() => void) | undefined;
window.addEventListener("message", (e: MessageEvent<HostToWebview>) => {
  const d = e.data;
  if (d?.type === "agentConfig" && d.agents) agentConfigCache = { path: d.path, agents: d.agents };
  if (d?.type === "agentConfigSaved" && !d.error) agentConfigCache = undefined;
});

function AgentConfigModal({ st, onBack }: { st: State; onBack: () => void }) {
  const cached = agentConfigCache;
  const [path, setPath] = useState<string | undefined>(cached?.path);
  const [orig, setOrig] = useState<AgentDraft[] | null>(cached ? cached.agents : null);
  const [drafts, setDrafts] = useState<AgentDraft[]>(cached ? cached.agents.map((a) => ({ ...a })) : []);
  const [sel, setSel] = useState<string | undefined>(cached?.agents[0]?.id);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  // Whether the user has changed anything yet (a refresh must not throw their edits away).
  const touched = useRef(false);
  useEffect(() => {
    const on = (e: MessageEvent<HostToWebview>) => {
      const d = e.data;
      if (d?.type === "agentConfig") {
        setError(d.error);
        if (d.agents && !touched.current) {
          setPath(d.path);
          setOrig(d.agents);
          setDrafts(d.agents.map((a) => ({ ...a })));
          setSel((cur) => (cur && d.agents!.some((a) => a.id === cur) ? cur : d.agents![0]?.id));
        }
      }
      if (d?.type === "agentConfigSaved") {
        setSaving(false);
        if (d.error) setError(d.error);
        else onBack();
      }
    };
    window.addEventListener("message", on);
    send({ type: "getAgentConfig" });
    return () => window.removeEventListener("message", on);
  }, []);

  const isDirty = (a: AgentDraft) => {
    if (a.isNew || a.removed) return true;
    const o = orig?.find((x) => x.id === a.id);
    return !o || JSON.stringify(editable(o)) !== JSON.stringify(editable(a));
  };
  const dirty = drafts.some(isDirty);
  const cur = drafts.find((a) => a.id === sel);
  const editDrafts = (fn: (ds: AgentDraft[]) => AgentDraft[]) => {
    touched.current = true;
    setDrafts(fn);
  };
  const update = (patch: Partial<AgentDraft>) => editDrafts((ds) => ds.map((a) => (a.id === sel ? { ...a, ...patch } : a)));
  const newIdTaken = (id: string) => drafts.filter((a) => a.id === id).length > 1;
  // Only changed entries are checked (an untouched entry is written back as it is).
  const problemOf = (a: AgentDraft): { field: "name" | "description"; text: string } | undefined => {
    if (a.removed || !isDirty(a)) return;
    if (!a.id) return { field: "name", text: "Give it a name." };
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(a.id)) return { field: "name", text: "Names can only use letters, digits, - and _ (no spaces or dots), starting with a letter or digit." };
    if (newIdTaken(a.id)) return { field: "name", text: `There's already a subagent named "${a.id}".` };
    if (!a.builtIn && !a.description?.trim()) return { field: "description", text: "A description is required: the main agent reads it to decide when to start this subagent." };
  };
  const invalid = drafts.find((a) => problemOf(a));
  // Set when Save was clicked with a problem: says what blocks saving until it's fixed.
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    if (!invalid) setBlocked(false);
  }, [!!invalid]);
  const save = () => {
    if (!dirty || saving) return;
    if (invalid) {
      setSel(invalid.id);
      setBlocked(true);
      return;
    }
    setSaving(true);
    setError(undefined);
    send({
      type: "saveAgentConfig",
      edits: drafts.filter((a) => !a.removed && isDirty(a)).map(editable),
      removed: drafts.filter((a) => a.removed && !a.isNew).map((a) => a.id),
    });
  };
  const addNew = () => {
    let n = 1;
    while (drafts.some((a) => a.id === `subagent-${n}`)) n++;
    const a: AgentDraft = { id: `subagent-${n}`, name: `subagent-${n}`, builtIn: false, inConfig: false, source: "json", file: path, permissionRules: 0, mode: "subagent", isNew: true };
    editDrafts((ds) => [...ds, a]);
    setSel(a.id);
  };
  const modelOpt = cur?.model ? st.models.find((m) => `${m.providerID}/${m.id}` === cur.model) : undefined;
  const [confirmLeave, setConfirmLeave] = useState(false);
  const leave = () => (dirty && !saving ? setConfirmLeave(true) : onBack());
  useEffect(() => {
    leaveGuard = dirty && !saving ? () => setConfirmLeave(true) : undefined;
    if (!dirty) setConfirmLeave(false);
  }, [dirty, saving]);
  useEffect(() => () => void (leaveGuard = undefined), []);

  return (
    <div class="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && leave()}>
      <div class="modal agents-modal agent-config" role="dialog" aria-label="Configure subagents">
        <div class="modal-head">
          <button class="ghost modal-back" onClick={leave} title="Back to Subagents (Esc)">
            ‹
          </button>
          <span class="modal-title">Configure subagents</span>
          {(cur?.file ?? path) && (
            <span class="muted small cfg-path" title={`Saved to ${cur?.file ?? path}`}>
              <bdi>{tildify((cur?.file ?? path)!)}</bdi>
            </span>
          )}
          <span class="spacer" />
          {dirty && <span class="muted small">unsaved changes</span>}
          <button onClick={save} disabled={!dirty || saving} title={!dirty ? "Nothing to save yet" : invalid ? `"${invalid.id}" needs fixing first` : "Save to the config file, reload opencode and go back"}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
        {confirmLeave && (
          <div class="banner cfg-leave">
            <span>Discard your unsaved changes?</span>
            <span class="spacer" />
            <button class="secondary" onClick={() => setConfirmLeave(false)}>
              Keep editing
            </button>
            <button class="secondary danger" onClick={() => (setConfirmLeave(false), onBack())}>
              Discard
            </button>
          </div>
        )}
        {error && <div class="banner error cfg-error">{error}</div>}
        {blocked && invalid && (
          <div class="banner error cfg-error">
            Not saved: <b>{invalid.id || "(unnamed)"}</b>: {problemOf(invalid)!.text}
          </div>
        )}
        <div class="modal-body cfg-body">
          {!orig && !error ? (
            <div class="center muted">Loading the agent configuration…</div>
          ) : (
            <>
              <div class="cfg-list">
                {drafts.map((a) => (
                  <div key={a.id} class={`cfg-item ${a.id === sel ? "sel" : ""} ${a.removed ? "removed" : ""}`} onClick={() => setSel(a.id)}>
                    <span class="cfg-swatch" style={{ background: a.color || "transparent" }} />
                    <span class="cfg-item-name">{a.id}</span>
                    {isDirty(a) && <span class="cfg-dot" title={a.removed ? (a.builtIn ? "will be reset" : "will be deleted") : "changed"}>●</span>}
                    {problemOf(a) && <span class="cfg-warn" title={problemOf(a)!.text}>⚠</span>}
                    <span class="spacer" />
                    {a.source === "markdown" && <span class="tag" title={a.file}>md</span>}
                    {a.readOnly && <span class="tag" title="The file isn't writable">read-only</span>}
                    <span class="tag">{a.builtIn ? "built-in" : "custom"}</span>
                  </div>
                ))}
                <button class="ghost cfg-add" onClick={addNew}>
                  + New subagent
                </button>
              </div>
              {cur ? (
                <div class="cfg-form">
                  {cur.removed ? (
                    <div class="cfg-removed">
                      <p>
                        <b>{cur.id}</b> will be {cur.builtIn ? "reset to opencode's defaults" : "deleted"} when you save
                        {cur.source === "markdown" ? <> (its file is renamed to <code>{tildify(cur.file ?? "")}.bak</code>)</> : null}.
                      </p>
                      <button class="secondary" onClick={() => update({ removed: false })}>
                        Undo
                      </button>
                    </div>
                  ) : (
                    <fieldset class="cfg-fieldset" disabled={!!cur.readOnly}>
                      <div class="muted small cfg-source">
                        {cur.source === "markdown" ? (
                          <>
                            Defined in <code title={cur.file}>{tildify(cur.file ?? "")}</code>: frontmatter and instructions are edited in that file; other
                            frontmatter (permissions, …) is kept.
                            {cur.readOnly && <b> The file isn't writable, so this subagent is read-only.</b>}
                          </>
                        ) : (
                          <>
                            {cur.isNew ? "Will be added to" : "Defined in"} <code title={cur.file}>{tildify(cur.file ?? path ?? "")}</code> (<code>agents.{cur.id}</code>).
                          </>
                        )}
                      </div>
                      <label class="cfg-field">
                        <span>Name</span>
                        {cur.isNew ? (
                          <input
                            value={cur.id}
                            onInput={(e) => {
                              const id = (e.target as HTMLInputElement).value.trim();
                              editDrafts((ds) => ds.map((a) => (a.id === sel ? { ...a, id, name: id } : a)));
                              setSel(id);
                            }}
                          />
                        ) : (
                          <div class="cfg-static">
                            {cur.id} {cur.builtIn && <span class="muted small">(opencode built-in)</span>}
                          </div>
                        )}
                        {problemOf(cur)?.field === "name" && <small class="cfg-problem">{problemOf(cur)!.text}</small>}
                      </label>
                      <label class="cfg-field">
                        <span>Description</span>
                        <textarea
                          rows={3}
                          value={cur.description ?? ""}
                          placeholder={cur.builtIn ? cur.effectiveDescription ?? "" : "When should the main agent use this subagent? (required)"}
                          onInput={(e) => update({ description: (e.target as HTMLTextAreaElement).value })}
                        />
                        {problemOf(cur)?.field === "description" ? (
                          <small class="cfg-problem">{problemOf(cur)!.text}</small>
                        ) : (
                          <small class="muted">The main agent reads this to decide when to start the subagent.</small>
                        )}
                      </label>
                      <div class="cfg-row">
                        <label class="cfg-field">
                          <span>Model</span>
                          <select
                            value={cur.model ?? ""}
                            onChange={(e) => {
                              const model = (e.target as HTMLSelectElement).value || undefined;
                              const m = st.models.find((x) => `${x.providerID}/${x.id}` === model);
                              update({ model, variant: cur.variant && m?.variants.includes(cur.variant) ? cur.variant : undefined });
                            }}
                          >
                            <option value="">Same as the main agent</option>
                            {cur.model && !st.models.some((m) => `${m.providerID}/${m.id}` === cur.model) && <option value={cur.model}>{cur.model} (unavailable)</option>}
                            {groupModels(st).map(([provider, models]) => (
                              <optgroup label={provider === "opencode" ? "OpenCode" : provider}>
                                {models.map((m) => (
                                  <option value={`${m.providerID}/${m.id}`}>{m.name}</option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                        </label>
                        <label class="cfg-field">
                          <span>Effort</span>
                          <select value={cur.variant ?? ""} disabled={!modelOpt?.variants.length} onChange={(e) => update({ variant: (e.target as HTMLSelectElement).value || undefined })}>
                            <option value="">Default</option>
                            {(modelOpt?.variants ?? []).map((v) => (
                              <option value={v}>{v}</option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <label class="cfg-field">
                        <span>Instructions</span>
                        <textarea
                          rows={7}
                          value={cur.system ?? ""}
                          placeholder={cur.builtIn ? "(opencode's built-in instructions)" : "System prompt for this subagent"}
                          onInput={(e) => update({ system: (e.target as HTMLTextAreaElement).value })}
                        />
                      </label>
                      <div class="cfg-row">
                        <label class="cfg-field">
                          <span>Mode</span>
                          <select value={cur.mode ?? ""} onChange={(e) => update({ mode: ((e.target as HTMLSelectElement).value || undefined) as any })}>
                            {cur.builtIn && <option value="">Default</option>}
                            <option value="subagent">Subagent only</option>
                            <option value="all">Subagent and main agent</option>
                          </select>
                        </label>
                        <label class="cfg-field">
                          <span>Max steps</span>
                          <input
                            type="number"
                            min={1}
                            value={cur.steps ?? ""}
                            placeholder="no limit"
                            onInput={(e) => {
                              const v = parseInt((e.target as HTMLInputElement).value, 10);
                              update({ steps: Number.isFinite(v) && v > 0 ? v : undefined });
                            }}
                          />
                        </label>
                        <label class="cfg-field">
                          <span>Color</span>
                          <div class="cfg-color">
                            <input type="color" value={/^#[0-9a-f]{6}$/i.test(cur.color ?? "") ? cur.color : "#888888"} onInput={(e) => update({ color: (e.target as HTMLInputElement).value })} />
                            <input value={cur.color ?? ""} placeholder="none" onInput={(e) => update({ color: (e.target as HTMLInputElement).value || undefined })} />
                          </div>
                        </label>
                      </div>
                      <div class="cfg-checks">
                        <label>
                          <input type="checkbox" checked={!!cur.hidden} onChange={(e) => update({ hidden: (e.target as HTMLInputElement).checked })} /> Hidden
                          <small class="muted"> (not offered in menus; the agent can still use it)</small>
                        </label>
                        <label>
                          <input type="checkbox" checked={!!cur.disabled} onChange={(e) => update({ disabled: (e.target as HTMLInputElement).checked })} /> Disabled
                        </label>
                      </div>
                      {cur.permissionRules > 0 && (
                        <div class="muted small">
                          {cur.permissionRules} permission rule{cur.permissionRules === 1 ? "" : "s"} in {cur.source === "markdown" ? "the file's frontmatter" : "the config file"} are kept as they are (edit them in the file).
                        </div>
                      )}
                      <div class="cfg-actions">
                        {cur.builtIn
                          ? cur.inConfig && (
                              <button
                                class="secondary"
                                onClick={() => update({ removed: true })}
                                title={cur.source === "markdown" ? "Rename its markdown file to .md.bak so opencode's defaults apply" : "Remove this subagent's overrides from the config file"}
                              >
                                Reset to defaults
                              </button>
                            )
                          : (
                              <button
                                class="secondary danger"
                                title={cur.source === "markdown" ? "Renames its markdown file (or the symlink to it) to .md.bak; nothing is deleted" : "Remove agents." + cur.id + " from the config file"}
                                onClick={() =>
                                  cur.isNew
                                    ? (editDrafts((ds) => ds.filter((a) => a.id !== cur.id)), setSel(drafts.find((a) => a.id !== cur.id)?.id))
                                    : update({ removed: true })
                                }
                              >
                                Delete subagent
                              </button>
                            )}
                      </div>
                    </fieldset>
                  )}
                </div>
              ) : (
                <div class="center muted">Select a subagent, or add a new one.</div>
              )}
            </>
          )}
        </div>
        <div class="modal-foot muted small">
          <span>Saved to the opencode config file, then opencode reloads it. Changes apply to subagents started after saving.</span>
        </div>
      </div>
    </div>
  );
}

function TreeNode({ n, onOpen, limitOf, root }: { n: AgentNode; onOpen: (id: string) => void; limitOf: LimitOf; root?: boolean }) {
  const [open, setOpen] = useState(true);
  const kids = n.children;
  const limit = limitOf(n.model);
  const pct = n.context && limit ? Math.min(100, Math.round((n.context / limit) * 100)) : undefined;
  const level = pct == null ? "" : pct >= 90 ? "crit" : pct >= 70 ? "warn" : "";
  const state = stateOf(n);
  return (
    <li class={live(n) ? "busy" : ""}>
      <div
        class={`onode ${root ? "root" : ""} ${live(n) ? "on" : ""}`}
        onClick={() => onOpen(n.id)}
        title={`${n.title}\n${state}${n.updated ? ` · ${ago(n.updated)}` : ""}${n.model ? `\n${n.model.providerID}/${n.model.id}` : ""}\n${n.directory}`}
      >
        <div class="onode-head">
          <span class={`agent-dot ${live(n) ? "on" : n.failed ? "failed" : ""}`} />
          <span class="onode-title">{n.title}</span>
        </div>
        <div class="onode-meta">
          {!root && n.agent && <span class="tag">{n.agent}</span>}
          {n.branch && <span class="tag branch">⎇ {n.branch}</span>}
          {n.waiting && !n.busy && <span class="tag waiting" title={WAITING_TIP}>waiting</span>}
        </div>
        <div class={`onode-state muted ctx-label ${level}`}>
          {n.context ? (
            <>
              {pct != null && (
                <span class="ctx-meter">
                  <span style={{ width: `${pct}%` }} />
                </span>
              )}
              {fmt(n.context)}
              {limit ? ` / ${fmt(limit)}` : ""} context{pct != null ? ` (${pct}%)` : ""}
            </>
          ) : (
            "context —"
          )}
        </div>
      </div>
      {kids.length > 0 && (
        <button
          class="onode-toggle"
          onClick={() => setOpen(!open)}
          title={open ? "Collapse" : "Expand"}
        >
          {open ? "−" : `+${kids.length}`}
        </button>
      )}
      {open && kids.length > 0 && (
        <ul>
          {kids.map((c) => (
            <TreeNode n={c} onOpen={onOpen} limitOf={limitOf} />
          ))}
        </ul>
      )}
    </li>
  );
}

function OwnershipBanner({ st }: { st: State }) {
  const o = st.ownership;
  return (
    <div class="column">
      <div class="banner owner-banner">
        <div>
          {o.note && <div><b>{o.note}</b></div>}
          {o.state === "other" ? (
            <span>This session is active in <b>{o.ownerLabel ?? "another window"}</b>. You can read it here; take over to continue working in this tab.</span>
          ) : (
            <span>This session isn't active anywhere right now.</span>
          )}
        </div>
        <button onClick={() => send({ type: "takeOver" })}>{o.state === "other" ? "Take over" : "Continue here"}</button>
      </div>
    </div>
  );
}

/**
 * Where each transcript was scrolled to, by session: following the end, or the item at the top of
 * the view and how far it was scrolled past. A transcript unmounts while a subagent page is open,
 * so this brings it back to the same place (or the end, if that item is gone).
 */
const scrollMemory = new Map<string, { stick: boolean; anchor?: string; offset?: number }>();

function rememberScroll(id: string, el: HTMLElement, stick: boolean) {
  if (stick) return scrollMemory.set(id, { stick: true });
  const top = el.getBoundingClientRect().top;
  // This runs on every scroll event, so no query over all items: turns are stacked in order, so
  // binary-search the first turn reaching into view, then look at the few items inside it.
  const inView = (r: DOMRect) => r.bottom > top + 1 || (r.height === 0 && r.top >= top);
  const kids = el.firstElementChild?.children;
  if (!kids) return;
  let lo = 0, hi = kids.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (inView(kids[mid].getBoundingClientRect())) hi = mid;
    else lo = mid + 1;
  }
  for (let i = lo; i < kids.length; i++) {
    const turn = kids[i];
    for (const a of Array.from(turn.tagName === "SECTION" ? turn.children : [turn])) {
      if (!a.id.startsWith("it-")) continue;
      const r = a.getBoundingClientRect();
      if (inView(r)) return scrollMemory.set(id, { stick: false, anchor: a.id, offset: r.top - top });
    }
  }
  scrollMemory.set(id, { stick: true });
}

function Transcript({
  s,
  find,
  jump,
  onJumped,
  nested,
  onOpenAgent,
  canBackground,
}: {
  s: SessionView;
  find: { query: string; idx: number } | null;
  jump: string | null;
  onJumped: () => void;
  /** Shown as a subagent page inside a tab (the page header handles navigation). */
  nested?: boolean;
  onOpenAgent: (id: string) => void;
  /** Offer "move to background" under the running tool calls (this tab owns the session). */
  canBackground?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // The button sits right under the last tool call that is still running.
  const lastRunning = canBackground && s.busy
    ? [...s.items].reverse().find((i) => i.kind === "tool" && (i.status === "running" || i.status === "pending"))?.id
    : undefined;
  // Follow new output only while the user is at the bottom. Any move up (wheel, touchpad, keys,
  // scrollbar) detaches; scrolling back to the end re-attaches. `autoTop` is where we last scrolled
  // to ourselves, so our own scrolling isn't mistaken for the user's.
  const stick = useRef(true);
  const autoTop = useRef(0);
  // The prompt currently pinned at the top (gets a shadow and a fade so the text under it doesn't crowd it).
  const [stuckID, setStuckID] = useState<string | null>(null);
  const updateStuck = (el: HTMLElement) => {
    const top = el.getBoundingClientRect().top;
    let id: string | null = null;
    for (const a of Array.from(el.querySelectorAll<HTMLElement>(".prompt-anchor"))) {
      if (a.getBoundingClientRect().top - top < -1) id = a.id.slice(3);
      else break;
    }
    if (id !== stuckID) setStuckID(id);
  };
  // Back to where this transcript was (see scrollMemory); runs before the follow-the-end effect below.
  useLayoutEffect(() => {
    const el = ref.current;
    const m = scrollMemory.get(s.id);
    const a = m && !m.stick && m.anchor ? document.getElementById(m.anchor) : null;
    if (el && a) {
      el.scrollTop += a.getBoundingClientRect().top - el.getBoundingClientRect().top - (m!.offset ?? 0);
      stick.current = false;
      autoTop.current = el.scrollTop;
    } else {
      stick.current = true;
      if (el) {
        el.scrollTop = el.scrollHeight;
        autoTop.current = el.scrollTop;
        // Again once layout has settled, so a late layout can't leave it at the top.
        requestAnimationFrame(() => {
          if (stick.current && ref.current) {
            ref.current.scrollTop = ref.current.scrollHeight;
            autoTop.current = ref.current.scrollTop;
          }
        });
      }
    }
    if (el) updateStuck(el);
  }, [s.id]);
  const hits = find ? findHits(s, find.query) : [];
  const current = hits.length ? hits[Math.min(find!.idx, hits.length - 1)] : null;
  const target = jump ?? current;
  useEffect(() => {
    const el = ref.current;
    if (target) {
      stick.current = false;
      document.getElementById(`it-${target}`)?.scrollIntoView({ block: "center" });
      if (jump) onJumped();
    } else if (el && stick.current) {
      el.scrollTop = el.scrollHeight;
      autoTop.current = el.scrollTop;
    }
  });
  return (
    <div
      class="transcript"
      ref={ref}
      tabIndex={-1}
      onWheel={(e) => {
        if (e.deltaY < 0) stick.current = false;
      }}
      onKeyDown={(e) => {
        if (["ArrowUp", "PageUp", "Home"].includes(e.key)) stick.current = false;
      }}
      onScroll={(e) => {
        const el = e.currentTarget;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
        if (el.scrollTop < autoTop.current - 1) stick.current = false; // the user moved up
        if (atBottom) stick.current = true;
        if (stick.current) autoTop.current = el.scrollTop;
        updateStuck(el);
        rememberScroll(s.id, el, stick.current);
      }}
    >
      <div class="column">
      {s.parentID && !nested && (
        <div class="banner info">
          Subagent session · <a onClick={() => send({ type: "selectSession", id: s.parentID! })}>back to parent</a>
          <div class="muted">{s.directory}</div>
        </div>
      )}
      {turns(s.items).map((turn) => (
        // A prompt and its answer form one block, so the prompt sticks only while its own answer is on
        // screen and is pushed up before the next prompt arrives (prompts never stack on each other).
        <section key={turn[0].id} class="turn">
          {blocks(turn).map((it) => {
            const ids = it.kind === "thinking" ? it.parts.map((p) => p.id) : [it.id];
            const cls = `item ${ids.some((i) => hits.includes(i)) ? "hit" : ""} ${ids.some((i) => i === current || i === jump) ? "current" : ""}`;
            if (it.kind === "thinking")
              return (
                <div key={it.id} id={`it-${it.id}`} class={`${cls} ${blockClass(it)}`}>
                  {/* the merged steps keep their own ids, so find and jump still land here */}
                  {ids.slice(1).map((i) => <span key={i} id={`it-${i}`} />)}
                  <Thinking parts={it.parts} />
                </div>
              );
            if (it.kind !== "user")
              return (
                <div key={it.id} id={`it-${it.id}`} class={`${cls} ${blockClass(it)}`}>
                  <StableItem it={it} sessionID={s.id} rev={itemEnvRev} />
                  {it.id === lastRunning && (
                    <button class="ghost bg-btn" onClick={() => send({ type: "background" })} title="Move the running tools to the background and let the agent continue (Ctrl+B)">
                      ⤓ Move to background
                    </button>
                  )}
                </div>
              );
            // The zero-height anchor marks where the prompt really is, for jumping back to it.
            return (
              <Fragment key={it.id}>
                <div id={`it-${it.id}`} class="prompt-anchor" />
                <div class={`${cls} prompt-sticky ${it.id === stuckID ? "stuck" : ""}`}>
                  <UserPrompt
                    text={it.text}
                    files={it.files}
                    onJump={() => {
                      stick.current = false;
                      document.getElementById(`it-${it.id}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
                    }}
                  />
                </div>
              </Fragment>
            );
          })}
        </section>
      ))}
      {s.compacting ? <div class="working">Compacting context…</div> : s.busy && <div class="working">Working…</div>}
      </div>
    </div>
  );
}

/** Splits a transcript into turns: each user prompt with the items after it (items before the first prompt form their own turn). */
function turns(items: Item[]): Item[][] {
  const out: Item[][] = [];
  for (const it of items) {
    if (it.kind === "user" || !out.length) out.push([it]);
    else out[out.length - 1].push(it);
  }
  return out;
}

/** A user prompt: long ones are clamped with an Expand button on hover; clicking elsewhere jumps to it. */
function UserPrompt({ text, files, onJump }: { text: string; files?: AttachmentView[]; onJump: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const down = useRef<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 2 || expanded);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, expanded]);
  return (
    <div
      class={`msg user prompt ${expanded ? "expanded" : "clamped"} ${overflows && !expanded ? "has-more" : ""}`}
      onMouseDown={(e) => (down.current = { x: e.clientX, y: e.clientY })}
      onClick={(e) => {
        // Selecting text (drag, double/triple-click) must not jump: only a plain click does.
        const d = down.current;
        const dragged = d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4;
        const sel = window.getSelection();
        const selecting = sel && !sel.isCollapsed && e.currentTarget.contains(sel.anchorNode);
        if (timer.current) clearTimeout(timer.current);
        if (dragged || selecting || e.detail > 1) return;
        // Wait out a possible double-click (word select) before jumping.
        timer.current = setTimeout(() => {
          const s2 = window.getSelection();
          if (s2 && !s2.isCollapsed) return;
          onJump();
        }, 250);
      }}
      title="Click to go to this prompt · drag to select text"
    >
      <div class="prompt-text" ref={ref}>
        {text}
      </div>
      {files?.length ? <SentAttachments files={files} /> : null}
      <div class="prompt-actions">
      <button
        class="prompt-btn"
        title="Copy prompt"
        onClick={(e) => {
          e.stopPropagation();
          const b = e.currentTarget;
          void copyText(text).then((ok) => {
            b.textContent = ok ? "Copied" : "Copy failed";
            setTimeout(() => (b.textContent = "Copy"), 1200);
          });
        }}
      >
        Copy
      </button>
      {overflows && (
        <button
          class="prompt-btn"
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(!expanded);
          }}
        >
          {expanded ? "Collapse" : "Expand"}
        </button>
      )}
      </div>
    </div>
  );
}

type Reasoning = Extract<Item, { kind: "reasoning" }>;
type Block = Item | { kind: "thinking"; id: string; parts: Reasoning[] };

/** Back-to-back thinking (several steps in a row, often with nothing shown) becomes one row. */
function blocks(turn: Item[]): Block[] {
  const out: Block[] = [];
  for (const it of turn) {
    const last = out[out.length - 1];
    if (it.kind !== "reasoning") out.push(it);
    else if (last?.kind === "thinking") last.parts.push(it);
    else out.push({ kind: "thinking", id: it.id, parts: [it] });
  }
  return out;
}

/** The timeline class of a transcript block: its dot, and whether it's a dimmed, packed "meta" row. */
function blockClass(b: Block): string {
  if (b.kind === "thinking") return `meta k-think ${b.parts.some((p) => p.streaming) ? "streaming" : ""}`;
  if (b.kind === "text") return "k-text";
  if (b.kind === "tool" && !SUBAGENT_TOOLS.has(b.name)) return "meta k-tool";
  return "k-card";
}

/** Thinking: one dim line ("Thinking…" while it streams, then "Thought"); opens to the text when there is any. */
function Thinking({ parts }: { parts: Reasoning[] }) {
  const streaming = parts.some((p) => p.streaming);
  const texts = parts.map((p) => p.text.trim()).filter(Boolean);
  const label = <span class="label">{streaming ? "Thinking…" : "Thought"}</span>;
  if (!texts.length) return <div class="reasoning">{label}</div>;
  return (
    <details class="reasoning" open={streaming}>
      <summary>{label}</summary>
      <div class="think-body">
        {texts.map((t, i) => (
          <div key={i} class="think-text">{t}</div>
        ))}
      </div>
    </details>
  );
}

/**
 * Unchanged items keep their identity between state updates (see stateDelta.ts), so only the items
 * that changed re-render while a session streams. `rev` changes when what items read besides their
 * props (jobs, workspace paths) does; the subagent tree comes through context, which still updates.
 */
let itemEnvRev = 0;
let lastEnv = "";
class StableItem extends Component<{ it: Item; sessionID: string; rev: number }> {
  shouldComponentUpdate(n: { it: Item; sessionID: string; rev: number }) {
    return n.it !== this.props.it || n.sessionID !== this.props.sessionID || n.rev !== this.props.rev;
  }
  render() {
    return <ItemView it={this.props.it} sessionID={this.props.sessionID} />;
  }
}

function ItemView({ it, sessionID }: { it: Item; sessionID: string }) {
  switch (it.kind) {
    case "user":
      return (
        <div class="msg user">
          {it.text}
          {it.files?.length ? <SentAttachments files={it.files} /> : null}
        </div>
      );
    case "text":
      return <div class="msg assistant"><Markdown text={it.text} /></div>;
    case "reasoning":
      return <Thinking parts={[it]} />;
    case "compaction":
      return <CompactionCard it={it} />;
    case "tool":
      return SUBAGENT_TOOLS.has(it.name) ? <SubagentCard it={it} /> : <ToolCard it={it} />;
    case "subagentResult":
      return <SubagentResultCard it={it} />;
    case "jobResult":
      return <JobResultCard it={it} />;
    case "permission":
      return (
        <div class={`permission ${it.state}`}>
          <div>
            <b>Permission:</b> {it.action} <code>{it.resources.join(", ")}</code>
          </div>
          {it.message && <div class="muted">{it.message}</div>}
          {it.state === "pending" ? (
            <div class="buttons">
              <button onClick={() => send({ type: "permission", sessionID, requestID: it.id, decision: "once" })}>Allow once</button>
              <button onClick={() => send({ type: "permission", sessionID, requestID: it.id, decision: "always" })}>Always allow</button>
              <button class="secondary" onClick={() => send({ type: "permission", sessionID, requestID: it.id, decision: "reject" })}>
                Reject
              </button>
            </div>
          ) : (
            <div class="muted">→ {it.state}</div>
          )}
        </div>
      );
    case "notice":
      return <div class={`notice ${it.level}`}>{it.text}</div>;
    case "form":
      return <FormCard it={it} sessionID={sessionID} />;
  }
}

const OTHER = "\u0000other";

function fieldVisible(f: FormField, answer: FormAnswer): boolean {
  if (f.hidden) return false;
  return (f.when ?? []).every((w) => {
    const v = answer[w.key];
    const eq = Array.isArray(v) ? v.includes(String(w.value)) : v === w.value || String(v) === String(w.value);
    return w.op === "eq" ? eq : !eq;
  });
}

function hasValue(v: FormValue | undefined): boolean {
  return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== "";
}

/**
 * A form from opencode (the `question` tool, or a plugin/integration asking for input).
 * The agent is blocked until it's answered or dismissed.
 */
function FormCard({ it, sessionID }: { it: Extract<Item, { kind: "form" }>; sessionID: string }) {
  // Picks per field; OTHER in a pick means "use the free text in other[key]".
  const [picks, setPicks] = useState<Record<string, FormValue>>(() => {
    const init: Record<string, FormValue> = {};
    for (const f of it.fields) if (f.default !== undefined) init[f.key] = f.default;
    return init;
  });
  const [other, setOther] = useState<Record<string, string>>({});
  const [sent, setSent] = useState(false);
  const isQuestion = it.formKind === "question";

  // Resolve "Other" picks into the real answer.
  const answer: FormAnswer = {};
  for (const f of it.fields) {
    const v = picks[f.key];
    const txt = (other[f.key] ?? "").trim();
    if (Array.isArray(v)) {
      const vals = v.filter((x) => x !== OTHER);
      if (v.includes(OTHER) && txt) vals.push(txt);
      answer[f.key] = vals;
    } else if (v === OTHER) {
      if (txt) answer[f.key] = txt;
    } else if (v !== undefined && v !== "") answer[f.key] = f.type === "number" || f.type === "integer" ? Number(v) : v;
  }
  const visible = it.fields.filter((f) => fieldVisible(f, answer));
  const out: FormAnswer = {};
  for (const f of visible) if (f.key in answer && f.type !== "external") out[f.key] = answer[f.key];
  const missing = visible.filter((f) => f.type !== "external" && f.type !== "boolean" && (f.required || isQuestion) && !hasValue(out[f.key]));

  if (it.state !== "pending") {
    return (
      <div class={`form done ${it.state}`}>
        <div class="form-title">{it.title}</div>
        {it.state === "cancelled" ? (
          <div class="muted">Dismissed without answering.</div>
        ) : (
          it.fields.map((f) =>
            it.answer && f.key in it.answer ? (
              <div class="form-summary">
                <span class="muted">{f.description ?? f.title ?? f.key}</span> → <b>{fmtAnswer(f, it.answer[f.key])}</b>
              </div>
            ) : null,
          )
        )}
      </div>
    );
  }

  const set = (key: string, v: FormValue) => setPicks((p) => ({ ...p, [key]: v }));
  const toggle = (key: string, v: string) =>
    setPicks((p) => {
      const cur = Array.isArray(p[key]) ? (p[key] as string[]) : [];
      return { ...p, [key]: cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v] };
    });
  const submit = () => {
    if (missing.length || sent) return;
    setSent(true);
    send({ type: "formReply", sessionID, formID: it.id, answer: out });
  };

  return (
    <div class="form pending">
      <div class="form-title">{it.title}</div>
      {visible.map((f) => {
        const v = picks[f.key];
        const label = f.description ?? f.title ?? f.key;
        const multi = f.type === "multiselect";
        return (
          <div class="form-field">
            {f.title && f.description && <span class="tag">{f.title}</span>}
            <div class="form-q">
              {label}
              {multi && <span class="muted"> (choose any)</span>}
            </div>
            {f.type === "external" ? (
              <button class="secondary" onClick={() => f.url && send({ type: "openExternal", url: f.url })}>
                Open {f.url}
              </button>
            ) : f.type === "boolean" ? (
              <label class="form-opt">
                <input type="checkbox" checked={!!v} onChange={(e) => set(f.key, (e.target as HTMLInputElement).checked)} />
                <span>Yes</span>
              </label>
            ) : f.options?.length ? (
              <div class="form-opts">
                {[...f.options, ...(f.custom ? [{ value: OTHER, label: "Other…", description: undefined }] : [])].map((o) => {
                  const on = multi ? Array.isArray(v) && v.includes(o.value) : v === o.value;
                  return (
                    <label class={`form-opt ${on ? "on" : ""}`}>
                      <input
                        type={multi ? "checkbox" : "radio"}
                        name={`${it.id}:${f.key}`}
                        checked={on}
                        onChange={() => (multi ? toggle(f.key, o.value) : set(f.key, o.value))}
                      />
                      <span>
                        {o.label}
                        {o.description && o.description !== o.label && <span class="muted"> — {o.description}</span>}
                      </span>
                    </label>
                  );
                })}
                {(multi ? Array.isArray(v) && v.includes(OTHER) : v === OTHER) && (
                  <input
                    class="form-text"
                    autoFocus
                    placeholder="Your answer"
                    value={other[f.key] ?? ""}
                    onInput={(e) => setOther((o) => ({ ...o, [f.key]: (e.target as HTMLInputElement).value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") submit();
                    }}
                  />
                )}
              </div>
            ) : (
              <input
                class="form-text"
                type={(f.type === "number" || f.type === "integer" ? "number" : "text") as any}
                step={f.type === "integer" ? 1 : undefined}
                min={f.minimum as any}
                max={f.maximum as any}
                placeholder={f.placeholder ?? ""}
                value={(v as any) ?? ""}
                onInput={(e) => set(f.key, (e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                      if (e.key === "Enter") submit();
                    }}
              />
            )}
          </div>
        );
      })}
      <div class="buttons">
        <button disabled={missing.length > 0 || sent} onClick={submit} title={missing.length ? "Answer every question first" : ""}>
          {sent ? "Sending…" : "Submit"}
        </button>
        <button class="secondary" disabled={sent} onClick={() => (setSent(true), send({ type: "formCancel", sessionID, formID: it.id }))}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

function fmtAnswer(f: FormField, v: FormValue): string {
  const label = (x: string) => f.options?.find((o) => o.value === x)?.label ?? x;
  if (Array.isArray(v)) return v.length ? v.map(label).join(", ") : "(none)";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return label(String(v));
}

/** A tool call as one line: a short verb ("Bash", "Read") and what it acts on; `title` is both, for search. */
function toolSummary(name: string, input: any): { verb: string; detail: string; title: string; path?: string } {
  const p = input?.path ?? input?.filePath ?? input?.file;
  const out = (verb: string, detail = "", path?: string) => ({ verb, detail, title: `${verb} ${detail}`.trim(), path });
  const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);
  switch (name) {
    case "read":
    case "write":
    case "edit":
    case "patch":
      return out(cap(name), p ? shortPath(p) : "", p);
    case "multiedit":
      return out("Edit", p ? shortPath(p) : "", p);
    case "bash":
    case "shell":
      return out(cap(name), input?.command ?? "");
    case "grep":
    case "glob":
      return out(cap(name), `${input?.pattern ?? ""}${input?.path ? ` in ${shortPath(input.path)}` : ""}`);
    case "task":
    case "subagent":
      return out(cap(name), input?.description ?? input?.agent ?? "");
    default:
      return out(name, input ? JSON.stringify(input).slice(0, 200) : "");
  }
}

/** A path for display: relative to the open workspace folder it's in, else ~-abbreviated. */
function shortPath(p: string) {
  for (const r of pathCtx.roots) {
    const root = r.replace(/\/+$/, "");
    if (root && p.startsWith(root + "/")) return p.slice(root.length + 1);
  }
  return tildify(p);
}

const SUBAGENT_TOOLS = new Set(["subagent", "task", "ide_spawn_worktree_agent", "spawn_worktree_agent"]);

function subagentSessionID(it: Extract<Item, { kind: "tool" }>): string | undefined {
  return it.metadata?.sessionID ?? it.input?.sessionID ?? /\bses_[A-Za-z0-9]+/.exec(it.output ?? "")?.[0];
}

/** Inline card for a subagent spawn: live status light, agent, task; click opens its transcript. */
function SubagentCard({ it }: { it: Extract<Item, { kind: "tool" }> }) {
  const { tree, open } = useContext(AgentCtx);
  const [showPrompt, setShowPrompt] = useState(false);
  const sid = subagentSessionID(it);
  const node = sid ? findNode(tree, sid) : undefined;
  const input = it.input ?? {};
  const desc = input.description ?? input.name ?? node?.title ?? (typeof input.task === "string" ? input.task.split("\n")[0] : "Subagent");
  const agent = input.agent ?? node?.agent;
  const followUp = !!input.sessionID;
  const working = node ? live(node) : it.status === "pending" || it.status === "running";
  const failed = it.status === "error" || (!working && !!node?.failed);
  const state = failed ? "failed" : !sid ? "starting…" : node?.waiting && !node.busy ? "waiting" : working ? "working" : "done";
  const prompt: string | undefined = input.prompt ?? input.task;
  return (
    <div class={`subagent-card ${working ? "on" : ""} ${failed ? "failed" : ""} ${sid ? "clickable" : ""}`} onClick={() => sid && open(sid)} title={sid ? "Open the subagent's transcript" : ""}>
      <div class="sa-row">
        <span class={`agent-dot ${failed ? "failed" : working ? "on" : ""}`} />
        <AgentsIcon />
        <span class="sa-desc">{followUp ? `Follow-up: ${desc}` : desc}</span>
        {agent && <span class="tag">{agent}</span>}
        {node?.branch && <span class="tag branch">⎇ {node.branch}</span>}
        <span class="spacer" />
        <span class={`sa-state muted ${working ? "live" : ""}`}>{state}</span>
        {sid && <span class="sa-open">Open ›</span>}
      </div>
      {prompt && (
        <div class="sa-prompt-wrap">
          <a
            class="sa-toggle muted"
            onClick={(e) => {
              e.stopPropagation();
              setShowPrompt(!showPrompt);
            }}
          >
            {showPrompt ? "▾ Hide instructions" : "▸ Instructions"}
          </a>
          {showPrompt && (
            <div class="sa-prompt" onClick={(e) => e.stopPropagation()}>
              <Markdown text={prompt} />
            </div>
          )}
        </div>
      )}
      {failed && it.error && <div class="pre small err">{it.error}</div>}
    </div>
  );
}

/** A subagent's report arriving back in the parent: collapsed summary, expandable, links to the transcript. */
/** Background jobs from the latest state, by id (tool cards look up their shell's job). */
let jobsById = new Map<string, JobView>();

/** A tool call that was moved to the background (its result says "running", with a shellID). */
function isBackgrounded(it: Extract<Item, { kind: "tool" }>) {
  return it.status === "success" && it.metadata?.status === "running" && !!it.metadata?.shellID;
}
function bgJob(it: Extract<Item, { kind: "tool" }>) {
  return isBackgrounded(it) ? jobsById.get(it.metadata.shellID) : undefined;
}

function BackgroundBadge({ it }: { it: Extract<Item, { kind: "tool" }> }) {
  if (!isBackgrounded(it)) return null;
  const j = bgJob(it);
  const label = !j
    ? "background"
    : j.status === "running"
      ? "running in background"
      : j.status === "completed"
        ? "finished in background"
        : j.status === "cancelled"
          ? "cancelled"
          : "failed in background";
  return <span class={`bg-badge ${j?.status ?? ""}`} title="Moved to the background; the agent was notified when it finished">{label}</span>;
}

const JOB_ICON: Record<string, string> = { shell: "$", subagent: "◆", image: "🖼", video: "🎞", codemode: "{}" };

/** A background job's result (e.g. a backgrounded shell command finishing). */
function JobResultCard({ it }: { it: Extract<Item, { kind: "jobResult" }> }) {
  const failed = (it.state && it.state !== "completed") || (it.exit !== undefined && it.exit !== 0);
  return (
    <details class={`subagent-result job-result ${failed ? "failed" : ""}`}>
      <summary>
        <span class="sa-ret">↩</span>
        <span>
          Background {it.jobKind} {failed ? (it.state === "cancelled" ? "cancelled" : "failed") : "finished"}: <code>{it.title}</code>
        </span>
        {it.exit !== undefined && <span class="tag">exit {it.exit}</span>}
      </summary>
      <div class="sa-result-body">
        <div class="pre small">{it.text ? (it.text.length > 8000 ? it.text.slice(0, 8000) + "\n…" : it.text) : "(no output)"}</div>
      </div>
    </details>
  );
}

function elapsed(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Composer-foot pill for background jobs; opens a list grouped by the (sub)agent that owns each job. */
function JobsButton({ jobs: stateJobs, tree, readOnly, onOpenAgent }: { jobs: JobView[]; tree?: AgentNode; readOnly: boolean; onOpenAgent: (id: string) => void }) {
  // Only work that is still running in the background is listed; finished jobs show up in the
  // transcript instead (result cards, and the tool card's "finished in background" label).
  const allJobs = stateJobs.filter((j) => j.status === "running");
  // A job that launched a subagent is shown as that subagent's group, not as a job: leave it out
  // of the counts. (jobEntries still gets it, to place the group where the subagent was launched.)
  const treeIDs = new Set([tree?.id, ...flatten(tree).map((n) => n.id)]);
  const isLaunch = (j: JobView) => !!j.childSessionID && treeIDs.has(j.childSessionID);
  const jobs = allJobs.filter((j) => !isLaunch(j));
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  // Group expansion the user chose; otherwise groups with running jobs start open.
  const [expanded, setExpanded] = useState<Map<string, boolean>>(new Map());
  const running = jobs.filter((j) => j.status === "running").length;
  useEffect(() => {
    if (!running && !open) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running, open]);
  useEffect(() => {
    if (!jobs.length) setOpen(false);
  }, [jobs.length]);
  if (!jobs.length) return null;

  const bySession = new Map<string, JobView[]>();
  for (const j of allJobs) bySession.set(j.sessionID, [...(bySession.get(j.sessionID) ?? []), j]);
  // Counted jobs only (launch jobs excluded), for the group headers.
  const subtreeJobs = (n: AgentNode): JobView[] => [...(bySession.get(n.id) ?? []).filter((j) => !isLaunch(j)), ...n.children.flatMap(subtreeJobs)];
  // The tab's own jobs, plus any whose session isn't in the tree (yet), stay at the top level.
  const top = allJobs.filter((j) => j.sessionID === tree?.id || !treeIDs.has(j.sessionID));
  const ctx: JobListCtx = {
    readOnly,
    open: (id) => (setOpen(false), onOpenAgent(id)),
    isOpen: (n, hasRunning) => expanded.get(n.id) ?? hasRunning,
    toggle: (id, now) => setExpanded((m) => new Map(m).set(id, !now)),
    subtreeJobs,
    bySession,
  };
  return (
    <span class="dd">
      <button
        class={`ghost agents-btn jobs-btn ${running ? "active" : ""}`}
        onClick={() => setOpen((o) => !o)}
        title={`${running} background job${running === 1 ? "" : "s"} running — click for the list`}
      >
        <span class={`agent-dot ${running ? "on" : ""}`} />
        <span class="jobs-icon">⚙</span>
        <span class="agents-count">{running || jobs.length}</span>
        <span class="muted agents-label">{running ? "running" : "finished"}</span>
      </button>
      {open && (
        <div class="dd-menu jobs-menu" onMouseLeave={() => setOpen(false)}>
          <div class="dd-label">Background jobs</div>
          {jobEntries(top, tree?.children ?? [], 0, ctx)}
        </div>
      )}
    </span>
  );
}

interface JobListCtx {
  readOnly: boolean;
  open: (sessionID: string) => void;
  isOpen: (n: AgentNode, hasRunning: boolean) => boolean;
  toggle: (id: string, now: boolean) => void;
  subtreeJobs: (n: AgentNode) => JobView[];
  bySession: Map<string, JobView[]>;
}

/**
 * One level of the jobs list: plain job rows, except that a job that launched a subagent is
 * replaced by that subagent's group (so each subagent appears once, where it was launched).
 * Subagents not launched by a listed job follow, if they have jobs.
 */
function jobEntries(own: JobView[], children: AgentNode[], depth: number, ctx: JobListCtx) {
  const linked = new Set<string>();
  const out = own.map((j) => {
    const child = j.childSessionID ? children.find((c) => c.id === j.childSessionID) : undefined;
    if (!child) return <JobRow key={j.id} j={j} ctx={ctx} />;
    linked.add(child.id);
    return <JobGroup key={j.id} n={child} depth={depth} ctx={ctx} launch={j} />;
  });
  for (const c of children) if (!linked.has(c.id)) out.push(<JobGroup key={c.id} n={c} depth={depth} ctx={ctx} />);
  return out;
}

/**
 * A subagent: its jobs, then its own subagents, nested under an expandable header that shows the
 * subagent's own state. `launch`: the job that started it in the background; the group is shown even
 * without jobs of its own (it replaces that job) and can cancel it.
 */
function JobGroup({ n, depth, ctx, launch }: { n: AgentNode; depth: number; ctx: JobListCtx; launch?: JobView }) {
  const all = ctx.subtreeJobs(n);
  if (!all.length && !launch) return null;
  const run = all.filter((j) => j.status === "running").length;
  const state = stateOf(n, "done");
  const summary = !all.length
    ? state
    : `${state} · ${run ? `${run} running` : ""}${run && all.length - run ? ", " : ""}${all.length - run ? `${all.length - run} finished` : ""}`;
  const expandable = all.length > 0;
  const isOpen = expandable && ctx.isOpen(n, run > 0);
  const own = ctx.bySession.get(n.id) ?? [];
  return (
    <div class="job-group" style={{ "--depth": depth } as any}>
      <div
        class={`job-group-head ${expandable ? "" : "leaf"}`}
        onClick={() => (expandable ? ctx.toggle(n.id, isOpen) : ctx.open(n.id))}
        title={`${n.title}\n${expandable ? `Click to ${isOpen ? "collapse" : "expand"}` : "Click to open the transcript"}`}
      >
        <span class="job-chev">{expandable ? (isOpen ? "▾" : "▸") : ""}</span>
        <span class={`agent-dot ${live(n) ? "on" : n.failed ? "failed" : ""}`} />
        <span class="job-group-title">{n.title}</span>
        {n.agent && <span class="tag">{n.agent}</span>}
        <span class="job-time muted">{summary}</span>
        <a
          class="job-open"
          title="Open this subagent's transcript"
          onClick={(e) => {
            e.stopPropagation();
            ctx.open(n.id);
          }}
        >
          Open ›
        </a>
        {launch?.status === "running" && !ctx.readOnly && (
          <button
            class="secondary job-cancel"
            title="Cancel this background subagent"
            onClick={(e) => {
              e.stopPropagation();
              send({ type: "cancelJob", id: launch.id });
            }}
          >
            Cancel
          </button>
        )}
      </div>
      {isOpen && <div class="job-group-body">{jobEntries(own, n.children, depth + 1, ctx)}</div>}
    </div>
  );
}

function JobRow({ j, ctx }: { j: JobView; ctx: JobListCtx }) {
  return (
    <div class={`job-row ${j.status}`}>
      <span class="job-icon">{JOB_ICON[j.kind] ?? "•"}</span>
      <span class={`job-title ${j.childSessionID ? "link" : ""}`} title={j.title} onClick={() => j.childSessionID && ctx.open(j.childSessionID)}>
        {j.title}
      </span>
      <span class="job-time muted">
        {j.status === "running" ? elapsed(Date.now() - j.started) : `${j.status} · ${elapsed((j.completed ?? Date.now()) - j.started)}`}
      </span>
      {j.status === "running" && !ctx.readOnly && (
        <button class="secondary job-cancel" title="Cancel this job" onClick={() => send({ type: "cancelJob", id: j.id })}>
          Cancel
        </button>
      )}
    </div>
  );
}

/** Context compaction: live while the summary is written, then the summary (collapsed). */
function CompactionCard({ it }: { it: Extract<Item, { kind: "compaction" }> }) {
  const running = it.status === "running";
  const label = running
    ? "Compacting context…"
    : it.status === "failed"
      ? "Compaction failed"
      : "Context compacted";
  return (
    <details class={`compaction ${it.status}`} open={running && !!it.text}>
      <summary>
        <span class={`agent-dot ${running ? "on" : it.status === "failed" ? "failed" : ""}`} />
        <span>{label}</span>
        {it.reason && <span class="tag">{it.reason}</span>}
        {!running && it.text && <span class="muted small">summary</span>}
      </summary>
      {it.error && <div class="pre small err">{it.error}</div>}
      {it.text && (
        <div class="compaction-body">
          <Markdown text={it.text} />
        </div>
      )}
    </details>
  );
}

function SubagentResultCard({ it }: { it: Extract<Item, { kind: "subagentResult" }> }) {
  const { open } = useContext(AgentCtx);
  const failed = it.state && !["completed", "succeeded", "idle"].includes(it.state);
  return (
    <details class={`subagent-result ${failed ? "failed" : ""}`}>
      <summary>
        <span class="sa-ret">↩</span>
        <span>
          {failed ? "Subagent stopped" : "Result from subagent"}
          {it.description && <b>: {it.description}</b>}
        </span>
        {it.agent && <span class="tag">{it.agent}</span>}
        <span class="spacer" />
        <a
          class="sa-open"
          onClick={(e) => {
            e.preventDefault();
            open(it.childID);
          }}
        >
          Open transcript ›
        </a>
      </summary>
      <div class="sa-result-body">
        <Markdown text={it.text} />
      </div>
    </details>
  );
}

function ToolCard({ it }: { it: Extract<Item, { kind: "tool" }> }) {
  const { verb, detail, path } = toolSummary(it.name, it.input);
  const edits = ["edit", "write", "multiedit", "patch"].includes(it.name);
  const shell = it.name === "bash" || it.name === "shell";
  const hint = [it.input?.description, shell ? it.input?.command : path].filter(Boolean).join("\n");
  return (
    <details class={`tool ${it.status} ${bgJob(it)?.status === "running" ? "bg-running" : ""}`}>
      <summary title={hint || undefined}>
        <span class="status" />
        <span class="verb">{verb}</span>
        <span class="title">{detail}</span>
        <BackgroundBadge it={it} />
        {path && (
          <span class="actions">
            <a title="Open file" onClick={(e) => (e.preventDefault(), send({ type: "openFile", path }))}>open</a>
            {edits && it.status === "success" && (
              <a title="Show diff" onClick={(e) => (e.preventDefault(), send({ type: "openDiff", path }))}>diff</a>
            )}
          </span>
        )}
      </summary>
      {it.input !== undefined ? (
        <div class="pre small">
          {typeof it.input === "string"
            ? it.input
            : shell && typeof it.input?.command === "string"
              ? `$ ${it.input.command}`
              : JSON.stringify(it.input, null, 2)}
        </div>
      ) : (
        it.inputText && <div class="pre small">{it.inputText}</div>
      )}
      {it.error && <div class="pre small err">{it.error}</div>}
      {it.output && <div class="pre small">{it.output.length > 8000 ? it.output.slice(0, 8000) + "\n…" : it.output}</div>}
    </details>
  );
}

/** Minimal markdown: fenced code, inline code, bold, links-as-text. */
function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div class="md" onClick={onMarkdownClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Links open in the browser (http) or the editor (paths, optionally with :line or #L<line>); code blocks get a copy button. */
function onMarkdownClick(e: MouseEvent) {
  const el = e.target as HTMLElement;
  const copy = el.closest(".code-copy") as HTMLElement | null;
  if (copy) {
    e.preventDefault();
    const code = copy.closest("pre")?.querySelector("code")?.textContent ?? "";
    void copyText(code).then(() => {
      copy.classList.add("copied");
      copy.title = "Copied";
      setTimeout(() => {
        copy.classList.remove("copied");
        copy.title = "Copy code";
      }, 1200);
    });
    return;
  }
  const a = el.closest("a") as HTMLAnchorElement | null;
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href") ?? "";
  if (/^(https?|mailto):/i.test(href)) return send({ type: "openExternal", url: href });
  if (!href || href.startsWith("#")) return;
  const m = /^(?:file:\/\/)?(.+?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)?$/.exec(decodeURI(href));
  if (m) send({ type: "openFile", path: m[1], line: m[2] || m[3] ? Number(m[2] || m[3]) : undefined });
}

/** Rough token estimate for transcript text (~4 characters per token). */
const estTokens = (v: unknown) => {
  if (v == null) return 0;
  const str = typeof v === "string" ? v : JSON.stringify(v);
  return Math.ceil((str?.length ?? 0) / 4);
};

/**
 * Context counter: how full the model's context window is, from the last finished step's usage
 * (exact). Hovering shows an estimated split by what's in the transcript; whatever the transcript
 * can't account for is the system prompt, tool definitions and instructions. Session totals
 * (input, cache hit rate, output) are kept in the popover.
 */
function ContextLine({ view, limit }: { view: SessionView; limit?: number }) {
  const used = view.context;
  const t = view.tokens;
  if (!used && !t) return null;

  const parts: [string, number][] = [
    ["Your prompts", 0],
    ["Assistant replies", 0],
    ["Thinking", 0],
    ["Tool calls", 0],
    ["Tool results", 0],
    ["Subagent reports", 0],
  ];
  for (const it of view.items.slice(view.compactedAt ?? 0)) {
    if (it.kind === "user") parts[0][1] += estTokens(it.text);
    else if (it.kind === "text") parts[1][1] += estTokens(it.text);
    else if (it.kind === "reasoning") parts[2][1] += estTokens(it.text);
    else if (it.kind === "tool") {
      parts[3][1] += estTokens(it.input);
      parts[4][1] += estTokens(it.output) + estTokens(it.error);
    } else if (it.kind === "subagentResult") parts[5][1] += estTokens(it.text);
  }
  const counted = parts.reduce((a, [, n]) => a + n, 0);
  const rows = parts.filter(([, n]) => n > 0);
  if (used && used > counted) rows.unshift(["System prompt & tools", used - counted]);
  const scale = used && counted > used ? used / counted : 1; // estimates can overshoot (e.g. thinking not resent)

  const pct = used && limit ? Math.min(100, Math.round((used / limit) * 100)) : undefined;
  const level = pct == null ? "" : pct >= 90 ? "crit" : pct >= 70 ? "warn" : "";
  const read = t?.cache?.read ?? 0;
  const write = t?.cache?.write ?? 0;
  const totalIn = (t?.input ?? 0) + read + write;

  return (
    <div class="small tokens ctx" tabIndex={0}>
      {used ? (
        <span class={`ctx-label muted ${level}`}>
          {pct != null && <span class="ctx-meter"><span style={{ width: `${pct}%` }} /></span>}
          {fmt(used)}
          {limit ? ` / ${fmt(limit)}` : ""} context{pct != null ? ` (${pct}%)` : ""}
        </span>
      ) : (
        <span class="ctx-label muted">context: after next reply</span>
      )}
      <div class="ctx-pop" role="tooltip">
        <div class="ctx-title">
          Context {used ? `${used.toLocaleString()} tokens` : "unknown"}
          {limit ? ` of ${limit.toLocaleString()}` : ""}
        </div>
        {used ? (
          <table>
            {rows.map(([label, n]) => (
              <tr>
                <td>{label}</td>
                <td class="num">≈{fmt(Math.round(n * (label.startsWith("System") ? 1 : scale)))}</td>
                <td class="bar"><span style={{ width: `${Math.min(100, (n * (label.startsWith("System") ? 1 : scale) * 100) / used)}%` }} /></td>
              </tr>
            ))}
            {limit && (
              <tr class="free">
                <td>Free</td>
                <td class="num">{fmt(Math.max(0, limit - used))}</td>
                <td />
              </tr>
            )}
          </table>
        ) : (
          <div>Measured after the next reply{view.compactedAt != null ? " (context was just compacted)" : ""}.</div>
        )}
        {t && (
          <div class="ctx-session">
            Session total: {fmt(totalIn)} in ({totalIn ? Math.round((read / totalIn) * 100) : 0}% cached) · {fmt(t.output)} out
          </div>
        )}
      </div>
    </div>
  );
}

/** Attachments on a sent prompt: image thumbnails or file chips (file ones open on click). */
/** Workspace folders and home dir from the latest state, for attachment path labels. */
let pathCtx: { roots: string[]; home: string } = { roots: [], home: "" };

/** Folder of a server path, ~-abbreviated, when it's outside every open workspace folder; else undefined. */
function outsideDir(p?: string): string | undefined {
  if (!p) return undefined;
  const norm = (x: string) => (x.length > 1 ? x.replace(/\/+$/, "") : x);
  const full = norm(p);
  if (pathCtx.roots.some((r) => full === norm(r) || full.startsWith(norm(r) + "/"))) return undefined;
  return tildify(full.slice(0, full.lastIndexOf("/")) || "/");
}

function filePath(uri: string): string | undefined {
  if (!uri.startsWith("file:")) return undefined;
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return undefined;
  }
}

/** Muted folder label beside a chip for files outside the open workspace. */
function AttachDir({ path }: { path?: string }) {
  const dir = outsideDir(path);
  return dir ? (
    <span class="attach-dir" title={`Outside the open workspace: ${path}`}>
      <bdi>{dir}/</bdi>
    </span>
  ) : null;
}

function SentAttachments({ files }: { files: AttachmentView[] }) {
  return (
    <div class="attach-row sent">
      {files.map((f, i) => (
        <span
          key={i}
          class={`attach-chip ${f.path ? "link" : ""}`}
          title={f.path ?? f.name}
          onClick={(e) => {
            e.stopPropagation();
            if (f.path && !isDir(f.mime)) send({ type: "openFile", path: f.path });
          }}
        >
          <Thumb view={f} />
          <span class="attach-name">{f.name}</span>
          <AttachDir path={f.path} />
        </span>
      ))}
    </div>
  );
}

/** Sent-image data, fetched from the host once per image (kept out of the per-token state). */
const thumbCache = new Map<string, string | null>();
const thumbWaiters = new Map<string, Set<() => void>>();
window.addEventListener("message", (e: MessageEvent<HostToWebview>) => {
  if (e.data?.type !== "thumb") return;
  thumbCache.set(e.data.id, e.data.uri ?? null);
  thumbWaiters.get(e.data.id)?.forEach((f) => f());
  thumbWaiters.delete(e.data.id);
});

function Thumb({ view }: { view: AttachmentView }) {
  const id = view.thumbID;
  const [, rerender] = useState(0);
  useEffect(() => {
    if (!id || thumbCache.has(id)) return;
    const done = () => rerender((n) => n + 1);
    const waiting = thumbWaiters.get(id);
    if (waiting) waiting.add(done);
    else {
      thumbWaiters.set(id, new Set([done]));
      send({ type: "getThumb", id });
    }
    return () => thumbWaiters.get(id)?.delete(done);
  }, [id]);
  const uri = id ? thumbCache.get(id) : undefined;
  return uri ? <img class="attach-thumb" src={uri} alt="" /> : <span class="attach-icon">{attachIcon(view.mime)}</span>;
}

const isDir = (mime: string) => mime === "inode/directory" || mime === "application/x-directory";

function attachIcon(mime: string) {
  if (isDir(mime)) return "📁";
  if (mime.startsWith("image/")) return "🖼";
  if (mime === "application/pdf") return "📕";
  return "📄";
}

const MAX_ATTACH = 20 * 1024 * 1024;

function fmtSize(n?: number) {
  if (n === undefined) return "";
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

/** Read files that came from outside VS Code (clipboard, OS drag) into data: URL attachments. */
function readFiles(list: File[]): Promise<{ files: Attachment[]; errors: string[] }> {
  const errors: string[] = [];
  const ok = list.filter((f) => {
    if (f.size > MAX_ATTACH) errors.push(`${f.name || "file"}: ${fmtSize(f.size)} is over the 20 MB limit.`);
    return f.size <= MAX_ATTACH;
  });
  return Promise.all(
    ok.map(async (f, i): Promise<Attachment | null> => {
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        // Browsers leave the type empty for source files etc.: call it text unless it has NUL bytes.
        const mime = f.type || (bytes.subarray(0, 8192).includes(0) ? "application/octet-stream" : "text/plain");
        const ext = mime.split("/")[1]?.replace(/\W.*$/, "") || "bin";
        // Pasted screenshots are all called "image.png"; give them distinct names.
        const name = f.name && f.name !== "image.png" ? f.name : `pasted-${Date.now().toString(36)}${i ? "-" + i : ""}.${ext}`;
        return { name, mime, uri: `data:${mime};base64,${toBase64(bytes)}`, size: f.size };
      } catch {
        errors.push(`${f.name || "file"}: could not be read.`);
        return null;
      }
    }),
  ).then((files) => ({ files: files.filter((f): f is Attachment => !!f), errors }));
}

function toBase64(bytes: Uint8Array) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function Composer({
  st,
  onAgents,
  onHistory,
  onHelp,
  onFind,
  onOpenAgent,
}: {
  st: State;
  onAgents: () => void;
  onHistory: () => void;
  onHelp: () => void;
  onFind: () => void;
  onOpenAgent: (id: string) => void;
}) {
  const [text, setText] = useState<string>(vscode.getState()?.draft ?? "");
  const [menuSel, setMenuSel] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const [openDD, setOpenDD] = useState<"model" | null>(null);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [attachErr, setAttachErr] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const addFiles = (r: { files: Attachment[]; errors?: string[] }) => {
    setFiles((cur) => [...cur, ...r.files.filter((f) => !cur.some((c) => c.uri === f.uri))]);
    setAttachErr(r.errors ?? []);
    ta.current?.focus();
  };
  useEffect(() => {
    const on = (e: MessageEvent<HostToWebview>) => e.data?.type === "attachments" && addFiles(e.data);
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, []);
  const onPaste = (e: ClipboardEvent) => {
    const list = Array.from(e.clipboardData?.files ?? []);
    if (!list.length) return; // plain text paste
    e.preventDefault();
    void readFiles(list).then(addFiles);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const dt = e.dataTransfer;
    if (!dt) return;
    // Files from the OS (e.g. your laptop in an SSH window) come with their bytes; their paths are on
    // the client machine and mean nothing to the server, so upload the bytes.
    const list = Array.from(dt.files ?? []);
    if (list.length) return void readFiles(list).then(addFiles);
    // From VS Code's Explorer/editor tabs: no bytes, but server-side URIs the host can resolve.
    const uriList = dt.getData("application/vnd.code.uri-list") || dt.getData("text/uri-list");
    const uris = uriList.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (uris.length) send({ type: "resolveUris", uris });
  };
  const busy = st.active?.busy;
  // "checking" (tab still claiming the session) blocks sending but shouldn't look read-only.
  const checking = !!st.active && st.ownership.state === "checking";
  const readOnly = !!st.active && st.ownership.state !== "owner" && !checking;
  const model = st.active?.model ?? st.defaultModel;
  const modelOpt = st.models.find((m) => m.providerID === model?.providerID && m.id === model?.id);
  const modelInput = modelOpt?.input;
  // Effort (model variant), optimistic like the mode switch until the host's state agrees.
  // opencode stores "default" once a variant is cleared; treat it as none.
  const rawVariant = (model as { variant?: string } | undefined)?.variant;
  const serverVariant = rawVariant && rawVariant !== "default" ? rawVariant : undefined;
  const [optimisticVariant, setOptimisticVariant] = useState<string | null | undefined>(undefined);
  useEffect(() => setOptimisticVariant(undefined), [serverVariant, model?.providerID, model?.id, st.active?.id]);
  const variant = optimisticVariant === undefined ? serverVariant : optimisticVariant ?? undefined;
  const setEffort = (v: string | null) => {
    if (!model) return;
    setOptimisticVariant(v);
    send({ type: "setModel", providerID: model.providerID, id: model.id, variant: v });
  };
  const noImages = !!modelInput && !modelInput.includes("image");
  useEffect(() => ta.current?.focus(), [st.active?.id]);
  // Accept drops anywhere in the panel, not just on the input box.
  const dropRef = useRef({ onDrop, readOnly });
  dropRef.current = { onDrop, readOnly };
  useEffect(() => {
    let depth = 0;
    const isFiles = (e: DragEvent) => !!e.dataTransfer?.types.some((t) => t === "Files" || t.includes("uri-list"));
    const enter = (e: DragEvent) => {
      if (!isFiles(e) || dropRef.current.readOnly) return;
      depth++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (!isFiles(e) || dropRef.current.readOnly) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const leave = () => {
      if (--depth <= 0) {
        depth = 0;
        setDragging(false);
      }
    };
    const drop = (e: DragEvent) => {
      depth = 0;
      setDragging(false);
      if (!isFiles(e) || dropRef.current.readOnly) return;
      dropRef.current.onDrop(e);
    };
    const end = () => {
      depth = 0;
      setDragging(false);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("dragend", end);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("dragend", end);
    };
  }, []);
  const [attachMenu, setAttachMenu] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Mode (primary agent), cycled with Shift+Tab like Claude Code. The optimistic value makes the
  // switch feel instant; it's dropped once the host's state agrees.
  const primaryAgents = st.agents.filter((a) => a.mode !== "subagent");
  const serverAgent = st.active?.agent ?? st.pendingAgent ?? primaryAgents.find((a) => a.id === "build")?.id ?? primaryAgents[0]?.id ?? "build";
  const [optimisticAgent, setOptimisticAgent] = useState<string | null>(null);
  useEffect(() => setOptimisticAgent(null), [serverAgent, st.active?.id]);
  const agent = optimisticAgent ?? serverAgent;
  const pickAgent = (id: string) => {
    setOptimisticAgent(id);
    send({ type: "setAgent", id });
  };
  const cycleAgent = () => {
    if (readOnly || primaryAgents.length < 2) return;
    const i = primaryAgents.findIndex((a) => a.id === agent);
    pickAgent(primaryAgents[(i + 1) % primaryAgents.length].id);
  };
  const cycleRef = useRef(cycleAgent);
  cycleRef.current = cycleAgent;
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        cycleRef.current();
      }
    };
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, []);
  const agentInfo = primaryAgents.find((a) => a.id === agent);

  const grow = () => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 300) + "px";
  };
  const setDraft = (v: string) => {
    setText(v);
    saveState({ draft: v });
    requestAnimationFrame(grow);
  };

  // Slash menu: open while the input is "/" + a command word with no space yet.
  const slashQuery = /^\/(\S*)$/.exec(text)?.[1];
  const matches = slashQuery === undefined || menuClosed ? [] : filterCommands(st.commands, slashQuery);
  const sel = Math.min(menuSel, Math.max(0, matches.length - 1));

  // Argument suggestions: "/<command> <arg>" for commands that take arguments (e.g. /cd directories).
  const argMatch = /^\/(\S+) ([^\n]*)$/.exec(text);
  const argCmd = argMatch ? st.commands.find((c) => c.name === argMatch[1] || c.aliases?.includes(argMatch[1])) : undefined;
  const [comp, setComp] = useState<{ name: string; arg: string; items: Completion[] } | null>(null);
  useEffect(() => {
    const on = (e: MessageEvent<HostToWebview>) => e.data?.type === "completions" && setComp(e.data);
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, []);
  useEffect(() => {
    if (!argMatch || !argCmd?.args) return;
    const t = setTimeout(() => send({ type: "complete", name: argMatch[1], arg: argMatch[2] }), 60);
    return () => clearTimeout(t);
  }, [text]);
  const argItems =
    argMatch && argCmd?.args && !menuClosed && comp && comp.name === argMatch[1] && comp.arg === argMatch[2]
      ? comp.items.filter((i) => !(comp.items.length === 1 && i.value === argMatch[2]))
      : [];
  const argSel = Math.min(menuSel, Math.max(0, argItems.length - 1));
  const pickArg = (c: Completion) => {
    setDraft(`/${argMatch![1]} ${c.value}`);
    setMenuSel(0);
    ta.current?.focus();
  };

  const runCommand = (cmd: SlashCommand, args: string) => {
    setDraft("");
    switch (cmd.run) {
      case "ui":
        if (cmd.name === "new" || cmd.name === "clear") send({ type: "newSession" });
        else if (cmd.name === "sessions" || cmd.name === "open") onHistory();
        else if (cmd.name === "models") setOpenDD("model");
        else if (cmd.name === "agents") cycleAgent();
        else if (cmd.name === "help") onHelp();
        else if (cmd.name === "find") onFind();
        return;
      default:
        send({ type: "slash", name: cmd.name, args }); // host reports CLI-only commands
    }
  };
  const choose = (cmd: SlashCommand) => {
    if (cmd.args) {
      setDraft(`/${cmd.name} `);
      ta.current?.focus();
    } else runCommand(cmd, "");
  };

  const submit = () => {
    const t = text.trim();
    if (!t && !files.length) return;
    const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(t);
    const cmd = m && st.commands.find((c) => c.name === m[1] || c.aliases?.includes(m[1]));
    if (cmd) return runCommand(cmd, m![2] ?? "");
    if (readOnly || checking) return; // the banner explains; slash commands above still work
    send({ type: "send", text: t, files: files.length ? files : undefined });
    setDraft("");
    setFiles([]);
    setAttachErr([]);
  };
  return (
    <div class="composer-wrap">
      <div class="column">
        {dragging && <div class="drop-overlay">Drop to attach</div>}
        <input
          ref={fileInput}
          type="file"
          multiple
          style={{ display: "none" }}
          onChange={(e) => {
            const el = e.currentTarget;
            const list = Array.from(el.files ?? []);
            el.value = "";
            if (list.length) void readFiles(list).then(addFiles);
          }}
        />
        <div class={`composer ${busy ? "busy" : ""} ${dragging ? "dragging" : ""}`}>
          {matches.length > 0 && <SlashMenu items={matches} sel={sel} onHover={setMenuSel} onPick={choose} />}
          {argItems.length > 0 && <ArgMenu items={argItems} sel={argSel} onHover={setMenuSel} onPick={pickArg} />}
          {files.length > 0 && (
            <div class="attach-row">
              {files.map((f) => {
                const img = f.mime.startsWith("image/");
                const warn = img && noImages;
                return (
                  <span
                    key={f.uri}
                    class={`attach-chip ${warn ? "warn" : ""}`}
                    title={`${f.uri.startsWith("data:") ? f.name : decodeURIComponent(f.uri.replace(/^file:\/\//, ""))}${f.size !== undefined ? ` · ${fmtSize(f.size)}` : ""}${warn ? "\nThe selected model doesn't accept images." : ""}`}
                  >
                    {img && f.uri.startsWith("data:") ? <img class="attach-thumb" src={f.uri} alt="" /> : <span class="attach-icon">{attachIcon(f.mime)}</span>}
                    <span class="attach-name">{f.name}</span>
                    <AttachDir path={filePath(f.uri)} />
                    {warn && <span class="attach-warn">⚠</span>}
                    <button class="attach-x" title="Remove" onClick={() => setFiles((cur) => cur.filter((c) => c.uri !== f.uri))}>
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          {(attachErr.length > 0 || (noImages && files.some((f) => f.mime.startsWith("image/")))) && (
            <div class="attach-errors">
              {attachErr.map((e, i) => (
                <div key={i}>{e}</div>
              ))}
              {noImages && files.some((f) => f.mime.startsWith("image/")) && <div>⚠ {model?.id} doesn't accept image input; images may be dropped or rejected.</div>}
            </div>
          )}
          <textarea
            ref={ta}
            rows={1}
            placeholder={
              readOnly
                ? "Read-only: take over to send messages ( / commands like /find and /timeline still work)"
                : busy
                  ? st.active?.compacting
                    ? "Compacting context… a message sent now is queued until it's done"
                    : "Add a follow-up (queued until the agent is done)…"
                  : "Ask OpenCode to change, explain or fix something…  ( / for commands)"
            }
            value={text}
            onPaste={onPaste}
            onInput={(e) => {
              setDraft((e.target as HTMLTextAreaElement).value);
              setMenuSel(0);
              setMenuClosed(false);
            }}
            onKeyDown={(e) => {
              if (argItems.length) {
                const n = argItems.length;
                if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
                  e.preventDefault();
                  return setMenuSel((argSel + 1) % n);
                }
                if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
                  e.preventDefault();
                  return setMenuSel((argSel - 1 + n) % n);
                }
                if (e.key === "Tab") {
                  e.preventDefault();
                  return pickArg(argItems[argSel]);
                }
                // Enter inserts the highlighted suggestion, unless what's typed is already a complete
                // argument (e.g. "/cd src/"), in which case it runs the command.
                if (e.key === "Enter" && !e.shiftKey) {
                  const typed = argMatch![2];
                  const complete = typed !== "" && (typed.endsWith("/") || argItems.some((i) => i.value === typed));
                  if (!complete) {
                    e.preventDefault();
                    return pickArg(argItems[argSel]);
                  }
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  return setMenuClosed(true);
                }
              }
              if (matches.length) {
                if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
                  e.preventDefault();
                  return setMenuSel((sel + 1) % matches.length);
                }
                if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
                  e.preventDefault();
                  return setMenuSel((sel - 1 + matches.length) % matches.length);
                }
                if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                  e.preventDefault();
                  return choose(matches[sel]);
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  return setMenuClosed(true);
                }
              }
              if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                submit();
              }
              if (e.key === "Escape" && busy) send({ type: "interrupt" });
            }}
          />
          <div class="bar">
            <span
              class={`mode mode-${agent}`}
              title={`${agentInfo?.description ?? ""}\nShift+Tab to switch mode`.trim()}
              onClick={cycleAgent}
            >
              {agent === "build" ? "⏵⏵" : agent === "plan" ? "⏸" : "◆"} {agentInfo?.name ?? agent} mode
              <span class="muted"> (shift+tab to cycle)</span>
            </span>
            <span class="spacer" />
            <span class="dd">
              <button
                class="attach-btn"
                disabled={readOnly}
                title="Attach files (or paste an image, or hold Shift while dropping files here)"
                onClick={() => setAttachMenu((o) => !o)}
              >
                📎
              </button>
              {attachMenu && (
                <div class="dd-menu attach-menu" onMouseLeave={() => setAttachMenu(false)}>
                  <div
                    class="dd-item"
                    title="Pick files on the machine you're sitting at; their contents are uploaded (max 20 MB each)"
                    onClick={() => {
                      setAttachMenu(false);
                      fileInput.current?.click();
                    }}
                  >
                    Upload from this computer…
                  </div>
                  <div
                    class="dd-item"
                    title="Pick files or folders where the opencode server runs (the workspace, also over SSH)"
                    onClick={() => {
                      setAttachMenu(false);
                      send({ type: "pickFiles" });
                    }}
                  >
                    Attach from workspace / server…
                  </div>
                </div>
              )}
            </span>
            <Dropdown
              open={openDD === "model"}
              setOpen={(o) => setOpenDD(o ? "model" : null)}
              title="Model"
              value={model ? `${model.providerID}/${model.id}` : ""}
              groups={modelGroups(st)}
              badge={variant}
              footer={model && !readOnly ? <EffortSlider supported={modelOpt?.variants ?? []} value={variant} onChange={setEffort} /> : undefined}
              onPick={(v) => {
                const i = v.indexOf("/");
                const providerID = v.slice(0, i), id = v.slice(i + 1);
                // Keep the effort level when the new model offers it.
                const next = st.models.find((m) => m.providerID === providerID && m.id === id);
                send({ type: "setModel", providerID, id, variant: variant && next?.variants.includes(variant) ? variant : null });
              }}
            />
            {busy ? (
              <button class="send stop" onClick={() => send({ type: "interrupt" })} title="Stop (Esc)">
                ■
              </button>
            ) : (
              <button class="send" disabled={(!text.trim() && !files.length) || ((readOnly || checking) && !text.trim().startsWith("/"))} onClick={submit} title="Send (Enter)">
                ↑
              </button>
            )}
          </div>
        <div class="composer-foot">
          <AgentsButton tree={st.agentTree} onClick={onAgents} />
          <JobsButton jobs={st.jobs} tree={st.agentTree} readOnly={readOnly} onOpenAgent={onOpenAgent} />
          <span class="spacer" />
          {st.active?.compacting ? (
            <span class="compacting-pill" title="opencode is summarizing the conversation to free up context. Messages you send now are queued.">
              <span class="agent-dot on" /> Compacting context…
            </span>
          ) : (
            st.active && <ContextLine view={st.active} limit={contextLimit(st, model)} />
          )}
        </div>
        </div>
      </div>
    </div>
  );
}

interface DDItem { value: string; label: string; hint?: string; /** Shown dimmed after the label. */ detail?: string }
interface DDGroup { label?: string; warn?: boolean; items: DDItem[] }

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * Reasoning effort, as opencode model variants. Levels the model doesn't offer are disabled;
 * "Default" sends no variant (the model's own default).
 */
function EffortSlider({ supported, value, onChange }: { supported: string[]; value?: string; onChange: (v: string | null) => void }) {
  const usable = EFFORT_LEVELS.filter((l) => supported.includes(l));
  if (!usable.length)
    return (
      <div class="effort">
        <div class="effort-head">
          <span>Effort</span>
          <span class="muted">not adjustable for this model</span>
        </div>
      </div>
    );
  const idx = value ? EFFORT_LEVELS.indexOf(value as any) : -1;
  const step = (dir: number) => {
    const cur = idx < 0 ? usable.indexOf("medium" as any) : usable.indexOf(value as any);
    const next = usable[Math.max(0, Math.min(usable.length - 1, (cur < 0 ? 0 : cur) + dir))];
    if (next && next !== value) onChange(next);
  };
  return (
    <div class="effort">
      <div class="effort-head">
        <span>Effort</span>
        <span class="effort-value">{value ?? "default"}</span>
        <span class="spacer" />
        {value && (
          <a class="effort-reset" title="Use the model's default effort" onClick={() => onChange(null)}>
            Default
          </a>
        )}
      </div>
      <div
        class="effort-track"
        role="slider"
        tabIndex={0}
        aria-label="Reasoning effort"
        aria-valuemin={0}
        aria-valuemax={EFFORT_LEVELS.length - 1}
        aria-valuenow={idx < 0 ? undefined : idx}
        aria-valuetext={value ?? "default"}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowDown") (e.preventDefault(), step(-1));
          if (e.key === "ArrowRight" || e.key === "ArrowUp") (e.preventDefault(), step(1));
        }}
      >
        <div class="effort-rail" />
        {idx >= 0 && <div class="effort-fill" style={{ width: `${(idx / (EFFORT_LEVELS.length - 1)) * 100}%` }} />}
        {EFFORT_LEVELS.map((l, i) => {
          const ok = supported.includes(l);
          return (
            <button
              key={l}
              class={`effort-stop ${i <= idx ? "on" : ""} ${l === value ? "cur" : ""}`}
              style={{ left: `${(i / (EFFORT_LEVELS.length - 1)) * 100}%` }}
              disabled={!ok}
              tabIndex={-1}
              title={ok ? l : `${l}: not supported by this model`}
              onClick={() => ok && l !== value && onChange(l)}
            />
          );
        })}
      </div>
      <div class="effort-labels">
        {EFFORT_LEVELS.map((l) => (
          <span key={l} class={`${l === value ? "cur" : ""} ${supported.includes(l) ? "" : "off"}`} onClick={() => supported.includes(l) && l !== value && onChange(l)}>
            {l}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Themed dropdown (native <select> popups ignore the VS Code theme). Opens upward. */
function Dropdown({
  title,
  value,
  groups,
  onPick,
  open,
  setOpen,
  badge,
  footer,
}: {
  title: string;
  value: string;
  groups: DDGroup[];
  onPick: (v: string) => void;
  open: boolean;
  setOpen: (o: boolean) => void;
  /** Shown after the current value on the button (e.g. the effort level). */
  badge?: string;
  /** Pinned below the list inside the menu (e.g. the effort slider). */
  footer?: ComponentChildren;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const current = groups.flatMap((g) => g.items).find((i) => i.value === value);
  return (
    <div class="dd" ref={ref}>
      <button class={`dd-btn ${open ? "on" : ""}`} title={title} onClick={() => setOpen(!open)}>
        {current?.label ?? (value || title)}
        {badge && <span class="dd-badge"> · {badge}</span>} <span class="chev">▾</span>
      </button>
      {open && (
        <div class={`dd-menu ${footer ? "has-footer" : ""}`} role="listbox">
          {groups.map((g) => (
            <div class="dd-group">
              {g.label && <div class={`dd-label ${g.warn ? "warn" : ""}`}>{g.label}</div>}
              {g.items.map((it) => (
                <div
                  class={`dd-item ${it.value === value ? "sel" : ""}`}
                  title={it.hint}
                  onClick={() => {
                    setOpen(false);
                    if (it.value !== value) onPick(it.value);
                  }}
                >
                  <span class="check">{it.value === value ? "✓" : ""}</span>
                  {it.label}
                  {it.detail && <span class="dd-detail">{it.detail}</span>}
                </div>
              ))}
            </div>
          ))}
          {footer && <div class="dd-footer">{footer}</div>}
        </div>
      )}
    </div>
  );
}

/**
 * Fuzzy match like the opencode TUI: name prefix > name substring > subsequence of name,
 * then subsequence of "name aliases description". Ties keep alphabetical order.
 */
function filterCommands(cmds: SlashCommand[], q: string): SlashCommand[] {
  if (!q) return cmds;
  const ql = q.toLowerCase();
  const subseq = (hay: string) => {
    let i = 0;
    for (const ch of hay) if (ch === ql[i]) i++;
    return i === ql.length;
  };
  const score = (c: SlashCommand) => {
    const names = [c.name, ...(c.aliases ?? [])];
    if (names.some((n) => n.startsWith(ql))) return 4;
    if (names.some((n) => n.includes(ql))) return 3;
    if (names.some(subseq)) return 2;
    if (subseq(`${names.join(" ")} ${c.description}`.toLowerCase())) return 1;
    return 0;
  };
  return cmds
    .map((c) => [c, score(c)] as const)
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([c]) => c);
}

function ArgMenu({ items, sel, onHover, onPick }: { items: Completion[]; sel: number; onHover: (i: number) => void; onPick: (c: Completion) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    (ref.current?.children[sel] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  return (
    <div class="slash-menu" ref={ref} role="listbox">
      {items.map((c, i) => (
        <div
          class={`slash-item ${i === sel ? "sel" : ""}`}
          onMouseEnter={() => onHover(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            onPick(c);
          }}
        >
          <span class="slash-name">{c.label}</span>
          {c.description && <span class="slash-desc">{c.description}</span>}
        </div>
      ))}
    </div>
  );
}

function SlashMenu({ items, sel, onHover, onPick }: { items: SlashCommand[]; sel: number; onHover: (i: number) => void; onPick: (c: SlashCommand) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    (ref.current?.children[sel] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  return (
    <div class="slash-menu" ref={ref} role="listbox">
      {items.map((c, i) => (
        <div
          class={`slash-item ${i === sel ? "sel" : ""} ${c.run === "cli" ? "cli-only" : ""}`}
          onMouseEnter={() => onHover(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            onPick(c);
          }}
        >
          <span class="slash-name">/{c.name}</span>
          <span class="slash-desc">{c.description}</span>
          {c.run === "cli" && <span class="tag">CLI only</span>}
          {c.source === "server" && <span class="tag">opencode</span>}
          {c.source === "extension" && <span class="tag">VS Code</span>}
        </div>
      ))}
    </div>
  );
}

function HelpOverlay({ st, onClose }: { st: State; onClose: () => void }) {
  return (
    <div class="help-overlay" onClick={onClose}>
      <div class="help-box" onClick={(e) => e.stopPropagation()}>
        <div class="help-head">
          <b>Commands</b>
          <button class="ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        {st.commands.map((c) => (
          <div class={`help-row ${c.run === "cli" ? "cli-only" : ""}`}>
            <code>/{c.name}</code>
            {c.args && <span class="muted"> &lt;args&gt;</span>}
            {c.aliases?.length ? <span class="muted"> ({c.aliases.map((a) => "/" + a).join(", ")})</span> : null}
            <span class="slash-desc"> — {c.description}</span>
            {c.run === "cli" && <span class="tag">CLI only</span>}
          </div>
        ))}
        <div class="muted small" style="margin-top:8px">
          Enter send · Shift+Enter newline · Esc stop · ↑/↓ or Ctrl+N/P in menus · Tab completes · Shift+Tab switches mode
        </div>
      </div>
    </div>
  );
}

/** Configured providers first; opencode's hosted models last. */
function groupModels(st: State, skip?: Set<string>): [string, State["models"]][] {
  const by = new Map<string, State["models"]>();
  for (const m of st.models) if (!skip?.has(`${m.providerID}/${m.id}`)) by.set(m.providerID, [...(by.get(m.providerID) ?? []), m]);
  return [...by.entries()].sort(([a], [b]) => (a === "opencode" ? 1 : b === "opencode" ? -1 : a.localeCompare(b)));
}

/**
 * The model picker, like the TUI's: recently used models first (the list the TUI keeps), then the
 * rest by provider. A recent model is listed only once, under Recent.
 */
function modelGroups(st: State): DDGroup[] {
  const recent = (st.recentModels ?? []).flatMap((r) => st.models.find((m) => m.providerID === r.providerID && m.id === r.id) ?? []);
  const inRecent = new Set(recent.map((m) => `${m.providerID}/${m.id}`));
  const providerLabel = (p: string) => (p === "opencode" ? "OpenCode" : p);
  return [
    ...(recent.length ? [{ label: "Recent", items: recent.map((m) => ({ value: `${m.providerID}/${m.id}`, label: m.name, detail: providerLabel(m.providerID) })) }] : []),
    ...groupModels(st, inRecent).map(([provider, models]) => ({
      label: providerLabel(provider),
      items: models.map((m) => ({ value: `${m.providerID}/${m.id}`, label: m.name })),
    })),
  ];
}

const contextLimit = (st: State, m?: { providerID: string; id: string }) =>
  m ? st.models.find((x) => x.providerID === m.providerID && x.id === m.id)?.context : undefined;

const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

render(<App />, document.getElementById("root")!);
