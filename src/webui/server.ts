// Local HTTP API + event stream for the web UI.
//
// The browser never talks to the model provider directly: it asks this server,
// which owns the agent processes and the stored credentials. Everything is
// bound to loopback by default and only same-origin JSON requests are accepted,
// so a random web page cannot drive a local agent.
import { statSync } from "node:fs";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AgentManager } from "./agent-manager";
import type { AgentProcess } from "./agent-process";
import { loadCredentials } from "../credentials";
import { splitCatalogModels, PROVIDER_NAME, DEFENSE_PROVIDER_NAME, PRIVATE_PROVIDER_NAME } from "../provider";
import { checkClientVersion } from "../update-check";
import { readDefaultModel } from "../default-model";
import { CLI_VERSION } from "../version";
import {
  deleteSession,
  isDirectory,
  listFolderSessions,
  listProjects,
  readSessionMessages,
  renameSession,
  toSummary,
} from "./sessions";
import { FileAccessError, listDirectory, readTextFile } from "./files";
import { readAsset } from "./static";
import { TerminalManager, type TerminalSession } from "./terminal";
import type { AgentState, Bootstrap, ExtensionUiRequest, ModelOption, ServerMessage, SessionSummary } from "./protocol";
import type { HostCommand } from "./agent-process";

export interface WebUiServerOptions {
  cwd: string;
  agentDir: string;
  baseUrl: string;
  credentialsPath: string;
  assetsDir: string;
  host: HostCommand;
  version?: string;
  /** Test seam: replaces the real host spawner. */
  manager?: AgentManager;
  /** Test seam: replaces the shell spawner. */
  terminals?: TerminalManager;
  idleTimeoutMs?: number;
  log?: (line: string) => void;
}

export interface WebUiServer {
  server: Server;
  manager: AgentManager;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const CATALOG_TTL_MS = 60_000;
const SSE_HEARTBEAT_MS = 15_000;

/** Cache buster for the app bundle: version plus the bundle's own mtime. */
function assetVersion(assetsDir: string, version: string): string {
  try {
    return `${version}-${Math.round(statSync(join(assetsDir, "assets", "app.js")).mtimeMs).toString(36)}`;
  } catch {
    return version;
  }
}

export function createWebUiServer(options: WebUiServerOptions): WebUiServer {
  const version = options.version ?? CLI_VERSION;
  const bundleVersion = assetVersion(options.assetsDir, version);
  const log = options.log ?? (() => {});
  const manager =
    options.manager ??
    new AgentManager({
      agentDir: options.agentDir,
      baseUrl: options.baseUrl,
      host: options.host,
      ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
      onLog: (line) => log(`[agent] ${line}`),
    });

  const terminals =
    options.terminals ??
    new TerminalManager({
      idleTimeoutMs: options.idleTimeoutMs,
      onLog: (line) => log(line),
    });

  let catalog: { at: number; models: ModelOption[]; serverDefault?: string } | undefined;

  /**
   * The model a new chat runs: the saved default while the catalog still lists it, else the
   * server's `default_model`, else the first available model. Same order launchPiRpc applies, so
   * the picker never names a model the chat will not use. The server's `model` field is display
   * text ("DeepSeek V4 Flash"), not an id, so it is never used here.
   */
  function defaultModelId(models: ModelOption[], serverDefault: string | undefined): string | undefined {
    const inCatalog = (id: string | undefined) =>
      id !== undefined && models.some((model) => model.id === id && !model.unavailable);
    const saved = readDefaultModel(options.agentDir);
    if (saved && inCatalog(saved.model)) return saved.model;
    // A saved model outside the catalog is a model on the user's own key, which pi keeps.
    if (saved && !models.some((model) => model.provider === saved.provider)) return saved.model;
    if (inCatalog(serverDefault)) return serverDefault;
    return (models.find((model) => !model.unavailable) ?? models[0])?.id;
  }

  async function loadCatalog(jwt: string | null): Promise<{ models: ModelOption[]; model?: string }> {
    if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) {
      const model = defaultModelId(catalog.models, catalog.serverDefault);
      return { models: catalog.models, ...(model ? { model } : {}) };
    }
    const check = await checkClientVersion(options.baseUrl, version, fetch, jwt).catch(() => undefined);
    const rows = check?.models ?? [];
    const groups = splitCatalogModels(
      rows.map((row) => ({ ...row, name: row.name ?? row.id })) as Parameters<typeof splitCatalogModels>[0],
    );
    const option = (model: (typeof groups.main)[number], provider: string): ModelOption => ({
      provider,
      id: model.id,
      name: model.display_name ?? model.name,
      ...(model.access ? { access: model.access } : {}),
      ...(model.section ? { section: model.section } : {}),
      ...(model.usage_x !== undefined ? { usage: model.usage_x } : {}),
      ...(model.unavailable !== undefined ? { unavailable: model.unavailable } : {}),
      ...(model.healthy !== undefined ? { healthy: model.healthy } : {}),
    });
    const models: ModelOption[] = [
      ...groups.main.map((model) => option(model, PROVIDER_NAME)),
      ...groups.defense.map((model) => option(model, DEFENSE_PROVIDER_NAME)),
      ...groups.private.map((model) => option(model, PRIVATE_PROVIDER_NAME)),
    ];
    catalog = { at: Date.now(), models, ...(check?.defaultModel ? { serverDefault: check.defaultModel } : {}) };
    const model = defaultModelId(models, check?.defaultModel);
    return { models, ...(model ? { model } : {}) };
  }

  async function authState(): Promise<{ signedIn: boolean; jwt: string | null; authError?: string }> {
    try {
      const credentials = await loadCredentials(options.credentialsPath);
      return { signedIn: Boolean(credentials?.token), jwt: credentials?.token ?? null };
    } catch (error) {
      return { signedIn: false, jwt: null, authError: error instanceof Error ? error.message : String(error) };
    }
  }

  async function summaryFor(cwd: string, agent: AgentProcess): Promise<SessionSummary> {
    const id = agent.sessionId ?? "";
    const running = agent.state?.isStreaming === true;
    const infos = await listFolderSessions(cwd, options.agentDir);
    const info = infos.find((entry) => entry.id === id);
    if (info) return toSummary(info, true, running);
    return {
      id,
      cwd,
      title: agent.state?.sessionName?.trim() || "New chat",
      preview: "",
      createdAt: agent.startedAt,
      updatedAt: Date.now(),
      messageCount: agent.state?.messageCount ?? 0,
      live: true,
      running,
    };
  }

  async function listSessionsWithLive(cwd: string): Promise<SessionSummary[]> {
    const infos = await listFolderSessions(cwd, options.agentDir);
    const summaries = infos.map((info) => toSummary(info, manager.get(info.id) !== undefined, manager.isRunning(info.id)));
    for (const live of manager.liveSessions()) {
      if (summaries.some((summary) => summary.id === live.sessionId)) continue;
      const agent = manager.get(live.sessionId);
      if (!agent || agent.cwd !== cwd) continue;
      summaries.push(await summaryFor(cwd, agent));
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function applyEvent(agent: AgentProcess, event: Record<string, unknown>): boolean {
    const state = agent.state;
    if (!state) return false;
    let changed = false;
    switch (event.type) {
      case "agent_start":
        if (!state.isStreaming) changed = state.isStreaming = true;
        break;
      case "agent_settled":
        changed = state.isStreaming || state.pendingMessageCount !== 0;
        state.isStreaming = false;
        state.pendingMessageCount = 0;
        break;
      case "thinking_level_changed":
        if (typeof event.level === "string" && event.level !== state.thinkingLevel) {
          state.thinkingLevel = event.level;
          changed = true;
        }
        break;
      case "session_info_changed":
        if (typeof event.name === "string" && event.name) state.sessionName = event.name;
        else delete state.sessionName;
        changed = true;
        break;
      case "compaction_start":
        state.isCompacting = true;
        changed = true;
        break;
      case "compaction_end":
        state.isCompacting = false;
        changed = true;
        break;
      case "message_end":
        state.messageCount += 1;
        break;
      default:
        break;
    }
    return changed;
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (!path.startsWith("/api/")) {
      const asset = await readAsset(options.assetsDir, path === "/" ? "/index.html" : path, bundleVersion);
      if (asset) {
        res.writeHead(asset.status, asset.headers);
        res.end(asset.body);
        return;
      }
      // Single-page app: unknown paths render the app shell.
      const shell = await readAsset(options.assetsDir, "/index.html", bundleVersion);
      if (shell) {
        res.writeHead(200, shell.headers);
        res.end(shell.body);
        return;
      }
      sendJson(res, 404, { error: "The web UI assets are missing. Reinstall free-pi-cli." });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req)) {
      sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
      return;
    }

    if (path === "/api/files" && req.method === "GET") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      try {
        sendJson(res, 200, await listDirectory(cwd, url.searchParams.get("path") ?? ""));
      } catch (error) {
        sendFileError(res, error);
      }
      return;
    }

    if (path === "/api/files/content" && req.method === "GET") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      try {
        sendJson(res, 200, await readTextFile(cwd, url.searchParams.get("path") ?? ""));
      } catch (error) {
        sendFileError(res, error);
      }
      return;
    }

    const terminalRoute = /^\/api\/terminal(?:\/([^/]+))?(?:\/(stream|input|resize))?$/.exec(path);
    if (terminalRoute) {
      const terminalId = terminalRoute[1] ? decodeURIComponent(terminalRoute[1]) : undefined;
      const terminalAction = terminalRoute[2];

      if (!terminalId) {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "Use POST to open a terminal." });
          return;
        }
        const body = await readJson(req);
        const cwd = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
        const session = terminals.create({
          cwd,
          ...(typeof body.cols === "number" ? { cols: body.cols } : {}),
          ...(typeof body.rows === "number" ? { rows: body.rows } : {}),
        });
        sendJson(res, 201, {
          id: session.id,
          shell: session.shell,
          cwd: session.cwd,
          cols: session.cols,
          rows: session.rows,
          pty: session.pty,
        });
        return;
      }

      const session = terminals.get(terminalId);
      if (!session) {
        sendJson(res, 404, { error: "That terminal is closed." });
        return;
      }

      if (!terminalAction && req.method === "DELETE") {
        terminals.kill(terminalId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (terminalAction === "stream" && req.method === "GET") {
        streamTerminal(req, res, session);
        return;
      }

      if (terminalAction === "input" && req.method === "POST") {
        const body = await readJson(req);
        if (typeof body.data !== "string") {
          sendJson(res, 400, { error: "data is required." });
          return;
        }
        session.write(body.data);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (terminalAction === "resize" && req.method === "POST") {
        const body = await readJson(req);
        const size = session.resize(typeof body.cols === "number" ? body.cols : session.cols, typeof body.rows === "number" ? body.rows : session.rows);
        sendJson(res, 200, { ok: true, ...size, applied: false });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const sessionRoute = /^\/api\/sessions\/([^/]+)(\/[a-z-]+)?$/.exec(path);
    const sessionId = sessionRoute?.[1] ? decodeURIComponent(sessionRoute[1]) : undefined;
    const action = sessionRoute?.[2]?.replace(/^\//, "");

    if (path === "/api/health" && req.method === "GET") {
      sendJson(res, 200, { ok: true, version, cwd: options.cwd });
      return;
    }

    if (path === "/api/bootstrap" && req.method === "GET") {
      const auth = await authState();
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      const [{ models, model }, projects, sessions] = await Promise.all([
        loadCatalog(auth.jwt),
        listProjects(options.agentDir),
        listSessionsWithLive(cwd),
      ]);
      const body: Bootstrap = {
        version,
        cwd,
        signedIn: auth.signedIn,
        ...(auth.authError ? { authError: auth.authError } : {}),
        models,
        ...(model ? { model } : {}),
        projects,
        sessions,
        baseUrl: options.baseUrl,
      };
      sendJson(res, 200, body);
      return;
    }

    if (path === "/api/projects" && req.method === "GET") {
      sendJson(res, 200, { projects: await listProjects(options.agentDir) });
      return;
    }

    if (path === "/api/sessions" && req.method === "GET") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      sendJson(res, 200, { cwd, sessions: await listSessionsWithLive(cwd) });
      return;
    }

    if (path === "/api/sessions" && req.method === "POST") {
      const body = await readJson(req);
      const cwd = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
      const resume = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
      if (resume) {
        const agent = await manager.ensure(resume, cwd);
        sendJson(res, 200, { session: await summaryFor(cwd, agent), state: agent.state ?? null });
      } else {
        const agent = await manager.create(cwd);
        sendJson(res, 200, { session: await summaryFor(cwd, agent), state: agent.state ?? null });
      }
      return;
    }

    if (!sessionId) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (!action && req.method === "GET") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      const infos = await listFolderSessions(cwd, options.agentDir);
      const info = infos.find((entry) => entry.id === sessionId);
      if (!info) {
        sendJson(res, 404, { error: "Session not found" });
        return;
      }
      sendJson(res, 200, { session: toSummary(info, manager.get(sessionId) !== undefined, manager.isRunning(sessionId)) });
      return;
    }

    if (!action && req.method === "PATCH") {
      const body = await readJson(req);
      const cwd = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
      const name = typeof body.name === "string" ? body.name : "";
      if (!name.trim()) {
        sendJson(res, 400, { error: "A name is required." });
        return;
      }
      const agent = manager.get(sessionId);
      if (agent && !agent.exited) {
        await agent.request({ type: "set_session_name", name: name.trim() }, 15_000).catch(() => undefined);
      } else if (!(await renameSession(cwd, options.agentDir, sessionId, name))) {
        sendJson(res, 404, { error: "Session not found" });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (!action && req.method === "DELETE") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      await manager.kill(sessionId);
      const removed = await deleteSession(cwd, options.agentDir, sessionId);
      sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: "Session not found" });
      return;
    }

    if (action === "events" && req.method === "GET") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      await streamEvents(req, res, sessionId, cwd);
      return;
    }

    if (action === "messages" && req.method === "GET") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      const agent = manager.get(sessionId);
      if (agent && !agent.exited) {
        const data = await agent
          .request<{ messages?: unknown[] }>({ type: "get_messages" }, 30_000)
          .catch(() => undefined);
        if (data) {
          sendJson(res, 200, { messages: data.messages ?? [], live: true });
          return;
        }
      }
      const stored = await readSessionMessages(cwd, options.agentDir, sessionId);
      sendJson(res, 200, { messages: stored.messages, live: false });
      return;
    }

    if (action === "messages" && req.method === "POST") {
      const body = await readJson(req);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim()) {
        sendJson(res, 400, { error: "Message text is required." });
        return;
      }
      const cwd = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
      const images = Array.isArray(body.images)
        ? body.images
            .filter((image): image is { data: string; mimeType: string } =>
              typeof image === "object" && image !== null && typeof (image as { data?: unknown }).data === "string",
            )
            .slice(0, 8)
        : [];
      const agent = await manager.ensure(sessionId, cwd);
      const data = await agent.request<{ disposition?: string }>(
        { type: "prompt", message: text, ...(images.length > 0 ? { images } : {}) },
        60_000,
      );
      sendJson(res, 200, { ok: true, disposition: data?.disposition ?? "started" });
      return;
    }

    if (action === "abort" && req.method === "POST") {
      const agent = manager.get(sessionId);
      await agent?.request({ type: "abort" }, 15_000).catch(() => undefined);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (action === "model" && req.method === "POST") {
      const body = await readJson(req);
      const provider = typeof body.provider === "string" ? body.provider : "";
      const modelId = typeof body.modelId === "string" ? body.modelId : "";
      if (!provider || !modelId) {
        sendJson(res, 400, { error: "provider and modelId are required." });
        return;
      }
      const cwd = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
      const agent = await manager.ensure(sessionId, cwd);
      await agent.request({ type: "set_model", provider, modelId }, 30_000);
      await agent.refreshState().catch(() => undefined);
      sendJson(res, 200, { state: agent.state ?? null });
      return;
    }

    if (action === "thinking" && req.method === "POST") {
      const body = await readJson(req);
      const level = typeof body.level === "string" ? body.level : "";
      if (!level) {
        sendJson(res, 400, { error: "level is required." });
        return;
      }
      const cwd = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
      const agent = await manager.ensure(sessionId, cwd);
      await agent.request({ type: "set_thinking_level", level }, 30_000);
      await agent.refreshState().catch(() => undefined);
      sendJson(res, 200, { ok: true, state: agent.state ?? null });
      return;
    }

    if (action === "extension-ui" && req.method === "POST") {
      const body = await readJson(req);
      const agent = manager.get(sessionId);
      if (!agent || agent.exited) {
        sendJson(res, 404, { error: "That chat is not running." });
        return;
      }
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) {
        sendJson(res, 400, { error: "id is required." });
        return;
      }
      if (typeof body.value === "string") agent.send({ type: "extension_ui_response", id, value: body.value });
      else if (typeof body.confirmed === "boolean") agent.send({ type: "extension_ui_response", id, confirmed: body.confirmed });
      else agent.send({ type: "extension_ui_response", id, cancelled: true });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (action === "stats" && req.method === "GET") {
      const agent = manager.get(sessionId);
      if (!agent || agent.exited) {
        sendJson(res, 404, { error: "That chat is not running." });
        return;
      }
      const stats = await agent.request({ type: "get_session_stats" }, 30_000).catch(() => undefined);
      sendJson(res, 200, { stats: stats ?? null });
      return;
    }

    if (action === "compact" && req.method === "POST") {
      const cwd = await resolveCwd(url.searchParams.get("cwd"));
      const agent = await manager.ensure(sessionId, cwd);
      await agent.request({ type: "compact" }, 600_000);
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  function sendFileError(res: ServerResponse, error: unknown): void {
    if (error instanceof FileAccessError) sendJson(res, error.status, { error: error.message });
    else sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }

  function streamTerminal(req: IncomingMessage, res: ServerResponse, session: TerminalSession): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const push = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), SSE_HEARTBEAT_MS);
    let unsubscribe = () => {};
    let unsubscribeExit = () => {};
    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeExit();
    });
    // Subscribe before replaying so no chunk can slip between the two, then
    // hand the browser the scrollback it missed.
    unsubscribe = session.subscribe(push);
    unsubscribeExit = session.onExit((chunk) => {
      push(chunk);
      clearInterval(heartbeat);
      res.end();
    });
    for (const chunk of session.replay) push(chunk);
  }

  async function streamEvents(req: IncomingMessage, res: ServerResponse, sessionId: string, cwd: string): Promise<void> {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const push = (message: ServerMessage) => {
      res.write(`data: ${JSON.stringify(message)}\n\n`);
    };
    const heartbeat = setInterval(() => res.write(": ping\n\n"), SSE_HEARTBEAT_MS);
    let unsubscribe = () => {};
    let unsubscribeExit = () => {};
    let closed = false;
    req.on("close", () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeExit();
    });

    push({ kind: "booting", sessionId });
    let agent: AgentProcess;
    try {
      agent = await manager.ensure(sessionId, cwd);
    } catch (error) {
      push({ kind: "error", message: error instanceof Error ? error.message : String(error) });
      res.end();
      return;
    }
    if (closed) return;

    unsubscribe = agent.subscribe((message) => {
      if (message.type === "extension_ui_request") {
        push({ kind: "extension_ui", request: message as unknown as ExtensionUiRequest });
        return;
      }
      const changed = applyEvent(agent, message);
      push({ kind: "event", event: message });
      if (changed) push({ kind: "state", state: agent.state as AgentState });
      if (message.type === "agent_settled" || message.type === "session_info_changed") {
        void summaryFor(cwd, agent).then((session) => push({ kind: "session", session }));
      }
    });
    unsubscribeExit = agent.onExit((info) => {
      push({ kind: "exit", code: info.code, signal: info.signal });
      clearInterval(heartbeat);
      res.end();
    });

    const state = agent.state ?? (await agent.refreshState().catch(() => undefined));
    push({ kind: "ready", session: await summaryFor(cwd, agent), state: state ?? { sessionId, isStreaming: false, messageCount: 0 } });
  }

  async function resolveCwd(requested: string | null): Promise<string> {
    if (!requested) return options.cwd;
    if (await isDirectory(requested)) return requested;
    return options.cwd;
  }

  function sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    const host = req.headers.host;
    if (!host) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > MAX_BODY_BYTES) throw new Error("Request body is too large.");
      chunks.push(buffer);
    }
    if (chunks.length === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      throw new Error("Request body must be JSON.");
    }
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
      "cache-control": "no-store",
    });
    res.end(payload);
  }

  return {
    server,
    manager,
    listen(port: number, host = "127.0.0.1"): Promise<number> {
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          const address = server.address();
          resolve(typeof address === "object" && address ? address.port : port);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    async close(): Promise<void> {
      terminals.shutdown();
      await manager.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
