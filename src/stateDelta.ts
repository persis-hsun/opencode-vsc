// Tab state is re-sent on every change. Over Remote-SSH each message crosses the network, and a full
// message carries whole transcripts (hundreds of KB each), so streaming subagents could queue up
// megabytes per second and make the webview lag far behind. The host encodes only what changed since
// the previous message to the same webview; the webview rebuilds the full state. Shared by both sides
// (no vscode imports).
import type { Item, SessionView, SessionViewWire, StateMessage, StateWire } from "./protocol";

const LISTS = ["sessions", "models", "agents", "commands"] as const;

export class StateEncoder {
  private seq = 0;
  /** Per session (the tab's own and the subagent page): item id -> JSON last sent. */
  private sent = new Map<string, Map<string, string>>();
  private lists = new Map<string, string>();

  /** Start over with full messages (the webview (re)started or lost track). */
  reset() {
    this.seq = 0;
    this.sent.clear();
    this.lists.clear();
  }

  encode(full: StateMessage): StateWire {
    const { active, viewing, sessions, models, agents, commands, ...rest } = full;
    const out: StateWire = { ...rest, seq: ++this.seq };
    for (const k of LISTS) {
      const json = JSON.stringify(full[k]);
      if (this.lists.get(k) !== json) {
        this.lists.set(k, json);
        (out as any)[k] = full[k];
      }
    }
    out.active = active && this.view(active);
    out.viewing = viewing && this.view(viewing);
    for (const id of this.sent.keys()) if (id !== active?.id && id !== viewing?.id) this.sent.delete(id);
    return out;
  }

  private view(v: SessionView): SessionViewWire {
    const { items, ...rest } = v;
    const prev = this.sent.get(v.id);
    const next = new Map<string, string>();
    const changed: Item[] = [];
    for (const it of items) {
      const json = JSON.stringify(it);
      next.set(it.id, json);
      if (prev?.get(it.id) !== json) changed.push(it);
    }
    this.sent.set(v.id, next);
    // Duplicate ids can't be patched by id; send those whole.
    if (!prev || next.size !== items.length) return { ...rest, items };
    return { ...rest, patch: { ids: items.map((i) => i.id), changed } };
  }
}

export class StateDecoder {
  private seq = 0;
  private items = new Map<string, Map<string, Item>>();
  private lists: Partial<Pick<StateMessage, (typeof LISTS)[number]>> = {};

  /**
   * The full state, or undefined if this message can't be applied (one was missed or the host
   * started over). Then ask the host for a full message; everything is ignored until it arrives.
   */
  decode(w: StateWire): StateMessage | undefined {
    if (w.seq === 1) {
      this.items.clear();
      this.lists = {};
    } else if (this.seq <= 0 || w.seq !== this.seq + 1) return this.broken();
    this.seq = w.seq;
    const { seq, active, viewing, ...rest } = w;
    for (const k of LISTS) if (w[k] !== undefined) (this.lists as any)[k] = w[k];
    if (LISTS.some((k) => this.lists[k] === undefined)) return this.broken();
    const a = active && this.view(active);
    const v = viewing && this.view(viewing);
    if ((active && !a) || (viewing && !v)) return this.broken();
    for (const id of this.items.keys()) if (id !== active?.id && id !== viewing?.id) this.items.delete(id);
    return { ...rest, ...(this.lists as Pick<StateMessage, (typeof LISTS)[number]>), active: a, viewing: v };
  }

  private broken(): undefined {
    this.seq = -1;
    return undefined;
  }

  private view(w: SessionViewWire): SessionView | undefined {
    const { items, patch, ...rest } = w;
    let list: Item[];
    if (items) list = items;
    else {
      const prev = this.items.get(w.id);
      if (!prev || !patch) return;
      const changed = new Map(patch.changed.map((i) => [i.id, i]));
      list = [];
      for (const id of patch.ids) {
        const it = changed.get(id) ?? prev.get(id);
        if (!it) return;
        list.push(it);
      }
    }
    this.items.set(w.id, new Map(list.map((i) => [i.id, i])));
    return { ...rest, items: list };
  }
}
