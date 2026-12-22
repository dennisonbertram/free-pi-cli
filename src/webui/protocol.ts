// Wire types shared by the web UI server and the browser app. The browser
// bundle cannot import the pi SDK, so everything it needs is declared here as
// plain JSON shapes.

export interface ModelOption {
  provider: string;
  id: string;
  name: string;
  /** Server catalog labels; absent on older servers. */
  access?: "free_unlimited" | "free" | "premium_only";
  section?: string;
  usage?: string | null;
  unavailable?: boolean;
  healthy?: boolean;
}

export interface SessionSummary {
  id: string;
  cwd: string;
  /** Custom name set by the user (pi `session_info` entry). */
  name?: string;
  /** Name when set, else the first user message, else "New chat". */
  title: string;
  /** First ~160 characters of the conversation, for the sidebar row. */
  preview: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** An agent process is attached to this session right now. */
  live: boolean;
  /** The attached agent is mid-turn. */
  running: boolean;
}

export interface ProjectSummary {
  cwd: string;
  sessionCount: number;
  lastActive: number;
}

export interface AgentState {
  sessionId: string;
  sessionName?: string;
  sessionFile?: string;
  model?: { provider: string; id: string; name?: string };
  thinkingLevel?: string;
  /** Levels the current model accepts, straight from the runtime; unsupported picks are clamped. */
  thinkingLevels?: string[];
  isStreaming: boolean;
  isCompacting?: boolean;
  messageCount: number;
  pendingMessageCount?: number;
}

export interface Bootstrap {
  version: string;
  cwd: string;
  signedIn: boolean;
  /** Set when the stored credentials could not be read at all. */
  authError?: string;
  models: ModelOption[];
  model?: string;
  thinkingLevel?: string;
  projects: ProjectSummary[];
  sessions: SessionSummary[];
  baseUrl: string;
}

/** Extension dialogs surfaced by pi over the RPC protocol. */
export type ExtensionUiRequest =
  | { type: "extension_ui_request"; id: string; method: "select"; title: string; options: string[]; timeout?: number }
  | { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
  | { type: "extension_ui_request"; id: string; method: "input"; title: string; placeholder?: string; timeout?: number }
  | { type: "extension_ui_request"; id: string; method: "editor"; title: string; prefill?: string }
  | { type: "extension_ui_request"; id: string; method: "notify"; message: string; notifyType?: "info" | "warning" | "error" }
  | { type: "extension_ui_request"; id: string; method: "setStatus"; statusKey: string; statusText: string | undefined }
  | { type: "extension_ui_request"; id: string; method: "setWidget"; widgetKey: string; widgetLines: string[] | undefined }
  | { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
  | { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string };

/** Everything the server pushes down a session's event stream. */
export type ServerMessage =
  | { kind: "booting"; sessionId: string }
  | { kind: "ready"; session: SessionSummary; state: AgentState }
  | { kind: "state"; state: AgentState }
  | { kind: "session"; session: SessionSummary }
  | { kind: "event"; event: Record<string, unknown> }
  | { kind: "extension_ui"; request: ExtensionUiRequest }
  | { kind: "host_log"; line: string }
  | { kind: "exit"; code: number | null; signal: string | null; message?: string }
  | { kind: "error"; message: string };

export const DEFAULT_PORT = 4317;
