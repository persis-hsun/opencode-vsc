// End-to-end checks of using opencode's shared background service (serverMode "service"):
// windows share one server, work survives a window closing, restarts/moves are followed,
// and each window only takes in its own sessions. Needs an ISOLATED opencode (all XDG_* under /tmp)
// whose service is configured on a port of its own (`opencode service set port <port>`), so the
// real service is never touched. Build like scripts/e2e.ts:
//   npx esbuild scripts/e2e-service.ts --bundle --platform=node --alias:vscode=./scripts/vscode-stub.ts --outfile=/tmp/ocv-e2e-service.js
//   node /tmp/ocv-e2e-service.js <git repo dir> <other dir>
import * as cp from "child_process";
import * as fs from "fs";
import { OpencodeClient, type OcEvent } from "../src/client";
import { resolveBinary } from "../src/binary";
import { ServerManager, serviceFile } from "../src/server";
import { SessionStore } from "../src/store";
import { configValues } from "./vscode-stub"; // the same module the build aliases `vscode` to
import pkg from "../package.json";

const [repo, other] = process.argv.slice(2);
if (!repo || !other) throw new Error("usage: e2e-service <git repo dir> <other dir>");
for (const v of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
  if (!process.env[v]?.startsWith("/tmp/")) throw new Error(`refusing to run without an isolated ${v} under /tmp`);

const bin = resolveBinary("");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
function check(label: string, ok: unknown, detail = "") {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
}
const info = (label: string, detail = "") => console.log(`INFO  ${label}${detail ? "  — " + detail : ""}`);
const svc = (...args: string[]) => cp.execFileSync(bin, ["service", ...args], { encoding: "utf8", timeout: 60000 }).trim();
const record = () => JSON.parse(fs.readFileSync(serviceFile(), "utf8"));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitUntil(pred: () => unknown, ms: number, step = 250) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await pred()) return true;
    await sleep(step);
  }
  return !!(await pred());
}

/** One simulated VS Code window: a ServerManager, a store scoped to `folder`, and the event stream. */
async function openWindow(name: string, folder: string) {
  const log = { appendLine: (s: string) => logs.push(`[${name}] ${s}`), append: (s: string) => logs.push(`[${name}] ${s}`) } as any;
  const server = new ServerManager(log, pkg.opencode);
  const client = await server.start(folder);
  const store = new SessionStore(() => server.client);
  store.scope = ({ directory }) => !!directory && (directory === folder || directory.startsWith(folder + "/"));
  const events: OcEvent[] = [];
  let connected = false;
  let drops = 0;
  const ac = new AbortController();
  void client.subscribe((e) => (events.push(e), store.handle(e)), ac.signal, (ok) => {
    if (!ok && connected) drops++;
    connected = ok;
  });
  await waitUntil(() => connected, 10000, 100);
  return {
    server, client, store, events,
    get connected() { return connected; },
    /** Times the event stream went down (a reconnect check must see one, not the old connection). */
    get drops() { return drops; },
    close() { ac.abort(); server.stop(); },
  };
}
const logs: string[] = [];

async function main() {
  // ---- attaching
  try { svc("start"); } catch {}
  const rec0 = record();
  const A = await openWindow("A", repo);
  check("attaches to the running service instead of starting a server", A.server.mode === "service" && A.client.baseUrl === rec0.url, `${A.server.mode} ${A.client.baseUrl}`);
  check("no extra server process", record().pid === rec0.pid);
  const B = await openWindow("B", repo);
  check("a second window shares the same service", B.client.baseUrl === A.client.baseUrl);

  // ---- work survives the window that started it
  const s = await A.client.createSession({ model: { providerID: "litellm", id: "small-model" } as any, directory: repo });
  A.store.upsertInfo(s);
  await A.client.prompt(s.id, {
    text: "Use the subagent tool to start the `general` subagent with this instruction: 'Use the shell tool to run: sleep 20 && echo SURVIVED . Then report the output.' Then wait for it and tell me what it reported.",
    delivery: "steer",
  });
  const kidStarted = await waitUntil(() => A.store.children(s.id).some((k) => A.store.view(k.id)?.busy), 120000, 200);
  check("subagent starts", kidStarted);
  const kid = A.store.children(s.id)[0]?.id;
  check("window B sees the new session and its subagent live (same service)", !!B.store.get(s.id) && !!kid && !!B.store.get(kid));
  await sleep(2000);
  A.close(); // the window that started the run closes
  info("window A closed while the subagent works");
  check("service still running after the window closed", alive(record().pid));
  const done = await waitUntil(
    () => B.events.some((e) => e.type === "session.execution.succeeded" && e.data?.sessionID === s.id && B.events.some((k) => k.type === "session.execution.succeeded" && k.data?.sessionID === kid)) && !B.store.get(s.id)?.busy,
    240000,
    500,
  );
  await B.store.ensureLoaded(s.id);
  const last = [...(B.store.view(s.id)?.items ?? [])].reverse().find((i) => i.kind === "text") as any;
  check("the subagent and parent finished after the window closed", done && /SURVIVED/.test(last?.text ?? ""), JSON.stringify((last?.text ?? "").slice(0, 80)));

  // ---- scoping
  const elsewhere = await B.client.createSession({ directory: other } as any);
  await sleep(1500);
  check("a session created in another folder (e.g. by the TUI) isn't taken in", !B.store.get(elsewhere.id));
  check("this folder's sessions and their subagents are", !!B.store.get(s.id) && !!B.store.get(kid!));
  const permissionForOther = B.events.some((e) => e.type === "session.created" && e.data?.sessionID === elsewhere.id);
  info("the other folder's session.created event did arrive (and was filtered)", String(permissionForOther));

  // ---- the service restarts (e.g. `opencode service restart` after an upgrade)
  const pid0 = record().pid;
  const drops0 = B.drops;
  svc("restart"); // blocks the event loop: the window only notices the old process is gone afterwards
  check("service restarted (new process)", record().pid !== pid0);
  const reconnected = await waitUntil(() => B.drops > drops0 && B.connected, 30000, 200);
  check("window reconnects after a service restart", reconnected);
  const pong = await B.client.createSession({ model: { providerID: "litellm", id: "small-model" } as any, directory: repo });
  B.store.upsertInfo(pong);
  const from = B.events.length;
  await B.client.prompt(pong.id, { text: "Reply with exactly PONG.", delivery: "steer" });
  check("live updates flow again after the restart", await waitUntil(() => B.events.slice(from).some((e) => e.type === "session.execution.succeeded" && e.data?.sessionID === pong.id), 120000));

  // ---- the service moves (port changed)
  const url0 = record().url;
  const port0 = Number(new URL(url0).port);
  svc("set", "port", String(port0 + 1));
  svc("restart");
  info("service moved", `${url0} -> ${record().url}`);
  const followed = await waitUntil(async () => {
    try {
      await B.client.info();
      return B.client.baseUrl === record().url && B.connected;
    } catch {
      return false;
    }
  }, 30000, 500);
  check("window follows the service to its new port", followed, B.client.baseUrl);
  svc("set", "port", String(port0));
  svc("restart");
  await waitUntil(() => B.connected && B.client.baseUrl === record().url, 30000, 500);

  // ---- the service is stopped while a window is open
  svc("stop");
  check("service stopped", !fs.existsSync(serviceFile()) || svc("status") === "stopped");
  const back = await waitUntil(() => fs.existsSync(serviceFile()) && B.connected, 60000, 500);
  check("an open window starts the service again and reconnects", back, svc("status"));
  check("requests work again", await B.client.info().then(() => true, () => false));
  B.close();

  // ---- private server per window still works
  configValues["opencodeVsc.serverMode"] = "window";
  const C = await openWindow("C", repo);
  const cUrl = C.client.baseUrl;
  check("serverMode window starts a private server", C.server.mode === "window" && cUrl !== record().url, cUrl);
  C.close();
  await sleep(1500);
  check("and stops it when the window closes", !(await new OpencodeClient(cUrl, "x", repo).info().then(() => true, (e) => e?.status === 401)));
  delete configValues["opencodeVsc.serverMode"];

  // ---- a window closing never stops the shared service
  check("shared service still running at the end", alive(record().pid));
}

main()
  .catch((e) => {
    fails++;
    console.log("FAIL  harness error", e?.stack ?? e);
  })
  .finally(() => {
    fs.writeFileSync("/tmp/ocv-e2e-service.log", logs.join("\n"));
    console.log(fails ? `${fails} FAILED` : "ALL PASSED");
    process.exit(fails ? 1 : 0);
  });
