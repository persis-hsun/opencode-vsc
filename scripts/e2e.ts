// End-to-end checks of the extension's host logic (client, store, agent tree, agent config, attachments)
// against a real opencode server and real models. Build with the vscode stub:
//   npx esbuild scripts/e2e.ts --bundle --platform=node --alias:vscode=./scripts/vscode-stub.ts --outfile=/tmp/ocv-e2e.js
// Run with an ISOLATED opencode (XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME, XDG_CACHE_HOME all pointing
// at a temp dir), so nothing is written to your real sessions or config:
//   node /tmp/ocv-e2e.js <git repo dir> <out dir> [scenario,...]
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import { isDeepStrictEqual } from "util";
import { OpencodeClient, type OcEvent } from "../src/client";
import { resolveBinary } from "../src/binary";
import { SessionStore } from "../src/store";
import { buildAgentTree, descendantIDs } from "../src/agentTree";
import { loadAgentConfig, saveAgentConfig } from "../src/agentConfig";
import { resolveUris, toWire } from "../src/attachments";
import * as vscode from "vscode";
import type { AgentNode, Item, StateMessage } from "../src/protocol";
import { StateDecoder, StateEncoder } from "../src/stateDelta";

const [repo, out, only] = process.argv.slice(2);
if (!repo || !out) throw new Error("usage: e2e <git repo dir> <out dir> [scenarios]");
if (!process.env.XDG_DATA_HOME?.startsWith("/tmp/")) throw new Error("refusing to run without an isolated XDG_DATA_HOME under /tmp");
fs.mkdirSync(out, { recursive: true });
const want = (name: string) => !only || only.split(",").includes(name);

const results: { scenario: string; status: "PASS" | "FAIL" | "INFO"; label: string; detail?: string }[] = [];
let scenario = "";
function check(label: string, cond: unknown, detail = "") {
  results.push({ scenario, status: cond ? "PASS" : "FAIL", label, detail });
  console.log(`${cond ? "PASS" : "FAIL"}  [${scenario}] ${label}${detail ? "  — " + detail : ""}`);
}
function info(label: string, detail = "") {
  results.push({ scenario, status: "INFO", label, detail });
  console.log(`INFO  [${scenario}] ${label}${detail ? "  — " + detail : ""}`);
}
/** Equal as the webview sees it (after JSON, key order ignored). */
const same = (a: unknown, b: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(a ?? null)), JSON.parse(JSON.stringify(b ?? null)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const bin = resolveBinary("");
const port = 41000 + Math.floor(Math.random() * 9000);
const pw = "e2e-" + Math.random().toString(36).slice(2);
const spawnServer = (log: "w" | "a") =>
  cp.spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: repo,
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: pw },
    stdio: ["ignore", fs.openSync(path.join(out, "server.log"), log), fs.openSync(path.join(out, "server.log"), "a")],
  });
let proc = spawnServer("w");
/** Stop the server the way a window reload does, and start a new one on the same port. */
async function restartServer() {
  const old = proc;
  const exited = new Promise((r) => old.once("exit", r));
  old.kill("SIGTERM");
  await Promise.race([exited, sleep(10_000)]);
  proc = spawnServer("a");
  for (let i = 0; i < 150; i++) {
    try {
      await c.info();
      return;
    } catch {
      await sleep(200);
    }
  }
  throw new Error("server did not restart");
}
const c = new OpencodeClient(`http://127.0.0.1:${port}`, pw, repo);

// Count history fetches per session (to check that loads aren't duplicated).
const messageFetches = new Map<string, number>();
const origRequest = c.request.bind(c);
(c as any).request = (method: string, p: string, opts: any) => {
  const m = /^\/api\/session\/([^/]+)\/message$/.exec(p);
  if (m && method === "GET") messageFetches.set(m[1], (messageFetches.get(m[1]) ?? 0) + 1);
  return origRequest(method, p, opts);
};

const store = new SessionStore(() => c);
const events: OcEvent[] = [];
const ac = new AbortController();

function tree(root: string): AgentNode {
  return buildAgentTree(store, [], root);
}
function flat(n: AgentNode): AgentNode[] {
  return n.children.flatMap((k) => [k, ...flat(k)]);
}
function depth(n: AgentNode): number {
  return n.children.length ? 1 + Math.max(...n.children.map(depth)) : 0;
}
function items(id: string): Item[] {
  return store.view(id)?.items ?? [];
}
function snapshot(name: string, root: string) {
  const v = store.view(root);
  const ids = [root, ...descendantIDs(store, root)];
  fs.writeFileSync(
    path.join(out, `state-${name}.json`),
    JSON.stringify({ active: v, agentTree: tree(root), jobs: store.jobsFor(ids) }, null, 1),
  );
}
async function waitUntil(pred: () => unknown, ms: number, step = 250): Promise<boolean> {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (pred()) return true;
    await sleep(step);
  }
  return !!pred();
}
/** Send a prompt and wait for that run to end. Returns the outcome event type. */
async function run(sid: string, text: string, ms = 180_000, files?: any[]): Promise<string | undefined> {
  const from = events.length;
  await c.prompt(sid, { text, files, delivery: "steer" });
  let end: OcEvent | undefined;
  await waitUntil(() => {
    end = events
      .slice(from)
      .find((e) => e.data?.sessionID === sid && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type));
    return end;
  }, ms);
  await sleep(300);
  return end?.type.replace("session.execution.", "");
}
function lastText(id: string): string {
  const t = items(id).filter((i) => i.kind === "text");
  return (t[t.length - 1] as any)?.text ?? "";
}
async function newSession(model: string, variant?: string) {
  const [providerID, id] = [model.slice(0, model.indexOf("/")), model.slice(model.indexOf("/") + 1)];
  const s = await c.createSession({ model: { providerID, id, ...(variant ? { variant } : {}) } as any, directory: repo });
  store.upsertInfo(s);
  await store.ensureLoaded(s.id);
  return s.id;
}

async function main() {
  const t0start = Date.now();
  for (let i = 0; ; i++) {
    try {
      await c.info();
      break;
    } catch {
      if (i > 150) throw new Error("server did not start");
      await sleep(200);
    }
  }
  void c.subscribe(
    (e) => {
      events.push(e);
      store.handle(e);
      // Answer like a user would: allow tool permissions once, dismiss questions.
      if (e.type === "permission.asked") void c.replyPermission(e.data.sessionID, e.data.id, "once").catch(() => undefined);
      if (e.type === "form.created") void c.cancelForm(e.data.form.sessionID, e.data.form.id).catch(() => undefined);
    },
    ac.signal,
  );
  await sleep(1500);
  // Right after start the catalog can still be empty; give it time (also for the Claude Agent provider).
  let models: any[] = [];
  for (let i = 0; i < 60; i++) {
    models = await c.models();
    if (models.some((m) => m.providerID === "litellm") && models.some((m) => m.providerID === "claude-agent")) break;
    await sleep(500);
  }
  info("catalog", `${models.length} models after ${(Date.now() - t0start) / 1000}s`);
  const has = (m: string) => models.some((x) => `${x.providerID}/${x.id}` === m);

  scenario = "startup";
  // ---------------------------------------------------------------- connectivity
  if (want("connect")) {
    scenario = "connect";
    for (const m of ["litellm/small-model", "litellm/gpt-6.2-sol", "claude-agent/haiku", "claude-agent/sonnet"]) {
      if (!has(m)) {
        check(`${m} listed`, false);
        continue;
      }
      const t = Date.now();
      const sid = await newSession(m);
      const outcome = await run(sid, "Reply with exactly the word PONG and nothing else.", 120_000);
      const txt = lastText(sid);
      const errs = items(sid).filter((i) => i.kind === "notice" && (i as any).level === "error");
      check(`${m} replies`, outcome === "succeeded" && /PONG/i.test(txt), `${outcome} in ${((Date.now() - t) / 1000).toFixed(1)}s: ${JSON.stringify(txt.slice(0, 60))}${errs.length ? " errors: " + errs.map((e: any) => e.text).join(" | ") : ""}`);
      check(`${m} context reported`, (store.view(sid)?.context ?? 0) > 0, `context=${store.view(sid)?.context}`);
      check(`${m} not busy after reply`, !store.view(sid)?.busy);
    }
    // Effort: a variant on an OpenAI-compatible model and on Claude Agent.
    for (const [m, v] of [["litellm/gpt-6.2-sol", "low"], ["claude-agent/haiku", "high"]] as const) {
      if (!has(m)) continue;
      const sid = await newSession(m, v);
      const outcome = await run(sid, "Reply with exactly OK.", 120_000);
      const info2 = await c.getSession(sid);
      check(`${m} with effort ${v}`, outcome === "succeeded" && (info2 as any).model?.variant === v, `${outcome}, variant=${(info2 as any).model?.variant}, reply=${JSON.stringify(lastText(sid).slice(0, 30))}`);
    }
  }

  // ---------------------------------------------------------------- attachments
  if (want("attach")) {
    scenario = "attach";
    const sid = await newSession("litellm/small-model");
    const r = await resolveUris([vscode.Uri.file(path.join(repo, "notes.txt")) as any]);
    check("resolveUris accepts a workspace file", r.files.length === 1 && !r.errors.length, JSON.stringify(r.errors));
    const outcome = await run(sid, "What is the SECRET_MARKER value in the attached file? Reply with just the value.", 120_000, toWire(r.files));
    check("model reads the attached file", outcome === "succeeded" && /violet-42/.test(lastText(sid)), JSON.stringify(lastText(sid).slice(0, 80)));
    const u = items(sid).find((i) => i.kind === "user") as any;
    check("sent prompt shows the attachment", u?.files?.length === 1 && u.files[0].name === "notes.txt", JSON.stringify(u?.files));
  }

  // ---------------------------------------------------------------- nested subagents
  let nestRoot: string | undefined;
  if (want("subagents")) {
    scenario = "subagents";
    const sid = (nestRoot = await newSession("litellm/small-model"));
    const outcome = await run(
      sid,
      "Use the task tool to delegate to the `general` subagent with exactly this instruction: " +
        "\"Use the task tool to delegate to the `explore` subagent with the instruction 'List the files in the repository root and report their names.' " +
        "Then report the file names it found.\" " +
        "When the general subagent returns, tell me the file names. Do not list the files yourself.",
      300_000,
    );
    check("parent run finishes", outcome === "succeeded", String(outcome));
    await sleep(1500);
    // opencode starts subagents in the background: the parent's first run ends while they work.
    const early = tree(sid);
    if (flat(early).some((n) => n.busy)) {
      // Green either way: waiting on its subagent, or already woken by the subagent's first report.
      check("parent stays live (waiting or working) while its subagent works", early.waiting === true || early.busy, `busy=${early.busy} waiting=${early.waiting}`);
      snapshot("subagents-running", sid);
    } else info("subagent already finished when the parent's first run ended");
    // The subagent's result wakes the parent, which then answers. Wait for everything to settle.
    const settled = await waitUntil(() => {
      const t = tree(sid);
      return !t.busy && !t.waiting && flat(t).every((n) => !n.busy && !n.waiting) && items(sid).some((i) => i.kind === "subagentResult") && /calc\.py|notes\.txt/.test(lastText(sid));
    }, 420_000, 1000);
    check("everything settles: subagents done, result delivered, parent answered", settled);
    const t = tree(sid);
    const all = flat(t);
    info("tree", JSON.stringify(all.map((n) => ({ title: n.title, agent: n.agent, depth: undefined, busy: n.busy, failed: n.failed, ctx: n.context }))));
    check("a subagent appears under the parent", t.children.length >= 1, `${t.children.length} children`);
    if (depth(t) >= 2) check("nested subagent (subagent of a subagent) appears at depth 2", true);
    else info("no nested subagent was spawned", "the model or the subagent's tools didn't nest; tree depth " + depth(t));
    check("all subagents finished (none left busy)", all.every((n) => !n.busy), all.filter((n) => n.busy).map((n) => n.title).join(", "));
    check("no subagent is waiting after everything finished", all.every((n) => !n.waiting) && !t.waiting);
    const results2 = items(sid).filter((i) => i.kind === "subagentResult" || (i.kind === "tool" && ["task", "subagent", "agent"].includes((i as any).name)));
    check("parent transcript has the subagent card/result", results2.length > 0, results2.map((i) => i.kind + ":" + ((i as any).name ?? "")).join(", "));
    check("parent answer mentions the repo files", /calc\.py|notes\.txt/.test(lastText(sid)), JSON.stringify(lastText(sid).slice(0, 120)));
    // Context of subagents: from live step events, and from the cheap newest-messages lookup.
    const fresh = new SessionStore(() => c);
    for (const s of await c.listSessions({ limit: 100 })) fresh.upsertInfo(s);
    await fresh.loadDescendants(sid);
    const ids = descendantIDs(fresh, sid);
    check("a fresh window finds all descendants", ids.length === all.length, `${ids.length} vs ${all.length}`);
    for (const id of ids) await fresh.loadContext(id);
    const mism = ids.filter((id) => fresh.get(id)?.context !== store.get(id)?.context && store.get(id)?.context !== undefined);
    check("cheap context lookup matches live context", mism.length === 0, mism.map((id) => `${fresh.get(id)?.context} vs ${store.get(id)?.context}`).join("; "));
    check("context lookup didn't load full histories", ids.every((id) => !fresh.get(id)?.loaded));
    // Opening a subagent page twice at once fetches its history once.
    if (ids[0]) {
      const before = messageFetches.get(ids[0]) ?? 0;
      await Promise.all([fresh.ensureLoaded(ids[0]), fresh.ensureLoaded(ids[0])]);
      check("concurrent opens fetch the history once", (messageFetches.get(ids[0]) ?? 0) - before === 1, `${(messageFetches.get(ids[0]) ?? 0) - before} fetches`);
      check("subagent transcript has content", (fresh.view(ids[0])?.items.length ?? 0) > 0);
    }
    snapshot("subagents", sid);
  }

  // ---------------------------------------------------------------- markdown agent (symlinked dir)
  if (want("config")) {
    scenario = "config";
    const t0 = Date.now();
    const cfg = await loadAgentConfig(c);
    check("agent config loads quickly", Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
    const ids = cfg.agents.map((a) => `${a.id}(${a.source})`);
    info("agents", ids.join(", "));
    const checker = cfg.agents.find((a) => a.id === "checker");
    check("markdown agent from symlinked folder is listed", checker?.source === "markdown" && !checker.readOnly, JSON.stringify(checker && { file: checker.file, ro: checker.readOnly }));
    check("json subagents listed", ["general", "explore"].every((id) => cfg.agents.some((a) => a.id === id)));
    const sid = await newSession("litellm/small-model");
    const outcome = await run(sid, "Use the task tool with the `checker` subagent to verify this claim: 'calc.py defines a function named add'. Then tell me its verdict.", 240_000);
    const kid = store.children(sid)[0];
    check("markdown subagent runs", outcome === "succeeded" && kid?.agent === "checker", `${outcome}, child agent=${kid?.agent}`);
    // Edit both kinds and save.
    const edit = (a: any) => {
      const { name, builtIn, inConfig, effectiveDescription, permissionRules, source, file, readOnly, ...e } = a;
      return e;
    };
    const ck = edit(checker);
    ck.description = "Checks a claim (edited by e2e).";
    const ex = edit(cfg.agents.find((a) => a.id === "explore"));
    ex.description = "Explores the repo (edited by e2e).";
    const mdPath = fs.realpathSync(checker!.file!);
    const before = fs.readFileSync(mdPath, "utf8");
    await saveAgentConfig(c, [ck, ex], []);
    const after = fs.readFileSync(mdPath, "utf8");
    check("md edit written through the symlink", after.includes("edited by e2e") && fs.lstatSync(path.join(path.dirname(cfg.path), "agents")).isSymbolicLink());
    check("md permissions kept", /permission:\n\s+edit: deny/.test(after), after.split("\n").slice(0, 8).join(" / "));
    check("md unchanged lines kept exactly", ["mode: subagent", "model: litellm/small-model", "steps: 6"].every((l) => after.split("\n").includes(l)) && after.split("\n---\n")[1] === before.split("\n---\n")[1],
      after.split("\n").slice(0, 8).join(" / "));
    check("md backup kept", fs.existsSync(mdPath + ".bak") && fs.readFileSync(mdPath + ".bak", "utf8") === before);
    check("json edit written", fs.readFileSync(cfg.path, "utf8").includes("Explores the repo (edited by e2e)."));
    let live: any[] = [];
    await sleep(1500);
    live = await c.agents();
    check("server sees the edits after reload", live.find((a) => a.id === "checker")?.description?.includes("edited by e2e") && live.find((a) => a.id === "explore")?.description?.includes("edited by e2e"),
      JSON.stringify(live.filter((a) => ["checker", "explore"].includes(a.id)).map((a) => a.description)));
  }

  // ---------------------------------------------------------------- background shell + waiting state
  if (want("background")) {
    scenario = "background";
    const sid = await newSession("litellm/small-model");
    const from = events.length;
    await c.prompt(sid, { text: "Use the bash tool to run exactly this command: sleep 25 && echo BGDONE . Then reply with the command's output.", delivery: "steer" });
    const running = await waitUntil(() => items(sid).some((i) => i.kind === "tool" && (i as any).status === "running"), 120_000);
    check("shell tool starts", running, items(sid).filter((i) => i.kind === "tool").map((i: any) => `${i.name}:${i.status}`).join(", "));
    await c.request("POST", `/api/session/${sid}/background`);
    const fg = await waitUntil(() => events.slice(from).some((e) => e.data?.sessionID === sid && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type)), 120_000);
    check("agent continues after moving to background", fg);
    await sleep(800);
    const job = store.jobsFor([sid]).find((j) => j.status === "running");
    check("background job listed as running", !!job, JSON.stringify(store.jobsFor([sid]).map((j) => [j.kind, j.status, j.title])));
    const t = tree(sid);
    check("session shows waiting while its job runs", !store.view(sid)?.busy && t.waiting === true, `busy=${store.view(sid)?.busy} waiting=${t.waiting}`);
    snapshot("background-waiting", sid);
    const done = await waitUntil(() => items(sid).some((i) => i.kind === "jobResult"), 90_000);
    check("job result card arrives", done);
    await waitUntil(() => !store.view(sid)?.busy && /BGDONE/.test(lastText(sid)), 120_000);
    check("agent reports the background output", /BGDONE/.test(lastText(sid)), JSON.stringify(lastText(sid).slice(0, 80)));
    check("waiting clears when the job ends", tree(sid).waiting === false);
    snapshot("background-done", sid);
  }

  // ---------------------------------------------------------------- interrupt
  if (want("interrupt")) {
    scenario = "interrupt";
    const sid = await newSession("litellm/small-model");
    const from = events.length;
    await c.prompt(sid, { text: "Write a 700-word essay about rivers.", delivery: "steer" });
    await waitUntil(() => events.slice(from).some((e) => e.data?.sessionID === sid && e.type === "session.text.delta"), 60_000);
    await sleep(800);
    await c.interrupt(sid);
    const ended = await waitUntil(() => events.slice(from).some((e) => e.data?.sessionID === sid && /^session\.execution\.(interrupted|succeeded|failed)$/.test(e.type)), 30_000);
    check("interrupt ends the run", ended && !store.view(sid)?.busy);
    check("no text item left streaming", items(sid).every((i) => !(i as any).streaming));
  }

  // ---------------------------------------------------------------- compaction
  if (want("compact")) {
    scenario = "compact";
    const sid = await newSession("litellm/small-model");
    await run(sid, "Remember the codeword: heron. Reply OK.");
    await run(sid, "Now reply with the word READY.");
    const from = events.length;
    await c.compact(sid);
    const started = await waitUntil(() => store.view(sid)?.compacting, 20_000, 50);
    check("compacting flag set while it runs", started);
    const ended = await waitUntil(() => events.slice(from).some((e) => e.data?.sessionID === sid && /^session\.compaction\.(ended|failed)$/.test(e.type)), 180_000);
    await sleep(500);
    const card = items(sid).find((i) => i.kind === "compaction") as any;
    check("compaction finishes", ended && card?.status === "done", card ? `${card.status} ${card.error ?? ""}` : "no card");
    check("summary text on the card", (card?.text?.length ?? 0) > 20);
    check("compacting flag cleared", !store.view(sid)?.compacting);
    const outcome = await run(sid, "What was the codeword? Reply with just the word.");
    check("conversation continues after compaction", outcome === "succeeded" && /heron/i.test(lastText(sid)), JSON.stringify(lastText(sid).slice(0, 40)));
    const fresh = new SessionStore(() => c);
    fresh.upsertInfo(await c.getSession(sid));
    await fresh.ensureLoaded(sid);
    const hcard = fresh.view(sid)!.items.find((i) => i.kind === "compaction") as any;
    check("compaction card restored from history", hcard?.status === "done" && hcard.text.length > 20);
    snapshot("compact", sid);
  }

  // ---------------------------------------------------------------- many subagents: opening one stays fast
  if (want("many")) {
    scenario = "many";
    const N = Number(process.env.E2E_MANY ?? 60);
    const root = await newSession("litellm/small-model");
    const kids: string[] = [];
    for (let i = 0; i < N; i++) kids.push((await c.createSession({ parentID: root, title: `sub ${i}`, model: { providerID: "litellm", id: "small-model" } } as any)).id);
    // Give some of them real history (several runs each), in parallel.
    const big = process.env.E2E_BIG === "1";
    if (big) fs.writeFileSync(path.join(repo, "big.txt"), Array.from({ length: 6000 }, (_, i) => `line ${i}: ` + "lorem ipsum dolor sit amet ".repeat(2)).join("\n"));
    await Promise.all(kids.slice(0, 12).map(async (k, i) => {
      if (big) await run(k, "Use the shell tool to run: cat big.txt . Then reply with only the last line number you saw.", 180_000);
      for (let j = 0; j < (big ? 1 : 3); j++) await run(k, `Write three sentences about the number ${i * 10 + j}.`, 120_000);
    }));
    const target = kids[5];
    // In-flight request counter.
    let inflight = 0, peak = 0;
    const wrap = (cl: OpencodeClient) => {
      const r = cl.request.bind(cl);
      (cl as any).request = async (...a: any[]) => {
        inflight++;
        peak = Math.max(peak, inflight);
        try {
          return await (r as any)(...a);
        } finally {
          inflight--;
        }
      };
    };
    const measure = async (label: string, mode: "old" | "new") => {
      const fresh = new SessionStore(() => c2);
      const c2 = new OpencodeClient(`http://127.0.0.1:${port}`, pw, repo);
      wrap(c2);
      fresh.upsertInfo(await c2.getSession(root));
      peak = 0;
      const t0 = Date.now();
      if (mode === "old") {
        // 0.10.0: every child listed in parallel, contexts four at a time, transcript opened alongside.
        const lists = await Promise.all([root].map((id) => c2.listSessions({ parentID: id, limit: 200 }, null)));
        for (const i of lists.flat()) fresh.upsertInfo(i);
        const ids = descendantIDs(fresh, root);
        const ctx = (async () => {
          for (let i = 0; i < ids.length; i += 4) await Promise.all(ids.slice(i, i + 4).map((id) => fresh.loadContext(id).catch(() => undefined)));
        })();
        await sleep(30);
        const o = Date.now();
        await fresh.ensureLoaded(target);
        const openMs = Date.now() - o;
        await ctx;
        return { openMs, allMs: Date.now() - t0, peak, n: ids.length };
      }
      await fresh.loadDescendants(root);
      const ids = descendantIDs(fresh, root);
      const ctx = Promise.all(ids.map((id) => fresh.background(() => fresh.loadContext(id))));
      await sleep(30);
      const o = Date.now();
      await fresh.open(target);
      const openMs = Date.now() - o;
      await ctx;
      return { openMs, allMs: Date.now() - t0, peak, n: ids.length, ctxKnown: ids.filter((id) => fresh.get(id)?.context !== undefined).length };
    };
    const old = await measure("old", "old");
    const neu = await measure("new", "new");
    const probe = new SessionStore(() => c);
    probe.upsertInfo(await c.getSession(target));
    await probe.ensureLoaded(target);
    info("opened transcript: state size sent to the panel", `${(JSON.stringify(probe.view(target)).length / 1024).toFixed(0)} KB`);
    info("old way", JSON.stringify(old));
    info("new way", JSON.stringify(neu));
    check("new: all subagents found", neu.n === N, `${neu.n}/${N}`);
    check("new: at most 2 background requests at once (+1 for the opened transcript)", neu.peak <= 3, `peak ${neu.peak} (old: ${old.peak})`);
    check("new: contexts found for the subagents with history", (neu.ctxKnown ?? 0) >= 12, `${neu.ctxKnown}`);
    check("new: opening a subagent isn't slower than before", neu.openMs <= Math.max(old.openMs * 1.5, old.openMs + 150), `${neu.openMs} ms vs ${old.openMs} ms`);
  }

  // ---------------------------------------------------------------- many subagents streaming: how often the main tab re-sends
  if (want("stream")) {
    scenario = "stream";
    const N = Number(process.env.E2E_STREAM ?? 20);
    const root = await newSession("litellm/small-model");
    await run(root, "Write a 300-word note about rivers.");
    const kids: string[] = [];
    for (let i = 0; i < N; i++) {
      const k = (await c.createSession({ parentID: root, title: `writer ${i}`, model: { providerID: "litellm", id: "small-model" } } as any)).id;
      store.upsertInfo(await c.getSession(k));
      kids.push(k);
    }
    // Simulate one tab showing `root`: old = any change re-sends within 40 ms; new = per ChatPanel.sessionChanged.
    const below = (id: string) => {
      let cur = store.get(id)?.info.parentID;
      for (let i = 0; cur && i < 16; i++) {
        if (cur === root) return true;
        cur = store.get(cur)?.info.parentID;
      }
      return false;
    };
    const sim = (mode: "old" | "new") => {
      let due = 0, timer: NodeJS.Timeout | undefined, posts = 0, cost = 0;
      const post = () => {
        timer = undefined;
        const t = performance.now();
        JSON.stringify({ active: store.view(root), agentTree: tree(root), jobs: store.jobsFor([root, ...descendantIDs(store, root)]), sessions: store.summaries() });
        cost += performance.now() - t;
        posts++;
      };
      const schedule = (delay: number) => {
        const d = Date.now() + delay;
        if (timer && due <= d) return;
        if (timer) clearTimeout(timer);
        due = d;
        timer = setTimeout(post, delay);
      };
      const sub = store.onDidChange((id) => {
        if (mode === "old") return schedule(40);
        if (!id || id === root) return schedule(40);
        if (below(id)) return schedule(250);
        schedule(1000);
      });
      return { stop: () => (sub.dispose(), timer && clearTimeout(timer)), stats: () => ({ posts, ms: Math.round(cost) }) };
    };
    const oldSim = sim("old"), newSim = sim("new");
    const t0 = Date.now();
    await Promise.all(kids.map((k, i) => run(k, `Without using any tools, reply in chat with a 250-word story about a lighthouse keeper named Keeper${i}.`, 240_000)));
    const secs = (Date.now() - t0) / 1000;
    oldSim.stop();
    newSim.stop();
    const o = oldSim.stats(), n = newSim.stats();
    info("streaming", `${N} subagents for ${secs.toFixed(1)}s; main tab state ${(JSON.stringify(store.view(root)).length / 1024).toFixed(0)} KB`);
    info("old: re-sends of the main tab", `${o.posts} (${(o.posts / secs).toFixed(1)}/s), ${o.ms} ms building state`);
    info("new: re-sends of the main tab", `${n.posts} (${(n.posts / secs).toFixed(1)}/s), ${n.ms} ms building state`);
    check("new re-sends the main tab far less while subagents stream", n.posts * 3 <= o.posts, `${n.posts} vs ${o.posts}`);
    check("new still updates while subagents stream (diagram/status)", n.posts >= Math.floor(secs * 2), `${n.posts} in ${secs.toFixed(1)}s`);
  }

  // ---------------------------------------------------------------- configure box: idle vs many subagents streaming
  if (want("cfgload")) {
    scenario = "cfgload";
    const timed = async () => {
      const reqs: string[] = [];
      const r = c.request.bind(c);
      (c as any).request = async (m: string, p: string, o: any) => {
        const t = performance.now();
        try {
          return await (r as any)(m, p, o);
        } finally {
          reqs.push(`${m} ${p} ${Math.round(performance.now() - t)}ms`);
        }
      };
      const t = performance.now();
      const cfg = await loadAgentConfig(c);
      (c as any).request = r;
      return { ms: Math.round(performance.now() - t), agents: cfg.agents.length, reqs };
    };
    info("idle", JSON.stringify(await timed()));
    const N = Number(process.env.E2E_STREAM ?? 20);
    const root = await newSession("litellm/small-model");
    const kids: string[] = [];
    for (let i = 0; i < N; i++) kids.push((await c.createSession({ parentID: root, title: `w${i}`, model: { providerID: "litellm", id: "small-model" } } as any)).id);
    const streaming = Promise.all(kids.map((k, i) => run(k, `Write a 400-word story about a lighthouse keeper named Keeper${i}.`, 240_000)));
    await sleep(2500);
    const busy: any[] = [];
    for (let i = 0; i < 4; i++) {
      busy.push(await timed());
      await sleep(700);
    }
    await streaming;
    for (const b of busy) info("while streaming", JSON.stringify(b));
    check("configure loads in under 2 s while subagents stream", busy.every((b) => b.ms < 2000), busy.map((b) => b.ms + "ms").join(", "));
  }

  // ---------------------------------------------------------------- stopping a working subagent
  if (want("stopsub")) {
    scenario = "stopsub";
    const root = await newSession("litellm/small-model");
    const from = events.length;
    await c.prompt(root, {
      text: "Use the subagent tool to start the `general` subagent with this instruction: 'Use the shell tool to run: sleep 40 && echo SLEPT . Then write a 300-word summary of what you did.' Then wait for it.",
      delivery: "steer",
    });
    const started = await waitUntil(() => store.children(root).some((k) => store.view(k.id)?.busy), 120_000, 200);
    check("subagent starts working", started);
    const kid = store.children(root)[0]?.id;
    if (kid) {
      await waitUntil(() => items(kid).some((i) => i.kind === "tool" && (i as any).status === "running"), 60_000, 200);
      await sleep(1500);
      const before = events.length;
      await c.interrupt(kid); // what the subagent page's Stop button sends
      await waitUntil(() => !store.view(kid)?.busy, 20_000, 200);
      await sleep(3000);
      const kidEvents = events.slice(before).filter((e) => e.data?.sessionID === kid).map((e) => e.type);
      info("subagent events after Stop", kidEvents.join(", "));
      const info2 = await c.getSession(kid);
      info("server view of the subagent", JSON.stringify({ time: (info2 as any).time, outcome: (info2 as any).outcome }));
      check("subagent no longer shows working after Stop", !store.view(kid)?.busy, `busy=${store.view(kid)?.busy}`);
      check("no item left streaming", items(kid).every((i) => !(i as any).streaming));
      info("subagent transcript tail", items(kid).slice(-4).map((i: any) => `${i.kind}${i.status ? ":" + i.status : ""}${i.text ? ":" + i.text.slice(0, 40) : ""}`).join(" | "));
      const rootEvents = events.slice(before).filter((e) => e.data?.sessionID === root).map((e) => e.type);
      info("parent events after Stop", rootEvents.slice(0, 12).join(", "));
      await waitUntil(() => !store.view(root)?.busy, 120_000, 500);
      info("parent final", `busy=${store.view(root)?.busy} last=${JSON.stringify(lastText(root).slice(0, 100))}`);
    }
  }

  // ---------------------------------------------------------------- Stop a subagent that has background work
  if (want("stopwake")) {
    scenario = "stopwake";
    const root = await newSession("litellm/small-model");
    await c.prompt(root, {
      text: "Use the subagent tool to start the `general` subagent with this instruction: 'First use the shell tool to run: sleep 20 && echo BGDONE . After that finishes, use the shell tool to run: sleep 60 && echo SLEPT . Then report both outputs.' Then wait for it.",
      delivery: "steer",
    });
    await waitUntil(() => store.children(root).some((k) => store.view(k.id)?.busy), 120_000, 200);
    const kid = store.children(root)[0]?.id;
    check("subagent starts", !!kid);
    if (kid) {
      await waitUntil(() => items(kid).some((i) => i.kind === "tool" && (i as any).status === "running"), 60_000, 200);
      await sleep(1000);
      await c.request("POST", `/api/session/${kid}/background`); // the first shell becomes a background job
      await waitUntil(() => items(kid).filter((i) => i.kind === "tool").length >= 2 && items(kid).some((i) => i.kind === "tool" && (i as any).status === "running"), 60_000, 200);
      await sleep(1500);
      const before = events.length;
      await c.interrupt(kid);
      const stopped = await waitUntil(() => !store.view(kid)?.busy, 20_000, 200);
      check("subagent stops", stopped);
      // Watch past the background job's end.
      const trace: string[] = [];
      const t = Date.now();
      while (Date.now() - t < 45_000) {
        trace.push(`${Math.round((Date.now() - t) / 1000)}s busy=${store.view(kid)?.busy}`);
        await sleep(3000);
      }
      const kidEvents = events.slice(before).filter((e) => e.data?.sessionID === kid).map((e) => e.type);
      info("subagent events after Stop", kidEvents.join(", "));
      info("busy over time", trace.join(" | "));
      info("jobs", JSON.stringify(store.jobsFor([kid]).map((j) => [j.kind, j.status, j.title])));
      info("subagent transcript tail", items(kid).slice(-5).map((i: any) => `${i.kind}${i.status ? ":" + i.status : ""}${i.text ? ":" + i.text.slice(0, 50) : ""}`).join(" | "));
      const active = await c.request<any>("GET", "/api/session/active");
      info("server active list", JSON.stringify(active));
    }
  }

  // ---------------------------------------------------------------- server stopped while a subagent works
  if (want("restart")) {
    scenario = "restart";
    const root = await newSession("litellm/small-model");
    await c.prompt(root, {
      text: "Use the subagent tool to start the `general` subagent with this instruction: 'Use the shell tool to run: sleep 60 && echo SLEPT . Then report the output.' Then wait for it.",
      delivery: "steer",
    });
    await waitUntil(() => store.children(root).some((k) => store.view(k.id)?.busy), 120_000, 200);
    const kid = store.children(root)[0]?.id;
    check("subagent starts", !!kid);
    if (kid) {
      await waitUntil(() => items(kid).some((i) => i.kind === "tool" && (i as any).status === "running"), 60_000, 200);
      await sleep(6000); // past the "recent event" grace period
      await store.reconcileBusy([root, kid]);
      check("live subagent still shown working after the check", !!store.view(kid)?.busy, `busy=${store.view(kid)?.busy}`);
      const before = events.length;
      await restartServer();
      await sleep(4000);
      for (const id of [root, kid]) {
        const s = (await c.getSession(id)) as any;
        info(`${id === kid ? "subagent" : "parent"} after restart`, JSON.stringify({ time: s.time, outcome: s.outcome }));
      }
      info("server active list", JSON.stringify(await c.request<any>("GET", "/api/session/active")));
      info("events after restart", events.slice(before).filter((e) => e.data?.sessionID === kid || e.data?.sessionID === root).map((e) => `${e.data.sessionID === kid ? "kid" : "root"}:${e.type}`).join(", "));
      info("live store (connected through the restart)", `kid busy=${store.view(kid)?.busy} root busy=${store.view(root)?.busy}`);
      // A window opened after the restart builds its state from the session list.
      const fresh = new SessionStore(() => c);
      fresh.upsertInfo(await c.getSession(root));
      await fresh.loadDescendants(root);
      await fresh.reconcileBusy([root, ...descendantIDs(fresh, root)]);
      check("new window: subagent not shown working after restart", !fresh.view(kid)?.busy, `busy=${fresh.view(kid)?.busy}`);
      check("new window: parent not shown working after restart", !fresh.view(root)?.busy, `busy=${fresh.view(root)?.busy}`);
      await store.reconcileBusy([root, kid]);
      check("connected window: subagent not shown working after restart", !store.view(kid)?.busy, `busy=${store.view(kid)?.busy}`);
      // Pressing Stop on the stale subagent.
      const b2 = events.length;
      const r = await c.interrupt(kid).then(() => "ok", (e) => String(e));
      await sleep(3000);
      info("Stop on the stale subagent", `${r}; events: ${events.slice(b2).filter((e) => e.data?.sessionID === kid).map((e) => e.type).join(", ")}; time after: ${JSON.stringify(((await c.getSession(kid)) as any).time)}`);
      check("stale subagent's tools are not left running", items(kid).every((i: any) => i.kind !== "tool" || (i.status !== "running" && i.status !== "pending")));
      info("stale subagent transcript tail", items(kid).slice(-4).map((i: any) => `${i.kind}${i.status ? ":" + i.status : ""}${i.text ? ":" + i.text.slice(0, 50) : ""}`).join(" | "));
    }
  }

  // ---------------------------------------------------------------- opening a transcript: idle vs many subagents streaming
  if (want("openload")) {
    scenario = "openload";
    const big = (process.env.E2E_OPEN_IDS ?? "").split(",").filter(Boolean);
    const measure = async (label: string) => {
      for (const id of big) {
        const reqs: string[] = [];
        const r = c.request.bind(c);
        (c as any).request = async (m: string, p: string, o: any) => {
          const t = performance.now();
          try {
            return await (r as any)(m, p, o);
          } finally {
            reqs.push(`${p.replace(/^\/api\/session\/[^/]+/, "")} ${Math.round(performance.now() - t)}ms`);
          }
        };
        const fresh = new SessionStore(() => c);
        const t = performance.now();
        fresh.upsertInfo(await c.getSession(id));
        await fresh.open(id);
        const ms = performance.now() - t;
        (c as any).request = r;
        const t2 = performance.now();
        const kb = JSON.stringify(fresh.view(id)).length / 1024;
        info(`${label}: open ${id.slice(-6)}`, `${Math.round(ms)}ms total, ${kb.toFixed(0)} KB view (${Math.round(performance.now() - t2)}ms to serialize), ${fresh.view(id)!.items.length} items; ${reqs.join(", ")}`);
      }
    };
    await measure("idle");
    const N = Number(process.env.E2E_STREAM ?? 16);
    const root = await newSession("litellm/small-model");
    const kids: string[] = [];
    for (let i = 0; i < N; i++) {
      const k = (await c.createSession({ parentID: root, title: `writer ${i}`, model: { providerID: "litellm", id: "small-model" } } as any)).id;
      store.upsertInfo(await c.getSession(k));
      kids.push(k);
    }
    const streaming = Promise.all(kids.map((k, i) => run(k, `Without using any tools, reply in chat with a 600-word story about a lighthouse keeper named Keeper${i}.`, 240_000)));
    await waitUntil(() => kids.filter((k) => items(k).some((i) => i.kind === "text")).length >= N / 2, 60_000, 200);
    // Ping latency while streaming.
    const pings: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      await c.info();
      pings.push(Math.round(performance.now() - t));
    }
    info("server ping while streaming", pings.join(", ") + " ms");
    await measure(`${N} streaming`);
    await streaming;
  }

  // ---------------------------------------------------------------- bytes sent to the webview while subagents stream
  if (want("wire")) {
    scenario = "wire";
    // The tab shows a long real conversation (E2E_WIRE_ROOT, from the copied DB) with N streaming subagents under it.
    const root = process.env.E2E_WIRE_ROOT ?? (await newSession("litellm/small-model"));
    store.upsertInfo(await c.getSession(root));
    await store.open(root);
    const N = Number(process.env.E2E_STREAM ?? 12);
    const kids: string[] = [];
    for (let i = 0; i < N; i++) {
      // In the throwaway repo, even when the root is a copied real session.
      const k = (await c.createSession({ parentID: root, title: `writer ${i}`, directory: repo, model: { providerID: "litellm", id: "small-model" } } as any)).id;
      store.upsertInfo(await c.getSession(k));
      await store.ensureLoaded(k);
      kids.push(k);
    }
    const models = await c.models();
    const agents = await c.agents();
    const below = (id: string) => {
      let cur = store.get(id)?.info.parentID;
      for (let i = 0; cur && i < 16; i++) {
        if (cur === root) return true;
        cur = store.get(cur)?.info.parentID;
      }
      return false;
    };
    // One simulated tab per page: the main conversation, and a streaming subagent's page.
    const tab = (viewID?: string) => {
      const enc = new StateEncoder(), dec = new StateDecoder();
      let due = 0, timer: NodeJS.Timeout | undefined;
      const st = { posts: 0, full: 0, wire: 0, mismatches: 0, encodeMs: 0 };
      const post = () => {
        timer = undefined;
        const msg: StateMessage = {
          type: "state", connected: true, sessions: store.summaries().filter((s) => !s.parentID), active: store.view(root), models, recentModels: [], agents, commands: [],
          ownership: { state: "owner" }, agentTree: tree(root), viewing: viewID ? store.view(viewID) : undefined, panelToken: "t", workspaceDirs: [repo], home: "/home/x",
          jobs: store.jobsFor([root, ...descendantIDs(store, root)]),
        };
        const full = JSON.stringify(msg);
        const t = performance.now();
        const wire = JSON.stringify(enc.encode(msg));
        st.encodeMs += performance.now() - t;
        const got = dec.decode(JSON.parse(wire)); // through JSON, as postMessage does
        if (!same(got, msg)) st.mismatches++;
        st.posts++;
        st.full += full.length;
        st.wire += wire.length;
      };
      const schedule = (delay: number) => {
        const d = Date.now() + delay;
        if (timer && due <= d) return;
        if (timer) clearTimeout(timer);
        due = d;
        timer = setTimeout(post, delay);
      };
      post();
      const sub = store.onDidChange((id) => {
        if (!id || id === root || id === viewID) return schedule(40);
        if (below(id)) return schedule(250);
        schedule(1000);
      });
      return { st, stop: () => (sub.dispose(), timer && clearTimeout(timer)) };
    };
    const main = tab(), page = tab(kids[0]);
    const t0 = Date.now();
    await Promise.all(kids.map((k, i) => run(k, `Without using any tools, reply in chat with a 500-word story about a lighthouse keeper named Keeper${i}.`, 240_000)));
    await sleep(1500);
    if (process.env.E2E_WIRE_DUMP) {
      const msg: StateMessage = {
        type: "state", connected: true, sessions: store.summaries().filter((s) => !s.parentID), active: store.view(root), models, recentModels: [], agents, commands: [],
        ownership: { state: "owner" }, agentTree: tree(root), panelToken: "t", workspaceDirs: [repo], home: "/home/x", jobs: [],
      };
      fs.writeFileSync(process.env.E2E_WIRE_DUMP, "window.DUMP=" + JSON.stringify(msg));
    }
    main.stop();
    page.stop();
    const secs = (Date.now() - t0) / 1000;
    for (const [name, { st }] of [["main conversation", main], ["subagent page", page]] as const) {
      info(`${name}: ${st.posts} messages in ${secs.toFixed(0)}s`, `before ${(st.full / 1048576).toFixed(1)} MB (${(st.full / 1024 / secs).toFixed(0)} KB/s), now ${(st.wire / 1048576).toFixed(2)} MB (${(st.wire / 1024 / secs).toFixed(0)} KB/s); encoding ${Math.round(st.encodeMs)} ms total`);
      check(`${name}: webview rebuilds exactly the full state every time`, st.mismatches === 0, `${st.mismatches} mismatches`);
      check(`${name}: at least 10x less data`, st.wire * 10 <= st.full, `${(st.full / st.wire).toFixed(0)}x`);
    }
    // A lost message is detected and recovered with a full one.
    const enc = new StateEncoder(), dec = new StateDecoder();
    const mk = (): StateMessage => ({ type: "state", connected: true, sessions: [], active: store.view(root), models, recentModels: [], agents, commands: [], ownership: { state: "owner" }, panelToken: "t", workspaceDirs: [], home: "", jobs: [] });
    dec.decode(JSON.parse(JSON.stringify(enc.encode(mk()))));
    enc.encode(mk()); // lost
    const gap = dec.decode(JSON.parse(JSON.stringify(enc.encode(mk()))));
    const after = dec.decode(JSON.parse(JSON.stringify(enc.encode(mk())))); // still ignored until a full message
    enc.reset(); // what "ready" does
    const back = dec.decode(JSON.parse(JSON.stringify(enc.encode(mk()))));
    check("a missed message is detected, and a full one recovers", gap === undefined && after === undefined && same(back, mk()));
  }

  // ---------------------------------------------------------------- compaction with each model
  if (want("compactmodels")) {
    scenario = "compactmodels";
    for (const m of (process.env.E2E_COMPACT_MODELS ?? "litellm/large-model,litellm/gpt-6.2-sol,claude-agent/sonnet,claude-agent/haiku").split(",")) {
      if (!has(m)) {
        info(`${m} not listed`);
        continue;
      }
      const sid = await newSession(m);
      await run(sid, "Remember the codeword: heron. Reply OK.");
      await run(sid, "Now reply with the word READY.");
      const from = events.length;
      const t = Date.now();
      await c.compact(sid);
      await waitUntil(() => events.slice(from).some((e) => e.data?.sessionID === sid && /^session\.compaction\.(ended|failed)$/.test(e.type)), 240_000);
      await sleep(500);
      const card = items(sid).find((i) => i.kind === "compaction") as any;
      check(`${m} compacts`, card?.status === "done", `${card?.status ?? "no card"} in ${((Date.now() - t) / 1000).toFixed(1)}s ${card?.error ?? ""}`);
      if (card?.status === "done") {
        const outcome = await run(sid, "What was the codeword? Reply with just the word.");
        check(`${m} continues after compaction`, outcome === "succeeded" && /heron/i.test(lastText(sid)), JSON.stringify(lastText(sid).slice(0, 40)));
      }
    }
  }

  // ---------------------------------------------------------------- history reload of the nested run
  if (nestRoot) {
    scenario = "reload";
    const fresh = new SessionStore(() => c);
    fresh.upsertInfo(await c.getSession(nestRoot));
    await fresh.ensureLoaded(nestRoot);
    const a = items(nestRoot).map((i) => i.kind).join(",");
    const b = fresh.view(nestRoot)!.items.map((i) => i.kind).join(",");
    check("reloaded transcript has the same item kinds as the live one", a.replace(/notice,?/g, "") === b.replace(/notice,?/g, ""), `live: ${a}\nreloaded: ${b}`);
  }
}

main()
  .catch((e) => {
    results.push({ scenario, status: "FAIL", label: "harness error", detail: String(e?.stack ?? e) });
    console.log("FAIL  harness error", e);
  })
  .finally(async () => {
    fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(results, null, 1));
    ac.abort();
    proc.kill("SIGTERM");
    await sleep(500);
    process.exit(results.some((r) => r.status === "FAIL") ? 1 : 0);
  });
