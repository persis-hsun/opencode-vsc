// Thin typed client for the opencode v2 HTTP API.
// Types come from src/gen/opencode-api.ts, generated from the pinned opencode version's
// OpenAPI spec (scripts/update-schema.sh). When opencode changes its API, regenerate and
// let `npm run typecheck` show what broke.
import type { components } from "./gen/opencode-api";

export type Schemas = components["schemas"];
export type SessionInfo = Schemas["Session.Info"];
export type ModelRef = Schemas["Model.Ref"];
export type FileDiff = Schemas["FileDiff.Info"];
export type PermissionReply = Schemas["Permission.Reply"];
export type ServerInfo = Schemas["ServerInfo"];
export type V2Event = Schemas["V2Event"];
export type FileAttachment = Schemas["PromptInput.FileAttachment"];

/** Loosely typed event: the generated union is large; consumers narrow on `type`. */
export interface OcEvent {
  id?: string;
  type: string;
  created?: number;
  location?: { directory: string };
  data: any;
}

export class OpencodeError extends Error {
  constructor(public status: number, public body: unknown, msg: string) {
    super(msg);
  }
}

type Query = Record<string, string | number | boolean | undefined>;

const GET_TIMEOUT_MS = 60_000;

export class OpencodeClient {
  private auth: string;

  constructor(
    public baseUrl: string,
    password: string,
    /** Default location (workspace folder). Passed as location[directory] on every request. */
    public readonly directory: string,
  ) {
    this.auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
  }

  get authHeader() {
    return this.auth;
  }

  /**
   * Called when the server can't be reached, before retrying. With the shared opencode service this
   * re-reads where it runs (and starts it if it's gone); see ServerManager.
   */
  recover?: () => Promise<void>;

  /** Point at a server that moved (new port or password). */
  retarget(baseUrl: string, password: string) {
    this.baseUrl = baseUrl;
    this.auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
  }

  url(path: string, query: Query = {}, directory: string | null = this.directory) {
    const u = new URL(path, this.baseUrl);
    if (directory) u.searchParams.set("location[directory]", directory);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  async request<T = any>(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown; directory?: string | null; signal?: AbortSignal } = {},
  ): Promise<T> {
    try {
      return await this.send<T>(method, path, opts);
    } catch (e) {
      // Nothing listening (the service restarted or moved): nothing was sent, so find it and retry once.
      if (!this.recover || !refused(e)) throw e;
      await this.recover().catch(() => undefined);
      return this.send<T>(method, path, opts);
    }
  }

  private async send<T>(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown; directory?: string | null; signal?: AbortSignal },
  ): Promise<T> {
    const res = await fetch(this.url(path, opts.query, opts.directory === undefined ? this.directory : opts.directory), {
      method,
      headers: {
        authorization: this.auth,
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      // Reads fail after a minute instead of leaving a "Loading…" up for minutes. Writes may take
      // longer (generate, plugin update, connecting an integration), so they get no limit.
      signal: opts.signal ?? (method === "GET" ? AbortSignal.timeout(GET_TIMEOUT_MS) : undefined),
    });
    const text = await res.text();
    const body = text ? safeJson(text) : undefined;
    if (!res.ok) {
      const msg = (body as any)?.message ?? `${res.status} ${res.statusText}`;
      throw new OpencodeError(res.status, body, `${method} ${path}: ${msg}`);
    }
    return body as T;
  }

  // ---- server / location -------------------------------------------------
  info() {
    return this.request<ServerInfo>("GET", "/api/info", { directory: null });
  }
  location(directory = this.directory) {
    return this.request<Schemas["Location.PublicInfo"]>("GET", "/api/location", { directory });
  }

  // ---- models / agents ---------------------------------------------------
  async models(): Promise<any[]> {
    return (await this.request<{ data: any[] }>("GET", "/api/model")).data;
  }
  async defaultModel(): Promise<any | null> {
    return (await this.request<{ data: any }>("GET", "/api/model/default")).data;
  }
  async agents(): Promise<any[]> {
    return (await this.request<{ data: any[] }>("GET", "/api/agent")).data;
  }
  async commands(): Promise<any[]> {
    const r = await this.request<any>("GET", "/api/command");
    return r.data ?? r;
  }

  // ---- sessions ----------------------------------------------------------
  /** `directory: null` lists across locations (e.g. children moved into worktrees). */
  async listSessions(query: Query = {}, directory?: string | null): Promise<SessionInfo[]> {
    const r = await this.request<{ data: SessionInfo[] }>("GET", "/api/session", { query: { limit: 50, ...query }, directory });
    return r.data;
  }
  deleteSession(id: string) {
    return this.request("DELETE", `/api/session/${id}`);
  }
  archiveSession(id: string, archived = true) {
    return this.request("PATCH", `/api/session/${id}`, { body: { archived } });
  }
  /** Sessions whose agent is running right now in this server process. */
  async activeSessions(): Promise<Set<string>> {
    const r = await this.request<{ data: Record<string, unknown> }>("GET", "/api/session/active", { directory: null });
    return new Set(Object.keys(r.data ?? {}));
  }
  async getSession(id: string): Promise<SessionInfo> {
    return (await this.request<{ data: SessionInfo }>("GET", `/api/session/${id}`)).data;
  }
  async createSession(body: {
    title?: string;
    parentID?: string;
    agent?: string;
    model?: ModelRef;
    directory?: string;
  }): Promise<SessionInfo> {
    const { directory, ...rest } = body;
    const payload: any = { ...rest };
    if (directory && !body.parentID) payload.location = { directory };
    return (await this.request<{ data: SessionInfo }>("POST", "/api/session", { body: payload })).data;
  }
  async messages(sessionID: string): Promise<any[]> {
    const PAGE = 200;
    const out: any[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      // The first page sets the order; later pages pass only the opaque cursor (the API rejects both).
      const r = await this.request<{ data: any[]; cursor?: { previous?: string | null; next?: string | null } }>(
        "GET",
        `/api/session/${sessionID}/message`,
        { query: cursor ? { limit: PAGE, cursor } : { order: "asc", limit: PAGE } },
      );
      out.push(...r.data);
      const next = r.cursor?.next;
      // A short page is the last one (the server still returns a cursor, which would cost an empty extra request).
      if (!next || r.data.length < PAGE) break;
      cursor = next;
    }
    return out;
  }
  prompt(sessionID: string, body: { text: string; files?: FileAttachment[]; delivery?: "steer" | "queue" }) {
    return this.request("POST", `/api/session/${sessionID}/prompt`, { body });
  }
  interrupt(sessionID: string) {
    return this.request("POST", `/api/session/${sessionID}/interrupt`);
  }
  switchModel(sessionID: string, model: ModelRef) {
    return this.request("POST", `/api/session/${sessionID}/model`, { body: { model } });
  }
  switchAgent(sessionID: string, agent: string) {
    return this.request("POST", `/api/session/${sessionID}/agent`, { body: { agent } });
  }
  moveSession(sessionID: string, directory: string) {
    return this.request("POST", `/api/session/${sessionID}/move`, { body: { directory } });
  }
  compact(sessionID: string) {
    return this.request("POST", `/api/session/${sessionID}/compact`, { body: {} });
  }
  async diff(sessionID: string): Promise<FileDiff[]> {
    return (await this.request<{ data: FileDiff[] }>("GET", `/api/session/${sessionID}/diff`)).data;
  }
  /** Permission requests still waiting for an answer (events alone miss ones raised before we subscribed). */
  async pendingPermissions(sessionID: string): Promise<any[]> {
    return (await this.request<{ data: any[] }>("GET", `/api/session/${sessionID}/permission`)).data ?? [];
  }
  /** Pending forms (the `question` tool and other structured prompts). */
  async pendingForms(sessionID: string): Promise<any[]> {
    return (await this.request<{ data: any[] }>("GET", `/api/session/${sessionID}/form`)).data ?? [];
  }
  cancelForm(sessionID: string, formID: string, message?: string) {
    return this.request("DELETE", `/api/session/${sessionID}/form/${formID}`, { query: message ? { message } : {} });
  }
  replyPermission(sessionID: string, requestID: string, decision: PermissionReply, message?: string) {
    return this.request("POST", `/api/session/${sessionID}/permission/${requestID}/reply`, {
      body: { decision, ...(message ? { message } : {}) },
    });
  }
  replyForm(sessionID: string, formID: string, reply: unknown) {
    return this.request("POST", `/api/session/${sessionID}/form/${formID}/reply`, { body: reply });
  }

  // ---- worktrees ---------------------------------------------------------
  createWorktree(body: Schemas["Worktree.CreateInput"]) {
    return this.request<Schemas["Worktree.Info"]>("POST", "/api/worktree", { body });
  }
  removeWorktree(body: Schemas["Worktree.RemoveInput"]) {
    return this.request("DELETE", "/api/worktree", { body });
  }

  // ---- events (SSE) ------------------------------------------------------
  /**
   * Subscribe to the global event stream. Reconnects with backoff until `signal` aborts.
   * Events from all locations arrive here (session events carry sessionID).
   */
  async subscribe(onEvent: (e: OcEvent) => void, signal: AbortSignal, onState?: (connected: boolean) => void) {
    let backoff = 250;
    while (!signal.aborted) {
      try {
        const res = await fetch(this.url("/api/event", {}, null), {
          headers: { authorization: this.auth, accept: "text/event-stream" },
          signal,
        });
        if (!res.ok || !res.body) throw new Error(`event stream ${res.status}`);
        onState?.(true);
        backoff = 250;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const data = block
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            const ev = safeJson(data) as OcEvent | undefined;
            if (ev && typeof ev.type === "string") onEvent(ev);
          }
        }
      } catch (err) {
        if (signal.aborted) return;
      }
      onState?.(false);
      if (signal.aborted) return;
      await this.recover?.().catch(() => undefined);
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 5000);
    }
  }
}

/** The connection was refused (no server on that port), so the request never reached a server. */
function refused(e: unknown): boolean {
  const c = (e as any)?.cause;
  return (e as any)?.name === "TypeError" && (c?.code === "ECONNREFUSED" || c?.code === "ConnectionRefused" || /ECONNREFUSED|Unable to connect/i.test(String(c?.message ?? c ?? "")));
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
