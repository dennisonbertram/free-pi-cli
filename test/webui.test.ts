// Tests for the local web UI: argument parsing, static asset guards, the
// session store and the HTTP/SSE server driven by a stub agent host.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { saveJwt } from "../src/credentials";
import { parseWebUiArgs, resolveAssetsDir, resolveHostCommand } from "../src/webui/main";
import { createWebUiServer, type WebUiServer } from "../src/webui/server";
import { deleteSession, listFolderSessions, listProjects, renameSession, sessionsDirFor, toSummary } from "../src/webui/sessions";
import { assetPath, readAsset } from "../src/webui/static";
import type { ServerMessage } from "../src/webui/protocol";
import { historyToItems, reduceEvent } from "../webui/src/lib/chat";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const cleanup of cleanups) cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** JSON body without fighting the DOM lib's `unknown` return type. */
async function getJson<T = Record<string, any>>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  return (await response.json()) as T;
}

/* ------------------------------------------------------------------ args */

describe("web ui arguments", () => {
  test("defaults bind to loopback on the default port and open a browser", () => {
    const args = parseWebUiArgs([], "/tmp/project");
    expect(args.port).toBe(4317);
    expect(args.host).toBe("127.0.0.1");
    expect(args.cwd).toBe("/tmp/project");
    expect(args.open).toBe(true);
    expect(args.error).toBeUndefined();
  });

  test("accepts --port/--host/--cwd in both spellings and --no-open", () => {
    const args = parseWebUiArgs(["--port=5000", "--host", "0.0.0.0", "--cwd=/tmp/x", "--no-open"], "/tmp");
    expect(args).toMatchObject({ port: 5000, host: "0.0.0.0", cwd: "/tmp/x", open: false });
  });

  test("rejects a bad port and unknown flags instead of starting a server", () => {
    expect(parseWebUiArgs(["--port", "nope"]).error).toContain("Invalid --port");
    expect(parseWebUiArgs(["--port", "70000"]).error).toContain("Invalid --port");
    expect(parseWebUiArgs(["--wat"]).error).toContain("Unknown argument");
    expect(parseWebUiArgs(["--cwd"]).error).toContain("Missing value");
  });

  test("--port 0 is accepted so the OS can pick a free port", () => {
    const args = parseWebUiArgs(["--port", "0"]);
    expect(args.error).toBeUndefined();
    expect(args.port).toBe(0);
  });

  test("--help and --version are recognized", () => {
    expect(parseWebUiArgs(["--help"]).help).toBe(true);
    expect(parseWebUiArgs(["-v"]).version).toBe(true);
  });

  test("resolves the sibling host bundle and the dist assets directory", () => {
    const here = new URL("../dist/webui-server.js", import.meta.url).href;
    expect(resolveHostCommand(here, {}).args[0]).toEndWith("webui-agent.js");
    expect(resolveAssetsDir(here)).toEndWith("webui");
  });
});

/* ------------------------------------------------------------------ static */

describe("web ui static assets", () => {
  const root = "/srv/app/dist/webui";

  test("maps / and /index.html to the app shell", () => {
    expect(assetPath(root, "/")).toBe(join(root, "index.html"));
    expect(assetPath(root, "/index.html")).toBe(join(root, "index.html"));
  });

  test("refuses path traversal and sibling directories", () => {
    expect(assetPath(root, "/../../etc/passwd")).toBeNull();
    expect(assetPath(root, "/%2e%2e/%2e%2e/etc/passwd")).toBeNull();
    expect(assetPath(root, "/../webui-secret/index.html")).toBeNull();
  });

  test("serves the shell with cache-busting replaced and assets as immutable", async () => {
    const dir = tempDir("freepi-webui-assets-");
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<script src=\"/assets/app.js?v=__ASSET_VERSION__\"></script>");
    writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");

    const shell = await readAsset(dir, "/", "1.2.3");
    expect(shell?.headers["cache-control"]).toBe("no-cache");
    expect(String(shell?.body)).toContain("v=1.2.3");

    const script = await readAsset(dir, "/assets/app.js", "1.2.3");
    expect(script?.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script?.headers["cache-control"]).toContain("immutable");

    expect(await readAsset(dir, "/assets/missing.js", "1.2.3")).toBeNull();
  });
});

/* ------------------------------------------------------------------ sessions */

describe("web ui session store", () => {
  test("lists, renames, deletes and groups sessions by folder", async () => {
    const agentDir = tempDir("freepi-webui-agent-");
    const projectA = tempDir("freepi-webui-proj-a-");
    const projectB = tempDir("freepi-webui-proj-b-");

    const manager = SessionManager.create(projectA, sessionsDirFor(projectA, agentDir));
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "Refactor the parser" }], timestamp: Date.now() } as never);
    const id = manager.getSessionId();
    const other = SessionManager.create(projectB, sessionsDirFor(projectB, agentDir));
    other.appendMessage({ role: "user", content: [{ type: "text", text: "Write a readme" }], timestamp: Date.now() } as never);

    const sessions = await listFolderSessions(projectA, agentDir);
    expect(sessions.map((session) => session.id)).toContain(id);
    expect(sessions.every((session) => session.cwd === projectA)).toBe(true);

    const summary = toSummary(sessions[0] as (typeof sessions)[number]);
    expect(summary.title).toBe("Refactor the parser");
    expect(summary.live).toBe(false);
    expect(summary.running).toBe(false);

    expect(await renameSession(projectA, agentDir, id, "Parser work")).toBe(true);
    const renamed = (await listFolderSessions(projectA, agentDir))[0];
    expect(renamed?.name).toBe("Parser work");
    expect(renamed ? toSummary(renamed).title : "").toBe("Parser work");

    const projects = await listProjects(agentDir);
    expect(projects.map((project) => project.cwd).sort()).toEqual([projectA, projectB].sort());
    expect(projects.every((project) => project.sessionCount === 1)).toBe(true);

    expect(await deleteSession(projectA, agentDir, id)).toBe(true);
    expect(await listFolderSessions(projectA, agentDir)).toEqual([]);
    expect(await deleteSession(projectA, agentDir, id)).toBe(false);
  });

  test("an empty agent dir lists nothing instead of throwing", async () => {
    const agentDir = tempDir("freepi-webui-empty-");
    expect(await listFolderSessions("/tmp", agentDir)).toEqual([]);
    expect(await listProjects(agentDir)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ transcript */

describe("web ui transcript", () => {
  test("replays stored messages, attaching tool results to their call", () => {
    const items = historyToItems([
      { role: "user", content: [{ type: "text", text: "list files" }], timestamp: 1 },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Running ls." },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
        ],
        timestamp: 2,
        model: "stub",
      },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false, timestamp: 3 },
      { role: "compactionSummary", summary: "Earlier work", timestamp: 4 },
    ]);

    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "notice"]);
    const assistant = items[1];
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind !== "assistant") throw new Error("expected assistant item");
    const tool = assistant.blocks.find((block) => block.type === "tool");
    expect(tool).toMatchObject({ name: "bash", status: "done", output: "a.txt" });
  });

  test("streams text and tool status from agent events", () => {
    let items = reduceEvent([], {
      type: "message_start",
      message: { role: "assistant", content: [], timestamp: 1 },
    }).items;
    items = reduceEvent(items, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" },
    }).items;
    items = reduceEvent(items, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" },
    }).items;
    items = reduceEvent(items, {
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "c1", name: "bash", arguments: { command: "ls" } } },
    }).items;
    items = reduceEvent(items, { type: "tool_execution_end", toolCallId: "c1", result: { content: [{ type: "text", text: "ok" }] }, isError: false, durationMs: 5 }).items;

    const assistant = items[0];
    if (assistant?.kind !== "assistant") throw new Error("expected assistant item");
    expect(assistant.blocks[0]).toEqual({ type: "text", text: "Hello" });
    expect(assistant.blocks[1]).toMatchObject({ type: "tool", callId: "c1", status: "done", output: "ok" });

    const settled = reduceEvent(items, { type: "agent_settled" });
    expect(settled.running).toBe(false);
    expect(settled.items[0]).toMatchObject({ streaming: false });
  });
});

/* ------------------------------------------------------------------ server */

function startServer(
  agentDir: string,
  credentialsPath: string,
  cwd: string,
  baseUrl = "http://127.0.0.1:9",
): Promise<{ app: WebUiServer; port: number; base: string }> {
  const app = createWebUiServer({
    cwd,
    agentDir,
    baseUrl,
    credentialsPath,
    assetsDir: join(import.meta.dir, "..", "dist", "webui"),
    host: { command: process.execPath, args: [join(import.meta.dir, "webui-stub-host.ts")] },
    version: "0.0.0-test",
    idleTimeoutMs: 60_000,
  });
  return app.listen(0).then((port) => {
    cleanups.push(() => void app.close());
    return { app, port, base: `http://127.0.0.1:${port}` };
  });
}

/** Read an SSE stream until `done` returns true (or the timeout fires). */
async function readEvents(
  url: string,
  done: (messages: ServerMessage[]) => boolean,
  timeoutMs = 15_000,
  onMessage?: (message: ServerMessage) => void,
): Promise<ServerMessage[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const response = await fetch(url, { signal: controller.signal });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no stream");
  const decoder = new TextDecoder();
  const messages: ServerMessage[] = [];
  let buffer = "";
  try {
    while (true) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("");
        if (data) {
          const message = JSON.parse(data) as ServerMessage;
          messages.push(message);
          onMessage?.(message);
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (done(messages)) return messages;
    }
    return messages;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

describe("web ui server", () => {
  test("reports health, refuses cross-origin writes and hides unknown sessions", async () => {
    const agentDir = tempDir("freepi-webui-srv-agent-");
    const cwd = tempDir("freepi-webui-srv-cwd-");
    const credentials = join(agentDir, "credentials.json");
    const { base } = await startServer(agentDir, credentials, cwd);

    const health = await getJson(`${base}/api/health`);
    expect(health).toMatchObject({ ok: true, version: "0.0.0-test", cwd });

    const crossOrigin = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ cwd }),
    });
    expect(crossOrigin.status).toBe(403);

    const missing = await fetch(`${base}/api/sessions/nope/messages?cwd=${encodeURIComponent(cwd)}`);
    expect(missing.status).toBe(200);
    const missingBody = await getJson<{ messages: unknown[]; live: boolean }>(`${base}/api/sessions/nope/messages?cwd=${encodeURIComponent(cwd)}`);
    expect(missingBody).toEqual({ messages: [], live: false });

    const rename = await fetch(`${base}/api/sessions/nope`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, name: "x" }),
    });
    expect(rename.status).toBe(404);
  });

  test("a full turn: create, stream, reply, rename and delete", async () => {
    const agentDir = tempDir("freepi-webui-turn-agent-");
    const cwd = tempDir("freepi-webui-turn-cwd-");
    const credentials = join(agentDir, "credentials.json");
    await saveJwt(credentials, "test-token");
    const { base } = await startServer(agentDir, credentials, cwd);

    const bootstrap = await getJson(`${base}/api/bootstrap`);
    expect(bootstrap.signedIn).toBe(true);
    expect(bootstrap.cwd).toBe(cwd);
    expect(Array.isArray(bootstrap.models)).toBe(true);

    const created = await getJson(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const sessionId = created.session.id as string;
    expect(sessionId).toBeTruthy();
    expect(created.session.live).toBe(true);
    expect(created.state.model.id).toBe("stub-model");

    const eventsUrl = `${base}/api/sessions/${sessionId}/events?cwd=${encodeURIComponent(cwd)}`;
    const ready = readEvents(eventsUrl, (messages) => messages.some((message) => message.kind === "ready"));
    const readyMessages = await ready;
    expect(readyMessages[0]).toEqual({ kind: "booting", sessionId });
    expect(readyMessages.some((message) => message.kind === "ready")).toBe(true);

    const streamed = readEvents(eventsUrl, (messages) => messages.some((message) => message.kind === "event" && (message.event as { type?: string }).type === "agent_settled"));
    const sent = await fetch(`${base}/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, text: "say hi" }),
    });
    expect(sent.status).toBe(200);
    expect(await getJson(`${base}/api/sessions/${sessionId}/messages`, { method: "GET" }).catch(() => ({}))).toBeDefined();

    const turn = await streamed;
    const types = turn
      .filter((message) => message.kind === "event")
      .map((message) => (message.event as { type?: string }).type);
    expect(types).toContain("agent_start");
    expect(types).toContain("tool_execution_end");
    expect(types).toContain("agent_settled");

    const history = await getJson(`${base}/api/sessions/${sessionId}/messages?cwd=${encodeURIComponent(cwd)}`);
    expect(JSON.stringify(history.messages)).toContain("say hi");
    expect(history.messages.length).toBeGreaterThanOrEqual(2);

    const renamed = await fetch(`${base}/api/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, name: "Renamed chat" }),
    });
    expect(renamed.status).toBe(200);

    const list = await getJson(`${base}/api/sessions?cwd=${encodeURIComponent(cwd)}`);
    expect(list.sessions[0]).toMatchObject({ id: sessionId, title: "Renamed chat", live: true });

    const removed = await fetch(`${base}/api/sessions/${sessionId}?cwd=${encodeURIComponent(cwd)}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    const after = await getJson(`${base}/api/sessions?cwd=${encodeURIComponent(cwd)}`);
    expect(after.sessions).toEqual([]);
  }, 30_000);

  test("bootstrap names the model a new chat runs, not the server's display label", async () => {
    const agentDir = tempDir("freepi-webui-default-agent-");
    const cwd = tempDir("freepi-webui-default-cwd-");
    const credentials = join(agentDir, "credentials.json");
    await saveJwt(credentials, "test-token");

    // The real server sends `model` as display text and the id in `default_model`.
    const catalog = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          min: "0.0.0",
          latest: "9.9.9",
          model: "DeepSeek V4 Flash",
          default_model: "glm-5.3-flash",
          models: [
            { id: "particle", name: "Particle-1" },
            { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
          ],
        }),
    });
    cleanups.push(() => void catalog.stop(true));
    const { base } = await startServer(agentDir, credentials, cwd, `http://127.0.0.1:${catalog.port}`);

    const boot = await getJson(`${base}/api/bootstrap`);
    expect(boot.model).toBe("glm-5.3-flash");
    expect(boot.models.map((model: { id: string }) => model.id)).toContain(boot.model);

    // A saved default that the catalog still lists wins over the server's.
    writeFileSync(join(agentDir, "default-model.json"), JSON.stringify({ provider: "free-pi", model: "particle" }));
    const saved = await getJson(`${base}/api/bootstrap`);
    expect(saved.model).toBe("particle");
  }, 30_000);

  test("the state reports the reasoning levels the model accepts, and a pick comes back as the effective level", async () => {
    const agentDir = tempDir("freepi-webui-effort-agent-");
    const cwd = tempDir("freepi-webui-effort-cwd-");
    const credentials = join(agentDir, "credentials.json");
    await saveJwt(credentials, "test-token");
    const { base } = await startServer(agentDir, credentials, cwd);

    const created = await getJson(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const sessionId = created.session.id as string;
    expect(created.state.thinkingLevels).toContain("max");

    const picked = await getJson(`${base}/api/sessions/${sessionId}/thinking`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, level: "max" }),
    });
    expect(picked.state.thinkingLevel).toBe("max");
  }, 30_000);

  test("a model picked before the first message applies to that message", async () => {
    const agentDir = tempDir("freepi-webui-model-agent-");
    const cwd = tempDir("freepi-webui-model-cwd-");
    const credentials = join(agentDir, "credentials.json");
    await saveJwt(credentials, "test-token");
    const { base } = await startServer(agentDir, credentials, cwd);

    const created = await getJson(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const sessionId = created.session.id as string;

    const picked = await getJson(`${base}/api/sessions/${sessionId}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, provider: "free-pi", modelId: "glm-test" }),
    });
    expect(picked.state.model.id).toBe("glm-test");

    await fetch(`${base}/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, text: "say hi" }),
    });

    const history = await getJson(`${base}/api/sessions/${sessionId}/messages?cwd=${encodeURIComponent(cwd)}`);
    const assistant = (history.messages as Array<{ role?: string; model?: string }>).find((message) => message.role === "assistant");
    expect(assistant?.model).toBe("glm-test");
  }, 30_000);

  test("answers an extension UI prompt through the same stream", async () => {
    const agentDir = tempDir("freepi-webui-ui-agent-");
    const cwd = tempDir("freepi-webui-ui-cwd-");
    const credentials = join(agentDir, "credentials.json");
    await saveJwt(credentials, "test-token");
    const { base } = await startServer(agentDir, credentials, cwd);

    const created = await getJson(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const sessionId = created.session.id as string;
    const eventsUrl = `${base}/api/sessions/${sessionId}/events?cwd=${encodeURIComponent(cwd)}`;

    await readEvents(eventsUrl, (messages) => messages.some((message) => message.kind === "ready"));

    let answered = false;
    const streamed = readEvents(
      eventsUrl,
      (messages) =>
        messages.some((message) => message.kind === "event" && (message.event as { type?: string }).type === "host_log"),
      15_000,
      (message) => {
        if (message.kind !== "extension_ui" || answered) return;
        answered = true;
        void fetch(`${base}/api/sessions/${sessionId}/extension-ui`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd, id: message.request.id, value: "B" }),
        });
      },
    );

    const sent = await fetch(`${base}/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, text: "pick one" }),
    });
    expect(sent.status).toBe(200);
    const turn = await streamed;
    expect(answered).toBe(true);

    const prompt = turn.find((message) => message.kind === "extension_ui");
    expect(prompt?.kind === "extension_ui" ? prompt.request : null).toMatchObject({ method: "select", options: ["A", "B"] });
    const answer = turn.find((message) => message.kind === "event" && (message.event as { type?: string }).type === "host_log");
    expect(answer?.kind === "event" ? answer.event : null).toMatchObject({ line: "ui ui-1 B" });
  }, 30_000);

  test("resumes a stored session and switches model and thinking level", async () => {
    const agentDir = tempDir("freepi-webui-resume-agent-");
    const cwd = tempDir("freepi-webui-resume-cwd-");
    const credentials = join(agentDir, "credentials.json");
    await saveJwt(credentials, "test-token");

    const manager = SessionManager.create(cwd, sessionsDirFor(cwd, agentDir));
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "old question" }], timestamp: Date.now() } as never);
    const sessionId = manager.getSessionId();
    expect(readFileSync(manager.getSessionFile() as string, "utf8")).toContain("old question");

    const { base } = await startServer(agentDir, credentials, cwd);
    const resumed = await getJson(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, sessionId }),
    });
    expect(resumed.session.id).toBe(sessionId);

    const history = await getJson(`${base}/api/sessions/${sessionId}/messages?cwd=${encodeURIComponent(cwd)}`);
    expect(JSON.stringify(history.messages)).toContain("old question");

    const model = await getJson(`${base}/api/sessions/${sessionId}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, provider: "free-pi", modelId: "other-model" }),
    });
    expect(model.state.model).toMatchObject({ id: "other-model" });

    const thinking = await fetch(`${base}/api/sessions/${sessionId}/thinking`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, level: "high" }),
    });
    expect(thinking.status).toBe(200);

    const abort = await fetch(`${base}/api/sessions/${sessionId}/abort`, { method: "POST", body: "{}" });
    expect(abort.status).toBe(200);
  }, 30_000);
});
