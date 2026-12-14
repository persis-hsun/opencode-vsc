// Runs the BUILT extension (dist/extension.js) in plain Node with a working stand-in for the VS Code
// API, against an ISOLATED opencode background service, the way a window uses it: activate, open a
// chat tab, talk to it through the webview message protocol, close the window (deactivate + dispose,
// as VS Code does), open a new window. Checks that work survives the window and that each window is
// connected to the one shared service. Build and run (all XDG_* under /tmp, service on its own port):
//   npx esbuild scripts/e2e-extension.ts --bundle --platform=node --outfile=/tmp/ocv-e2e-extension.js
//   node /tmp/ocv-e2e-extension.js <path to extension repo> <git repo dir> <other dir>
import * as cp from "child_process";
import * as fs from "fs";
import Module from "module";
import * as path from "path";
import { pathToFileURL, fileURLToPath } from "url";
import { OpencodeClient } from "../src/client";
import { StateDecoder } from "../src/stateDelta";
import type { StateMessage } from "../src/protocol";

const [extRoot, repo, other] = process.argv.slice(2);
if (!extRoot || !repo || !other) throw new Error("usage: e2e-extension <extension repo> <git repo dir> <other dir>");
for (const v of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
  if (!process.env[v]?.startsWith("/tmp/")) throw new Error(`refusing to run without an isolated ${v} under /tmp`);
const serviceFile = path.join(process.env.XDG_STATE_HOME!, "opencode", "service.json");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
function check(label: string, ok: unknown, detail = "") {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
}
const info = (label: string, detail = "") => console.log(`INFO  ${label}${detail ? "  — " + detail : ""}`);
async function waitUntil(pred: () => unknown, ms: number, step = 250) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await pred()) return true;
    await sleep(step);
  }
  return !!(await pred());
}
const record = () => JSON.parse(fs.readFileSync(serviceFile, "utf8"));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** `opencode serve` processes started with this test's isolated data dir. */
function testServers(): number[] {
  const out: number[] = [];
  for (const p of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = fs.readFileSync(`/proc/${p}/cmdline`, "utf8");
      if (!/opencode\0serve/.test(cmd)) continue;
      if (fs.readFileSync(`/proc/${p}/environ`, "utf8").includes(`XDG_DATA_HOME=${process.env.XDG_DATA_HOME}`)) out.push(Number(p));
    } catch {}
  }
  return out;
}

// ------------------------------------------------------------------ the VS Code API stand-in
const disposable = () => ({ dispose() {} });
class EventEmitter<T> {
  private ls: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => (this.ls.push(l), { dispose: () => (this.ls = this.ls.filter((x) => x !== l)) });
  fire(e: T) {
    for (const l of [...this.ls]) l(e);
  }
  dispose() {
    this.ls = [];
  }
}
class Uri {
  constructor(public scheme: string, public path: string, public query = "", public fragment = "") {}
  get fsPath() {
    return this.path;
  }
  static file(p: string) {
    return new Uri("file", p);
  }
  static parse(s: string) {
    return s.startsWith("file:") ? new Uri("file", fileURLToPath(s)) : new Uri(s.slice(0, s.indexOf(":")), s.slice(s.indexOf(":") + 1));
  }
  static joinPath(u: Uri, ...parts: string[]) {
    return new Uri(u.scheme, path.join(u.path, ...parts));
  }
  static from(c: { scheme: string; path: string; query?: string }) {
    return new Uri(c.scheme, c.path, c.query ?? "");
  }
  with(c: Partial<Uri>) {
    return new Uri(c.scheme ?? this.scheme, c.path ?? this.path, c.query ?? this.query);
  }
  toString() {
    return this.scheme === "file" ? pathToFileURL(this.path).toString() : `${this.scheme}:${this.path}`;
  }
}
/** Anything not implemented below: a harmless callable that returns more of itself. */
const loose = (name: string): any =>
  new Proxy(function () {}, {
    get: (_, k) => (k === "then" ? undefined : k === Symbol.toPrimitive ? () => name : loose(`${name}.${String(k)}`)),
    apply: () => loose(`${name}()`),
    construct: () => loose(`new ${name}`),
  });
const withLoose = (name: string, o: any): any => new Proxy(o, { get: (t, k) => (k in t ? t[k] : loose(`${name}.${String(k)}`)) });

interface FakeWindow {
  ext: any;
  ctx: any;
  logs: string[];
  panels: FakePanel[];
  commands: Map<string, (...a: any[]) => any>;
  answers: (string | undefined)[];
  notices: string[];
}
interface FakePanel {
  states: StateMessage[];
  send(m: any): void;
  latest(): StateMessage | undefined;
}
const config: Record<string, unknown> = {};

function makeVscode(w: FakeWindow) {
  const memento = () => {
    const m = new Map<string, unknown>();
    return { get: (k: string, d?: unknown) => (m.has(k) ? m.get(k) : d), update: async (k: string, v: unknown) => void m.set(k, v), keys: () => [...m.keys()], setKeysForSync() {} };
  };
  w.ctx = { subscriptions: [] as { dispose(): any }[], extension: { packageJSON: JSON.parse(fs.readFileSync(path.join(extRoot, "package.json"), "utf8")) }, extensionUri: Uri.file(extRoot), extensionPath: extRoot, workspaceState: memento(), globalState: memento() };
  const createWebviewPanel = () => {
    const handlers: ((m: any) => void)[] = [];
    const onDispose: (() => void)[] = [];
    const dec = new StateDecoder();
    const p: FakePanel & any = {
      states: [] as StateMessage[],
      send: (m: any) => handlers.forEach((h) => h(m)),
      latest: () => p.states[p.states.length - 1],
    };
    const panel = withLoose("panel", {
      webview: withLoose("webview", {
        html: "",
        cspSource: "vscode-resource:",
        options: {},
        asWebviewUri: (u: Uri) => u,
        postMessage: async (m: any) => {
          if (m?.type === "state") {
            const full = dec.decode(JSON.parse(JSON.stringify(m)));
            if (full) p.states.push(full);
            else p.send({ type: "ready" });
          }
          return true;
        },
        onDidReceiveMessage: (h: (m: any) => void) => (handlers.push(h), disposable()),
      }),
      onDidDispose: (h: () => void) => (onDispose.push(h), disposable()),
      onDidChangeViewState: () => disposable(),
      reveal() {},
      dispose: () => onDispose.forEach((h) => h()),
      visible: true,
      active: true,
      title: "",
      viewColumn: 1,
    });
    w.panels.push(p);
    return panel;
  };
  return withLoose("vscode", {
    EventEmitter,
    Uri,
    Disposable: class {
      constructor(private f: () => void) {}
      dispose() {
        this.f();
      }
      static from(...d: { dispose(): any }[]) {
        return { dispose: () => d.forEach((x) => x.dispose()) };
      }
    },
    ThemeIcon: class {
      constructor(public id: string) {}
    },
    ThemeColor: class {
      constructor(public id: string) {}
    },
    TreeItem: class {
      constructor(public label: string, public collapsibleState?: number) {}
    },
    MarkdownString: class {
      constructor(public value = "") {}
    },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15, Window: 10 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    FileType: { File: 1, Directory: 2 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    TextEditorRevealType: { InCenter: 2 },
    window: withLoose("window", {
      createOutputChannel: () => withLoose("log", { appendLine: (s: string) => w.logs.push(s), append: (s: string) => w.logs.push(s), show() {}, dispose() {}, clear() {} }),
      createStatusBarItem: () => withLoose("status", { show() {}, hide() {}, dispose() {}, text: "" }),
      createWebviewPanel,
      registerWebviewPanelSerializer: disposable,
      registerTreeDataProvider: disposable,
      showInformationMessage: async (msg: string) => (w.notices.push(msg), undefined),
      showWarningMessage: async (msg: string) => (w.notices.push(msg), w.answers.shift()),
      showErrorMessage: async (msg: string) => (w.notices.push("error: " + msg), undefined),
      setStatusBarMessage: disposable,
      tabGroups: { all: [], onDidChangeTabs: disposable, onDidChangeTabGroups: disposable },
      activeTextEditor: undefined,
      onDidChangeActiveTextEditor: disposable,
      onDidChangeTextEditorSelection: disposable,
    }),
    workspace: withLoose("workspace", {
      workspaceFolders: [{ uri: Uri.file(repo), name: path.basename(repo), index: 0 }],
      getConfiguration: (section: string) => ({
        get: (k: string, d?: unknown) => (`${section}.${k}` in config ? config[`${section}.${k}`] : d),
        update: async () => {},
        has: () => false,
        inspect: () => undefined,
      }),
      onDidChangeConfiguration: disposable,
      onDidChangeWorkspaceFolders: disposable,
      registerTextDocumentContentProvider: disposable,
      asRelativePath: (p: any) => String(p?.fsPath ?? p),
      fs: { stat: async (u: Uri) => ({ type: fs.statSync(u.fsPath).isDirectory() ? 2 : 1, size: fs.statSync(u.fsPath).size }) },
    }),
    commands: withLoose("commands", {
      registerCommand: (id: string, f: (...a: any[]) => any) => (w.commands.set(id, f), disposable()),
      executeCommand: async (id: string, ...a: any[]) => w.commands.get(id)?.(...a),
    }),
    env: withLoose("env", { appName: "VSCodium", machineId: "test", sessionId: "test", remoteName: "ssh-remote", clipboard: { writeText: async () => {}, readText: async () => "" }, openExternal: async () => true, asExternalUri: async (u: Uri) => u }),
    languages: withLoose("languages", { getDiagnostics: () => [] }),
  });
}

/** A new VS Code window: a fresh extension host loading the built extension. */
async function openWindow(name: string): Promise<FakeWindow> {
  const w: FakeWindow = { ext: undefined, ctx: undefined, logs: [], panels: [], commands: new Map(), answers: [], notices: [] };
  const vscode = makeVscode(w);
  const dist = path.join(extRoot, "dist", "extension.js");
  delete require.cache[require.resolve(dist)];
  const load = (Module as any)._load;
  (Module as any)._load = function (req: string, ...a: any[]) {
    return req === "vscode" ? vscode : load.call(this, req, ...a);
  };
  try {
    w.ext = require(dist);
  } finally {
    (Module as any)._load = load;
  }
  await w.ext.activate(w.ctx);
  info(`window ${name} opened`);
  return w;
}
/** Close the window the way VS Code does: deactivate, then dispose the extension's subscriptions. */
async function closeWindow(w: FakeWindow) {
  await w.ext.deactivate?.();
  for (const d of w.ctx.subscriptions.splice(0)) {
    try {
      d.dispose();
    } catch {}
  }
}
async function openTab(w: FakeWindow): Promise<FakePanel> {
  await w.commands.get("opencodeVsc.open")!();
  const p = w.panels[w.panels.length - 1];
  p.send({ type: "ready" });
  await waitUntil(() => p.latest()?.connected, 60000, 100);
  return p;
}
const outsideNotice = (s?: StateMessage) => JSON.stringify(s?.active?.items ?? []).includes("changed outside this tab");
const lastText = (s?: StateMessage) => {
  const t = [...(s?.active?.items ?? [])].reverse().find((i) => i.kind === "text") as any;
  return (t?.text ?? "") as string;
};

async function main() {
  const svc0 = record();
  const before = testServers();
  info("isolated service", `${svc0.url} pid ${svc0.pid}; opencode server processes for this test: ${before.length}`);

  // ---- window 1 starts a subagent, then closes
  const w1 = await openWindow("1");
  const t1 = await openTab(w1);
  check("window 1 connects to the background service", w1.logs.some((l) => l.includes(`using the opencode background service at ${svc0.url}`)), w1.logs.find((l) => l.includes("[server]")));
  check("no extra opencode server started", testServers().length === before.length, `${testServers().length} vs ${before.length}`);
  t1.send({ type: "send", text: "Use the subagent tool to start the `general` subagent with this instruction: 'Use the shell tool to run: sleep 25 && echo SURVIVED . Then report the output.' Then wait for it and tell me what it reported." });
  const working = await waitUntil(() => t1.latest()?.agentTree?.children?.some((k) => k.busy), 120000, 200);
  const sid = t1.latest()?.active?.id!;
  const kid = t1.latest()?.agentTree?.children?.[0]?.id!;
  check("chat tab shows the subagent working", working, `${sid} -> ${kid}`);
  await sleep(2000);
  const closedAt = Date.now();
  await closeWindow(w1);
  info("window 1 closed (deactivated) while the subagent works");
  check("service still running after the window closed", alive(record().pid) && record().pid === svc0.pid);
  check("closing the window started/stopped no servers", testServers().length === before.length);

  // ---- the work finishes with no window open
  const c = new OpencodeClient(svc0.url, svc0.password, repo);
  const finished = await waitUntil(async () => {
    const [k, r] = await Promise.all([c.getSession(kid), c.getSession(sid)]);
    return (k.time as any).idle > closedAt && (r.time as any).idle > closedAt && (r.time as any).idle >= (r.time as any).busy;
  }, 240000, 1000);
  const kInfo: any = await c.getSession(kid);
  check("subagent kept working and finished after the window closed", finished && kInfo.outcome === "succeeded", `outcome=${kInfo.outcome}, finished ${Math.round(((kInfo.time.idle ?? 0) - closedAt) / 1000)}s after closing`);

  // ---- window 2 opens the session again
  const w2 = await openWindow("2");
  const t2 = await openTab(w2);
  t2.send({ type: "selectSession", id: sid });
  const shows = await waitUntil(() => t2.latest()?.active?.id === sid && /SURVIVED/.test(lastText(t2.latest())), 60000, 200);
  check("reopened session shows the result produced while no window was open", shows, JSON.stringify(lastText(t2.latest()).slice(0, 80)));
  check("reopened session isn't shown working", t2.latest()?.active?.busy === false && !t2.latest()?.agentTree?.children?.some((k) => k.busy));

  // ---- scoping: another folder's session (e.g. the TUI elsewhere) vs this folder's
  const elsewhere = await new OpencodeClient(svc0.url, svc0.password, other).createSession({ directory: other } as any);
  const here = await c.createSession({ directory: repo, title: "made outside the window" } as any);
  await sleep(2000);
  t2.send({ type: "selectSession", id: sid }); // any re-send of the state
  await sleep(500);
  const ids = (t2.latest()?.sessions ?? []).map((s) => s.id);
  check("a session started in another folder isn't listed", !ids.includes(elsewhere.id));
  check("a session started in this folder outside the window is listed", ids.includes(here.id));

  // ---- Restart Server: reconnect only
  w2.answers.push("Reconnect");
  await w2.commands.get("opencodeVsc.restartServer")!();
  await waitUntil(() => t2.latest()?.connected, 30000, 200);
  check("Restart Server → Reconnect leaves the service running", record().pid === svc0.pid && alive(svc0.pid));
  check("…and asked first, explaining what restarting would stop", w2.notices.some((n) => /background service, shared/.test(n)));

  // ---- Restart Server: restart the service
  w2.answers.push("Restart the service");
  await w2.commands.get("opencodeVsc.restartServer")!();
  const restarted = await waitUntil(() => alive(record().pid) && record().pid !== svc0.pid, 30000, 200);
  check("Restart Server → Restart the service restarts it", restarted, `pid ${svc0.pid} -> ${record().pid}`);
  await waitUntil(() => t2.latest()?.connected, 30000, 200);
  t2.send({ type: "selectSession", id: sid });
  await waitUntil(() => t2.latest()?.active?.id === sid, 30000, 200);
  t2.send({ type: "send", text: "Reply with exactly the word PONG2." });
  const pong = await waitUntil(() => /PONG2/.test(lastText(t2.latest())) && t2.latest()?.active?.busy === false, 120000, 300);
  check("the tab works after the service restart (prompt and live reply)", pong, JSON.stringify(lastText(t2.latest()).slice(0, 40)));
  await closeWindow(w2);
  check("service still running after window 2 closed", alive(record().pid));

  // ---- the same session in two windows on the shared service: no lock, no take-over
  const wA = await openWindow("A");
  const tA = await openTab(wA);
  tA.send({ type: "send", text: "Use the shell tool to run: sleep 12 && echo SHARED_DONE . Then reply with the output." });
  const busyA = await waitUntil(() => tA.latest()?.active?.busy, 60000, 200);
  const sidA = tA.latest()?.active?.id!;
  check("window A runs a prompt", busyA, sidA);
  const wB = await openWindow("B");
  const tB = await openTab(wB);
  tB.send({ type: "selectSession", id: sidA });
  await waitUntil(() => tB.latest()?.active?.id === sidA && tB.latest()?.ownership.state !== "checking", 30000, 200);
  await sleep(3000); // several poll rounds in both windows
  check("window B can work in the session (no read-only banner)", tB.latest()?.ownership.state === "owner", JSON.stringify(tB.latest()?.ownership));
  check("window A keeps it too, with no 'Taken over' note", tA.latest()?.ownership.state === "owner" && !tA.latest()?.ownership.note, JSON.stringify(tA.latest()?.ownership));
  check("opening it in window B didn't stop window A's run", tA.latest()?.active?.busy === true && tB.latest()?.active?.busy === true);
  tB.send({ type: "send", text: "After that, reply with exactly the word PONGB." });
  const both = await waitUntil(
    () => [tA, tB].every((t) => /PONGB/.test(lastText(t.latest())) && JSON.stringify(t.latest()?.active?.items).includes("SHARED_DONE") && t.latest()?.active?.busy === false),
    180000,
    300,
  );
  check("both windows show A's run and B's queued prompt live", both, `A: ${JSON.stringify(lastText(tA.latest()).slice(0, 40))}, B: ${JSON.stringify(lastText(tB.latest()).slice(0, 40))}`);
  const infoA: any = await new OpencodeClient(record().url, record().password, repo).getSession(sidA); // the service was restarted above
  check("A's run wasn't interrupted", infoA.outcome !== "interrupted", `outcome=${infoA.outcome}`);
  check("no owner written to the session", !infoA.metadata?.["opencodeVsc.owner"], JSON.stringify(infoA.metadata));
  await sleep(4000); // past the 2 s quiet window the old check used
  check("no 'changed outside this tab' notice in either window", !outsideNotice(tA.latest()) && !outsideNotice(tB.latest()));
  await closeWindow(wA);
  await closeWindow(wB);

  // ---- private server per window (serverMode "window")
  config["opencodeVsc.serverMode"] = "window";
  const n0 = testServers().length;
  const w3 = await openWindow("3");
  const t3 = await openTab(w3);
  check("serverMode window starts a private server", testServers().length === n0 + 1 && !!t3.latest()?.connected && w3.logs.some((l) => /starting .* serve on/.test(l)));
  await closeWindow(w3);
  await waitUntil(() => testServers().length === n0, 10000, 200);
  check("…and closing that window stops it", testServers().length === n0);
  check("the shared service is unaffected", alive(record().pid));

  // ---- private servers still lock sessions: one owner, take over
  const w4 = await openWindow("4");
  const t4 = await openTab(w4);
  t4.send({ type: "send", text: "Reply with exactly the word PONG4." });
  await waitUntil(() => /PONG4/.test(lastText(t4.latest())) && t4.latest()?.active?.busy === false, 120000, 300);
  const sid4 = t4.latest()?.active?.id!;
  const w5 = await openWindow("5");
  const t5 = await openTab(w5);
  t5.send({ type: "selectSession", id: sid4 });
  await waitUntil(() => t5.latest()?.active?.id === sid4 && t5.latest()?.ownership.state !== "checking", 30000, 200);
  check("serverMode window: a second window is read-only", t5.latest()?.ownership.state === "other" && t4.latest()?.ownership.state === "owner", `${t5.latest()?.ownership.state} / ${t4.latest()?.ownership.state}`);
  t5.send({ type: "takeOver" });
  const moved = await waitUntil(() => t5.latest()?.ownership.state === "owner" && t4.latest()?.ownership.state === "other", 10000, 200);
  check("…and Take over moves ownership", moved, `${t5.latest()?.ownership.state} / ${JSON.stringify(t4.latest()?.ownership)}`);
  await closeWindow(w4);
  await closeWindow(w5);
  delete config["opencodeVsc.serverMode"];
}

main()
  .catch((e) => {
    fails++;
    console.log("FAIL  harness error", e?.stack ?? e);
  })
  .finally(() => {
    console.log(fails ? `${fails} FAILED` : "ALL PASSED");
    process.exit(fails ? 1 : 0);
  });
