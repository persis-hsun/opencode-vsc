// Spawns and supervises an `opencode serve` process for this VS Code window,
// enforcing the opencode version this extension build was generated against.
import * as cp from "child_process";
import * as crypto from "crypto";
import * as net from "net";
import * as vscode from "vscode";
import { binaryVersion, resolveBinary, satisfies, type PinnedVersion } from "./binary";
import { OpencodeClient } from "./client";

export type { PinnedVersion };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

export class ServerManager implements vscode.Disposable {
  private proc?: cp.ChildProcess;
  client?: OpencodeClient;
  version?: string;

  constructor(
    private readonly log: vscode.OutputChannel,
    private readonly pinned: PinnedVersion,
  ) {}

  async start(workspaceDir: string): Promise<OpencodeClient> {
    const cfg = vscode.workspace.getConfiguration("opencodeVsc");
    const attachUrl = cfg.get<string>("serverUrl", "");

    if (attachUrl) {
      const client = new OpencodeClient(attachUrl, cfg.get<string>("serverPassword", ""), workspaceDir);
      const info = await client.info();
      this.checkVersion(info.version);
      this.log.appendLine(`[server] attached to ${attachUrl} (opencode ${info.version})`);
      return (this.client = client);
    }

    const bin = resolveBinary(cfg.get<string>("binaryPath", ""));
    this.checkVersion(binaryVersion(bin));

    const port = await freePort();
    const password = crypto.randomBytes(24).toString("base64url");
    this.log.appendLine(`[server] starting ${bin} serve on 127.0.0.1:${port} (cwd ${workspaceDir})`);
    const proc = cp.spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: workspaceDir,
      env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.proc = proc;
    proc.stdout?.on("data", (d) => this.log.append(redact(String(d), password)));
    proc.stderr?.on("data", (d) => this.log.append(redact(String(d), password)));
    proc.on("exit", (code, sig) => {
      this.log.appendLine(`[server] exited code=${code} signal=${sig}`);
      if (this.proc === proc) this.proc = undefined;
    });

    const client = new OpencodeClient(`http://127.0.0.1:${port}`, password, workspaceDir);
    const deadline = Date.now() + 30000;
    for (;;) {
      if (!this.proc) throw new Error("opencode server exited during startup (see OpenCode log)");
      try {
        const info = await client.info();
        this.log.appendLine(`[server] ready: opencode ${info.version} pid=${info.pid}`);
        break;
      } catch {
        if (Date.now() > deadline) throw new Error("Timed out waiting for opencode server");
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    return (this.client = client);
  }

  private checkVersion(v: string) {
    this.version = v;
    if (satisfies(v, this.pinned.range)) return;
    const msg =
      `opencode ${v} is outside the supported range ${this.pinned.range} ` +
      `(this extension was built against ${this.pinned.version}). ` +
      `Install opencode ${this.pinned.version} (\`opencode upgrade ${this.pinned.version}\`) or rebuild the extension with \`npm run gen:api\`.`;
    if (vscode.workspace.getConfiguration("opencodeVsc").get<boolean>("enforceVersion", true)) throw new Error(msg);
    void vscode.window.showWarningMessage(msg);
  }

  stop() {
    if (this.proc) {
      this.proc.kill("SIGTERM");
      const p = this.proc;
      setTimeout(() => p.exitCode === null && p.kill("SIGKILL"), 3000);
      this.proc = undefined;
    }
    this.client = undefined;
  }

  dispose() {
    this.stop();
  }
}

function redact(s: string, secret: string) {
  return s.split(secret).join("***");
}
