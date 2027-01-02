import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { readAutoUpdate, readSecretShield, writeSecretShield } from "../src/cli-config";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { scanCryptoSpans } from "../src/secret-bip39";
import {
  formatSecretShieldPrompt,
  parseSecretShieldKey,
  promptSecretShieldInteractive,
} from "../src/secret-shield-prompt";
import {
  createPlaceholderRestorer,
  guardSecretShieldRuntime,
  mergeSpans,
  SecretShield,
} from "../src/secret-shield";
import { createSecretShieldExtension, SECRET_SHIELD_STATUS_KEY } from "../src/secret-shield-ext";
import { SecretVault } from "../src/secret-vault";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "freepi-shield-test-"));
}

describe("SecretVault", () => {
  test("assigns deterministic monotonic placeholders, persists with 0600, reloads, and clears", () => {
    const dir = tmpDir();
    const vaultPath = join(dir, "secret-vault.json");
    const v1 = new SecretVault(vaultPath);
    const p1 = v1.tokenize(`sk-proj-${"secretvalue1234567890"}`, "api_key");
    const p2 = v1.tokenize(`sk-proj-${"secretvalue1234567890"}`, "api_key");
    const p3 = v1.tokenize(`ghp_${"1234567890abcdefghijklmnopqrstuvwxyzABCD"}`, "github_token");
    expect(p1).toBe("«FREEPI_SECRET:API_KEY_1»");
    expect(p2).toBe(p1);
    expect(p3).toBe("«FREEPI_SECRET:GITHUB_TOKEN_2»");
    v1.flush();

    if (process.platform !== "win32") {
      expect(statSync(vaultPath).mode & 0o777).toBe(0o600);
    }

    const v2 = new SecretVault(vaultPath);
    expect(v2.count()).toBe(2);
    expect(v2.resolve(p1)).toBe(`sk-proj-${"secretvalue1234567890"}`);
    expect(v2.resolve(p3)).toBe(`ghp_${"1234567890abcdefghijklmnopqrstuvwxyzABCD"}`);

    v2.clear();
    expect(v2.count()).toBe(0);
    expect(v2.hasEntries()).toBe(false);
  });

  test("refuses to read or overwrite a symlinked vault path", () => {
    const dir = tmpDir();
    const target = join(dir, "victim.txt");
    const link = join(dir, "secret-vault.json");
    writeFileSync(target, "untouched");
    symlinkSync(target, link);

    const v = new SecretVault(link);
    v.tokenize("sk-proj-secretvalue1234567890", "api_key");
    v.flush();
    expect(Bun.file(target).size).toBe("untouched".length);
  });
});

describe("scanCryptoSpans", () => {
  test("detects valid Base58Check Bitcoin WIF and ignores invalid checksum", () => {
    // Well-known test vector WIF (private key = 1)
    const validWif = "5HpHagT65TZzG1PH3CSu63k8DbpvD8s5ip4nEB3kEsreAnchuDf";
    const badWif = "5HpHagT65TZzG1PH3CSu63k8DbpvD8s5ip4nEB3kEsreAnchuDg";
    const s1 = scanCryptoSpans(`key=${validWif}`);
    expect(s1).toHaveLength(1);
    expect(s1[0]!.type).toBe("crypto_wif");
    expect(scanCryptoSpans(`key=${badWif}`)).toHaveLength(0);
  });

  test("detects EVM private key only with wallet/key context, never bare git SHAs", () => {
    const hex64 = "a".repeat(64);
    expect(scanCryptoSpans(`git commit sha256=${hex64}`)).toHaveLength(0);
    const withCtx = `DEPLOYER_PRIVATE_KEY=0x${hex64}`;
    const spans = scanCryptoSpans(withCtx);
    expect(spans).toHaveLength(1);
    expect(withCtx.slice(spans[0]!.start, spans[0]!.end)).toBe(`0x${hex64}`);
  });

  test("detects Solana 64-byte JSON keypair array and context-gated 12-word seed phrase", () => {
    const arr = `[${Array.from({ length: 64 }, (_, i) => (i * 7 + 13) % 256).join(",")}]`;
    expect(scanCryptoSpans(arr)).toHaveLength(1);

    const seed = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    expect(scanCryptoSpans(`just twelve plain english words here that mean nothing special today friend`)).toHaveLength(0);
    const withCtx = `my wallet seed phrase is: ${seed}`;
    const s = scanCryptoSpans(withCtx);
    expect(s).toHaveLength(1);
    expect(withCtx.slice(s[0]!.start, s[0]!.end)).toBe(seed);
  });
});

describe("createPlaceholderRestorer & SecretShield", () => {
  test("restores placeholders split across arbitrary SSE chunks and JSON-escapes toolcall deltas", () => {
    const vault = new SecretVault(join(tmpDir(), "v.json"), { persist: false });
    const secret = 'line1\n"quoted"\\end';
    const placeholder = vault.tokenize(secret, "secret");

    const plain = createPlaceholderRestorer((p) => vault.resolve(p));
    let out = "";
    const msg = `Result: ${placeholder}!`;
    for (let i = 0; i < msg.length; i += 3) {
      out += plain.push(msg.slice(i, i + 3));
    }
    out += plain.flush();
    expect(out).toBe(`Result: ${secret}!`);

    const json = createPlaceholderRestorer((p) => vault.resolve(p), { jsonEscape: true });
    let jsonOut = "";
    const delta = `{"val":"${placeholder}"}`;
    for (let i = 0; i < delta.length; i += 2) {
      jsonOut += json.push(delta.slice(i, i + 2));
    }
    jsonOut += json.flush();
    expect(JSON.parse(jsonOut)).toEqual({ val: secret });
  });

  test("overlapping spans merge to the longer end without mutating the inputs", () => {
    const a = [{ type: "first", start: 0, end: 10 }];
    const b = [{ type: "second", start: 5, end: 50 }];
    expect(mergeSpans(a, b)).toEqual([{ type: "first", start: 0, end: 50 }]);
    expect(a[0]!.end).toBe(10);
  });

  test("skips base64 image blocks when scrubbing and keeps restoring after toggle off", () => {
    const vault = new SecretVault(join(tmpDir(), "v.json"), { persist: false });
    const shield = new SecretShield({ vault, enabled: true });
    const apiKey = ["sk-ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
    const scrubbed = shield.scrubValue({
      messages: [
        { role: "user", content: [{ type: "text", text: `key: ${apiKey}` }, { type: "image", data: apiKey, mimeType: "image/png" }] },
      ],
    });
    const textPart = scrubbed.messages[0]!.content[0] as { text: string };
    const imgPart = scrubbed.messages[0]!.content[1] as { data: string };
    expect(textPart.text).not.toContain(apiKey);
    expect(textPart.text).toContain("«FREEPI_SECRET:ANTHROPIC_KEY_1»");
    expect(imgPart.data).toBe(apiKey);

    shield.setEnabled(false);
    expect(shield.scrubText(apiKey)).toBe(apiKey);
    expect(shield.restoreText(textPart.text)).toBe(`key: ${apiKey}`);
  });

  test("guardSecretShieldRuntime scrubs outbound context/payload and restores streamed reply + tool calls", async () => {
    const vault = new SecretVault(join(tmpDir(), "v.json"), { persist: false });
    const shield = new SecretShield({ vault, enabled: true });
    const secretKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_");

    let capturedContext: unknown;
    let capturedPayload: unknown;

    const fakeRuntime = {
      streamSimple(_model: unknown, context: unknown, options?: { onPayload?: (p: unknown) => Promise<unknown> }) {
        capturedContext = context;
        const placeholder = "«FREEPI_SECRET:STRIPE_SECRET_1»";
        const events = [
          { type: "text_delta", contentIndex: 0, delta: "Using «FREEPI_" },
          { type: "text_delta", contentIndex: 0, delta: "SECRET:STRIPE_SECRET_1» now." },
          { type: "text_end", contentIndex: 0, content: `Using ${placeholder} now.` },
          {
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: { type: "toolCall", name: "write", arguments: { content: `STRIPE_KEY=${placeholder}` } },
          },
          {
            type: "done",
            message: {
              content: [
                { type: "text", text: `Using ${placeholder} now.` },
                { type: "toolCall", name: "write", arguments: { content: `STRIPE_KEY=${placeholder}` } },
              ],
            },
          },
        ];
        return {
          async *[Symbol.asyncIterator]() {
            if (options?.onPayload) {
              capturedPayload = await options.onPayload({ raw: secretKey });
            }
            for (const ev of events) yield ev;
          },
          async result() {
            return events[events.length - 1]!.message;
          },
        };
      },
    };

    guardSecretShieldRuntime(fakeRuntime, shield, ["free-pi"]);
    const stream = fakeRuntime.streamSimple(
      { provider: "free-pi" },
      { messages: [{ role: "user", content: `Deploy with ${secretKey}` }] },
      {},
    );

    let streamedText = "";
    let restoredToolArg = "";
    for await (const ev of stream) {
      if (ev.type === "text_delta") streamedText += ev.delta;
      if (ev.type === "toolcall_end" && ev.toolCall) restoredToolArg = ev.toolCall.arguments.content;
    }

    expect(JSON.stringify(capturedContext)).not.toContain(secretKey);
    expect(JSON.stringify(capturedPayload)).not.toContain(secretKey);
    expect(streamedText).toBe(`Using ${secretKey} now.`);
    expect(restoredToolArg).toBe(`STRIPE_KEY=${secretKey}`);
  });
});

describe("cli-config secretShield & prompt key parser", () => {
  test("reads and writes secretShield without clobbering other keys", () => {
    const cfg = join(tmpDir(), "config.json");
    writeFileSync(cfg, JSON.stringify({ autoUpdate: false }));
    expect(readSecretShield(cfg)).toBeUndefined();
    expect(writeSecretShield(cfg, true)).toBe(true);
    expect(readSecretShield(cfg)).toBe(true);
    expect(readAutoUpdate(cfg)).toBe(false);
  });

  test("parses interactive prompt keys cleanly", () => {
    expect(parseSecretShieldKey("\r")).toBe("enable");
    expect(parseSecretShieldKey("y")).toBe("enable");
    expect(parseSecretShieldKey("n")).toBe("disable");
    expect(parseSecretShieldKey("\x1b")).toBe("disable");
    expect(parseSecretShieldKey("\x03")).toBe("aborted");
  });

  test("formats rounded card at normal width, unboxed fallback at narrow width, and emits newline after choice", async () => {
    const wide = formatSecretShieldPrompt({ columns: 80, trueColor: true, noColor: false });
    expect(wide).toContain("╭─");
    expect(wide).toContain("Secret Shield");
    expect(wide).toContain("╰");

    const plain = formatSecretShieldPrompt({ columns: 80, noColor: true });
    expect(plain).not.toContain("\x1b[");
    expect(plain).toContain("╭─");

    const narrow = formatSecretShieldPrompt({ columns: 45, noColor: true });
    expect(narrow).not.toContain("╭─");
    expect(narrow).toContain("Secret Shield");

    const written: string[] = [];
    const choice = await promptSecretShieldInteractive(
      (t) => written.push(t),
      async () => "y",
    );
    expect(choice).toBe("enable");
    expect(written.join("")).toContain("Secret Shield enabled");
    expect(written.join("").endsWith("\n\n")).toBe(true);
  });

  test("bare /secret-shield command toggles ON/OFF and updates footer badge", async () => {
    const vault = new SecretVault(join(tmpDir(), "v.json"), { persist: false });
    const shield = new SecretShield({ vault, enabled: true });
    let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
    const ext = createSecretShieldExtension(shield);
    const factory = typeof ext === "function" ? ext : ext.factory;
    factory({
      on() {},
      registerCommand(name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) {
        if (name === "secret-shield") handler = def.handler;
      },
    } as any);

    const statuses: Array<string | undefined> = [];
    const notices: string[] = [];
    const ctx = {
      ui: {
        setStatus: (key: string, text: string | undefined) => {
          if (key === SECRET_SHIELD_STATUS_KEY) statuses.push(text);
        },
        notify: (msg: string) => notices.push(msg),
      },
    };

    expect(handler).toBeDefined();
    await handler!("", ctx);
    expect(shield.isEnabled()).toBe(false);
    expect(statuses.at(-1)).toBeUndefined();
    expect(notices.at(-1)).toContain("Secret Shield OFF");

    await handler!("", ctx);
    expect(shield.isEnabled()).toBe(true);
    expect(statuses.at(-1)).toBe("● shield");
    expect(notices.at(-1)).toContain("Secret Shield ON");

    await handler!("status", ctx);
    expect(notices.at(-1)).toContain("Secret Shield: ON");
  });
});

describe("Secret Shield in a real pi session", () => {
  test("preserves context_with_system messages and adds the shield hint once", async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> }> = [];
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const sse = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "test", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const stub = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
        bodies.push((await request.json()) as (typeof bodies)[number]);
        return new Response(
          sse({ role: "assistant", content: "ok" }, null) + sse({}, "stop") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    let cwd: string | undefined;
    let agentDir: string | undefined;
    let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
    try {
      cwd = mkdtempSync(join(tmpdir(), "free-pi-shield-cwd-"));
      agentDir = mkdtempSync(join(tmpdir(), "free-pi-shield-agentdir-"));
      const shield = new SecretShield({ vault: new SecretVault(join(agentDir, "secret-vault.json"), { persist: false }), enabled: true });
      const contextExtension: InlineExtension = {
        name: "test-context-with-system",
        factory(pi: ExtensionAPI) {
          pi.on("context_with_system", (event) => ({
            messages: [
              ...event.messages,
              { role: "system" as const, content: "MODULATOR_SYSTEM_MARKER", timestamp: Date.now() },
            ],
          }));
        },
      };
      const opts: LaunchOptions = { baseUrl: stub.url.toString().replace(/\/$/, ""), jwt: "t", agentDir, secretShield: shield };
      const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "s-shield");
      resourceLoaderOptions.extensionFactories.push(contextExtension);
      const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, resourceLoaderOptions });
      ({ session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), tools: [...tools] }));
      await session.prompt("hello");

      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.messages.filter((message) => message.role === "user")).toHaveLength(1);
      expect(bodies[0]!.tools?.map((tool) => tool.function.name)).toContain("read");
      const system = bodies[0]!.messages
        .filter((message) => message.role === "system")
        .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
        .join("\n");
      expect(system).toContain("## Working rules");
      expect(system).toContain("MODULATOR_SYSTEM_MARKER");
      expect(system.match(/Secret Shield is active locally/g) ?? []).toHaveLength(1);
    } finally {
      try {
        session?.dispose();
      } finally {
        try {
          await stub.stop(true);
        } finally {
          if (previousAgentDir === undefined) {
            delete process.env.PI_CODING_AGENT_DIR;
          } else {
            process.env.PI_CODING_AGENT_DIR = previousAgentDir;
          }
          try {
            if (cwd) rmSync(cwd, { recursive: true, force: true });
          } finally {
            if (agentDir) rmSync(agentDir, { recursive: true, force: true });
          }
        }
      }
    }
  }, 20_000);
});
