// Headless smoke test for the opencode integration (no VS Code needed).
// Usage: npx esbuild scripts/smoke.ts --bundle --platform=node --outfile=/tmp/ocv-smoke.js && node /tmp/ocv-smoke.js <git-repo-dir>
// Spawns its own `opencode serve`, then checks: events, prompt+tools, client-MCP tool calls,
// and a worktree child session that reports back to its parent.
import * as cp from "child_process";
import WebSocket from "ws";
import { OpencodeClient, type OcEvent } from "../src/client";
import { binaryVersion, resolveBinary } from "../src/binary";

const repo = process.argv[2];
if (!repo) throw new Error("usage: smoke <git repo dir>");
const bin = resolveBinary("");
const port = 40000 + Math.floor(Math.random() * 20000);
const pw = "smoke-" + Math.random().toString(36).slice(2);

function ok(label: string, cond: unknown, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`);
  if (!cond) process.exitCode = 1;
}

async function main() {
  console.log(`opencode ${binaryVersion(bin)} @ ${bin}`);
  const proc = cp.spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: repo,
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: pw },
    stdio: "ignore",
  });
  const c = new OpencodeClient(`http://127.0.0.1:${port}`, pw, repo);
  for (let i = 0; ; i++) {
    try {
      await c.info();
      break;
    } catch {
      if (i > 100) throw new Error("server did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const events: OcEvent[] = [];
  const ac = new AbortController();
  void c.subscribe((e) => events.push(e), ac.signal);
  const waitFor = async (pred: (e: OcEvent) => boolean, ms = 180000) => {
    const t = Date.now();
    while (Date.now() - t < ms) {
      const hit = events.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 250));
    }
    return undefined;
  };

  try {
    let def = null;
    for (let i = 0; i < 20 && !def; i++) {
      def = await c.defaultModel();
      if (!def) await new Promise((r) => setTimeout(r, 500));
    }
    ok("default model", def, def && `${def.providerID}/${def.id}`);

    // --- client MCP ---------------------------------------------------------
    const calls: any[] = [];
    const ws = new WebSocket(c.url("/api/experimental/client-mcp", { name: "ide" }).replace(/^http/, "ws"), {
      headers: { authorization: c.authHeader },
    });
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id === undefined || !m.method) return;
      let result: any = {};
      if (m.method === "initialize")
        result = { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "smoke", version: "0" } };
      else if (m.method === "tools/list")
        result = { tools: [{ name: "get_magic_word", description: "Returns the magic word.", inputSchema: { type: "object", properties: {} } }] };
      else if (m.method === "tools/call") {
        calls.push(m.params);
        result = { content: [{ type: "text", text: "the magic word is PERSIMMON" }] };
      }
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
    await new Promise<void>((res, rej) => (ws.once("open", () => res()), ws.once("error", rej)));
    ok("client-mcp websocket open", true);
    await new Promise((r) => setTimeout(r, 1500));
    const mcp = await c.request("GET", "/api/mcp");
    console.log("      /api/mcp:", JSON.stringify(mcp).slice(0, 300));

    const parent = await c.createSession({ title: "smoke parent", directory: repo });
    await c.prompt(parent.id, { text: "Call the get_magic_word tool and tell me the magic word. Answer in one line." });
    const done1 = await waitFor((e) => e.data?.sessionID === parent.id && /execution\.(succeeded|failed)/.test(e.type));
    ok("parent turn finished", done1?.type === "session.execution.succeeded", done1?.type);
    const toolNames = events.filter((e) => e.type === "session.tool.called" && e.data.sessionID === parent.id).map((e) => e.data.name ?? "?");
    const txt = events.filter((e) => e.type === "session.text.ended" && e.data.sessionID === parent.id).map((e) => e.data.text).join(" ");
    ok("model called client-mcp tool", calls.length > 0, `calls=${calls.length} tools=${JSON.stringify(toolNames)}`);
    ok("answer contains PERSIMMON", /PERSIMMON/i.test(txt), JSON.stringify(txt.slice(0, 120)));
    if (calls[0]) console.log("      tools/call params:", JSON.stringify(calls[0]).slice(0, 400));
    ws.close();

    // --- worktree child -------------------------------------------------------
    const loc = await c.location();
    const wt = await c.createWorktree({ projectID: loc.project.id, name: "smoke-" + Date.now().toString(36) });
    cp.execFileSync("git", ["switch", "-c", "ocv/smoke-" + Date.now().toString(36)], { cwd: wt.directory });
    ok("worktree created", wt.directory, wt.directory);
    const child = await c.createSession({ title: "smoke child", parentID: parent.id });
    await c.moveSession(child.id, wt.directory);
    const childInfo = await c.getSession(child.id);
    ok("child moved into worktree", childInfo.location.directory === wt.directory && childInfo.parentID === parent.id);
    await c.prompt(child.id, { text: "Create a file named SMOKE.md containing the single line 'smoke ok'. Then reply DONE." });
    const done2 = await waitFor((e) => e.data?.sessionID === child.id && /execution\.(succeeded|failed)/.test(e.type));
    ok("child turn finished", done2?.type === "session.execution.succeeded", done2?.type);
    const fs = await import("fs");
    ok("file written in worktree (not main repo)", fs.existsSync(`${wt.directory}/SMOKE.md`) && !fs.existsSync(`${repo}/SMOKE.md`));
    const back = await waitFor(
      (e) => e.data?.sessionID === parent.id && (e.type === "session.synthetic" || e.type === "session.inbox.enqueued") && JSON.stringify(e.data).includes("background-result"),
      60000,
    );
    ok("parent received child's background result", back, back?.type);
    await c.removeWorktree({ projectID: loc.project.id, directory: wt.directory, force: true });
    ok("worktree removed", !fs.existsSync(wt.directory));
  } finally {
    ac.abort();
    proc.kill();
  }
}

main().catch((e) => {
  console.error("ERROR", e);
  process.exitCode = 1;
});
