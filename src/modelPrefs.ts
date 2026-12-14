// Recently used models and each model's last effort level (variant), shared with the opencode TUI.
// The TUI keeps them in its preferences file, <state>/opencode/model.json ({ recent, favorite,
// variant }), and rereads it when it changes, so both stay the same: a model picked in either moves
// to the front, and either restores the effort last used with a model. Writes follow the TUI's
// protocol (opencode 2.5): a lock directory under <state>/opencode/locks named after the file
// path's SHA-1, kept alive by a heartbeat file; then a temp file renamed over model.json.
// No vscode imports.
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface ModelKey {
  providerID: string;
  modelID: string;
}

/** As many as the TUI keeps. */
const MAX_RECENT = 10;
/** A lock whose heartbeat is older than this is abandoned (the TUI's default). */
const STALE_MS = 60_000;
/** The TUI waits up to 5 minutes; for a recent list, giving up sooner is fine. */
const LOCK_TIMEOUT_MS = 10_000;

const keyOf = (m: ModelKey) => `${m.providerID}/${m.modelID}`;

/** Valid entries only, like the TUI reads them. */
function normalize(v: unknown): ModelKey[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((r) =>
    r && typeof r === "object" && typeof r.providerID === "string" && r.providerID && typeof r.modelID === "string" && r.modelID
      ? [{ providerID: r.providerID, modelID: r.modelID }]
      : [],
  );
}

/** "providerID/modelID" -> variant ("default" = none), valid entries only. */
function normalizeVariants(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([k, x]) => k.length > 0 && typeof x === "string" && x.length > 0));
}

/** `m` first, then the rest without duplicates, at most MAX_RECENT. */
function pushFront(m: ModelKey, list: ModelKey[]): ModelKey[] {
  const seen = new Set<string>();
  return [m, ...list]
    .filter((r) => {
      const k = keyOf(r);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, MAX_RECENT)
    .map((r) => ({ providerID: r.providerID, modelID: r.modelID }));
}

export class ModelPrefs {
  readonly file: string;
  /** Most recent first. */
  recent: ModelKey[] = [];
  private variants: Record<string, string> = {};
  private watcher?: fs.FSWatcher;
  private timer?: NodeJS.Timeout;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    stateDir: string,
    private readonly onChange: () => void,
  ) {
    this.file = path.join(stateDir, "model.json");
  }

  start() {
    void this.reload();
    const dir = path.dirname(this.file);
    const base = path.basename(this.file);
    try {
      // Watch the directory: the file is replaced by a rename, which a file watch would lose.
      this.watcher = fs.watch(dir, (_event, name) => {
        const n = name?.toString();
        if (n !== undefined && n !== base && !n.startsWith(base + ".")) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.reload(), 50);
      });
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // No state directory yet (opencode never ran): the list stays empty until a model is picked.
    }
  }

  dispose() {
    clearTimeout(this.timer);
    this.watcher?.close();
    this.watcher = undefined;
  }

  private async read(): Promise<Record<string, unknown>> {
    try {
      const v = JSON.parse(await fs.promises.readFile(this.file, "utf8"));
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }

  async reload() {
    const cur = await this.read();
    this.set(normalize(cur.recent), normalizeVariants(cur.variant));
  }

  private set(recent: ModelKey[], variants: Record<string, string>) {
    if (JSON.stringify([recent, variants]) === JSON.stringify([this.recent, this.variants])) return;
    this.recent = recent;
    this.variants = variants;
    this.onChange();
  }

  /** The effort level last used with a model; undefined for none saved or the model's default. */
  variant(m: ModelKey): string | undefined {
    const v = this.variants[keyOf(m)];
    return v === "default" ? undefined : v;
  }

  /**
   * A model was used with this effort level (undefined = the model's default): remember the level
   * for the model, and with `recent`, move the model to the front of the recent list.
   */
  use(m: ModelKey, variant: string | undefined, opts: { recent: boolean }): Promise<void> {
    const apply = (recent: ModelKey[], variants: Record<string, string>) => ({
      recent: opts.recent ? pushFront(m, recent) : recent,
      variant: { ...variants, [keyOf(m)]: variant ?? "default" },
    });
    const next = apply(this.recent, this.variants);
    this.set(next.recent, next.variant); // shown right away; the file catches up below
    const run = this.writes.then(() =>
      withLock(this.file, async () => {
        const cur = await this.read();
        await writeAtomic(this.file, JSON.stringify({ ...cur, ...apply(normalize(cur.recent), normalizeVariants(cur.variant)) }));
      }),
    );
    this.writes = run.catch(() => undefined);
    // Whatever happened, show what the file now says.
    return run.finally(() => this.reload());
  }
}

async function writeAtomic(file: string, text: string) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(tmp, text);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

// ---- The TUI's file lock ---------------------------------------------------------------------

const errCode = (e: unknown) => (e && typeof e === "object" && "code" in e ? String((e as { code: unknown }).code) : undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mtime(p: string): Promise<number | undefined> {
  try {
    return (await fs.promises.stat(p)).mtimeMs;
  } catch (e) {
    if (errCode(e) === "ENOENT" || errCode(e) === "ENOTDIR") return undefined;
    throw e;
  }
}

/** Judged by the heartbeat, else the metadata, else the directory itself. */
async function isStale(lock: string): Promise<boolean> {
  for (const p of [path.join(lock, "heartbeat"), path.join(lock, "meta.json"), lock]) {
    const t = await mtime(p);
    if (t !== undefined) return Date.now() - t > STALE_MS;
  }
  return false;
}

async function tryAcquire(lock: string): Promise<{ release(): Promise<void> } | undefined> {
  try {
    await fs.promises.mkdir(lock, { mode: 0o700 });
  } catch (e) {
    if (errCode(e) !== "EEXIST") throw e;
    if (!(await isStale(lock))) return undefined;
    // Break the abandoned lock; the breaker directory makes sure only one process does.
    const breaker = lock + ".breaker";
    try {
      await fs.promises.mkdir(breaker, { mode: 0o700 });
    } catch (e2) {
      const c = errCode(e2);
      if (c === "EEXIST") {
        const t = await mtime(breaker);
        if (t !== undefined && Date.now() - t > STALE_MS) await fs.promises.rm(breaker, { recursive: true, force: true }).catch(() => undefined);
        return undefined;
      }
      if (c === "ENOENT" || c === "ENOTDIR") return undefined;
      throw e2;
    }
    try {
      if (!(await isStale(lock))) return undefined;
      await fs.promises.rm(lock, { recursive: true, force: true });
      try {
        await fs.promises.mkdir(lock, { mode: 0o700 });
      } catch (e3) {
        if (errCode(e3) === "EEXIST" || errCode(e3) === "ENOTEMPTY") return undefined;
        throw e3;
      }
    } finally {
      await fs.promises.rm(breaker, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const token = crypto.randomUUID();
  const heartbeat = path.join(lock, "heartbeat");
  const meta = path.join(lock, "meta.json");
  try {
    await fs.promises.writeFile(heartbeat, "", { flag: "wx" });
    await fs.promises.writeFile(meta, JSON.stringify({ token, pid: process.pid, hostname: os.hostname(), createdAt: new Date().toISOString() }, null, 2), { flag: "wx" });
  } catch (e) {
    await fs.promises.rm(lock, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
  const beat = setInterval(() => {
    const now = new Date();
    fs.promises.utimes(heartbeat, now, now).catch(() => undefined);
  }, STALE_MS / 3);
  beat.unref?.();
  return {
    async release() {
      clearInterval(beat);
      // Only remove the lock if it is still ours (it may have been broken as stale meanwhile).
      const owner = await fs.promises
        .readFile(meta, "utf8")
        .then((t) => JSON.parse(t)?.token)
        .catch(() => undefined);
      if (owner === token) await fs.promises.rm(lock, { recursive: true, force: true });
    },
  };
}

async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const dir = path.join(path.dirname(file), "locks");
  await fs.promises.mkdir(dir, { recursive: true });
  const lock = path.join(dir, crypto.createHash("sha1").update(file).digest("hex") + ".lock");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let delay = 100;
  let held = await tryAcquire(lock);
  while (!held) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the lock on ${file}`);
    const spread = Math.floor(delay * 0.3);
    await sleep(Math.max(0, delay + Math.floor(Math.random() * (2 * spread + 1)) - spread));
    delay = Math.min(2000, Math.floor(delay * 1.7));
    held = await tryAcquire(lock);
  }
  try {
    return await fn();
  } finally {
    await held.release();
  }
}
