// Subagent configuration: read the effective agents from the server and their entries from the
// opencode config file, and write edits back into that file (the server's config API is read-only).
import { constants as fsConstants } from "fs";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { OpencodeClient } from "./client";
import type { AgentConfigEdit, AgentConfigView } from "./protocol";

/** Built-in opencode 2.5 subagents: they can be overridden and reset, not deleted. */
const BUILTIN_SUBAGENTS = new Set(["general", "explore"]);
/** Built-in primary/internal agents: not shown in the subagent configuration. */
const PRIMARY_AGENTS = new Set(["build", "plan", "compaction", "title", "summary"]);

interface Sources {
  /** The highest-priority JSON config document (where a JSON edit takes effect). */
  json: string;
  /** Config directories opencode scans for agent/ and agents/ markdown files, lowest priority first. */
  dirs: string[];
}

async function sources(c: OpencodeClient): Promise<Sources> {
  const docs = await c.request<any[]>("GET", "/api/config").catch(() => []);
  const list = Array.isArray(docs) ? docs : [];
  const files = list.filter((d) => d?.type === "document" && typeof d.path === "string").map((d) => d.path as string);
  const dirs = list.filter((d) => d?.type === "directory" && typeof d.path === "string").map((d) => d.path as string);
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return { json: files[files.length - 1] ?? path.join(base, "opencode", "opencode.json"), dirs };
}

/** An agent defined by a markdown file (opencode: `{agent,agents}/**\/*.md` in each config directory). */
interface MdAgent {
  id: string;
  /** Path as opencode sees it (may go through symlinks; writes follow them). */
  file: string;
  writable: boolean;
  fm: Record<string, string>;
  body: string;
}

/**
 * Same discovery as opencode: recursive, following symlinked files and directories (e.g.
 * ~/.config/opencode/agents -> ~/opencode-plugins/agents). The id is the frontmatter `name`, else the
 * path below agent(s)/ without ".md". Later directories win, like opencode's merge order.
 */
async function scanMarkdownAgents(dirs: string[]): Promise<Map<string, MdAgent>> {
  const out = new Map<string, MdAgent>();
  const seen = new Set<string>();
  const walk = async (dir: string, root: string, acc: string[]) => {
    let real: string;
    try {
      real = await fs.realpath(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return; // symlink loops
    seen.add(real);
    let names: string[];
    try {
      names = (await fs.readdir(dir)).sort();
    } catch {
      return;
    }
    for (const n of names) {
      const p = path.join(dir, n);
      const st = await fs.stat(p).catch(() => undefined); // stat follows symlinks
      if (st?.isDirectory()) await walk(p, root, acc);
      else if (st?.isFile() && n.endsWith(".md")) acc.push(p);
    }
  };
  for (const d of dirs) {
    for (const sub of ["agent", "agents"]) {
      const root = path.join(d, sub);
      const files: string[] = [];
      await walk(root, root, files);
      for (const file of files) {
        const text = await fs.readFile(file, "utf8").catch(() => undefined);
        if (text === undefined) continue;
        const { fm, body } = splitFrontmatter(text);
        const name = unquote(fm.name ?? "");
        const id = name || path.relative(root, file).split(path.sep).join("/").replace(/\.md$/, "");
        const writable = await fs.access(file, fsConstants.W_OK).then(() => true, () => false);
        out.set(id, { id, file, writable, fm, body });
      }
    }
  }
  return out;
}

/** Top-level frontmatter keys -> raw text of their value (multi-line values keep their lines). */
function splitFrontmatter(text: string): { fm: Record<string, string>; body: string; lines: string[] } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { fm: {}, body: text, lines: [] };
  const lines = m[1].split(/\r?\n/);
  const fm: Record<string, string> = {};
  for (const b of blocks(lines)) if (b.key) fm[b.key] = lines.slice(b.start, b.end).join("\n").replace(/^[^:]*:\s?/, "");
  return { fm, body: text.slice(m[0].length), lines };
}

/** Split frontmatter lines into top-level entries; indented lines, "- " items and blanks belong to the entry above. */
function blocks(lines: string[]): { key?: string; start: number; end: number }[] {
  const out: { key?: string; start: number; end: number }[] = [];
  lines.forEach((l, i) => {
    const k = /^([A-Za-z_][\w-]*)\s*:/.exec(l);
    if (k) out.push({ key: k[1], start: i, end: i + 1 });
    else if (out.length && (l.trim() === "" || /^\s/.test(l) || l.startsWith("- "))) out[out.length - 1].end = i + 1;
    else out.push({ start: i, end: i + 1 }); // comments etc.: kept as-is
  });
  return out;
}

function unquote(v: string): string {
  const t = v.trim();
  if (/^".*"$/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {}
  }
  if (/^'.*'$/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/**
 * Rewrite only the given frontmatter keys (undefined removes the key) and, if `system` is given, the
 * body. Every other line (permissions, tools, comments, …) is kept byte-for-byte.
 */
function editMarkdown(text: string, set: Record<string, string | number | boolean | undefined>, system?: string): string {
  const { lines, body } = splitFrontmatter(text);
  const bs = blocks(lines);
  const out: string[] = [];
  const done = new Set<string>();
  const fmt = (v: string | number | boolean) => (typeof v === "string" ? JSON.stringify(v) : String(v));
  for (const b of bs) {
    if (b.key && b.key in set) {
      done.add(b.key);
      const v = set[b.key];
      const orig = lines.slice(b.start, b.end);
      // An unchanged single-line value keeps its line as written (quoting, spacing, trailing comment).
      if (v !== undefined && orig.length === 1 && sameScalar(orig[0], v)) out.push(orig[0]);
      else if (v !== undefined) out.push(`${b.key}: ${fmt(v)}`);
      continue;
    }
    out.push(...lines.slice(b.start, b.end));
  }
  for (const [k, v] of Object.entries(set)) if (!done.has(k) && v !== undefined) out.push(`${k}: ${fmt(v)}`);
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  const nextBody = system === undefined || system.trim() === body.trim() ? body : system.trim() + "\n";
  return `---\n${out.join("\n")}\n---\n${nextBody}`;
}

/** Whether a `key: value` line already holds `v` (quoted or not, ignoring a trailing # comment). */
function sameScalar(line: string, v: string | number | boolean): boolean {
  let raw = line.slice(line.indexOf(":") + 1).trim();
  if (!/^["']/.test(raw)) raw = raw.replace(/\s+#.*$/, "");
  return unquote(raw) === String(v);
}

async function readConfig(file: string): Promise<any> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return {};
    throw e;
  }
  try {
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${file} isn't plain JSON (comments or trailing commas?). Edit its "agents" section by hand.`);
  }
}

function modelString(m: any): { model?: string; variant?: string } {
  if (!m) return {};
  if (typeof m === "string") {
    const [model, variant] = m.split("#");
    return { model, variant };
  }
  if (m.providerID && (m.model ?? m.id)) return { model: `${m.providerID}/${m.model ?? m.id}`, variant: m.variant };
  return {};
}

/** Subagents (mode subagent/all), from the server's effective list plus the config file's entries. */
export async function loadAgentConfig(c: OpencodeClient): Promise<{ path: string; agents: AgentConfigView[] }> {
  const src = await sources(c);
  const file = src.json;
  const cfg = await readConfig(file);
  const entries: Record<string, any> = cfg.agents ?? {};
  const md = await scanMarkdownAgents(src.dirs);
  // Right after the server starts the agent list can still be empty; give it a moment.
  let live: any[] = [];
  for (let i = 0; i < 10; i++) {
    live = ((await c.request<{ data: any[] }>("GET", "/api/agent")).data ?? []) as any[];
    if (live.length) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const ids = new Set<string>();
  for (const a of live) if (!PRIMARY_AGENTS.has(a.id) && a.mode !== "primary" && !(a.hidden && !entries[a.id] && !md.has(a.id))) ids.add(a.id);
  for (const [id, e] of Object.entries(entries)) if (!PRIMARY_AGENTS.has(id) && (e as any)?.mode !== "primary") ids.add(id);
  for (const [id, m] of md) if (!PRIMARY_AGENTS.has(id) && unquote(m.fm.mode ?? "") !== "primary") ids.add(id);
  const agents = [...ids].map((id): AgentConfigView => {
    const e = entries[id] ?? {};
    const a = live.find((x) => x.id === id);
    const m = md.get(id);
    if (m) {
      // Markdown agents: the file is the source of truth (it overrides opencode.json), so show the
      // file's values; fall back to the server's merged view for anything the file doesn't set.
      const fm = (k: string) => (m.fm[k] !== undefined ? unquote(m.fm[k]) : undefined);
      const num = (v?: string) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);
      const bool = (v?: string) => (v === undefined ? undefined : v === "true");
      const model = fm("model") ?? (a?.model ? `${a.model.providerID}/${a.model.id}` : undefined);
      const permLines = (m.fm.permissions ?? m.fm.permission ?? "").split("\n").filter((l) => /^\s*-\s/.test(l)).length;
      return {
        id,
        name: a?.name ?? id,
        builtIn: BUILTIN_SUBAGENTS.has(id),
        inConfig: true,
        source: "markdown",
        file: m.file,
        readOnly: !m.writable,
        effectiveDescription: a?.description,
        model,
        variant: fm("variant") ?? (fm("model") ? undefined : a?.model?.variant),
        description: fm("description"),
        system: m.body.trim(),
        mode: (fm("mode") as any) ?? undefined,
        steps: num(fm("steps")),
        color: fm("color"),
        hidden: bool(fm("hidden")),
        disabled: bool(fm("disabled")),
        permissionRules: permLines,
      };
    }
    const { model, variant } = modelString(e.model);
    return {
      id,
      name: a?.name ?? id,
      builtIn: BUILTIN_SUBAGENTS.has(id),
      inConfig: !!entries[id],
      source: "json",
      file,
      effectiveDescription: a?.description,
      model,
      variant,
      description: e.description,
      system: e.system,
      mode: e.mode,
      steps: e.steps,
      color: e.color,
      hidden: e.hidden,
      disabled: e.disabled,
      permissionRules: Array.isArray(e.permissions) ? e.permissions.length : 0,
    };
  });
  agents.sort((x, y) => Number(y.builtIn) - Number(x.builtIn) || x.id.localeCompare(y.id));
  return { path: file, agents };
}

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/**
 * Merge edits into the config file's "agents" section. Unedited keys of an entry (permissions,
 * request, …) are kept; an empty field removes its key; `removed` drops whole entries. The previous
 * file is kept as <file>.bak.
 */
export async function saveAgentConfig(c: OpencodeClient, edits: AgentConfigEdit[], removed: string[]): Promise<string> {
  const src = await sources(c);
  const file = src.json;
  const md = await scanMarkdownAgents(src.dirs);
  // Markdown agents are edited in their own file (writes go through symlinks; the link stays a link).
  for (const ed of edits) {
    const m = md.get(ed.id);
    if (!m) continue;
    if (!m.writable) throw new Error(`${m.file} isn't writable, so "${ed.id}" can't be changed here.`);
    const text = await fs.readFile(m.file, "utf8");
    const custom = !BUILTIN_SUBAGENTS.has(ed.id);
    const next = editMarkdown(
      text,
      {
        description: ed.description?.trim() || undefined,
        model: ed.model || undefined,
        variant: ed.model && ed.variant ? ed.variant : undefined,
        mode: ed.mode || (custom ? "subagent" : undefined),
        steps: typeof ed.steps === "number" && ed.steps > 0 ? Math.floor(ed.steps) : undefined,
        color: ed.color?.trim() || undefined,
        hidden: ed.hidden || undefined,
        disabled: ed.disabled || undefined,
      },
      ed.system ?? "",
    );
    if (next !== text) {
      await fs.copyFile(m.file, m.file + ".bak").catch(() => undefined);
      await fs.writeFile(m.file, next);
    }
  }
  // Removing a markdown agent renames its file (or the symlink to it) to <name>.md.bak, which
  // opencode no longer loads; a symlink's target is left alone.
  for (const id of removed) {
    const m = md.get(id);
    if (!m) continue;
    if (!m.writable) throw new Error(`${m.file} isn't writable, so "${id}" can't be removed here.`);
    await fs.rename(m.file, m.file + ".bak");
  }
  edits = edits.filter((e) => !md.has(e.id));
  removed = removed.filter((id) => !md.has(id));
  if (!edits.length && !removed.length) {
    await c.request("POST", "/api/location/reload").catch(() => undefined);
    return file;
  }
  const cfg = await readConfig(file);
  const agents: Record<string, any> = { ...(cfg.agents ?? {}) };
  for (const id of removed) delete agents[id];
  for (const ed of edits) {
    if (!ID_RE.test(ed.id)) throw new Error(`"${ed.id}" isn't a valid agent name (letters, digits, - and _).`);
    if (PRIMARY_AGENTS.has(ed.id)) throw new Error(`"${ed.id}" is a built-in primary agent, not a subagent.`);
    const e: Record<string, any> = { ...(agents[ed.id] ?? {}) };
    const set = (k: string, v: unknown) => (v === undefined || v === null || v === "" || v === false ? delete e[k] : (e[k] = v));
    if (ed.model) {
      const i = ed.model.indexOf("/");
      e.model = ed.variant ? { providerID: ed.model.slice(0, i), model: ed.model.slice(i + 1), variant: ed.variant } : ed.model;
    } else delete e.model;
    set("description", ed.description?.trim());
    set("system", ed.system?.trim());
    set("mode", ed.mode);
    set("steps", typeof ed.steps === "number" && ed.steps > 0 ? Math.floor(ed.steps) : undefined);
    set("color", ed.color?.trim());
    set("hidden", ed.hidden);
    set("disabled", ed.disabled);
    // A custom subagent needs a mode so it isn't treated as a primary agent.
    if (!BUILTIN_SUBAGENTS.has(ed.id) && !e.mode) e.mode = "subagent";
    if (Object.keys(e).length) agents[ed.id] = e;
    else delete agents[ed.id];
  }
  const next = { ...cfg };
  if (Object.keys(agents).length) next.agents = agents;
  else delete next.agents;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.copyFile(file, file + ".bak").catch(() => undefined);
  await fs.writeFile(file, JSON.stringify(next, null, 2) + "\n");
  await c.request("POST", "/api/location/reload").catch(() => undefined);
  return file;
}
