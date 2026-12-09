// Locating the opencode binary and checking its version (no vscode dependency).
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface PinnedVersion {
  version: string;
  range: string;
}

export function resolveBinary(configured: string): string {
  if (configured) return configured;
  const candidates = [
    ...(process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, "opencode")),
    path.join(os.homedir(), ".opencode", "bin", "opencode"),
  ];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      /* next */
    }
  }
  throw new Error("opencode binary not found. Set opencodeVsc.binaryPath or install opencode.");
}

export function binaryVersion(bin: string): string {
  const out = cp.execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 15000 });
  const m = out.match(/(\d+\.\d+\.\d+)/);
  if (!m) throw new Error(`Could not parse opencode version from: ${out.trim()}`);
  return m[1];
}

/** Supports "~X.Y.Z" (same minor, patch >= Z), "^X.Y.Z" (same major) and exact "X.Y.Z". */
export function satisfies(version: string, range: string): boolean {
  const parse = (v: string) => v.replace(/^[~^]/, "").split(".").map((n) => parseInt(n, 10));
  const [a, b, c] = parse(version);
  const [x, y, z] = parse(range);
  if (range.startsWith("~")) return a === x && b === y && c >= z;
  if (range.startsWith("^")) return a === x && (b > y || (b === y && c >= z));
  return a === x && b === y && c === z;
}
