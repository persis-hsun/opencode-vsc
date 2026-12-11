// The subagent tree shown in the diagram, the subagent pill and the background-jobs list.
import type { AgentNode } from "./protocol";
import type { SessionStore } from "./store";
import type { WorktreeAgent } from "./worktrees";

/** How many levels of nested subagents are shown. */
export const MAX_AGENT_DEPTH = 8;

/** Subagent tree rooted at `id`: children in spawn order, each with its own state. */
export function buildAgentTree(
  store: SessionStore,
  worktrees: Pick<WorktreeAgent, "sessionID" | "name" | "branch" | "state">[],
  id: string,
  depth = 0,
  running = store.runningJobSessions(),
): AgentNode {
  const v = store.get(id);
  const wt = worktrees.find((a) => a.sessionID === id);
  // Spawn order (creation time), so nodes keep their place while they run.
  const created = (sid: string) => store.get(sid)?.info.time.created ?? 0;
  const kids = depth < MAX_AGENT_DEPTH ? store.children(id).sort((a, b) => created(a.id) - created(b.id) || a.id.localeCompare(b.id)) : [];
  return {
    id,
    title: v?.info.title ?? wt?.name ?? "Untitled",
    agent: v?.info.agent,
    busy: !!v?.busy,
    waiting: !v?.busy && running.has(id),
    failed: !v?.busy && (v?.info as any)?.outcome === "failed",
    context: v?.context,
    model: v?.info.model ? { providerID: v.info.model.providerID, id: v.info.model.id } : undefined,
    updated: v?.info.time.updated ?? 0,
    directory: v?.info.location.directory ?? "",
    branch: wt?.branch,
    worktreeState: wt?.state,
    children: kids.map((k) => buildAgentTree(store, worktrees, k.id, depth + 1, running)),
  };
}

/** Every session below `id` (subagents, their subagents, ...). */
export function descendantIDs(store: SessionStore, id: string): string[] {
  return store.children(id).flatMap((c) => [c.id, ...descendantIDs(store, c.id)]);
}
