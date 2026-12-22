import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { installShareHandler, publishShare, shareable, unshare } from "../src/share";
import { resetSitesProbeCache } from "../src/sites/client";

let agentDir: string;
let user: string;
let states: Record<string, string>; // site -> state, per server
let fail: Response | Error | undefined;
let sent: { name: string; files: string[] }[];
let release: Promise<void> | undefined;
const fetchImpl = (async (url: string, init?: RequestInit) => {
  const path = new URL(url).pathname;
  if (path === "/sites/config") return Response.json({ enabled: true, limits: {} });
  const name = path.split("/")[2]!;
  const notFound = Response.json({ error: "not_found", message: "No site" }, { status: 404 });
  if (path === "/sites/publish") {
    await release;
    const body = JSON.parse(String(init!.body));
    sent.push({ name: body.name, files: body.files.map((f: { path: string }) => f.path) });
    if (fail instanceof Error) throw fail;
    if (fail) return fail.clone();
    states[`${user}/${body.name}`] = "live";
    return Response.json({ site: { url: `https://${body.name}.example.test/` }, versionId: "v1", created: true });
  }
  if (fail instanceof Response) return fail.clone();
  if (!states[`${user}/${name}`]) return notFound;
  if (init?.method === "DELETE") return (states[`${user}/${name}`] = "unpublished"), Response.json({ ok: true });
  return Response.json({ state: states[`${user}/${name}`] });
}) as unknown as typeof fetch;
const jwt = () => `h.${Buffer.from(JSON.stringify({ sub: user })).toString("base64url")}.s`;
const opts = () => ({ apiBase: "http://x.test", getToken: jwt, fetchImpl, agentDir });
const render = async (p: string) => writeFileSync(p, "<script>const currentTokens = searchQuery.toLowerCase()</script>");
const share = async (id: string) => {
  const r = await publishShare(opts(), id, render);
  if (!("url" in r)) throw new Error(r.error);
  return new URL(r.url);
};
const refusal = (error: string, status = 403) => Response.json({ error, message: `server says ${error}` }, { status });

beforeEach(() => {
  resetSitesProbeCache();
  agentDir = mkdtempSync(join(tmpdir(), "freepi-share-"));
  [user, states, fail, sent, release] = ["alice", {}, undefined, [], undefined];
});
afterEach(() => rmSync(agentDir, { recursive: true, force: true }));

describe("publishShare and unshare", () => {
  test("all sessions share one site, each on a random page, and re-sharing keeps the address", async () => {
    const [a, b, again] = [await share("a"), await share("b"), await share("a")];
    expect(a.href).toMatch(/^https:\/\/shared-[0-9a-f]{16}\.example\.test\/[0-9a-f]{32}\.html$/);
    expect(b.host).toBe(a.host);
    expect(b.href).not.toBe(a.href);
    expect(again.href).toBe(a.href);
    expect(sent.map((s) => s.files.length)).toEqual([2, 3, 3]);
  });

  test("pages taken down are never published again", async () => {
    await share("a");
    expect((await unshare(opts())).text).toContain("taken down");
    await share("b");
    expect(sent[1]!.files).toHaveLength(2);
    states[`alice/${sent[1]!.name}`] = "unpublished"; // on the website
    await share("c");
    expect(sent[2]!.files).toHaveLength(2);
    expect(new Set(sent.map((s) => s.name)).size).toBe(3);
  });

  test("a refused page is not kept for the next share", async () => {
    await share("a");
    const full = (async (u: string, i?: RequestInit) => (u.endsWith("/publish") ? refusal("site_quota") : fetchImpl(u, i))) as typeof fetch;
    const quota = publishShare({ ...opts(), fetchImpl: full }, "b", render);
    expect(await quota).toEqual({ error: expect.stringContaining("server says site_quota") });
    await share("c");
    expect(sent.at(-1)!.files).toHaveLength(3); // index, a, c
  });

  test("a dropped connection says the page may be online, and /unshare still knows the site", async () => {
    fail = new TypeError("socket closed");
    expect(await publishShare(opts(), "a", render)).toEqual({ error: expect.stringContaining("may be online") });
    fail = undefined;
    // Not there yet: nothing may be forgotten.
    expect(await unshare(opts())).toEqual({ ok: false, text: expect.stringContaining("still being processed") });
    expect(await publishShare(opts(), "b", render)).toEqual({ error: expect.stringContaining("still being processed") });
    states[`alice/${sent[0]!.name}`] = "live"; // it arrived
    await unshare(opts());
    expect(states[`alice/${sent[0]!.name}`]).toBe("unpublished");
  });

  test("a proxy error during publish also counts as maybe online, a refusal does not", async () => {
    fail = new Response("bad gateway", { status: 502 });
    expect(await publishShare(opts(), "a", render)).toEqual({ error: expect.stringContaining("may be online") });
  });

  test("a local file error is shown, not thrown", async () => {
    const errors: string[] = [];
    writeFileSync(join(agentDir, "shares"), "a file, not a folder");
    const mode = {
      showExtensionConfirm: async () => true, showStatus() {}, showError: (m: string) => void errors.push(m),
      session: { sessionId: "s", sessionManager: { getBranch: () => [{ type: "message", id: "1", message: { role: "assistant", content: "hi" } }], getHeader: () => ({}) }, exportToHtml: render },
    };
    installShareHandler(mode, opts());
    await (mode as unknown as { handleShareCommand(): Promise<void> }).handleShareCommand();
    expect(errors).toEqual([expect.stringContaining("Could not share")]);
  });

  test("/unshare does not claim success when the server did not take the pages down", async () => {
    await share("a");
    for (const code of ["sites_disabled", "provider_failed"]) {
      fail = refusal(code, code === "sites_disabled" ? 404 : 502);
      expect(await unshare(opts())).toEqual({ ok: false, text: expect.stringContaining("still online") });
    }
    fail = undefined;
    expect((await unshare(opts())).ok).toBe(true);
    expect(Object.values(states)).toEqual(["unpublished"]);
  });

  test("another account neither publishes nor forgets the first one's pages", async () => {
    await share("a");
    user = "bob";
    expect((await unshare(opts())).text).toContain("no shared sessions");
    await share("b");
    expect(sent[1]!.files).toHaveLength(2);
    expect(sent[1]!.name).not.toBe(sent[0]!.name);
    user = "alice";
    expect((await unshare(opts())).ok).toBe(true);
    expect(states).toEqual({ [`alice/${sent[0]!.name}`]: "unpublished", [`bob/${sent[1]!.name}`]: "live" });
  });

  test("a second share or unshare waits its turn, and a dead process's lock is ignored", async () => {
    let go!: () => void;
    release = new Promise((r) => (go = r));
    const first = publishShare(opts(), "a", render);
    expect((await unshare(opts())).text).toContain("still running");
    expect(await publishShare(opts(), "b", render)).toEqual({ error: expect.stringContaining("still running") });
    go();
    expect(await first).toHaveProperty("url");
    const lock = join(agentDir, "shares.lock");
    writeFileSync(lock, `${process.pid} old`); // this pid, from a process that died long ago
    expect((await unshare(opts())).text).toContain("still running");
    utimesSync(lock, new Date(0), new Date(0));
    expect(await publishShare(opts(), "b", render)).toHaveProperty("url");
    writeFileSync(lock, "999999999");
    expect((await unshare(opts())).ok).toBe(true);
    expect(existsSync(join(agentDir, "shares.lock"))).toBe(false);
  });

  test("a tampered record cannot name another site", async () => {
    await share("a");
    const dir = join(agentDir, "shares", readdirSync(join(agentDir, "shares"))[0]!);
    writeFileSync(join(dir, ".shares.json"), JSON.stringify({ site: "../me", pages: {} }));
    expect((await unshare(opts())).text).toContain("no shared sessions");
  });
});

test("the exported page holds only what the user sees: no prompt, compacted copy, hidden message, rewound branch, image or local path", async () => {
  const sm = SessionManager.create(agentDir, agentDir);
  sm.appendMessage({ role: "system", content: "", sections: [{ text: "SECRET-PROMPT" }], timestamp: 1 } as never);
  const px = "iVBORw0KGgoPIXELS";
  const root = sm.appendMessage({ role: "user", content: [{ type: "text", text: "PUBLIC-QUESTION" }, { type: "image", data: px, mimeType: "image/png" }], timestamp: 2 });
  sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "SECRET-REWOUND" }], timestamp: 3 } as never);
  sm.branch(root);
  sm.appendCustomEntry("x", { note: "SECRET-DATA" });
  sm.appendCustomMessageEntry("guide", "SECRET-GUIDE", false);
  sm.appendCompaction("PUBLIC-SUMMARY", root, 10);
  sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "PUBLIC-ANSWER" }], timestamp: 4 } as never);
  sm.appendMessage({ role: "toolResult", toolCallId: "1", toolName: "shot", content: [{ type: "image", data: px, mimeType: "image/png" }], details: { preview: { mediaType: "image/png", bytes: px }, html: `PUBLIC-HTML <img src="data:image/png;base64,${px}">` }, timestamp: 5 } as never);
  const header = sm.getHeader()! as unknown as Record<string, unknown>;
  header.parentSession = "/x/SECRET-PARENT.jsonl";
  const session = Object.create(AgentSession.prototype, {
    sessionManager: { value: sm },
    state: { value: { systemPrompt: "SECRET-PROMPT", tools: [] } },
    settingsManager: { value: { getTheme: () => "dark" } },
    _extensionRunner: { value: { resolveToolRenderers: () => undefined } },
  });
  const path = join(agentDir, "page.html");
  await shareable(session).exportToHtml(path);
  const data = readFileSync(path, "utf8").match(/[A-Za-z0-9+/=]{400,}/g)!.map((b) => Buffer.from(b, "base64").toString()).join("\n");
  for (const s of ["PUBLIC-QUESTION", "PUBLIC-SUMMARY", "PUBLIC-ANSWER", "PUBLIC-HTML", "[image not included]"]) expect(data).toContain(s);
  expect(data).not.toMatch(/SECRET-\w+/);
  expect(data + readFileSync(path, "utf8")).not.toContain(px); // the server cannot screen images inside the session data
  expect(data).not.toContain(agentDir);
  expect(JSON.stringify(sm.getEntries())).toContain("SECRET-PROMPT"); // the saved session is untouched
});

test("/share asks first, warns about secrets, and never falls back to a gist", async () => {
  const run = async (text: string, answer: boolean) => {
    const calls: string[] = [];
    const mode = {
      handleShareCommand: async () => void calls.push("gist"),
      showExtensionConfirm: async (_t: string, m: string) => (calls.push(m.startsWith("Warning") ? "confirm-secret" : "confirm"), answer),
      showStatus: (m: string) => void calls.push(m.split(" ")[0]!),
      showError: (m: string) => void calls.push(m),
      session: { sessionId: "s", sessionManager: { getBranch: () => [{ type: "model_change", id: "0" }, ...(text ? [{ type: "message", id: "1", message: { role: "assistant", content: text } }] : [])], getHeader: () => ({}) }, exportToHtml: render },
    };
    installShareHandler(mode, opts());
    await mode.handleShareCommand();
    return calls;
  };
  expect(await run("", true)).toEqual(["Nothing"]);
  expect(await run("hi", false)).toEqual(["confirm"]);
  expect(sent).toEqual([]);
  expect(await run(`ghp_${"a1B2".repeat(9)}`, true)).toEqual(["confirm-secret", "Sharing", "Shared:"]);
  fail = refusal("site_quota");
  expect(await run("hi", true)).toEqual(["confirm", "Sharing", expect.stringContaining("/export saves the session")]);
});
