// End-to-end checks of the extension's host logic (client, store, agent tree, agent config, attachments)
// against a real opencode server and real models. Build with the vscode stub:
//   npx esbuild scripts/e2e.ts --bundle --platform=node --alias:vscode=./scripts/vscode-stub.ts --outfile=/tmp/ocv-e2e.js
// Run with an ISOLATED opencode (XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME, XDG_CACHE_HOME all pointing
// at a temp dir), so nothing is written to your real sessions or config:
//   node /tmp/ocv-e2e.js <git repo dir> <out dir> [scenario,...]
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import { OpencodeClient, type OcEvent } from "../src/client";
import { resolveBinary } from "../src/binary";
import { SessionStore } from "../src/store";
import { buildAgentTree, descendantIDs } from "../src/agentTree";
import { loadAgentConfig, saveAgentConfig } from "../src/agentConfig";
import { resolveUris, toWire } from "../src/attachments";
import * as vscode from "vscode";
import type { AgentNode, Item } from "../src/protocol";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const bin = resolveBinary("");
const port = 41000 + Math.floor(Math.random() * 9000);
const pw = "e2e-" + Math.random().toString(36).slice(2);
const proc = cp.spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: repo,
  env: { ...process.env, OPENCODE_SERVER_PASSWORD: pw },
  stdio: ["ignore", fs.openSync(path.join(out, "server.log"), "w"), fs.openSync(path.join(out, "server.log"), "a")],
});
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
      check("parent shows waiting while its subagent works", early.waiting === true && !early.busy, `busy=${early.busy} waiting=${early.waiting}`);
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
