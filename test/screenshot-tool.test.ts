import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setCapabilities } from "@earendil-works/pi-tui";
import { capturePage, type CaptureRequest } from "../src/chrome-capture";
import {
  consoleMessages,
  createScreenshotToolExtension,
  localFilePath,
  SCREENSHOT_TOOL_NAME,
  validateLoopbackUrl,
  validateProjectPage,
} from "../src/screenshot-tool";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const CHROME = [process.env.CHROME_BIN ?? "", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(existsSync);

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

  test("mode 'url' asks for the viewport and scroll position, saves under .freepi/screenshots/ and says what part of the page it shows", async () => {
    const calls: CaptureRequest[] = [];
    const captureImpl = async (req: CaptureRequest) => {
      calls.push(req);
      writeFileSync(req.out, TINY_PNG);
      return { stderr: "", top: req.scroll ?? 0, shownHeight: 844, pageHeight: 3000 };
    };
    let tool: any;
    const ext = createScreenshotToolExtension({ cwd, chromeBinary: "/usr/bin/chromium", captureImpl });
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);

    const res = await tool.execute("1", { mode: "url", url: "http://localhost:3000/app", viewport: "mobile", scroll: 844, name: "mobile-home" });
    expect(res.details.ok).toBe(true);
    expect(res.details.path).toMatch(/^\.freepi\/screenshots\/mobile-home-[0-9a-f]{6}\.png$/);
    expect(calls[0]).toMatchObject({ width: 390, height: 844, mobile: true, scroll: 844 });
    expect(res.content[0].text).toContain("390x844, showing 844 to 1688 px of a 3000 px long page");
  });

  // Uses the real browser: the faults this guards against (a phone page laid out at 500 px, only the top of a page) are Chrome's own.
  test.skipIf(!CHROME)("a real phone capture is laid out at 390 px and can show a lower part of the page", async () => {
    writeFileSync(
      join(cwd, "index.html"),
      `<meta name="viewport" content="width=device-width"><body style="margin:0;height:3000px"><script>addEventListener("scroll", () => console.log("at", scrollY, "width", innerWidth))</script>`,
    );
    let tool: any;
    const ext = createScreenshotToolExtension({ cwd, chromeBinary: CHROME });
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);
    const res = await tool.execute("1", { mode: "url", url: `file://${join(cwd, "index.html")}`, viewport: "mobile", scroll: 1000 });
    expect(res.content[0].text).toContain("showing 1000 to 1844 px of a 3000 px long page");
    expect(res.content[0].text).toContain("- at 1000 width 390");
    const png = readFileSync(join(cwd, res.details.path));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([390, 844]);
  }, 30_000);

  test.skipIf(process.platform === "win32")("a browser that never answers is stopped at the time limit, and its temporary profile is removed", async () => {
    const chrome = join(cwd, "chrome.sh");
    writeFileSync(chrome, `#!/bin/sh\nfor a in "$@"; do case "$a" in --user-data-dir=*) printf %s "\${a#*=}" > "${join(cwd, "profile")}";; esac; done\nexec sleep 30\n`, { mode: 0o755 });
    await expect(capturePage({ chrome, args: [], url: "http://localhost:1", width: 1, height: 1, mobile: false, out: join(cwd, "x.png"), timeout: 500 })).rejects.toThrow("timeout");
    expect(existsSync(readFileSync(join(cwd, "profile"), "utf8"))).toBe(false);
    // Output that is not the protocol is an error of this capture, not a crash of the CLI.
    writeFileSync(chrome, "#!/bin/sh\nprintf 'not json\\0' >&4\nexec sleep 30\n", { mode: 0o755 });
    await expect(capturePage({ chrome, args: [], url: "http://localhost:1", width: 1, height: 1, mobile: false, out: join(cwd, "x.png"), timeout: 5_000 })).rejects.toThrow(/JSON/);
  }, 20_000);

  test("a file:// URL never becomes a network path, which Windows would connect to during the check", () => {
    expect(localFilePath("file:///C:/game/a%20b.png?v=1#x", true)).toBe("C:\\game\\a b.png");
    expect(localFilePath("file:///game/a%20b.png?v=1#x", false)).toBe("/game/a b.png");
    for (const bad of ["file://host/share/x.png", "file:////host/share/x.png", "file://///host/share/x.png", "file:///..//host/share/x.png", "file:\\\\host\\share\\x.png", "file:///%5C%5Chost/share/x.png", "http://host/x.png"]) {
      expect(localFilePath(bad, true)).toBeUndefined();
    }
  });

  /** A picture of `html` as page.html of the project, taken by the real browser. The text holds what the page logged. */
  const shoot = async (html: string, agentDir?: string) => {
    writeFileSync(join(cwd, "page.html"), html);
    let tool: any;
    const ext = createScreenshotToolExtension({ cwd, chromeBinary: CHROME, agentDir });
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);
    const res = await tool.execute("1", { mode: "url", url: pathToFileURL(join(cwd, "page.html")).href });
    expect(res.details.ok).toBe(true);
    return res.content[0].text as string;
  };
  const SEEN = `<script>console.log("SEEN", document.title)</script>`;

  test.skipIf(!CHROME)("a page opened from disk cannot show files outside the project", async () => {
    const outside = mkdtempSync(join(tmpdir(), "freepi-shot-outside-"));
    try {
      const url = (f: string) => pathToFileURL(join(outside, f)).href;
      writeFileSync(join(outside, "frame.html"), `<title>frame</title>${SEEN}`);
      writeFileSync(join(outside, "linked.html"), `<title>linked</title>${SEEN}`);
      writeFileSync(join(outside, "script.js"), `console.log("SEEN script")`);
      writeFileSync(join(outside, "style.css"), "");
      writeFileSync(join(outside, "image.png"), TINY_PNG);
      symlinkSync(join(outside, "linked.html"), join(cwd, "ui/link.html"));
      symlinkSync(outside, join(cwd, "ui/folder"));
      const text = await shoot(`
        <iframe src="${url("frame.html")}"></iframe><iframe src="ui/link.html"></iframe><iframe src="ui/folder/frame.html"></iframe>
        <iframe srcdoc="<iframe src='${url("frame.html")}'></iframe>"></iframe><object data="${url("frame.html")}"></object>
        <img src="${url("image.png")}" onload="console.log('SEEN image')"><script src="${url("script.js")}"></script>
        <link rel="stylesheet" href="${url("style.css")}" onload="console.log('SEEN style')">
        <script>fetch("${url("frame.html")}", { mode: "no-cors" }).then(() => console.log("SEEN fetch"), () => {}); console.log("page ran")</script>`);
      expect(text).toContain("page ran");
      const byScript = await shoot(`<script>location.href = "${url("frame.html")}"</script>`);
      const byRefresh = await shoot(`<meta http-equiv="refresh" content="0;url=${url("frame.html")}">`);
      const seen = (t: string) => (t.match(/SEEN \w+/g) ?? []).sort();
      expect({ inPage: seen(text), byScript: seen(byScript), byRefresh: seen(byRefresh) }).toEqual({ inPage: [], byScript: [], byRefresh: [] });
      expect(text).toContain(`Not loaded (missing, or not a file of this project that may be shown): ${url("image.png")}`);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }, 60_000);

  test.skipIf(!CHROME)("a page opened from disk cannot show the credential files the read tool refuses", async () => {
    mkdirSync(join(cwd, "home/agent"), { recursive: true });
    const names = ["home/agent/credentials.json", "home/agent/auth.json", "home/byo-credentials.json"];
    for (const f of names) writeFileSync(join(cwd, f), `console.log("SEEN ${f}")`);
    writeFileSync(join(cwd, "backup.js"), `({\n"drive_key": 1 }); console.log("SEEN backup")`);
    symlinkSync(join(cwd, names[0]!), join(cwd, "ui/app.js"));
    const page = [...names, "backup.js", "ui/app.js"].map((f) => `<script src="${f}"></script>`).join("");
    expect(await shoot(page)).toContain("SEEN home/agent/auth.json"); // no agent folder given: the page itself is fine
    expect(await shoot(page, join(cwd, "home/agent"))).not.toContain("SEEN");
  }, 60_000);

  test.skipIf(!CHROME)("a page opened from disk still loads its own files and files from the web", async () => {
    const web = Bun.serve({ port: 0, fetch: () => new Response(`console.log("web script")`, { headers: { "content-type": "text/javascript" } }) });
    try {
      writeFileSync(join(cwd, "ui/a b é.js"), `console.log("own script")`);
      writeFileSync(join(cwd, "ui/style.css"), "body { margin: 7px }");
      writeFileSync(join(cwd, "ui/part.html"), `<script>console.log("own frame")</script>`);
      symlinkSync(join(cwd, "ui/preview.png"), join(cwd, "ui/same.png"));
      // One second of silence: 8,000 one-byte samples.
      const wav = Buffer.alloc(8_044, 128);
      wav.write("RIFF"); wav.writeUInt32LE(8_036, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(8_000, 24); wav.writeUInt32LE(8_000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write("data", 36); wav.writeUInt32LE(8_000, 40);
      writeFileSync(join(cwd, "ui/beep.wav"), wav);
      const text = await shoot(`<link rel="stylesheet" href="ui/style.css"><script src="ui/a b é.js?v=1"></script><script src="${web.url}x.js"></script>
        <iframe src="ui/part.html#top"></iframe><img src="ui/preview.png"><img src="ui/same.png">
        <audio src="ui/beep.wav" onloadedmetadata="console.log('sound', duration)"></audio>
        <script>onload = () => console.log("margin", getComputedStyle(document.body).marginTop, "images", [...document.images].map((i) => i.naturalWidth).join())</script>`, join(cwd, "home/agent"));
      for (const line of ["own script", "web script", "own frame", "margin 7px images 1,1", "sound 1"]) expect(text).toContain(`- ${line}`);
      expect(text).not.toContain("Not loaded");
    } finally {
      void web.stop(true);
    }
  }, 30_000);

  test.skipIf(!CHROME)("a page from a local server cannot show files from disk", async () => {
    writeFileSync(join(cwd, "secret.html"), `<title>secret</title>${SEEN}`);
    const file = pathToFileURL(join(cwd, "secret.html")).href;
    const web = Bun.serve({
      port: 0,
      fetch: (req) => new URL(req.url).pathname === "/to-file" ? new Response(null, { status: 302, headers: { location: file } }) : new Response(
        `<iframe src="${file}"></iframe><iframe src="/to-file"></iframe><img src="${pathToFileURL(join(cwd, "ui/preview.png")).href}" onload="console.log('SEEN image')">
         <script>console.log("page ran"); setTimeout(() => { location.href = "${file}" }, 300)</script>`, { headers: { "content-type": "text/html" } }),
    });
    try {
      let tool: any;
      const ext = createScreenshotToolExtension({ cwd, chromeBinary: CHROME });
      (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);
      const res = await tool.execute("1", { mode: "url", url: web.url.href });
      expect(res.content[0].text).toContain("page ran");
      expect(res.content[0].text).not.toContain("SEEN");
    } finally {
      void web.stop(true);
    }
  }, 30_000);

  test.skipIf(process.platform === "win32")("no picture of a page from disk when the browser cannot hold back file requests", async () => {
    const chrome = join(cwd, "chrome.mjs");
    writeFileSync(chrome, `#!${process.execPath}
import { createReadStream, writeSync } from "node:fs";
let text = "";
createReadStream("", { fd: 3 }).on("data", (d) => {
  text += d;
  for (let end; (end = text.indexOf("\\0")) >= 0; text = text.slice(end + 1)) {
    const { id, method } = JSON.parse(text.slice(0, end));
    const result = { targetInfos: [{ type: "page", targetId: "t" }], sessionId: "s", result: { value: [0, 1, 1] }, data: "AAAA" };
    writeSync(4, JSON.stringify(method === "Fetch.enable" ? { id, error: { message: "not supported" } } : { id, result }) + "\\0");
    if (method === "Page.navigate") writeSync(4, JSON.stringify({ method: "Page.loadEventFired" }) + "\\0");
    if (method === "Browser.close") process.exit();
  }
});
`, { mode: 0o755 });
    const shot = (url: string, out: string) => capturePage({ chrome, args: [], url, width: 1, height: 1, mobile: false, out: join(cwd, out), timeout: 15_000, allowFile: () => true });
    await shot("http://localhost:1", "web.png"); // the stand-in browser works
    expect(existsSync(join(cwd, "web.png"))).toBe(true);
    await expect(shot("file:///x.html", "disk.png")).rejects.toThrow("not supported");
    expect(existsSync(join(cwd, "disk.png"))).toBe(false);
  }, 30_000);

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
    const ext = createScreenshotToolExtension({
      cwd, chromeBinary: "/usr/bin/chromium",
      captureImpl: async (req) => {
        expect(req.args).toContain("--enable-unsafe-swiftshader");
        writeFileSync(req.out, TINY_PNG);
        return { stderr, top: 0, shownHeight: 900, pageHeight: 900 };
      },
    });
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tool = t) } as never);
    const res = await tool.execute("1", { mode: "url", url: `file://${join(cwd, "index.html")}` });
    expect(res.details.ok).toBe(true);
    expect(res.content[0].text).toContain("- Uncaught ReferenceError: foo is not defined");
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
