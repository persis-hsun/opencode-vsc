// Hosts an MCP server *inside the extension* and attaches it to opencode through the
// experimental client-mcp WebSocket (GET /api/experimental/client-mcp?name=...).
// The model sees these tools as `ide_*` and can call them like any other MCP tool.
// This is how the model spawns worktree subagents (Claude Code's `isolation: "worktree"`).
import * as path from "path";
import * as vscode from "vscode";
import WebSocket from "ws";
import type { OpencodeClient } from "./client";
import type { WorktreeAgents } from "./worktrees";

interface Tool {
  name: string;
  description: string;
  inputSchema: any;
  run(args: any, meta: any): Promise<string>;
}

export class ClientMcpBridge implements vscode.Disposable {
  private ws?: WebSocket;
  private closed = false;
  private retry?: NodeJS.Timeout;
  private tools: Tool[];

  constructor(
    private client: OpencodeClient,
    private agents: WorktreeAgents,
    private activeSession: () => string | undefined,
    private log: vscode.OutputChannel,
    private name = "ide",
  ) {
    this.tools = this.buildTools();
  }

  connect() {
    if (this.closed) return;
    const url = this.client.url("/api/experimental/client-mcp", { name: this.name }).replace(/^http/, "ws");
    const ws = new WebSocket(url, { headers: { authorization: this.client.authHeader } });
    this.ws = ws;
    ws.on("open", () => this.log.appendLine(`[mcp] client MCP "${this.name}" connected`));
    ws.on("message", (raw) => void this.onMessage(String(raw)));
    ws.on("error", (e) => this.log.appendLine(`[mcp] error: ${e.message}`));
    ws.on("close", (code) => {
      this.log.appendLine(`[mcp] closed (${code})`);
      if (!this.closed) this.retry = setTimeout(() => this.connect(), 2000);
    });
  }

  private send(msg: unknown) {
    this.ws?.send(JSON.stringify(msg));
  }

  private async onMessage(raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined || !method) return; // notifications / responses: ignore
    try {
      const result = await this.dispatch(method, params ?? {});
      this.send({ jsonrpc: "2.0", id, result });
    } catch (e: any) {
      this.send({ jsonrpc: "2.0", id, error: { code: -32603, message: e?.message ?? String(e) } });
    }
  }

  private async dispatch(method: string, params: any): Promise<any> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: params.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "opencode-vsc-ide", version: "0.1.0" },
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: this.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
      case "tools/call": {
        const tool = this.tools.find((t) => t.name === params.name);
        if (!tool) throw new Error(`Unknown tool ${params.name}`);
        this.log.appendLine(`[mcp] call ${params.name} meta=${JSON.stringify(params._meta ?? {})}`);
        try {
          const text = await tool.run(params.arguments ?? {}, params._meta ?? {});
          return { content: [{ type: "text", text }] };
        } catch (e: any) {
          return { content: [{ type: "text", text: `Error: ${e?.message ?? e}` }], isError: true };
        }
      }
      default:
        throw new Error(`Method not found: ${method}`);
    }
  }

  private buildTools(): Tool[] {
    return [
      {
        name: "spawn_worktree_agent",
        description:
          "Start a background subagent in its own isolated git worktree and branch. Use for independent, " +
          "parallelizable implementation tasks that should not touch the current working tree. Returns immediately; " +
          "the subagent's final summary is delivered back to you as a background result when it finishes. " +
          "The user reviews and merges the branch.",
        inputSchema: {
          type: "object",
          properties: {
            task: { type: "string", description: "Complete, self-contained instructions. The subagent has no access to this conversation." },
            name: { type: "string", description: "Short kebab-case name for the branch/worktree." },
            agent: { type: "string", description: "opencode agent id to run (default: build)." },
          },
          required: ["task"],
        },
        run: async (args, meta) => {
          // opencode 2.5 identifies the calling session in _meta["ai.opencode/sessionID"].
          const parentID = meta?.["ai.opencode/sessionID"] ?? this.activeSession();
          const a = await this.agents.spawn({ task: args.task, name: args.name, agent: args.agent, parentID });
          return `Spawned worktree agent "${a.name}" (session ${a.sessionID}) on branch ${a.branch} at ${a.worktree}. Its result will arrive as a background result.`;
        },
      },
      {
        name: "get_diagnostics",
        description: "Get current compiler/linter diagnostics from the editor (errors and warnings). Optionally for one file.",
        inputSchema: { type: "object", properties: { path: { type: "string", description: "Absolute or workspace-relative file path." } } },
        run: async (args) => {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
          const entries = args.path
            ? [[vscode.Uri.file(path.resolve(root, args.path)), vscode.languages.getDiagnostics(vscode.Uri.file(path.resolve(root, args.path)))] as const]
            : vscode.languages.getDiagnostics();
          const lines: string[] = [];
          for (const [uri, diags] of entries)
            for (const d of diags) {
              if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
              const sev = d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning";
              lines.push(`${vscode.workspace.asRelativePath(uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} ${sev}: ${d.message}${d.source ? ` [${d.source}]` : ""}`);
            }
          return lines.length ? lines.slice(0, 300).join("\n") : "No errors or warnings.";
        },
      },
      {
        name: "get_editor_context",
        description: "Get the user's open editor tabs, the active file, and the current selection.",
        inputSchema: { type: "object", properties: {} },
        run: async () => {
          const ed = vscode.window.activeTextEditor;
          const tabs = vscode.window.tabGroups.all
            .flatMap((g) => g.tabs)
            .map((t) => (t.input instanceof vscode.TabInputText ? vscode.workspace.asRelativePath(t.input.uri) : undefined))
            .filter(Boolean);
          let out = `Open tabs:\n${tabs.join("\n") || "(none)"}\n`;
          if (ed) {
            out += `\nActive: ${ed.document.uri.fsPath} (line ${ed.selection.active.line + 1})\n`;
            if (!ed.selection.isEmpty)
              out += `Selection (lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}):\n${ed.document.getText(ed.selection)}\n`;
          }
          return out;
        },
      },
    ];
  }

  dispose() {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.ws?.close();
  }
}
