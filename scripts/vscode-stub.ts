// Minimal stand-in for the `vscode` module, so host code (store, attachments) runs under plain Node in scripts/e2e.ts.
import * as fs from "fs/promises";
import { pathToFileURL, fileURLToPath } from "url";

export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) };
  };
  fire(e: T) {
    for (const l of this.listeners) l(e);
  }
  dispose() {
    this.listeners = [];
  }
}

export class Uri {
  constructor(public scheme: string, public path: string) {}
  get fsPath() {
    return this.path;
  }
  static file(p: string) {
    return new Uri("file", p);
  }
  static parse(s: string) {
    return s.startsWith("file:") ? new Uri("file", fileURLToPath(s)) : new Uri(s.slice(0, s.indexOf(":")), s.slice(s.indexOf(":") + 1));
  }
  toString() {
    return this.scheme === "file" ? pathToFileURL(this.path).toString() : `${this.scheme}:${this.path}`;
  }
}

export enum FileType {
  File = 1,
  Directory = 2,
}

export const workspace = {
  fs: {
    async stat(u: Uri) {
      const st = await fs.stat(u.fsPath);
      return { type: st.isDirectory() ? FileType.Directory : FileType.File, size: st.size };
    },
  },
};

/** Settings for tests: set `configValues["opencodeVsc.serverMode"] = "window"` etc. */
export const configValues: Record<string, unknown> = {};
(workspace as any).getConfiguration = (section: string) => ({
  get: <T>(key: string, def?: T): T => (`${section}.${key}` in configValues ? (configValues[`${section}.${key}`] as T) : (def as T)),
});
(workspace as any).workspaceFolders = [];

export const window = {
  showWarningMessage: async (..._args: unknown[]) => undefined,
  showErrorMessage: async (..._args: unknown[]) => undefined,
};
