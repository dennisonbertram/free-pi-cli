import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCapabilities } from "@earendil-works/pi-tui";
import {
  consoleMessages,
  createScreenshotToolExtension,
  SCREENSHOT_TOOL_NAME,
  validateLoopbackUrl,
  validateProjectPage,
} from "../src/screenshot-tool";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("capture_screenshot tool", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "freepi-shot-tool-"));
    mkdirSync(join(cwd, "ui"), { recursive: true });
    writeFileSync(join(cwd, "ui/preview.png"), TINY_PNG);
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
  });

  test("validateLoopbackUrl allows localhost/127.0.0.1/::1 and blocks remote hosts & non-http", () => {
    expect(validateLoopbackUrl("http://localhost:3000/login").ok).toBe(true);
    expect(validateLoopbackUrl("http://127.0.0.1:8080/").ok).toBe(true);
    expect(validateLoopbackUrl("http://[::1]:5173/").ok).toBe(true);
    expect(validateLoopbackUrl("https://example.com").ok).toBe(false);
    expect(validateLoopbackUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateLoopbackUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateLoopbackUrl("http://user:pass@localhost:3000/").ok).toBe(false);
  });

  test("mode 'file' validates project image and renders inline ImageCard when supported", async () => {
    let tool: any;
    const ext = createScreenshotToolExtension({ cwd });
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);
    expect(tool.name).toBe(SCREENSHOT_TOOL_NAME);

    const res = await tool.execute("1", { mode: "file", path: "ui/preview.png" });
    expect(res.details).toEqual({ ok: true, path: "ui/preview.png" });

    const outside = await tool.execute("2", { mode: "file", path: "../../etc/passwd" });
    expect(outside.details).toEqual({ ok: false });

    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    const rendered = tool.renderResult(res, { expanded: false, isPartial: false }, { fg: (_c: string, s: string) => s }, { cwd, showImages: true, state: {} });
    expect(rendered.card).toBeDefined();
    expect(rendered.render(60).join("\n")).toContain("\x1b_G");
  });

  test("mode 'url' runs headless chrome with viewport args and saves under .freepi/screenshots/", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const fakeExec = async (file: string, args: string[]) => {
      calls.push({ file, args });
      const shotArg = args.find((a) => a.startsWith("--screenshot="))!;
      writeFileSync(shotArg.slice("--screenshot=".length), TINY_PNG);
      return { stdout: "", stderr: "" };
    };
    let tool: any;
    const ext = createScreenshotToolExtension({ cwd, chromeBinary: "/usr/bin/chromium", execFileImpl: fakeExec });
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);

    const res = await tool.execute("1", { mode: "url", url: "http://localhost:3000/app", viewport: "mobile", name: "mobile-home" });
    expect(res.details.ok).toBe(true);
    expect(res.details.path).toMatch(/^\.freepi\/screenshots\/mobile-home-[0-9a-f]{6}\.png$/);
    expect(calls[0]?.args).toContain("--window-size=390,844");
  });

  test("a page opened from disk must be an HTML file inside the project, and its console errors are reported", async () => {
    writeFileSync(join(cwd, "index.html"), "<p>hi</p>");
    symlinkSync("/etc/hosts", join(cwd, "ui/link.html"));
    writeFileSync(join(cwd, "..draft.html"), "<p>hi</p>");
    expect(validateProjectPage(cwd, `file://${join(cwd, "index.html")}`).ok).toBe(true);
    expect(validateProjectPage(cwd, `file://${cwd}/..draft.html`).ok).toBe(true);
    for (const bad of ["file:///etc/passwd", `file://${cwd}/ui/preview.png`, `file://${cwd}/ui/link.html`, `file://${cwd}/../x.html`, `file://${cwd}`]) {
      expect(validateProjectPage(cwd, bad).ok).toBe(false);
    }
    const stderr = '[1:2:0102/011718.917809:INFO:CONSOLE:2] "Uncaught ReferenceError: foo is not defined", source: file:///x (2)\n[1:2:0102/1:INFO:CONSOLE:0] "GL Driver Message (error)", source: file:///x\n[1:2:0102/1:INFO:CONSOLE:3] "hel\u001b[2Jlo", source: file:///x';
    expect(consoleMessages(stderr)).toEqual(["Uncaught ReferenceError: foo is not defined", "hel[2Jlo"]);
    let tool: any;
    let crash = false;
    const ext = createScreenshotToolExtension({
      cwd, chromeBinary: "/usr/bin/chromium",
      execFileImpl: async (_file, args) => {
        expect(args).toContain("--enable-unsafe-swiftshader");
        expect(args).not.toContain("--disable-gpu");
        writeFileSync(args.find((a) => a.startsWith("--screenshot="))!.slice("--screenshot=".length), TINY_PNG);
        if (crash) throw Object.assign(new Error("exit 2"), { stderr });
        return { stdout: "", stderr };
      },
    });
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);
    const res = await tool.execute("1", { mode: "url", url: `file://${join(cwd, "index.html")}` });
    expect(res.details.ok).toBe(true);
    expect(res.content[0].text).toContain("- Uncaught ReferenceError: foo is not defined");
    crash = true; // Chrome can fail while it closes, after it wrote the picture.
    expect((await tool.execute("2", { mode: "url", url: `file://${join(cwd, "index.html")}` })).details.ok).toBe(true);
  });

  test("mode 'screen' is blocked over SSH and spawns screencapture on darwin", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const fakeExec = async (file: string, args: string[]) => {
      calls.push({ file, args });
      writeFileSync(args[args.length - 1]!, TINY_PNG);
      return { stdout: "", stderr: "" };
    };

    let sshTool: any;
    const sshExt = createScreenshotToolExtension({ cwd, platform: "darwin", env: { SSH_CONNECTION: "1 2 3 4" }, execFileImpl: fakeExec });
    (typeof sshExt === "function" ? sshExt : sshExt.factory)({ registerTool: (t: any) => (sshTool = t) } as never);
    const sshRes = await sshTool.execute("1", { mode: "screen" });
    expect(sshRes.details).toEqual({ ok: false });
    expect(calls.length).toBe(0);

    let macTool: any;
    const macExt = createScreenshotToolExtension({ cwd, platform: "darwin", env: {}, execFileImpl: fakeExec });
    (typeof macExt === "function" ? macExt : macExt.factory)({ registerTool: (t: any) => (macTool = t) } as never);
    const macRes = await macTool.execute("2", { mode: "screen", name: "desktop" });
    expect(macRes.details.ok).toBe(true);
    expect(calls[0]?.file).toBe("screencapture");

    // Refuses to write if .freepi is a symlink pointing outside cwd
    const outsideDir = mkdtempSync(join(tmpdir(), "freepi-shot-outside-"));
    try {
      const symCwd = mkdtempSync(join(tmpdir(), "freepi-shot-sym-"));
      try {
        symlinkSync(outsideDir, join(symCwd, ".freepi"));
        let symTool: any;
        const symExt = createScreenshotToolExtension({ cwd: symCwd, platform: "darwin", env: {}, execFileImpl: fakeExec });
        (typeof symExt === "function" ? symExt : symExt.factory)({ registerTool: (t: any) => (symTool = t) } as never);
        const symRes = await symTool.execute("3", { mode: "screen" });
        expect(symRes.details).toEqual({ ok: false });
        expect(calls.length).toBe(1);
      } finally {
        rmSync(symCwd, { recursive: true, force: true });
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
