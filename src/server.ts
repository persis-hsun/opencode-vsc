// Connects this VS Code window to an opencode server, enforcing the opencode version this extension
// build was generated against. By default that's opencode's per-user background service (the one the
// CLI and TUI use), shared by every window and left running when windows close, so work continues.
// Alternatively a private `opencode serve` per window, or a server you run yourself (serverUrl).
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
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

/** Where opencode's background service records its address and password (readable only by you). */
export function serviceFile(): string {
  return path.join(stateDir(), "service.json");
}

/** opencode's per-user state directory (service.json, the TUI's model.json, locks/). */
export function stateDir(): string {
  const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(state, "opencode");
}

interface ServiceInfo {
  url: string;
  password: string;
  version: string;
  pid?: number;
}

export type ServerMode = "service" | "window" | "attach";

export class ServerManager implements vscode.Disposable {
  private proc?: cp.ChildProcess;
  client?: OpencodeClient;
  version?: string;
  /** How this window is connected: the shared service, a private server, or a configured URL. */
  mode?: ServerMode;
  private bin?: string;
  private lastServiceStart = 0;
  private recovering?: Promise<void>;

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
      this.mode = "attach";
      return (this.client = client);
    }

    const bin = resolveBinary(cfg.get<string>("binaryPath", ""));
    this.bin = bin;
    if (cfg.get<string>("serverMode", "service") !== "window") return this.startService(bin, workspaceDir);

    this.checkVersion(binaryVersion(bin));
    this.mode = "window";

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

  /** Attach to opencode's background service, starting it if it isn't running. */
  private async startService(bin: string, workspaceDir: string): Promise<OpencodeClient> {
    this.mode = "service";
    let svc = await this.findService();
    if (!svc) {
      await this.runService("start");
      const deadline = Date.now() + 30000;
      while (!(svc = await this.findService()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
    }
    if (!svc) throw new Error(`Couldn't start opencode's background service (\`${bin} service start\`). See the OpenCode log, or set opencodeVsc.serverMode to "window".`);
    this.checkVersion(svc.version);
    this.log.appendLine(`[server] using the opencode background service at ${svc.url} (opencode ${svc.version}, pid ${svc.pid}); it keeps running when this window closes`);
    const client = new OpencodeClient(svc.url, svc.password, workspaceDir);
    client.recover = () => this.recover();
    return (this.client = client);
  }

  /** The running service, from its record, if it answers. */
  private async findService(): Promise<ServiceInfo | undefined> {
    let rec: any;
    try {
      rec = JSON.parse(await fs.promises.readFile(serviceFile(), "utf8"));
    } catch {
      return undefined;
    }
    if (typeof rec?.url !== "string" || typeof rec?.password !== "string") return undefined;
    try {
      const info = await new OpencodeClient(rec.url, rec.password, "").request<ServerInfoLike>("GET", "/api/info", { directory: null, signal: AbortSignal.timeout(5000) });
      return { url: rec.url, password: rec.password, version: info.version, pid: info.pid };
    } catch {
      return undefined;
    }
  }

  /** `opencode service <cmd>`; output goes to the OpenCode log (the service itself runs detached). */
  private runService(cmd: "start" | "restart"): Promise<void> {
    if (cmd === "start") this.lastServiceStart = Date.now();
    this.log.appendLine(`[server] opencode service ${cmd}`);
    return new Promise((resolve) => {
      cp.execFile(this.bin!, ["service", cmd], { cwd: os.homedir(), timeout: 60000 }, (err, stdout, stderr) => {
        const out = `${stdout}${stderr}`.trim();
        if (out) this.log.appendLine(`[server] ${out}`);
        if (err) this.log.appendLine(`[server] opencode service ${cmd} failed: ${err.message}`);
        resolve();
      });
    });
  }

  /**
   * The service didn't answer: follow it if it moved (new port or password), or start it again if it
   * stopped (at most every 30 s, so it isn't fought over if you stop it on purpose while windows are open).
   */
  private recover(): Promise<void> {
    if (this.mode !== "service") return Promise.resolve();
    return (this.recovering ??= (async () => {
      let svc = await this.findService();
      if (!svc && Date.now() - this.lastServiceStart > 30000) {
        await this.runService("start");
        svc = await this.findService();
      }
      const c = this.client;
      if (svc && c) {
        if (svc.url !== c.baseUrl) this.log.appendLine(`[server] the opencode service moved to ${svc.url}`);
        c.retarget(svc.url, svc.password);
      }
    })().finally(() => (this.recovering = undefined)));
  }

  /** Restart opencode's background service (stops runs in progress in every window and the TUI). */
  async restartService() {
    if (this.mode !== "service") throw new Error("Not using the opencode background service.");
    await this.runService("restart");
    await this.recover();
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

  /**
   * Disconnect this window. Stops the server only if this window started its own (serverMode
   * "window"); the shared service keeps running, and with it any work in progress.
   */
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

interface ServerInfoLike {
  version: string;
  pid?: number;
}

function redact(s: string, secret: string) {
  return s.split(secret).join("***");
}
