// Tests for the web UI side panel: workspace file browsing and the terminal
// sessions backed by a real pseudo terminal.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveJwt } from "../src/credentials";
import { createWebUiServer } from "../src/webui/server";
import type { TerminalChunk } from "../src/webui/terminal";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const cleanup of cleanups) cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(): Promise<{ base: string; cwd: string }> {
  const root = tempDir("freepi-panel-");
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(cwd, "README.md"), "# Panel project\n\nHello from the file viewer.\n");
  writeFileSync(join(cwd, "src", "index.ts"), "export const answer = 42;\n");
  writeFileSync(join(cwd, ".env"), "SECRET=not-a-real-secret\n");
  writeFileSync(join(cwd, "logo.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01, 0x02]));
  const credentials = join(agentDir, "credentials.json");
  await saveJwt(credentials, "test-token");

  const app = createWebUiServer({
    cwd,
    agentDir,
    baseUrl: "http://127.0.0.1:9",
    credentialsPath: credentials,
    assetsDir: join(import.meta.dir, "..", "dist", "webui"),
    host: { command: process.execPath, args: [join(import.meta.dir, "webui-stub-host.ts")] },
    version: "0.0.0-test",
    idleTimeoutMs: 60_000,
  });
  const port = await app.listen(0);
  cleanups.push(() => void app.close());
  return { base: `http://127.0.0.1:${port}`, cwd };
}

async function getJson<T = Record<string, any>>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  return (await response.json()) as T;
}

/** Collect terminal SSE chunks until `done` is satisfied. */
async function readChunks(url: string, done: (chunks: TerminalChunk[]) => boolean, timeoutMs = 15_000): Promise<TerminalChunk[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("no stream");
    const decoder = new TextDecoder();
    const chunks: TerminalChunk[] = [];
    let buffer = "";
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
        if (data) chunks.push(JSON.parse(data) as TerminalChunk);
        boundary = buffer.indexOf("\n\n");
      }
      if (done(chunks)) return chunks;
    }
    return chunks;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const output = (chunks: TerminalChunk[]) =>
  chunks.map((chunk) => (chunk.kind === "data" ? chunk.data : "")).join("");

describe("web ui files", () => {
  test("lists the workspace root with folders first", async () => {
    const { base } = await startServer();
    const listing = await getJson(`${base}/api/files`);
    expect(listing.root).toEndWith("/project");
    expect(listing.path).toBe("");
    expect(listing.parent).toBeNull();
    const names = (listing.entries as Array<{ name: string; dir: boolean }>).map((entry) => entry.name);
    expect(names[0]).toBe("src");
    expect(names).toContain("README.md");
    expect(names).toContain(".env");
  });

  test("walks into a folder and reports its parent", async () => {
    const { base } = await startServer();
    const listing = await getJson(`${base}/api/files?path=src`);
    expect(listing.path).toBe("src");
    expect(listing.parent).toBe("");
    expect((listing.entries as Array<{ path: string }>)[0]?.path).toBe("src/index.ts");
  });

  test("reads a text file and flags binaries", async () => {
    const { base } = await startServer();
    const text = await getJson(`${base}/api/files/content?path=README.md`);
    expect(text.text).toContain("Hello from the file viewer.");
    expect(text.binary).toBe(false);
    expect(text.truncated).toBe(false);

    const binary = await getJson(`${base}/api/files/content?path=logo.bin`);
    expect(binary.binary).toBe(true);
    expect(binary.text).toBe("");
  });

  test("refuses to leave the workspace", async () => {
    const { base, cwd } = await startServer();
    const escape = await fetch(`${base}/api/files?path=../../etc`);
    expect(escape.status).toBe(403);

    symlinkSync("/etc", join(cwd, "outside"), "dir");
    const symlinked = await fetch(`${base}/api/files/content?path=outside/passwd`);
    expect(symlinked.status).toBe(403);
    const body = await symlinked.text();
    expect(body).not.toContain("root:");
  });

  test("reports missing paths and folders-as-files", async () => {
    const { base } = await startServer();
    expect((await fetch(`${base}/api/files?path=nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/files/content?path=nope.txt`)).status).toBe(404);
    expect((await fetch(`${base}/api/files/content?path=src`)).status).toBe(400);
  });
});

describe("web ui terminal", () => {
  test.skipIf(process.platform === "win32")("runs a shell, streams output and closes", async () => {
    const { base, cwd } = await startServer();
    const created = await getJson(`${base}/api/terminal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, cols: 90, rows: 24 }),
    });
    expect(created.id).toBeString();
    expect(created.cols).toBe(90);
    expect(created.rows).toBe(24);

    const stream = readChunks(
      `${base}/api/terminal/${created.id}/stream`,
      (chunks) => output(chunks).includes("panel-ok"),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const write = await fetch(`${base}/api/terminal/${created.id}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: "echo panel-ok\n" }),
    });
    expect(write.status).toBe(200);
    const chunks = await stream;
    expect(chunks[0]).toMatchObject({ kind: "ready", id: created.id, cols: 90, rows: 24 });
    expect(output(chunks)).toContain("panel-ok");

    const closed = await fetch(`${base}/api/terminal/${created.id}`, { method: "DELETE" });
    expect(closed.status).toBe(200);
    expect((await fetch(`${base}/api/terminal/${created.id}/stream`)).status).toBe(404);
  }, 30_000);

  test.skipIf(process.platform === "win32")("reports a shell exit to the stream", async () => {
    const { base, cwd } = await startServer();
    const created = await getJson(`${base}/api/terminal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const stream = readChunks(`${base}/api/terminal/${created.id}/stream`, (chunks) =>
      chunks.some((chunk) => chunk.kind === "exit"),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await fetch(`${base}/api/terminal/${created.id}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: "exit\n" }),
    });
    const chunks = await stream;
    const exit = chunks.find((chunk) => chunk.kind === "exit");
    expect(exit).toBeDefined();
    await fetch(`${base}/api/terminal/${created.id}`, { method: "DELETE" });
  }, 30_000);

  test("rejects unknown terminals and bad input", async () => {
    const { base, cwd } = await startServer();
    expect((await fetch(`${base}/api/terminal/missing/stream`)).status).toBe(404);
    expect((await fetch(`${base}/api/terminal/missing/input`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${base}/api/terminal`)).status).toBe(405);

    const created = await getJson(`${base}/api/terminal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const bad = await fetch(`${base}/api/terminal/${created.id}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: 42 }),
    });
    expect(bad.status).toBe(400);
    await fetch(`${base}/api/terminal/${created.id}`, { method: "DELETE" });
  }, 30_000);
});
