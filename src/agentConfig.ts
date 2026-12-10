// Subagent configuration: read the effective agents from the server and their entries from the
// opencode config file, and write edits back into that file (the server's config API is read-only).
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { OpencodeClient } from "./client";
import type { AgentConfigEdit, AgentConfigView } from "./protocol";

/** Built-in opencode 2.5 subagents: they can be overridden and reset, not deleted. */
const BUILTIN_SUBAGENTS = new Set(["general", "explore"]);
/** Built-in primary/internal agents: not shown in the subagent configuration. */
const PRIMARY_AGENTS = new Set(["build", "plan", "compaction", "title", "summary"]);

/** The highest-priority config document the server reads (where an edit takes effect). */
async function configPath(c: OpencodeClient): Promise<string> {
  const docs = await c.request<any[]>("GET", "/api/config").catch(() => []);
  const files = (Array.isArray(docs) ? docs : []).filter((d) => d?.type === "document" && typeof d.path === "string").map((d) => d.path as string);
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return files[files.length - 1] ?? path.join(base, "opencode", "opencode.json");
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
  const file = await configPath(c);
  const cfg = await readConfig(file);
  const entries: Record<string, any> = cfg.agents ?? {};
  const live = ((await c.request<{ data: any[] }>("GET", "/api/agent")).data ?? []) as any[];
  const ids = new Set<string>();
  for (const a of live) if (!PRIMARY_AGENTS.has(a.id) && a.mode !== "primary" && !(a.hidden && !entries[a.id])) ids.add(a.id);
  for (const [id, e] of Object.entries(entries)) if (!PRIMARY_AGENTS.has(id) && (e as any)?.mode !== "primary") ids.add(id);
  const agents = [...ids].map((id): AgentConfigView => {
    const e = entries[id] ?? {};
    const a = live.find((x) => x.id === id);
    const { model, variant } = modelString(e.model);
    return {
      id,
      name: a?.name ?? id,
      builtIn: BUILTIN_SUBAGENTS.has(id),
      inConfig: !!entries[id],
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
  const file = await configPath(c);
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
