// Markdown → HTML for assistant messages: CommonMark + GFM tables/strikethrough, KaTeX math,
// highlight.js code. Raw HTML in model output is escaped (html: false), so the result is safe to
// inject; KaTeX runs with trust: false.
import MarkdownIt from "markdown-it";
import katexPlugin from "@vscode/markdown-it-katex";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import cmake from "highlight.js/lib/languages/cmake";
import llvm from "highlight.js/lib/languages/llvm";
import x86asm from "highlight.js/lib/languages/x86asm";

const langs: Record<string, any> = { bash, c, cpp, css, diff, go, ini, java, javascript, json, makefile, markdown, python, rust, shell, sql, typescript, xml, yaml, cmake, llvm, x86asm };
for (const [name, def] of Object.entries(langs)) hljs.registerLanguage(name, def);
const aliases: Record<string, string> = {
  sh: "bash", zsh: "bash", console: "shell", js: "javascript", jsx: "javascript", mjs: "javascript", ts: "typescript", tsx: "typescript",
  py: "python", rs: "rust", "c++": "cpp", cc: "cpp", h: "c", hpp: "cpp", cu: "cpp", cuda: "cpp", hip: "cpp", cl: "c",
  yml: "yaml", toml: "ini", html: "xml", svg: "xml", md: "markdown", patch: "diff", ll: "llvm", asm: "x86asm", ptx: "x86asm", make: "makefile",
};

const COPY_ICON = `<svg class="ic-copy" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5"/></svg>`;
const CHECK_ICON = `<svg class="ic-check" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3 3 7-7"/></svg>`;

const escape = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);

const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: false,
  breaks: false,
  highlight(code, info) {
    const lang = aliases[info.toLowerCase()] ?? info.toLowerCase();
    let body = escape(code);
    if (lang && hljs.getLanguage(lang)) {
      try {
        body = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      } catch {}
    }
    const label = info ? `<span class="code-lang">${escape(info)}</span>` : "";
    return `<pre class="code"><div class="code-head">${label}<button class="code-copy" title="Copy code" aria-label="Copy code">${COPY_ICON}${CHECK_ICON}</button></div><code class="hljs">${body}</code></pre>`;
  },
});
md.use(katexPlugin as any, { throwOnError: false, trust: false, strict: "ignore", output: "html" });

// Task lists: "- [ ] x" / "- [x] x" → checkboxes.
md.core.ruler.after("inline", "tasklists", (state: any) => {
  const toks = state.tokens;
  for (let i = 2; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== "inline" || toks[i - 1].type !== "paragraph_open" || toks[i - 2].type !== "list_item_open") continue;
    const m = /^\[([ xX])\]\s+/.exec(t.content);
    if (!m || !t.children?.length || t.children[0].type !== "text") continue;
    t.children[0].content = t.children[0].content.replace(/^\[[ xX]\]\s+/, "");
    const box = new state.Token("html_inline", "", 0);
    box.content = `<input type="checkbox" disabled${m[1] !== " " ? " checked" : ""}> `;
    t.children.unshift(box);
    toks[i - 2].attrJoin("class", "task");
  }
});

// Links open through the extension host (see click handler); keep the target visible on hover.
const defaultLink = md.renderer.rules.link_open ?? ((tokens: any, idx: number, opts: any, _env: any, self: any) => self.renderToken(tokens, idx, opts));
md.renderer.rules.link_open = (tokens: any, idx: number, opts: any, env: any, self: any) => {
  const href = tokens[idx].attrGet("href") ?? "";
  tokens[idx].attrSet("title", href);
  return defaultLink(tokens, idx, opts, env, self);
};

/**
 * Models often write LaTeX with \( \) and \[ \] (GLM, GPT) instead of $ / $$. Convert those to
 * dollar delimiters outside code so the KaTeX plugin picks them up.
 */
export function normalizeMath(src: string): string {
  // Split out fenced code blocks and inline code spans; only touch the prose in between.
  const parts = src.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body) => `\n$$\n${body.trim()}\n$$\n`)
      .replace(/\\\(([\s\S]+?)\\\)/g, (_m, body) => `$${body.trim()}$`);
  }
  return parts.join("");
}

const cache = new Map<string, string>();
export function renderMarkdown(src: string): string {
  const hit = cache.get(src);
  if (hit !== undefined) return hit;
  let html: string;
  try {
    html = md.render(normalizeMath(src));
  } catch {
    html = `<p>${escape(src)}</p>`;
  }
  if (cache.size > 500) cache.clear();
  cache.set(src, html);
  return html;
}
