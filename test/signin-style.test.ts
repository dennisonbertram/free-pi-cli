import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatConnectPrompt, formatDeviceCodePrompt, GUEST_REFUSAL_LINE } from "../src/login-ux";
import { run, type RunDeps } from "../src/run";

const URL_OK = "https://freepi.ai/connect#t=" + "T".repeat(43);
const connect = { connect_url: URL_OK, confirm_code: "JGKM-RVQV" };
const device = { session_id: "s", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 } as never;
const OSC8 = (url: string) => `\x1b]8;;${url}\x1b\\`;
const strip = (s: string) => s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");

describe("boxed connect prompt", () => {
  test("plain (no color): ASCII box, no escape codes, code and full URL present", () => {
    const text = formatConnectPrompt(connect, false, true);
    expect(text).not.toContain("\x1b");
    expect(text).toContain("Confirmation code:  JGKM-RVQV");
    expect(text).toContain(URL_OK);
    const box = text.split("\n").filter((l) => /^[+|]/.test(l));
    expect(box.length).toBeGreaterThanOrEqual(5);
    expect(new Set(box.map((l) => l.length)).size).toBe(1);
    expect(box.join("\n")).toContain(URL_OK);
  });

  test("color: URL is an OSC 8 link to the exact URL, visible URL kept, underlined, code bold", () => {
    const text = formatConnectPrompt(connect, true, true);
    expect(text).toContain(`${OSC8(URL_OK)}`);
    expect(text).toContain(`${OSC8("")}`);
    expect(text).toMatch(/\x1b\[[0-9;]*4[0-9;]*m/); // underline somewhere on the link
    expect(text).toContain("\x1b[1;97mJGKM-RVQV\x1b[0m");
    expect(strip(text)).toContain(URL_OK);
    // The colored box keeps the plain box's geometry.
    const widths = strip(text).split("\n").filter((l) => /^[+|]/.test(l)).map((l) => l.length);
    expect(new Set(widths).size).toBe(1);
  });

  test("a URL wider than the box goes on its own unboxed line below it", () => {
    const long = "https://freepi.ai/connect#t=" + "T".repeat(120);
    const text = strip(formatConnectPrompt({ connect_url: long, confirm_code: "JGKM-RVQV" }, true, true));
    expect(text.split("\n").filter((l) => /^[+|]/.test(l)).join("\n")).not.toContain("freepi.ai/connect");
    expect(text.split("\n")).toContain(`  ${long}`);
  });

  test("a URL with control characters is never made a hyperlink", () => {
    const text = formatConnectPrompt({ connect_url: "https://x.test/\x1b]8;;evil", confirm_code: "A" }, true, true);
    expect(text).not.toContain(OSC8("https://x.test/\x1b]8;;evil"));
  });

  test("unboxed output (the in-TUI /login text) is unchanged: no box, no hyperlink", () => {
    const text = formatConnectPrompt(connect, true);
    expect(text).not.toContain("\x1b]8");
    expect(text.split("\n").filter((l) => /^[+|]/.test(l))).toEqual([]);
  });
});

const widest = (t: string) => Math.max(...strip(t).split("\n").map((l) => l.length));

describe("box width", () => {
  const dev = (url: string) => ({ ...(device as object), verification_uri: url }) as never;
  test("a 70-char device URL (box would be 81 columns) goes below the box; no line over 80 columns", () => {
    const url = "https://github.com/login/" + "d".repeat(70 - 25);
    expect(url.length).toBe(70);
    const text = strip(formatDeviceCodePrompt(dev(url), undefined, { color: true, boxed: true }));
    expect(text.split("\n").filter((l) => /^[+|]/.test(l)).join("\n")).not.toContain("github.com");
    expect(text.split("\n")).toContain(`  ${url}`);
    expect(widest(text.replace(`  ${url}`, ""))).toBeLessThanOrEqual(80);
  });
  test("a 69-char device URL still fits inside an 80-column box", () => {
    const url = "https://github.com/login/" + "d".repeat(44);
    const text = formatDeviceCodePrompt(dev(url), undefined, { color: false, boxed: true });
    expect(text.split("\n").filter((l) => /^[+|]/.test(l)).join("\n")).toContain(url);
    expect(widest(text)).toBeLessThanOrEqual(80);
  });
  test("a 74-char connect URL fits in an 80-column box; 75 goes below", () => {
    const mk = (n: number) => "https://freepi.ai/connect#t=" + "T".repeat(n - 28);
    const fit = formatConnectPrompt({ connect_url: mk(74), confirm_code: "A" }, false, true);
    expect(widest(fit)).toBeLessThanOrEqual(80);
    expect(fit.split("\n").filter((l) => /^[+|]/.test(l)).join("\n")).toContain(mk(74));
    const long = formatConnectPrompt({ connect_url: mk(75), confirm_code: "A" }, false, true);
    expect(long.split("\n")).toContain(`  ${mk(75)}`);
  });
});

describe("server-supplied URLs and codes are sanitized", () => {
  const evilUrl = "https://x.test/a\x1b]8;;evil\x1b\\b\x07\x9bc";
  const evilCode = "AB\x1b[2JCD\x07\x85";
  for (const boxed of [false, true]) for (const color of [false, true]) {
    test(`connect prompt (boxed=${boxed}, color=${color}) prints stripped URL and code`, () => {
      const text = formatConnectPrompt({ connect_url: evilUrl, confirm_code: evilCode }, color, boxed);
      expect(strip(text)).toContain("https://x.test/abc");
      expect(strip(text)).toContain("ABCD");
      expect(text).not.toContain("evil");
      expect(strip(text)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    });
    test(`device prompt (boxed=${boxed}, color=${color}) prints stripped URL and code`, () => {
      const text = formatDeviceCodePrompt({ ...(device as object), verification_uri: evilUrl, user_code: evilCode } as never, undefined, { color, boxed });
      expect(strip(text)).toContain("https://x.test/abc");
      expect(strip(text)).toContain("ABCD");
      expect(text).not.toContain("evil");
      expect(strip(text)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    });
  }
  test("a non-https connect URL is never printed or hyperlinked", () => {
    for (const bad of ["http://freepi.ai/connect#t=x", "javascript:alert(1)", "ftp://x"]) {
      for (const boxed of [false, true]) {
        const text = formatConnectPrompt({ connect_url: bad, confirm_code: "ABCD" }, true, boxed);
        expect(text).not.toContain(bad);
        expect(text).not.toContain("\x1b]8");
        expect(text).toContain("--device-login");
      }
    }
  });
});

describe("non-https URL from the server (end to end)", () => {
  test("connect with an http URL is not opened; sign-in falls back to the device code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-signin-style-"));
    const logs: string[] = [];
    const opened: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/auth/guest") return Response.json({ code: "guest_unavailable", reason: "disabled" }, { status: 403 });
        if (p === "/auth/connect/start")
          return Response.json({ session_id: "11111111-1111-4111-8111-111111111111", token: "T".repeat(43), poll_secret: "P".repeat(43), confirm_code: "JGKM-RVQV", connect_url: "http://evil.test/x", expires_in: 600, interval: 0 });
        if (p === "/auth/github/device") return Response.json({ session_id: "d", user_code: "WXYZ-1234", verification_uri: "https://github.com/login/device", interval: 0 });
        if (p === "/auth/consent") return Response.json({ ok: true });
        if (p === "/auth/token") return Response.json({ token: "jwt" });
        if (p === "/me") return Response.json({ user_id: "u", handle: "octo" });
        return new Response("nf", { status: 404 });
      },
    });
    const deps: RunDeps = {
      baseUrl: `http://localhost:${server.port}`,
      agentDir: dir,
      credentialsPath: join(dir, "credentials.json"),
      promptConsent: async () => true,
      openBrowser: (u) => { opened.push(u); },
      sleep: async () => {},
      launchPi: async () => {},
      log: (m) => logs.push(m),
      checkClientVersion: async () => ({ action: "ok" }),
      maybeSelfUpdate: async () => "blocked",
      env: {},
      platform: "darwin",
    };
    expect(await run(deps, [])).toBe(0);
    server.stop(true);
    expect(opened).not.toContain("http://evil.test/x");
    expect(logs.join("\n")).not.toContain("evil.test");
    expect(logs.join("\n")).toContain("WXYZ-1234");
  });
});

describe("boxed device-code prompt", () => {
  test("plain: box holds headline, URL and code; no escape codes; expiry line follows", () => {
    const text = formatDeviceCodePrompt(device, undefined, { color: false, boxed: true });
    expect(text).not.toContain("\x1b");
    const box = text.split("\n").filter((l) => /^[+|]/.test(l)).join("\n");
    expect(box).toContain("https://github.com/login/device");
    expect(box).toContain("ABCD-1234");
    expect(text).toContain("Code expires in 15 min.");
  });

  test("color: GitHub URL is an OSC 8 link, code bold", () => {
    const text = formatDeviceCodePrompt(device, undefined, { color: true, boxed: true });
    expect(text).toContain(OSC8("https://github.com/login/device"));
    expect(text).toContain("\x1b[1;97mABCD-1234\x1b[0m");
  });

  test("default call (TUI) is unchanged plain text", () => {
    const text = formatDeviceCodePrompt(device);
    expect(text).toContain("  Open https://github.com/login/device");
    expect(text).toContain("  Enter code:  ABCD-1234");
    expect(text).not.toContain("\x1b");
  });
});

describe("first run when guest start is refused", () => {
  for (const [argv, reason] of [[[], "disabled"], [["--device-login"], "global_budget"], [[], "ip_sessions"], [[], "ip_allowance"]] as const) test(`invites sign-in, boxes the code, and shows the intro only after sign-in ${argv.join(" ")} (${reason})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-signin-style-"));
    const logs: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/auth/guest") return Response.json({ code: "guest_unavailable", reason }, { status: 403 });
        if (p === "/auth/connect/start")
          return Response.json({ session_id: "11111111-1111-4111-8111-111111111111", token: "T".repeat(43), poll_secret: "P".repeat(43), confirm_code: "JGKM-RVQV", connect_url: URL_OK, expires_in: 600, interval: 0 });
        if (p === "/auth/connect/poll") return Response.json({ token: "jwt" });
        if (p === "/auth/github/device") return Response.json({ session_id: "d", user_code: "JGKM-RVQV", verification_uri: "https://github.com/login/device", interval: 0 });
        if (p === "/auth/consent") return Response.json({ ok: true });
        if (p === "/auth/token") return Response.json({ token: "jwt" });
        if (p === "/me") return Response.json({ user_id: "u", handle: "octo" });
        return new Response("nf", { status: 404 });
      },
    });
    const deps: RunDeps = {
      baseUrl: `http://localhost:${server.port}`,
      agentDir: dir,
      credentialsPath: join(dir, "credentials.json"),
      promptConsent: async () => true,
      openBrowser: () => {},
      sleep: async () => {},
      launchPi: async () => {},
      log: (m) => logs.push(m),
      checkClientVersion: async () => ({ action: "ok" }),
      maybeSelfUpdate: async () => "blocked",
      env: {},
      platform: "darwin",
    };
    expect(await run(deps, [...argv])).toBe(0);
    server.stop(true);
    const out = logs.join("\n");
    expect(out).not.toContain("\x1b"); // bun test stdout is not a TTY: byte-plain output
    expect(out).not.toContain("Guest trial is not available");
    expect(out).toContain(GUEST_REFUSAL_LINE);
        expect(out).toContain("Sign in on freepi.ai. GitHub recommended: accounts with GitHub history get the larger daily allowance. Google or email work too.");
    expect(out).not.toContain("all full");
    expect(out).not.toMatch(/bonus/i);
    expect(out.split("\n").some((l) => /^\|.*JGKM-RVQV/.test(l))).toBe(true);
    const intro = out.indexOf("Tell free-pi what to build");
    expect(intro).toBeGreaterThan(out.indexOf("JGKM-RVQV"));
  });
});
