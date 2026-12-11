import * as esbuild from "esbuild";
const watch = process.argv.includes("--watch");
const common = { bundle: true, sourcemap: true, minify: !watch, logLevel: "info" };
const ctxs = await Promise.all([
  esbuild.context({ ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js",
    platform: "node", format: "cjs", target: "node20", external: ["vscode", "bufferutil", "utf-8-validate"] }),
  esbuild.context({ ...common, entryPoints: ["webview/main.tsx"], outfile: "dist/webview.js",
    platform: "browser", format: "iife", target: "es2022", jsx: "automatic", jsxImportSource: "preact",
    loader: { ".css": "css", ".woff2": "file", ".woff": "empty", ".ttf": "empty" } }),
]);
if (watch) { await Promise.all(ctxs.map((c) => c.watch())); }
else { await Promise.all(ctxs.map((c) => c.rebuild())); await Promise.all(ctxs.map((c) => c.dispose())); }
