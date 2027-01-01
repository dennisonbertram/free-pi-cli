import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { parsePrintRequest } from "../src/print-args";
import { headlessOutcome, runHeadless } from "../src/print-mode";
import { loadJwt, saveJwt } from "../src/credentials";
import { CONSENT_VERSION, NON_INTERACTIVE_CONSENT_TEXT } from "../src/consent";
import { run, type RunDeps } from "../src/run";
import { parseResumeFlags } from "../src/resume-on-launch";
import { HELP_TEXT, parseCliArgs } from "../src/cli-args";

const USAGE = {
  input: 2,
  output: 3,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 5,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function fakeModelRuntime(reply: {
  text?: string;
  usage?: unknown;
  stopReason?: string;
  errorMessage?: string;
}) {
  let disposed = false;
  let mode: unknown;
  let prompted: string | undefined;
  const state = { messages: [] as unknown[] };
  const session = {
    async bindExtensions(bindings: { mode?: unknown }) {
      mode = bindings.mode;
    },
    async prompt(text: string) {
      prompted = text;
      state.messages = [
        { role: "user", content: [{ type: "text", text }] },
        {
          role: "assistant",
          content: reply.text === undefined ? [] : [{ type: "text", text: reply.text }],
          usage: reply.usage ?? USAGE,
          stopReason: reply.stopReason ?? "stop",
          errorMessage: reply.errorMessage,
        },
      ];
    },
    state,
    sessionManager: { getSessionId: () => "sess-1" },
    async waitForIdle() {},
    async navigateTree() {
      return { cancelled: false };
    },
    async reload() {},
  };
  const runtime = {
    session,
    async newSession() {
      return { cancelled: false };
    },
    async fork() {
      return { cancelled: false };
    },
    async switchSession() {
      return { cancelled: false };
    },
    async dispose() {
      disposed = true;
    },
  };
  return {
    runtime: runtime as unknown as AgentSessionRuntime,
    get disposed() {
      return disposed;
    },
    get mode() {
      return mode;
    },
    get prompted() {
      return prompted;
    },
  };
}

describe("parsePrintRequest", () => {
  test.each([
    [["-p", "what is 2+2"], { requested: true, json: false, prompt: "what is 2+2" }],
    [["--print", "hello"], { requested: true, json: false, prompt: "hello" }],
    [["--print=hello"], { requested: true, json: false, prompt: "hello" }],
    [["-p=hello"], { requested: true, json: false, prompt: "hello" }],
    [["-p", "-"], { requested: true, json: false, prompt: "-" }],
    [["-p", "hi", "--json"], { requested: true, json: true, prompt: "hi" }],
    [["--json", "-p", "hi"], { requested: true, json: true, prompt: "hi" }],
    [[], { requested: false, json: false }],
  ])("%j parses", (argv, expected) => {
    expect(parsePrintRequest(argv)).toEqual(expected as ReturnType<typeof parsePrintRequest>);
  });

  test("missing values and --json without print mode are errors", () => {
    expect(parsePrintRequest(["-p"]).error).toContain("Missing value for -p");
    expect(parsePrintRequest(["-p", "--json"]).error).toContain("Missing value for -p");
    expect(parsePrintRequest(["--print="]).error).toContain("Missing value for --print");
    expect(parsePrintRequest(["--json"]).error).toContain("--json requires -p or --print");
  });
});

describe("print flags in the argv parsers", () => {
  test("parseCliArgs accepts -p/--print and --json as run flags", () => {
    expect(parseCliArgs(["-p", "fix tests"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--print", "fix tests", "--json"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["-p=fix tests"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["-p", "-"])).toEqual({ kind: "run" });
  });

  test("parseResumeFlags consumes the prompt value instead of calling it positional", () => {
    expect(parseResumeFlags(["node", "cli", "-p", "fix tests"]).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "cli", "--print=fix tests"]).hasPrompt).toBe(false);
  });

  test("help lists the one-shot flags", () => {
    expect(HELP_TEXT).toContain("-p \"<prompt>\"");
    expect(HELP_TEXT).toContain("--json");
  });
});

describe("runHeadless with a fake model client", () => {
  test("text mode prints only the final answer and exits 0", async () => {
    const fake = fakeModelRuntime({ text: "4", usage: USAGE });
    const out: string[] = [];
    const err: string[] = [];
    const result = await runHeadless(
      fake.runtime,
      { prompt: "what is 2+2", json: false },
      { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    );
    expect(result).toEqual({ headless: true, exitCode: 0, sessionId: "sess-1" });
    expect(out).toEqual(["4"]);
    expect(err).toEqual([]);
    expect(fake.prompted).toBe("what is 2+2");
    expect(fake.mode).toBe("print");
    expect(fake.disposed).toBe(true);
  });

  test("json mode prints one JSON object on stdout", async () => {
    const fake = fakeModelRuntime({ text: "4", usage: USAGE });
    const out: string[] = [];
    const err: string[] = [];
    const result = await runHeadless(
      fake.runtime,
      { prompt: "what is 2+2", json: true },
      { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    );
    expect(result.exitCode).toBe(0);
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      ok: true,
      text: "4",
      sessionId: "sess-1",
      usage: USAGE,
    });
    expect(fake.mode).toBe("json");
  });

  test("a failed model turn exits 1 and reports the error", async () => {
    const fake = fakeModelRuntime({ stopReason: "error", errorMessage: "model failed" });
    const out: string[] = [];
    const err: string[] = [];
    const result = await runHeadless(
      fake.runtime,
      { prompt: "hi", json: true },
      { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    );
    expect(result.exitCode).toBe(1);
    expect(err).toEqual(["model failed"]);
    expect(JSON.parse(out[0]!)).toEqual({
      ok: false,
      text: "",
      sessionId: "sess-1",
      usage: USAGE,
      error: "model failed",
    });
  });

  test("headlessOutcome handles a missing response and a truncated one", () => {
    expect(headlessOutcome([]).ok).toBe(false);
    expect(headlessOutcome([{ role: "assistant", content: [{ type: "text", text: "cut" }], stopReason: "length" }]).ok).toBe(
      false,
    );
  });
});

function startStub(consentVersion: string | null = CONSENT_VERSION) {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push(url.pathname);
      if (url.pathname === "/me") {
        return Response.json({
          user_id: "u1",
          handle: "octocat",
          remaining_usd_today: 5,
          ...(consentVersion !== null ? { consent_version: consentVersion } : {}),
        });
      }
      if (url.pathname === "/auth/guest") {
        return Response.json({ token: "guest-jwt", guest: true });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "free-pi-print-"));
}

function baseDeps(url: string, dir: string, overrides: Partial<RunDeps> = {}): RunDeps {
  return {
    baseUrl: url,
    agentDir: dir,
    credentialsPath: join(dir, "credentials.json"),
    promptConsent: async () => true,
    openBrowser: () => {},
    sleep: async () => {},
    launchPi: async () => undefined,
    log: () => {},
    checkClientVersion: async () => ({ action: "ok" }),
    maybeSelfUpdate: async () => "notice",
    stdinIsTTY: true,
    ...overrides,
  };
}

describe("run() print mode", () => {
  test("signed in with current consent: launches headless and returns its exit code", async () => {
    const stub = startStub();
    const dir = tempDir();
    const creds = join(dir, "credentials.json");
    await saveJwt(creds, "jwt", { issuer: stub.url });
    let seen: Parameters<RunDeps["launchPi"]>[0] | undefined;
    let consentAsked = false;
    try {
      const code = await run(
        baseDeps(stub.url, dir, {
          promptConsent: async () => {
            consentAsked = true;
            return true;
          },
          launchPi: async (opts) => {
            seen = opts;
            return { headless: true, exitCode: 0, sessionId: "sess-1" };
          },
        }),
        ["node", "free-pi-cli", "-p", "what is 2+2"],
      );
      expect(code).toBe(0);
      expect(seen?.print).toEqual({ prompt: "what is 2+2", json: false });
      expect(seen?.session).toBeUndefined();
      expect(consentAsked).toBe(false);
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("combines with --json and --session", async () => {
    const stub = startStub();
    const dir = tempDir();
    const creds = join(dir, "credentials.json");
    await saveJwt(creds, "jwt", { issuer: stub.url });
    let seen: Parameters<RunDeps["launchPi"]>[0] | undefined;
    try {
      const code = await run(
        baseDeps(stub.url, dir, {
          launchPi: async (opts) => {
            seen = opts;
            return { headless: true, exitCode: 0, sessionId: opts.session };
          },
        }),
        ["node", "free-pi-cli", "-p", "continue", "--json", "--session", "abc"],
      );
      expect(code).toBe(0);
      expect(seen?.session).toBe("abc");
      expect(seen?.print).toEqual({ prompt: "continue", json: true });
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads the prompt from stdin with -p -", async () => {
    const stub = startStub();
    const dir = tempDir();
    const creds = join(dir, "credentials.json");
    await saveJwt(creds, "jwt", { issuer: stub.url });
    let seen: Parameters<RunDeps["launchPi"]>[0] | undefined;
    try {
      const code = await run(
        baseDeps(stub.url, dir, {
          readStdinPrompt: async () => "piped\nprompt\n",
          launchPi: async (opts) => {
            seen = opts;
            return { headless: true, exitCode: 0 };
          },
        }),
        ["node", "free-pi-cli", "-p", "-"],
      );
      expect(code).toBe(0);
      expect(seen?.print?.prompt).toBe("piped\nprompt");
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no sign-in on disk: exits 1 with a message and never prompts", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];
    let consentAsked = false;
    let launched = false;
    try {
      const code = await run(
        baseDeps(stub.url, dir, {
          promptConsent: async () => {
            consentAsked = true;
            return true;
          },
          launchPi: async () => {
            launched = true;
            return undefined;
          },
          log: (line) => logs.push(line),
        }),
        ["node", "free-pi-cli", "-p", "what is 2+2"],
      );
      expect(code).toBe(1);
      expect(consentAsked).toBe(false);
      expect(launched).toBe(false);
      expect(logs.join("\n")).toContain("terminal");
      expect(stub.requests).toEqual([]);
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stale consent: exits 1 with the interactive instruction and never prompts", async () => {
    const stub = startStub("3");
    const dir = tempDir();
    const creds = join(dir, "credentials.json");
    await saveJwt(creds, "jwt", { issuer: stub.url });
    const logs: string[] = [];
    let consentAsked = false;
    let launched = false;
    try {
      const code = await run(
        baseDeps(stub.url, dir, {
          promptConsent: async () => {
            consentAsked = true;
            return true;
          },
          launchPi: async () => {
            launched = true;
            return undefined;
          },
          log: (line) => logs.push(line),
        }),
        ["node", "free-pi-cli", "-p", "hi"],
      );
      expect(code).toBe(1);
      expect(consentAsked).toBe(false);
      expect(launched).toBe(false);
      expect(logs.join("\n")).toContain(NON_INTERACTIVE_CONSENT_TEXT);
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing prompt or --json alone exits 1 before any network call", async () => {
    const stub = startStub();
    const dir = tempDir();
    const logs: string[] = [];
    try {
      const deps = baseDeps(stub.url, dir, { log: (line) => logs.push(line) });
      expect(await run(deps, ["node", "free-pi-cli", "-p"])).toBe(1);
      expect(await run(deps, ["node", "free-pi-cli", "--json"])).toBe(1);
      expect(logs.join("\n")).toContain("Missing value for -p");
      expect(logs.join("\n")).toContain("--json requires -p or --print");
      expect(stub.requests).toEqual([]);
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejected stored sign-in: exits 1 with the sign-in message and does not mint a guest", async () => {
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        requests.push(new URL(req.url).pathname);
        return new Response(null, { status: 401 });
      },
    });
    const url = `http://127.0.0.1:${server.port}`;
    const dir = tempDir();
    const creds = join(dir, "credentials.json");
    await saveJwt(creds, "jwt", { issuer: url });
    const logs: string[] = [];
    try {
      const code = await run(
        baseDeps(url, dir, { log: (line) => logs.push(line) }),
        ["node", "free-pi-cli", "-p", "hi"],
      );
      expect(code).toBe(1);
      expect(logs.join("\n")).toContain("interactively");
      expect(requests).not.toContain("/auth/guest");
      expect(await loadJwt(creds)).toBe("jwt");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
