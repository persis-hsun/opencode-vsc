// Single-owner sessions, like Claude Code's "take over" banner. Only with a private server per
// window (serverMode "window") or a configured serverUrl. On opencode's shared background service
// (the default) there is no lock: every window, the CLI and the TUI go through one server, which
// orders their prompts, and every window sees the others' changes as they happen.
//
// Each chat tab is an endpoint with a stable token (kept in the webview state, so it survives
// window reloads). The owner is recorded in the session's metadata in opencode's database,
// which every opencode server process for this user reads. That makes ownership visible across
// VS Code windows, even though each window runs its own private server.
//
// Rules:
//   - Opening a session that has no owner (or that this tab already owns) claims it.
//   - Otherwise the tab is read-only and shows "Active in <label>. Take over".
//   - Taking over overwrites the owner. The previous owner notices on its next poll (about 1s),
//     stops any run it had in progress, and shows the banner.
//   - Closing a tab releases ownership. If a window crashes, its claim stays until someone takes over.
// The opencode CLI doesn't know about this lock. Changes from the CLI are detected
// (session updated with no matching events) and reported, but can't be prevented.
import * as os from "os";
import * as vscode from "vscode";
import type { OpencodeClient } from "./client";

export const OWNER_KEY = "opencodeVsc.owner";

export interface Owner {
  token: string;
  label: string;
  since: number;
}

export function endpointLabel(): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.name;
  return `${os.userInfo().username}@${os.hostname()} · ${vscode.env.appName}${folder ? ` · ${folder}` : ""}`;
}

export function ownerOf(metadata: unknown): Owner | undefined {
  const o = (metadata as any)?.[OWNER_KEY];
  return o && typeof o.token === "string" ? (o as Owner) : undefined;
}

/** Read-modify-write: PATCH replaces the whole metadata object, so preserve other keys. */
async function writeOwner(c: OpencodeClient, sessionID: string, owner: Owner | null) {
  const info = await c.getSession(sessionID);
  const meta: Record<string, unknown> = { ...((info.metadata as any) ?? {}) };
  if (owner) meta[OWNER_KEY] = owner;
  else delete meta[OWNER_KEY];
  await c.request("PATCH", `/api/session/${sessionID}`, { body: { metadata: meta } });
}

export async function claim(c: OpencodeClient, sessionID: string, token: string): Promise<Owner> {
  const owner: Owner = { token, label: endpointLabel(), since: Date.now() };
  await writeOwner(c, sessionID, owner);
  return owner;
}

export async function release(c: OpencodeClient, sessionID: string, token: string) {
  const info = await c.getSession(sessionID);
  if (ownerOf(info.metadata)?.token === token) await writeOwner(c, sessionID, null);
}
