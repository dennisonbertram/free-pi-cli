// Browser side of the local web UI API.
import type {
  AgentState,
  Bootstrap,
  ExtensionUiRequest,
  ModelOption,
  ProjectSummary,
  ServerMessage,
  SessionSummary,
} from "../../../src/webui/protocol";

export type { AgentState, Bootstrap, ExtensionUiRequest, ModelOption, ProjectSummary, ServerMessage, SessionSummary };

export interface FileEntry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  mtime: number;
  blocked?: boolean;
}

export interface DirectoryListing {
  root: string;
  path: string;
  parent: string | null;
  entries: FileEntry[];
}

export interface FileContent {
  path: string;
  size: number;
  mtime: number;
  binary: boolean;
  truncated: boolean;
  text: string;
}

export type TerminalChunk =
  | { kind: "ready"; id: string; shell: string; cwd: string; cols: number; rows: number; pty: boolean }
  | { kind: "data"; data: string }
  | { kind: "exit"; code: number | null; signal: string | null };

export class ApiError extends Error {}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof (body as { error: unknown }).error === "string"
        ? (body as { error: string }).error
        : `Request failed (${response.status})`;
    throw new ApiError(message);
  }
  return body as T;
}

export const api = {
  bootstrap: (cwd?: string) => request<Bootstrap>(`/api/bootstrap${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`),
  projects: () => request<{ projects: Bootstrap["projects"] }>("/api/projects"),
  sessions: (cwd: string) => request<{ cwd: string; sessions: SessionSummary[] }>(`/api/sessions?cwd=${encodeURIComponent(cwd)}`),
  createSession: (cwd: string) => request<{ session: SessionSummary; state: AgentState | null }>("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ cwd }),
  }),
  messages: (id: string, cwd: string) =>
    request<{ messages: unknown[]; live: boolean }>(`/api/sessions/${encodeURIComponent(id)}/messages?cwd=${encodeURIComponent(cwd)}`),
  send: (id: string, cwd: string, text: string, images: { data: string; mimeType: string }[]) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: JSON.stringify({ cwd, text, images }),
    }),
  abort: (id: string) => request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/abort`, { method: "POST", body: "{}" }),
  rename: (id: string, cwd: string, name: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ cwd, name }),
    }),
  remove: (id: string, cwd: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}?cwd=${encodeURIComponent(cwd)}`, { method: "DELETE" }),
  setModel: (id: string, cwd: string, provider: string, modelId: string) =>
    request<{ state: AgentState | null }>(`/api/sessions/${encodeURIComponent(id)}/model`, {
      method: "POST",
      body: JSON.stringify({ cwd, provider, modelId }),
    }),
  setThinking: (id: string, cwd: string, level: string) =>
    request<{ ok: boolean; state: AgentState | null }>(`/api/sessions/${encodeURIComponent(id)}/thinking`, {
      method: "POST",
      body: JSON.stringify({ cwd, level }),
    }),
  compact: (id: string, cwd: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/compact?cwd=${encodeURIComponent(cwd)}`, {
      method: "POST",
      body: "{}",
    }),
  files: (cwd: string, path: string) =>
    request<DirectoryListing>(`/api/files?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`),
  fileContent: (cwd: string, path: string) =>
    request<FileContent>(`/api/files/content?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`),
  openTerminal: (cwd: string, cols: number, rows: number) =>
    request<{ id: string; shell: string; cwd: string; cols: number; rows: number; pty: boolean }>("/api/terminal", {
      method: "POST",
      body: JSON.stringify({ cwd, cols, rows }),
    }),
  terminalInput: (id: string, data: string) =>
    request<{ ok: boolean }>(`/api/terminal/${encodeURIComponent(id)}/input`, { method: "POST", body: JSON.stringify({ data }) }),
  terminalResize: (id: string, cols: number, rows: number) =>
    request<{ ok: boolean }>(`/api/terminal/${encodeURIComponent(id)}/resize`, { method: "POST", body: JSON.stringify({ cols, rows }) }),
  closeTerminal: (id: string) => request<{ ok: boolean }>(`/api/terminal/${encodeURIComponent(id)}`, { method: "DELETE" }),
  extensionUi: (id: string, response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/extension-ui`, {
      method: "POST",
      body: JSON.stringify(response),
    }),
};

/** Subscribe to a session's event stream. Returns a disconnect function. */
export function subscribe(sessionId: string, cwd: string, onMessage: (message: ServerMessage) => void, onError: (error: Error) => void): () => void {
  const source = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events?cwd=${encodeURIComponent(cwd)}`);
  source.onmessage = (event) => {
    try {
      onMessage(JSON.parse(event.data) as ServerMessage);
    } catch {
      // Ignore malformed frames rather than tearing down the stream.
    }
  };
  source.onerror = () => {
    onError(new Error("Lost connection to the local agent."));
  };
  return () => source.close();
}

/** Subscribe to a shell's output stream. Returns a disconnect function. */
export function subscribeTerminal(id: string, onChunk: (chunk: TerminalChunk) => void, onError: (error: Error) => void): () => void {
  const source = new EventSource(`/api/terminal/${encodeURIComponent(id)}/stream`);
  source.onmessage = (event) => {
    try {
      onChunk(JSON.parse(event.data) as TerminalChunk);
    } catch {
      // Ignore malformed frames.
    }
  };
  source.onerror = () => onError(new Error("Lost the terminal stream."));
  return () => source.close();
}
