// Shared between extension host and webview. Keep it plain data (JSON-serializable).

export type ToolStatus = "pending" | "running" | "success" | "error";

export type Item =
  | { kind: "user"; id: string; text: string; time: number; files?: AttachmentView[] }
  | { kind: "text"; id: string; text: string; streaming: boolean }
  | { kind: "reasoning"; id: string; text: string; streaming: boolean }
  /** Context compaction: `text` is the summary (streams in while running). */
  | { kind: "compaction"; id: string; status: "running" | "done" | "failed"; reason?: "auto" | "manual"; text: string; error?: string }
  | {
      kind: "tool";
      id: string;
      name: string;
      input: any;
      inputText?: string;
      status: ToolStatus;
      output?: string;
      error?: string;
      metadata?: any;
    }
  | { kind: "permission"; id: string; action: string; resources: string[]; message?: string; save?: string[]; state: "pending" | "once" | "always" | "reject" }
  | {
      kind: "form";
      id: string;
      title: string;
      fields: FormField[];
      /** "question" for the question tool; other kinds come from plugins/integrations. */
      formKind?: string;
      /** Tool call that raised it (its card is hidden while the form is shown). */
      toolID?: string;
      state: "pending" | "answered" | "cancelled";
      answer?: FormAnswer;
    }
  | {
      /** A subagent's report delivered back to this session (`<background-result kind="subagent">`). */
      kind: "subagentResult";
      id: string;
      childID: string;
      agent?: string;
      state?: string;
      description?: string;
      text: string;
    }
  | {
      /** A background job's result delivered to the session (`<background-result kind="shell">` etc.). */
      kind: "jobResult";
      id: string;
      jobKind: string;
      jobID?: string;
      state?: string;
      title: string;
      text: string;
      exit?: number;
    }
  | { kind: "notice"; id: string; level: "info" | "error"; text: string };

/** A subagent as configured in opencode.json (`agents.<id>`), plus what the server reports. */
export interface AgentConfigView {
  id: string;
  name: string;
  /** opencode's own subagent (general, explore): can be reset, not deleted. */
  builtIn: boolean;
  /** Has an entry in the config file. */
  inConfig: boolean;
  /** Where it's defined: opencode.json, or a markdown file in an agent(s)/ directory. */
  source: "json" | "markdown";
  /** The file an edit is written to. */
  file?: string;
  /** The file can't be written (e.g. owned by another user). */
  readOnly?: boolean;
  /** The server's description (built-in text when the config doesn't set one). */
  effectiveDescription?: string;
  /** "providerID/modelID"; unset = same model as the main agent. */
  model?: string;
  variant?: string;
  description?: string;
  system?: string;
  mode?: "subagent" | "all";
  steps?: number;
  color?: string;
  hidden?: boolean;
  disabled?: boolean;
  /** Permission rules in the entry (kept as-is; not editable here). */
  permissionRules: number;
}

export type AgentConfigEdit = Omit<AgentConfigView, "name" | "builtIn" | "inConfig" | "effectiveDescription" | "permissionRules" | "source" | "file" | "readOnly">;

/** opencode 2.5 background job (GET /api/experimental/job, experimental.job.updated). */
export interface JobView {
  id: string;
  kind: string;
  sessionID: string;
  status: "running" | "completed" | "error" | "cancelled";
  title: string;
  started: number;
  completed?: number;
  /** Subagent jobs: the child session to open. */
  childSessionID?: string;
}

/** A file queued in the composer. `uri` is a server-side file: URL or a data: URL (pasted/dropped from outside). */
export interface Attachment {
  name: string;
  mime: string;
  uri: string;
  size?: number;
}

/** An attachment shown on a sent message. Images have a `thumbID`; fetch the data with "getThumb". */
export interface AttachmentView {
  name: string;
  mime: string;
  path?: string;
  thumbID?: string;
}

/** opencode 2.5 Form.Field (the question tool sends string/multiselect fields with options). */
export interface FormOption {
  value: string;
  label: string;
  description?: string;
}
export interface FormField {
  key: string;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: { key: string; op: "eq" | "neq"; value: string | number | boolean }[];
  options?: FormOption[];
  /** Allows a free-text answer besides the options ("Other"). */
  custom?: boolean;
  placeholder?: string;
  default?: any;
  minimum?: number | string;
  maximum?: number | string;
  minItems?: number;
  maxItems?: number;
  url?: string;
}
export type FormValue = string | number | boolean | string[];
export type FormAnswer = Record<string, FormValue>;

export interface SessionSummary {
  id: string;
  title: string;
  agent?: string;
  parentID?: string;
  directory: string;
  updated: number;
  busy: boolean;
}

export interface SessionView {
  id: string;
  title: string;
  directory: string;
  parentID?: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  busy: boolean;
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  /** Current context size in tokens (from the last finished step). */
  context?: number;
  /** Index into items where the last compaction happened. */
  compactedAt?: number;
  /** A context compaction is running. */
  compacting?: boolean;
  items: Item[];
  children: SessionSummary[];
}

/** A node in the subagent tree of the tab's session (the root is the session itself). */
export interface AgentNode {
  id: string;
  title: string;
  agent?: string;
  busy: boolean;
  /** Not generating, but a background job it started (shell, subagent) is still running, so its final reply is still to come. */
  waiting?: boolean;
  /** Its last run failed (Session.Info.outcome). */
  failed?: boolean;
  /** Current context size in tokens (unknown until its history is loaded or a step finishes). */
  context?: number;
  /** Its model, for the context limit. */
  model?: { providerID: string; id: string };
  updated: number;
  directory: string;
  /** Set for agents spawned into a git worktree. */
  branch?: string;
  worktreeState?: string;
  children: AgentNode[];
}

export interface ModelOption {
  providerID: string;
  id: string;
  name: string;
  variants: string[];
  /** Usable context window in tokens, when the catalog knows it: the input limit when the model has
   *  one (and it is smaller), as opencode 2.6 measures compaction against it. */
  context?: number;
  /** Input modalities (e.g. ["text", "image"]), when the catalog knows them. */
  input?: string[];
}

export interface Ownership {
  /**
   * owner: this tab drives the session. other: another endpoint does (read-only here).
   * none: nobody does. checking: the tab is still loading/claiming the session (no banner).
   */
  state: "owner" | "other" | "none" | "checking";
  ownerLabel?: string;
  /** Why the state changed, e.g. "Taken over by …". */
  note?: string;
}
export interface AgentOption {
  id: string;
  name: string;
  mode: string;
  description?: string;
}

/** A suggestion for a slash command's argument (e.g. a directory for /cd). */
export interface Completion {
  /** Full argument text to insert. */
  value: string;
  label: string;
  description?: string;
  /** Picking it keeps the menu open (e.g. a directory you can descend into). */
  partial?: boolean;
}

export interface SlashCommand {
  name: string;
  description: string;
  aliases?: string[];
  /** Takes free-text arguments after the name. */
  args?: boolean;
  run: "ui" | "host" | "server" | "cli";
  source: "cli" | "server" | "extension";
}

/** Full tab state, as the webview uses it. */
export interface StateMessage {
  type: "state";
  connected: boolean;
  serverVersion?: string;
  error?: string;
  sessions: SessionSummary[];
  active?: SessionView;
  models: ModelOption[];
  /** Recently used models, most recent first, shared with the opencode TUI. May name models not in `models`. */
  recentModels: { providerID: string; id: string }[];
  agents: AgentOption[];
  /** The model (and effort) a new session uses; opencode's default once the tab has a session. */
  defaultModel?: { providerID: string; id: string; variant?: string };
  commands: SlashCommand[];
  ownership: Ownership;
  /** Subagent tree rooted at the tab's session. */
  agentTree?: AgentNode;
  /** Subagent transcript being viewed inside this tab (without changing ownership). */
  viewing?: SessionView;
  /** Agent chosen before the tab has a session (used when the first message creates it). */
  pendingAgent?: string;
  /** This tab's endpoint token; the webview persists it so ownership survives reloads. */
  panelToken: string;
  /** Open workspace folders (server paths), to flag attachments from elsewhere. */
  workspaceDirs: string[];
  /** Server user's home directory, for abbreviating paths as ~. */
  home: string;
  /** Background jobs of the tab's session and its subagents (running, and recently finished). */
  jobs: JobView[];
}

/**
 * Tab state on the wire: transcripts carry only what changed since the previous message to the
 * same webview, and the rarely changing lists are left out when unchanged (see stateDelta.ts).
 */
export type SessionViewWire = Omit<SessionView, "items"> & { items?: Item[]; patch?: { ids: string[]; changed: Item[] } };
export type StateWire = Omit<StateMessage, "active" | "viewing" | "sessions" | "models" | "agents" | "commands"> & {
  seq: number;
  active?: SessionViewWire;
  viewing?: SessionViewWire;
  sessions?: SessionSummary[];
  models?: ModelOption[];
  agents?: AgentOption[];
  commands?: SlashCommand[];
};

export type HostToWebview =
  | StateWire
  | { type: "scrollTo"; id: string }
  | { type: "completions"; name: string; arg: string; items: Completion[] }
  | { type: "openFind" }
  | { type: "attachments"; files: Attachment[]; errors?: string[] }
  | { type: "thumb"; id: string; uri?: string }
  | { type: "agentConfig"; path?: string; agents?: AgentConfigView[]; error?: string }
  | { type: "agentConfigSaved"; path?: string; error?: string };

export type WebviewToHost =
  | { type: "ready" }
  | { type: "send"; text: string; files?: Attachment[] }
  /** Open the host's file picker; replies with "attachments". */
  | { type: "pickFiles" }
  /** Resolve URIs dropped from the Explorer/editor (possibly vscode-remote:) to attachments. */
  | { type: "resolveUris"; uris: string[] }
  | { type: "getThumb"; id: string }
  /** Move the session's running foreground tools to the background. */
  | { type: "background" }
  | { type: "cancelJob"; id: string }
  | { type: "getAgentConfig" }
  /** Load the subagents' histories so the diagram can show their context sizes. */
  | { type: "loadAgentContexts" }
  /** Write subagent edits into the config file, then reload; replies "agentConfigSaved". */
  | { type: "saveAgentConfig"; edits: AgentConfigEdit[]; removed: string[] }
  | { type: "slash"; name: string; args: string }
  | { type: "takeOver" }
  | { type: "viewSession"; id?: string }
  | { type: "deleteSession"; id: string }
  | { type: "rename"; title: string }
  | { type: "interruptSession"; id: string }
  | { type: "complete"; name: string; arg: string }
  | { type: "interrupt" }
  | { type: "newSession" }
  | { type: "selectSession"; id: string }
  | { type: "formReply"; sessionID: string; formID: string; answer: FormAnswer }
  | { type: "formCancel"; sessionID: string; formID: string }
  | { type: "openExternal"; url: string }
  | { type: "permission"; sessionID: string; requestID: string; decision: "once" | "always" | "reject" }
  /** `variant` is the reasoning effort (e.g. "high"); omitted/null uses the model's default. */
  | { type: "setModel"; providerID: string; id: string; variant?: string | null }
  | { type: "setAgent"; id: string }
  | { type: "openFile"; path: string; line?: number }
  | { type: "openDiff"; path: string }
  | { type: "spawnWorktreeAgent"; task: string }
  | { type: "compact" };
