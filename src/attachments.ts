// Prompt attachments: files picked or dropped in the composer, and how sent ones are shown back.
import * as path from "path";
import * as vscode from "vscode";
import type { FileAttachment } from "./client";
import type { Attachment, AttachmentView } from "./protocol";

/** opencode's per-attachment limit. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Images up to this size (base64 chars) are shown on sent messages. */
const MAX_THUMB_CHARS = 8_000_000;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  json: "application/json",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

export function guessMime(name: string): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  return MIME[ext] ?? "text/plain";
}

/**
 * Resolve Explorer/picker URIs to attachments. The extension host runs where the opencode server
 * runs (also over Remote-SSH), so a vscode-remote: URI's path is a valid server path.
 */
export async function resolveUris(uris: vscode.Uri[]): Promise<{ files: Attachment[]; errors: string[] }> {
  const files: Attachment[] = [];
  const errors: string[] = [];
  for (const u of uris) {
    const fsPath = u.scheme === "file" || u.scheme === "vscode-remote" ? u.fsPath : undefined;
    const name = path.basename(u.path) || u.path;
    if (!fsPath) {
      errors.push(`${name}: only files on the server's disk can be attached (${u.scheme}: URI).`);
      continue;
    }
    try {
      const st = await vscode.workspace.fs.stat(u);
      const dir = (st.type & vscode.FileType.Directory) !== 0;
      if (!dir && st.size > MAX_ATTACHMENT_BYTES) {
        errors.push(`${name}: ${(st.size / 1048576).toFixed(1)} MB is over the 20 MB limit.`);
        continue;
      }
      files.push({
        name: dir ? name + "/" : name,
        mime: dir ? "inode/directory" : guessMime(name),
        uri: vscode.Uri.file(fsPath).toString(),
        size: dir ? undefined : st.size,
      });
    } catch (e: any) {
      errors.push(`${name}: ${e?.message ?? e}`);
    }
  }
  return { files, errors };
}

export function parseUri(s: string): vscode.Uri | undefined {
  try {
    return vscode.Uri.parse(s.trim(), true);
  } catch {
    return undefined;
  }
}

/** Composer attachments -> the server's PromptInput.FileAttachment. */
export function toWire(files: Attachment[]): FileAttachment[] {
  return files.map((f) => ({ uri: f.uri, name: f.name.replace(/\/$/, "") }));
}

/**
 * Server-stored attachments (Prompt.FileAttachment, inbox payloads) -> what the transcript shows.
 * Image data goes into `thumbs` (keyed by thumbID) instead of the item, since the whole transcript
 * is re-posted to the webview on every streamed token.
 */
export function toViews(files: any[] | undefined, msgID: string, thumbs: Map<string, string>): AttachmentView[] | undefined {
  if (!files?.length) return undefined;
  return files.map((f, i) => {
    const uri: string | undefined = f.source?.type === "uri" ? f.source.uri : f.uri;
    let p: string | undefined;
    if (uri?.startsWith("file:")) {
      try {
        p = decodeURIComponent(new URL(uri).pathname);
      } catch {}
    }
    const mime: string = f.mime ?? (uri?.startsWith("data:") ? uri.slice(5, uri.indexOf(";")) : guessMime(p ?? f.name ?? ""));
    const name: string = f.name ?? (p ? path.basename(p) : "attachment");
    let thumb: string | undefined;
    if (mime.startsWith("image/") && mime !== "image/svg+xml") {
      if (typeof f.data === "string" && f.data.length <= MAX_THUMB_CHARS) thumb = `data:${mime};base64,${f.data}`;
      else if (uri?.startsWith("data:") && uri.length <= MAX_THUMB_CHARS) thumb = uri;
    }
    const thumbID = thumb ? `${msgID}:${i}` : undefined;
    if (thumbID) thumbs.set(thumbID, thumb!);
    return { name, mime, path: p, thumbID };
  });
}
