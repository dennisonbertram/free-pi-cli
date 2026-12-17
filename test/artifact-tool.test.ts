// create_artifact (local): writes an HTML page into <cwd>/artifacts/<folder>/ and rebuilds
// artifacts/index.html. No network, nothing public. The index groups every .html under
// artifacts/ by subfolder, escaped, newest first.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ARTIFACT_TOOL_NAME, createArtifactToolExtension } from "../src/artifact-tool";

type Tool = { name: string; description: string; promptSnippet?: string; promptGuidelines?: string[]; execute: (id: string, p: unknown, s: AbortSignal | undefined, u: unknown, c: unknown) => Promise<{ content: Array<{ text: string }>; details: any }> };

let dir: string;
function setup(opts: Record<string, unknown> = {}) {
  const tools: Record<string, Tool> = {};
  const pi = new Proxy({}, { get: (_t, p: string) => (p === "registerTool" ? (t: Tool) => { tools[t.name] = t; } : () => undefined) }) as unknown as ExtensionAPI;
  (createArtifactToolExtension({ cwd: () => dir, ...opts }) as { factory: (p: ExtensionAPI) => void }).factory(pi);
  return tools[ARTIFACT_TOOL_NAME]!;
}
const run = (t: Tool, p: unknown) => t.execute("id", p, undefined, undefined, {});
const page = (rel: string) => join(dir, "artifacts", rel);
const INDEX = () => readFileSync(page("index.html"), "utf8");

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "artifact-tool-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("create_artifact (local)", () => {
  test("writes artifacts/<folder>/<slug>.html and the index; result names both paths", async () => {
    const r = await run(setup(), { title: "Sales Q3!", html: "<!doctype html><title>Sales Q3</title><h1>x</h1>", folder: "reports" });
    expect(r.details.ok).toBe(true);
    const file = page(join("reports", "sales-q3.html"));
    expect(readFileSync(file, "utf8")).toBe("<!doctype html><title>Sales Q3</title><h1>x</h1>");
    expect(r.details.path).toBe(file);
    expect(r.details.indexPath).toBe(page("index.html"));
    const text = r.content[0]!.text;
    expect(text).toContain(file);
    expect(text).toContain(page("index.html"));
    expect(text).toMatch(/give the user both paths|show the user both/i);
    expect(text).not.toContain("http");
    expect(existsSync(page("index.html"))).toBe(true);
  });

  test("honors file and a nested folder", async () => {
    const r = await run(setup(), { title: "x", html: "<p/>", folder: "design/2026", file: "mock-v2" });
    expect(r.details.ok).toBe(true);
    expect(r.details.path).toBe(page(join("design", "2026", "mock-v2.html")));
  });

  test("writes extra files beside the page", async () => {
    const r = await run(setup(), { title: "x", html: "<p/>", folder: "reports", files: [{ path: "data/notes.txt", content: "hi" }] });
    expect(r.details.ok).toBe(true);
    expect(readFileSync(page(join("reports", "data", "notes.txt")), "utf8")).toBe("hi");
  });

  test("the index groups pages by subfolder, lists title and mtime, newest first, escapes markup", async () => {
    const t = setup();
    await run(t, { title: "Old report", html: "<title>Old</title>", folder: "reports" });
    utimesSync(page(join("reports", "old-report.html")), new Date("2020-01-01"), new Date("2020-01-01"));
    await run(t, { title: "No title page", html: "<p>no title here</p>", folder: "reports", file: "plain" });
    await run(t, { title: "New dash", html: "<title>Fish &amp; Chips <3</title>", folder: "dashboards", file: "new-dash" });
    const idx = INDEX();
    expect(idx).toMatch(/local/i);
    expect(idx).toMatch(/agent/i);
    expect(idx).not.toContain("public");
    // Groups by subfolder, group with the newest page first.
    const dashAt = idx.indexOf("dashboards");
    const reportsAt = idx.indexOf("reports");
    expect(dashAt).toBeGreaterThan(-1);
    expect(reportsAt).toBeGreaterThan(-1);
    expect(dashAt).toBeLessThan(reportsAt);
    // Decoded title, then escaped: &amp; stays an entity, the literal < becomes &lt;.
    expect(idx).toContain("Fish &amp; Chips &lt;3");
    // A page without <title> still gets a row (its path).
    expect(idx).toContain("reports/plain.html");
    // Newest first inside a group.
    expect(idx.indexOf("reports/plain.html")).toBeLessThan(idx.indexOf("old-report.html"));
    // The index never lists itself.
    expect(idx).not.toContain('href="index.html"');
    // Links are relative so the index works opened from disk.
    expect(idx).toContain('href="dashboards/new-dash.html"');
    expect(idx).toContain('href="reports/plain.html"');
  });

  test("same folder+file updates the page in place; the index lists it once", async () => {
    const t = setup();
    await run(t, { title: "v1", html: "<title>v1</title>", folder: "reports", file: "q3" });
    const r = await run(t, { title: "v2", html: "<title>v2</title>", folder: "reports", file: "q3" });
    expect(r.details.ok).toBe(true);
    expect(readFileSync(page(join("reports", "q3.html")), "utf8")).toBe("<title>v2</title>");
    expect(INDEX().match(/q3\.html/g)!.length).toBe(1);
  });

  test("makes no network call at all", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => { throw new Error("network touched"); }) as unknown as typeof fetch;
    try {
      const r = await run(setup({ fetchImpl: realFetch }), { title: "x", html: "<p/>", folder: "reports" });
      expect(r.details.ok).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("refuses a bad folder: escape, absolute, too deep, capitals, hidden", async () => {
    const t = setup();
    for (const folder of ["..", "../x", "/etc", "a/b/c", "Reports", "my stuff", ".hidden", "-x", "a//b", "x".repeat(61)]) {
      const r = await run(t, { title: "x", html: "<p/>", folder });
      expect(r.details.ok).toBe(false);
      expect(r.content[0]!.text).toContain("folder");
    }
    expect(existsSync(join(dir, "artifacts"))).toBe(false);
  });

  test("refuses a bad file name: escape, absolute, extension, capitals", async () => {
    const t = setup();
    for (const file of ["..", "../x", "/etc/x", "a/b", "name.html", "Name", "my file"]) {
      expect((await run(t, { title: "x", html: "<p/>", folder: "reports", file })).details.ok).toBe(false);
    }
  });

  test("refuses extra-file escapes: .., absolute, backslash, a path reaching root index.html, the page itself", async () => {
    const t = setup();
    for (const path of ["../x.css", "../index.html", "/etc/x.css", "a/../b.css", "a\\\\b.css", "q3.html"]) {
      const r = await run(t, { title: "x", html: "<p/>", folder: "reports", file: "q3", files: [{ path, content: "a" }] });
      expect(r.details.ok).toBe(false);
    }
  });

  test("refuses symlinks: a symlinked artifacts root, a symlinked subfolder, a symlinked page file", async () => {
    const t = setup();
    // A symlinked artifacts/ itself.
    const outside = mkdtempSync(join(tmpdir(), "artifact-outside-"));
    symlinkSync(outside, page(""), "dir");
    expect((await run(t, { title: "x", html: "<p/>", folder: "reports" })).details.ok).toBe(false);
    rmSync(page(""), { force: true });
    // A symlinked folder inside artifacts/.
    mkdirSync(page("real"), { recursive: true });
    symlinkSync(page("real"), page("linked"), "dir");
    expect((await run(t, { title: "x", html: "<p/>", folder: "linked" })).details.ok).toBe(false);
    // A symlink at the page's own path.
    writeFileSync(join(outside, "x.html"), "x");
    symlinkSync(join(outside, "x.html"), page(join("real", "q3.html")));
    expect((await run(t, { title: "x", html: "<p/>", folder: "real", file: "q3" })).details.ok).toBe(false);
    expect(readFileSync(join(outside, "x.html"), "utf8")).toBe("x");
    rmSync(outside, { recursive: true, force: true });
  });

  test("refuses secrets in html or files, writes nothing", async () => {
    const t = setup();
    const secret = "ghp_" + "a".repeat(40);
    const a = await run(t, { title: "x", html: `<p>${secret}</p>`, folder: "reports" });
    expect(a.details.ok).toBe(false);
    expect(a.content[0]!.text).toContain("secret");
    const b = await run(t, { title: "x", html: "<p/>", folder: "reports", files: [{ path: "a.js", content: `const t='${secret}'` }] });
    expect(b.details.ok).toBe(false);
    expect(existsSync(page("reports"))).toBe(false);
  });

  test("enforces the 20-file and 5 MB caps, title and html presence", async () => {
    const t = setup();
    const many = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.txt`, content: "a" }));
    expect((await run(t, { title: "x", html: "<p/>", folder: "reports", files: many })).details.ok).toBe(false);
    expect((await run(t, { title: "x", html: "a".repeat(5 * 1024 * 1024 + 1), folder: "reports" })).details.ok).toBe(false);
    expect((await run(t, { title: "  ", html: "<p/>", folder: "reports" })).details.ok).toBe(false);
    expect((await run(t, { title: "x", html: "  ", folder: "reports" })).details.ok).toBe(false);
    // 19 extras + the page = 20 files is exactly the cap.
    const ok = await run(t, { title: "x", html: "<p/>", folder: "reports", files: many.slice(1) });
    expect(ok.details.ok).toBe(true);
  });

  test("wording: description and guidelines teach the local/website split", () => {
    const t = setup();
    expect(t.description).toContain("artifacts/");
    expect(t.description).toContain("Nothing is uploaded and nothing is public");
    expect(t.description).toContain("create_website");
    expect(t.promptSnippet).toContain("artifacts/");
    const g = (t.promptGuidelines ?? []).join("\n");
    expect(g).toContain("other people visit or use");
    expect(g).toContain("self-contained");
    expect(g).toContain("artifacts/index.html");
    expect(t.name).toBe("create_artifact");
    expect((t as any).label).toBe("Create Artifact");
  });

  test("resolves the project folder from the execution context cwd, not the fallback cwd", async () => {
    const other = mkdtempSync(join(tmpdir(), "artifact-other-"));
    try {
      const t = setup();
      const r = await t.execute("id", { title: "x", html: "<p/>", folder: "reports" }, undefined, undefined, { cwd: other });
      expect(r.details.ok).toBe(true);
      expect(r.details.path).toBe(join(other, "artifacts", "reports", "x.html"));
      expect(existsSync(join(dir, "artifacts"))).toBe(false);
    } finally { rmSync(other, { recursive: true, force: true }); }
  });

  test("refuses when artifacts/index.html is a symlink", async () => {
    const t = setup();
    const outside = mkdtempSync(join(tmpdir(), "artifact-out-"));
    try {
      writeFileSync(join(outside, "victim.html"), "ORIGINAL");
      mkdirSync(page(""), { recursive: true });
      symlinkSync(join(outside, "victim.html"), page("index.html"));
      const r = await run(t, { title: "x", html: "<p/>", folder: "reports" });
      expect(r.details.ok).toBe(false);
      expect(readFileSync(join(outside, "victim.html"), "utf8")).toBe("ORIGINAL");
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  test("page and index writes replace hard links instead of writing through them", async () => {
    const t = setup();
    await run(t, { title: "v1", html: "<title>v1</title>", folder: "reports", file: "q3" });
    const outside = mkdtempSync(join(tmpdir(), "artifact-out-"));
    try {
      const pageFile = page(join("reports", "q3.html"));
      linkSync(pageFile, join(outside, "page-copy.html"));
      linkSync(page("index.html"), join(outside, "index-copy.html"));
      const r = await run(t, { title: "v2", html: "<title>v2</title>", folder: "reports", file: "q3" });
      expect(r.details.ok).toBe(true);
      expect(readFileSync(pageFile, "utf8")).toBe("<title>v2</title>");
      expect(readFileSync(join(outside, "page-copy.html"), "utf8")).toBe("<title>v1</title>");
      const leakedIndex = readFileSync(join(outside, "index-copy.html"), "utf8");
      expect(leakedIndex).toContain("v1");
      expect(leakedIndex).not.toContain("v2");
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  test("refuses secrets in the page file name, the folder and extra paths, without echoing them", async () => {
    const t = setup();
    const secret = "sk-ant-api03-" + "a".repeat(30);
    for (const p of [
      { title: "x", html: "<p/>", folder: "reports", file: secret },
      { title: "x", html: "<p/>", folder: `x-${secret}` },
      { title: "x", html: "<p/>", folder: "reports", files: [{ path: `docs/${secret}.txt`, content: "x" }] },
      { title: "x", html: "<p/>", folder: "reports", files: [{ path: secret, content: "x" }] },
    ]) {
      const r = await run(t, p);
      expect(r.details.ok).toBe(false);
      expect(r.content[0]!.text).toContain("secret");
      expect(JSON.stringify(r)).not.toContain(secret);
    }
    expect(existsSync(page(""))).toBe(false);
  });

  test("refuses duplicate paths that differ only by case", async () => {
    const t = setup();
    const a = await run(t, { title: "x", html: "<p/>", folder: "reports", file: "q3", files: [{ path: "Q3.html", content: "upper" }] });
    expect(a.details.ok).toBe(false);
    const b = await run(t, { title: "x", html: "<p/>", folder: "reports", files: [{ path: "A.txt", content: "a" }, { path: "a.txt", content: "b" }] });
    expect(b.details.ok).toBe(false);
  });

  test("reads only the head of each existing page when rebuilding the index", async () => {
    const t = setup();
    mkdirSync(page("exports"), { recursive: true });
    const fd = openSync(page(join("exports", "huge.html")), "w");
    ftruncateSync(fd, 8 * 1024 * 1024 * 1024);
    writeSync(fd, "<title>Huge Export</title>", 0, "utf8");
    closeSync(fd);
    const r = await run(t, { title: "x", html: "<p/>", folder: "reports" });
    expect(r.details.ok).toBe(true);
    expect(INDEX()).toContain("Huge Export");
  });

  test("renderResult shows a clean Saved line on ok and strips control characters on error", () => {
    let tool: any;
    const pi = new Proxy({}, { get: (_t, p: string) => (p === "registerTool" ? (x: unknown) => { tool = x; } : () => undefined) }) as unknown as ExtensionAPI;
    (createArtifactToolExtension({ cwd: () => dir, env: { CI: "1" } }) as { factory: (p: ExtensionAPI) => void }).factory(pi);
    const theme = { fg: (_c: string, s: string) => s };
    const show = (res: unknown) => tool.renderResult(res, {}, theme, {}).render(200).join("\n");
    expect(show({ content: [{ type: "text", text: "x" }], details: { ok: true, path: "/tmp/a/b.html" } })).toContain("Saved /tmp/a/b.html");
    const err = show({ content: [{ type: "text", text: "bad \x1b]8;;http://e\x07 thing" }], details: { ok: false } });
    expect(err).toContain("bad");
    expect(err).not.toMatch(/[\x00-\x08\x0b-\x1f]/);
  });

  test("open=true opens in local sessions, skips in headless/SSH, and renderResult handles click", async () => {
    const opened: string[] = [];
    const localTool = setup({
      env: { DISPLAY: ":0" },
      platform: "darwin",
      openFile: (p: string) => { opened.push(p); return true; },
    });
    const rLocal = await localTool.execute("id", { title: "Dash", html: "<h1>Hi</h1>", folder: "dashboards", open: true }, undefined, undefined, { hasUI: true });
    expect(rLocal.details.ok).toBe(true);
    expect(rLocal.details.opened).toBe(true);
    expect(opened).toEqual([rLocal.details.path]);
    expect(rLocal.content[0]!.text).toContain("Opened in your browser.");

    const sshOpened: string[] = [];
    const sshTool = setup({
      env: { SSH_TTY: "/dev/pts/0" },
      platform: "darwin",
      openFile: (p: string) => { sshOpened.push(p); return true; },
    });
    const rSsh = await sshTool.execute("id", { title: "Dash", html: "<h1>Hi</h1>", folder: "dashboards", open: true }, undefined, undefined, { hasUI: true });
    expect(rSsh.details.opened).toBe(false);
    expect(sshOpened).toEqual([]);
    expect(rSsh.content[0]!.text).toContain("Skipped opening");

    const theme = { fg: (_c: string, s: string) => s };
    const comp = (localTool as any).renderResult({ content: [{ type: "text", text: "x" }], details: { ok: true, path: rLocal.details.path } }, {}, theme, { hasUI: true });
    expect(comp.render(200).join("\n")).toContain("Click to open in browser");
    comp.handleMouse?.({ type: "click", button: "left", shift: false, ctrl: false, alt: false, x: 1, y: 0 });
    expect(opened).toEqual([rLocal.details.path, rLocal.details.path]);
  });
});
