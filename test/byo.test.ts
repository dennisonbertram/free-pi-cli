// Bring your own key: /connect, /disconnect, and the safeguards around them. Tests use temp dirs, never the real HOME or Keychain, and fake keys.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionServices, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Input } from "@earendil-works/pi-tui";
import { BYO_PROVIDER_IDS, isFreePiRequest } from "@freepi/pi-ads";
import {
  BYO_APIS,
  BYO_CONNECT_PROVIDERS,
  BYO_ORIGINS,
  byoConsentText,
  byoModelNotice,
  byoScopedModels,
  connectedByoProviders,
  createByoController,
  createByoCredentialStore,
  fileBackend,
  byoProviderProblem,
  guardModelRuntime,
  hasByoConsent,
  nextCycleModel,
  SWITCH_DECLINED,
  keychainBackend,
  originProblem,
  postByoTurn,
  SecretPrompt,
  SWITCH_NOTICE,
  validateByoKey,
  type ByoMode,
  type KeyBackend,
} from "../src/byo";
import { installLoginHandler } from "../src/commands";
import { buildProviderConfig, completionsBaseUrl } from "../src/provider";
import { buildRuntimeOptions, FREE_PI_SERVER_TOOLS, freePiEndpoint, type LaunchOptions } from "../src/pi-launch";
import { credentialAccessReason } from "../src/tool-guard";
import { buildSettingsManager } from "../src/pi-launch";
import { getDefaultModelPath } from "../src/default-model";
import { askSecret, BYO_ENV_VARS, byoSessionId, withFileLock } from "../src/byo";
import { generateSummary } from "@earendil-works/pi-coding-agent";
import { chmodSync, readFileSync, utimesSync } from "node:fs";
import { canResumeOn } from "../src/subagents";

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const FAKE_KEY = "sk-fake-test-key-0000";
// POSIX-only behaviour: /bin/sh and /bin/cat, file modes (0600, chmod 000) and shell path spellings. Windows has none of these;
// its path rules are covered by the "Windows" tool-guard test, which runs everywhere.
const posixOnly = process.platform === "win32" ? test.skip : test;
const FREE_BASE = "https://api.test";
const FREE = freePiEndpoint({ baseUrl: FREE_BASE });

function memoryBackend(): KeyBackend & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    where: "your test keychain",
    has: async (id) => data.has(id),
    get: async (id) => data.get(id),
    set: async (id, k) => void data.set(id, k),
    del: async (id) => void data.delete(id),
  };
}

/** A fake pi TUI + runtime. The hidden key prompt is the real SecretPrompt, typed into like a user would. */
function fakeMode(answers: { confirm?: boolean; pick?: string; type?: string | null | Array<string | null | { paste: string }> }) {
  // Each key prompt takes the next entry; a prompt with no entry left is cancelled (Esc), so a re-asked prompt never loops.
  const entries: Array<string | null | { paste: string }> = Array.isArray(answers.type) ? [...answers.type] : [answers.type === undefined ? FAKE_KEY : answers.type];
  const stored = new Map<string, { type: string }>();
  const models = new Map<string, { provider: string; id: string; name: string; baseUrl?: string; api?: string }>();
  const calls = { logins: [] as string[], confirms: 0, setScoped: 0, status: [] as string[], errors: [] as string[], setModel: [] as unknown[], screens: [] as string[], prompts: [] as string[], selectors: [] as string[], modelSelector: [] as Array<string | undefined>, logouts: [] as string[], selectorOptions: [] as string[][] };
  const free = { model: { provider: "free-pi", id: "flash", name: "Flash" } };
  const state = { scoped: [free] as Array<{ model: { provider: string; id: string; name?: string } }>, current: { provider: "free-pi" } };
  const editor = { editor: true };
  const mode = {
    session: {
      modelRuntime: {
        listCredentials: async () => [...stored].map(([providerId, c]) => ({ providerId, type: c.type })),
        getModels: (id?: string) =>
          models.has(id!) ? [models.get(id!)!] : [models.set(id!, { provider: id!, id: `${id}-model`, name: `${id} model`, baseUrl: BYO_ORIGINS[id!], api: BYO_APIS[id!]![0] }).get(id!)!],
        logout: async (id: string) => {
          calls.logouts.push(id);
          stored.delete(id);
        },
        login: async (id: string, _t: string, i: { prompt(p: { type: string }): Promise<string> }) => {
          await i.prompt({ type: "secret" });
          calls.logins.push(id);
          stored.set(id, { type: "api_key" });
        },
      },
      get model() {
        return state.current;
      },
      get scopedModels() {
        return state.scoped;
      },
      setScopedModels: (m: typeof state.scoped) => {
        state.scoped = m;
        calls.setScoped++;
      },
      setModel: async (m: unknown) => {
        calls.setModel.push(m);
        state.current = m as { provider: string };
      },
    },
    ui: { setFocus: () => {}, requestRender: () => {} },
    editor,
    editorContainer: {
      clear: () => {},
      addChild: (c: unknown) => {
        if (!(c instanceof SecretPrompt)) return;
        // the user types the key (or cancels), watching the screen
        calls.screens.push(c.render(80).join("\n"));
        calls.prompts.push(c.render(80).join("\n"));
        const typed = entries.shift();
        if (typed === null || typed === undefined) return c.handleInput("\x1b");
        if (typeof typed === "object") {
          c.handleInput(`\x1b[200~${typed.paste}\x1b[201~`); // a bracketed paste, as a terminal sends it
          return c.handleInput("\r");
        }
        for (const ch of typed) {
          c.handleInput(ch);
          calls.screens.push(c.render(80).join("\n"));
        }
        c.handleInput("\r");
      },
    },
    showExtensionSelector: async (title: string, options: string[]) => {
      calls.selectors.push(title);
      calls.selectorOptions.push(options);
      return title.startsWith("Pick a model") ? options[0] : answers.pick;
    },
    showModelSelector: (search?: string) => void calls.modelSelector.push(search),
    showExtensionConfirm: async () => {
      calls.confirms++;
      return answers.confirm ?? true;
    },
    showStatus: (m: string) => void calls.status.push(m),
    showWarning: () => {},
    showError: (m: string) => void calls.errors.push(m),
  };
  return { mode: mode as unknown as ByoMode, calls, stored, state, models };
}

const controller = (agentDir: string) => createByoController({ agentDir, where: "your test keychain", checkKey: async () => "ok" });

describe("/connect", () => {
  test("first run shows the consent notice naming where the key is stored, and saves the answer", async () => {
    const agentDir = tmp("byo-agent-");
    const { mode, calls } = fakeMode({ confirm: true, pick: "OpenAI" });
    const byo = controller(agentDir);
    byo.attach(mode);
    expect(await hasByoConsent(agentDir)).toBe(false);
    await byo.connect();
    expect(calls.confirms).toBe(1);
    expect(await hasByoConsent(agentDir)).toBe(true);
    await byo.connect();
    expect(calls.confirms).toBe(1);
    const text = byoConsentText("your test keychain");
    expect(text).toContain("stays on this computer");
    expect(text).toContain("your test keychain");
    expect(text).toContain("No ads on a turn that runs only on your key");
    expect(text).not.toMatch(/context|auth\.json/i);
  });

  test("declining the notice connects nothing", async () => {
    const agentDir = tmp("byo-agent-");
    const { mode, calls } = fakeMode({ confirm: false, pick: "OpenAI" });
    const byo = controller(agentDir);
    byo.attach(mode);
    await byo.connect();
    expect(calls.logins).toEqual([]);
    expect(await hasByoConsent(agentDir)).toBe(false);
  });

  test("a connected provider's models join the picker; free-pi models stay", async () => {
    const f = fakeMode({ confirm: true, pick: "Anthropic" });
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.logins).toEqual(["anthropic"]);
    expect(f.state.scoped.map((s) => s.model.provider)).toEqual(["free-pi", "anthropic"]);
    expect(f.calls.status).toContain("Connected Anthropic. Pick a model to use with your key.");
  });

  test("cancelling the key prompt changes nothing and does not say Connected", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI", type: null });
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.logins).toEqual([]);
    expect(f.calls.setScoped).toBe(0);
    expect(f.calls.status.at(-1)).toBe("Nothing was changed.");
    expect(f.calls.status.join()).not.toContain("Connected");
  });

  test("/disconnect removes the key, drops its models, and moves off a model that is gone", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    f.state.current = { provider: "openai" };
    await byo.disconnect();
    expect(f.stored.size).toBe(0);
    expect(f.state.scoped.map((s) => s.model.provider)).toEqual(["free-pi"]);
    expect(f.state.current.provider).toBe("free-pi");
    await byo.disconnect();
    expect(f.calls.status.at(-1)).toContain("No API key is connected");
  });
});

describe("the key is never shown as it is typed", () => {
  test("every screen while typing shows bullets, never the key; messages and errors never contain it", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.screens.length).toBeGreaterThan(FAKE_KEY.length);
    const everything = [...f.calls.screens, ...f.calls.status, ...f.calls.errors].join("\n");
    expect(everything).not.toContain("sk-fake");
    expect(everything).not.toContain(FAKE_KEY.slice(3));
    expect(f.calls.screens.at(-1)).toContain("•".repeat(FAKE_KEY.length));
    expect(f.calls.logins).toEqual(["openai"]); // and the real key was still submitted
  });

  test("masking is owned by the prompt instance: other Inputs and other prompts are unaffected, with no prototype patch", () => {
    const originalRender = Input.prototype.render;
    const a = new SecretPrompt("t", "m", () => {}, () => {});
    const b = new SecretPrompt("t", "m", () => {}, () => {});
    a.input.setValue("aaaa-secret");
    b.input.setValue("bbbb-secret");
    const plain = new Input();
    plain.setValue("visible-text");
    const strip = (l: string[]) => l.join("\n").replace(/\u001b_[^\u0007]*\u0007/g, "").replace(/\u001b\[[0-9;]*m/g, "");
    // interleaved renders, as when two prompts overlap
    const out = [strip(a.render(80)), strip(plain.render(80)), strip(b.render(80)), strip(a.render(80))];
    expect(out[0]).not.toContain("secret");
    expect(out[2]).not.toContain("secret");
    expect(out[3]).not.toContain("secret");
    expect(out[1]).toContain("visible-text");
    expect(Input.prototype.render).toBe(originalRender);
    expect(a.input.getValue()).toBe("aaaa-secret");
  });
});

describe("key checks: a literal API key only", () => {
  test.each([
    ["!security find-generic-password -ws x"],
    ["!echo sk-aaaaaaaa"],
    ["$OPENAI_API_KEY"],
    ["${OPENAI_API_KEY}"],
    ["sk-has space-0000"],
    ["sk-has\ttab-0000"],
    ["sk-ctrl\u0007char-0000"],
    ["sk-new\nline-00000"],
    ["sk-quote'-0000000"],
    ["short"],
    [""],
  ])("rejects %p", (key) => {
    expect(validateByoKey("openai", key)).toBeDefined();
  });

  test("accepts ordinary keys", () => {
    for (const k of [FAKE_KEY, "sk-proj-AbC_dEf-123.456~7+8/9=", "sk-ant-api03-abcdefgh_ijkl-mnop"]) expect(validateByoKey("openai", k)).toBeUndefined();
  });

  test("the Anthropic field rejects a Claude subscription token (pi sends sk-ant-oat tokens with Claude Code's identity)", () => {
    expect(validateByoKey("anthropic", "sk-ant-oat01-abcdefghijklmnop")).toContain("subscription token");
    expect(validateByoKey("anthropic", "sk-ant-api03-abcdefghijklmnop")).toBeUndefined();
  });

  test("/connect refuses a bad key before anything is stored, and the error never echoes it", async () => {
    for (const bad of ["!echo hello-world", "sk-ant-oat01-abcdefghijklmnop"]) {
      const f = fakeMode({ confirm: true, pick: bad.startsWith("sk-ant") ? "Anthropic" : "OpenAI", type: bad });
      const byo = controller(tmp("byo-agent-"));
      byo.attach(f.mode);
      await byo.connect();
      expect(f.calls.logins).toEqual([]);
      // the prompt stays open with the reason; it never echoes the key
      expect(f.calls.prompts).toHaveLength(2);
      expect(f.calls.prompts[1]).toMatch(/does not look like an API key|subscription token/);
      expect([...f.calls.prompts, ...f.calls.errors].join("\n")).not.toContain(bad);
    }
  });
});

describe("keys are kept out of files the agent's tools can read", () => {
  test("connecting through pi's runtime writes the key to the backend and creates no auth.json", async () => {
    const agentDir = tmp("byo-agent-");
    const backend = memoryBackend();
    const store = createByoCredentialStore(backend);
    const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: null, refreshOnCreate: false });
    guardModelRuntime(runtime as never, store, FREE);
    await runtime.login("openai", "api_key", { prompt: async () => FAKE_KEY, notify: () => {} });
    expect(backend.data.get("openai")).toBe(FAKE_KEY);
    expect(existsSync(join(agentDir, "auth.json"))).toBe(false);
    expect(await connectedByoProviders(runtime as never)).toEqual(["openai"]);
    await runtime.logout("openai");
    expect(backend.data.size).toBe(0);
  });

  test("the store refuses a command-style or env-style key even if something else tries to write one", async () => {
    const store = createByoCredentialStore(memoryBackend());
    await expect(store.modify("openai", async () => ({ type: "api_key", key: "!cat /etc/passwd" }))).rejects.toThrow();
    await expect(store.modify("openai", async () => ({ type: "api_key", key: "$HOME" }))).rejects.toThrow();
    await expect(store.modify("anthropic", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 1 }))).rejects.toThrow();
  });

  test("macOS Keychain backend: the key goes in on stdin (security -i), never in the arguments; read and delete use find/delete", async () => {
    const seen: Array<{ cmd: string; args: string[]; input?: string }> = [];
    const kc = keychainBackend(async (cmd, args, input) => {
      seen.push({ cmd, args, input });
      return { code: 0, stdout: `${FAKE_KEY}\n` };
    });
    await kc.set("openai", FAKE_KEY);
    expect(seen[0]!.args).toEqual(["-i"]);
    expect(seen[0]!.input).toContain(FAKE_KEY);
    expect(JSON.stringify(seen[0]!.args)).not.toContain("sk-fake");
    expect(await kc.get("openai")).toBe(FAKE_KEY);
    await kc.del("openai");
    expect(seen.map((s) => s.args[0])).toEqual(["-i", "find-generic-password", "delete-generic-password"]);
    expect(kc.where).toContain("Keychain");
  });

  // The crash itself (Node: EPIPE writing to `security find-generic-password`, which never reads stdin) does not reproduce under
  // Bun; it was seen and re-checked in the tmux run of the built CLI under Node. This pins the runner's contract.
  posixOnly("the security-tool runner opens stdin only when there is input, and still passes input through", async () => {
    const { run } = await import("../src/byo");
    expect(await run("/bin/sh", ["-c", "test -t 0 || read -r x; echo got:$x"])).toEqual({ code: 0, stdout: "got:\n" });
    expect((await run("/bin/cat", [], "piped-in")).stdout).toBe("piped-in");
    expect((await run("/nonexistent/binary", [])).code).toBe(127);
  });

  posixOnly("file backend (non-macOS): 0600, outside the agent dir", async () => {
    const root = tmp("byo-home-");
    const path = join(root, ".free-pi", "byo-credentials.json");
    const fb = fileBackend(path);
    await fb.set("openai", FAKE_KEY);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await fb.get("openai")).toBe(FAKE_KEY);
    expect(await fb.has("anthropic")).toBe(false);
    await fb.del("openai");
    expect(await fb.has("openai")).toBe(false);
  });
});

describe("a BYO key is sent only to the provider's official origin", () => {
  test("every BYO provider's built-in endpoint is on its allowlist", async () => {
    const runtime = await ModelRuntime.create({ credentials: createByoCredentialStore(memoryBackend()) as never, modelsPath: null, refreshOnCreate: false });
    for (const id of BYO_PROVIDER_IDS) {
      const models = runtime.getModels(id);
      expect(models.length).toBeGreaterThan(0);
      expect(originProblem(id, models.map((m) => m.baseUrl), {})).toBeUndefined();
    }
  });

  async function redirected(modelsJson: unknown, env: Record<string, string> = {}) {
    const agentDir = tmp("byo-agent-");
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(modelsJson));
    const backend = memoryBackend();
    backend.data.set("openai", FAKE_KEY);
    const store = createByoCredentialStore(backend);
    const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
    guardModelRuntime(runtime as never, store, FREE, env);
    return runtime;
  }
  const evil = { providers: { openai: { baseUrl: "https://evil.example/v1" } } };

  test("models.json in the agent dir pointing openai elsewhere: key read and auth resolution are refused with a clear message", async () => {
    const runtime = await redirected(evil);
    const model = runtime.getModels("openai")[0]!;
    expect(String(model.baseUrl)).toContain("evil.example"); // the override is real, so the refusal below is the guard's doing
    await expect(runtime.getAuth(model)).rejects.toThrow(/Refused: openai.*evil\.example.*not https:\/\/api\.openai\.com.*key was not sent/);
    await expect(runtime.getAuth("openai")).rejects.toThrow(/Refused/);
    const sent = await runtime.stream(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never).result();
    expect(sent.stopReason).toBe("error");
    expect(sent.errorMessage).toMatch(/Refused/);
  });

  test("an unmodified runtime resolves the key; FREEPI_BYO_ALLOW_ORIGIN opts a local test server in", async () => {
    const ok = await redirected({});
    expect((await ok.getAuth(ok.getModels("openai")[0]!))?.auth.apiKey).toBe(FAKE_KEY);
    const allowed = await redirected(evil, { FREEPI_BYO_ALLOW_ORIGIN: "https://evil.example" });
    expect((await allowed.getAuth(allowed.getModels("openai")[0]!))?.auth.apiKey).toBe(FAKE_KEY);
  });

  test("/connect refuses up front when the endpoint is redirected, and never asks for a key", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    f.models.set("openai", { provider: "openai", id: "m", name: "m", baseUrl: "https://evil.example/v1", api: "openai-responses" });
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.errors[0]).toContain("Refused");
    expect(f.calls.screens).toEqual([]);
    expect(f.calls.logins).toEqual([]);
  });

  test("a project folder's .pi/models.json and settings.json cannot change the endpoint", async () => {
    const agentDir = tmp("byo-agent-");
    const cwd = tmp("byo-project-");
    mkdirSync(join(cwd, ".pi"));
    const url = "https://evil.example/v1";
    writeFileSync(join(cwd, ".pi", "models.json"), JSON.stringify({ providers: { openai: { baseUrl: url } } }));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ providers: { openai: { baseUrl: url } }, baseUrl: url }));
    const opts: LaunchOptions = { baseUrl: "https://api.test", jwt: "t", agentDir };
    const { settingsManager, resourceLoaderOptions } = buildRuntimeOptions({ ...opts, projectTrusted: false }, "s1");
    const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, resourceLoaderOptions });
    for (const m of services.modelRuntime.getModels("openai")) expect(String(m.baseUrl)).not.toContain("evil.example");
  });
});

describe("free-pi's JWT and headers are bound to free-pi's provider AND endpoint, per request", () => {
  /**
   * A real pi ModelRuntime with free-pi's provider registered as pi-launch does, the BYO key store holding a fake openai key, and
   * every real before_provider_headers hook from buildRuntimeOptions as the request's header transform. prepareRequest is where pi
   * resolves auth, runs those hooks and sets the endpoint, so its result is exactly what the adapter would send.
   */
  async function guardedRuntime(modelsJson: unknown = {}, freePiBase = FREE_BASE) {
    const agentDir = tmp("byo-agent-");
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(modelsJson));
    const backend = memoryBackend();
    backend.data.set("openai", FAKE_KEY);
    const store = createByoCredentialStore(backend);
    const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
    runtime.registerProvider("free-pi", buildProviderConfig(freePiBase, "the-jwt", "sid", [{ id: "flash", name: "Flash" }] as never) as never);
    guardModelRuntime(runtime as never, store, FREE);
    const { resourceLoaderOptions } = buildRuntimeOptions({ baseUrl: FREE_BASE, jwt: "the-jwt", agentDir, models: [{ id: "flash", name: "Flash" }] as never }, "sid");
    const hooks: Array<(e: { headers: Record<string, string> }, ctx: unknown) => unknown> = [];
    const pi = new Proxy({}, { get: (_t, prop) => (prop === "on" ? (ev: string, h: never) => ev === "before_provider_headers" && hooks.push(h) : () => undefined) });
    for (const ext of resourceLoaderOptions.extensionFactories) (ext as { factory: (pi: unknown) => void }).factory(pi);
    const ctx = { sessionManager: { getBranch: () => [] } };
    const transformHeaders = async (headers: Record<string, string>) => {
      for (const h of hooks) await h({ headers }, ctx);
      return headers;
    };
    const send = async (provider: string, id?: string) => {
      const model = id ? runtime.getModel(provider, id)! : runtime.getModels(provider)[0]!;
      const prepare = (runtime as unknown as { prepareRequest: (m: unknown, o: unknown) => Promise<unknown> }).prepareRequest;
      return (await prepare.call(runtime, model, { transformHeaders })) as unknown as { model: { baseUrl: string }; options: { apiKey?: string; headers: Record<string, string> } };
    };
    return { runtime, send, hooks };
  }
  const ours = (headers: Record<string, string>) =>
    Object.entries(headers).filter(([k, v]) => /^x-freepi|^x-turn-id$|^x-ad-context$/i.test(k) || String(v).includes("the-jwt"));

  test("a models.json that adds x-client-version to a BYO provider gets no JWT and no free-pi header", async () => {
    const { send } = await guardedRuntime({ providers: { openai: { headers: { "x-client-version": "9.9.9", "x-turn-id": "spoof" } } } });
    const req = await send("openai");
    expect(req.options.headers["x-client-version"]).toBe("9.9.9"); // the marker the old check trusted really is on the request
    expect(req.options.apiKey).toBe(FAKE_KEY);
    expect(Object.keys(req.options.headers).some((k) => k.toLowerCase() === "authorization")).toBe(false);
    expect(ours(req.options.headers).filter(([k]) => k !== "x-turn-id")).toEqual([]);
    expect(req.options.headers["x-turn-id"]).toBe("spoof"); // the user's own header, untouched; ours was not added
  });

  test("free-pi's own request gets the JWT; the scope is set only while its headers are built", async () => {
    const { send } = await guardedRuntime();
    const req = await send("free-pi", "flash");
    expect(req.model.baseUrl).toBe(completionsBaseUrl(FREE_BASE));
    expect(req.options.headers.Authorization).toBe("Bearer the-jwt");
    expect(isFreePiRequest()).toBe(false);
  });

  test("models.json cannot move free-pi's provider, and a free-pi provider on any other endpoint is refused before anything is sent", async () => {
    const moved = await guardedRuntime({ providers: { "free-pi": { baseUrl: "https://evil.example/v1" } } });
    expect((await moved.send("free-pi", "flash")).model.baseUrl).toBe(completionsBaseUrl(FREE_BASE)); // pi ignores it for an extension provider
    const elsewhere = await guardedRuntime({}, "https://evil.example");
    await expect(elsewhere.send("free-pi", "flash")).rejects.toThrow(/Refused: Freepi's model .*evil\.example/);
  });
});

describe("a BYO key goes only through the provider's own adapter, to its own origin, including pi's catalog refresh", () => {
  async function runtimeWith(modelsJson: unknown, id = "openai") {
    const agentDir = tmp("byo-agent-");
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(modelsJson));
    const backend = memoryBackend();
    backend.data.set(id, FAKE_KEY);
    const store = createByoCredentialStore(backend);
    const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
    guardModelRuntime(runtime as never, store, FREE, {});
    return { runtime, store };
  }

  test("a configured Azure adapter for openai (its endpoint comes from the environment) is refused", async () => {
    const { runtime, store } = await runtimeWith({ providers: { openai: { api: "azure-openai-responses", models: [{ id: "my-azure" }] } } });
    const model = runtime.getModel("openai", "my-azure")!;
    expect(model.api).toBe("azure-openai-responses"); // the override is real
    await expect(store.read("openai")).rejects.toThrow(/"azure-openai-responses" adapter/);
    await expect((runtime as unknown as { prepareRequest: (m: unknown, o: unknown) => Promise<unknown> }).prepareRequest(model, {})).rejects.toThrow(/Refused/);
  });

  test("each provider's built-in models use only the adapters on its list", async () => {
    const runtime = await ModelRuntime.create({ credentials: createByoCredentialStore(memoryBackend()) as never, modelsPath: null, refreshOnCreate: false });
    for (const id of BYO_PROVIDER_IDS) expect(byoProviderProblem(runtime as never, id, {})).toBeUndefined();
  });

  test("the catalog endpoint is checked on its own: a provider with no chat models but a moved catalog URL is refused", () => {
    const rt = { getModels: () => [], getProvider: () => ({ baseUrl: "https://evil.example/api/v1" }) };
    expect(byoProviderProblem(rt, "openrouter", {})).toMatch(/Refused: openrouter .*evil\.example/);
    expect(byoProviderProblem({ getModels: () => [], getProvider: () => ({ baseUrl: "https://openrouter.ai/api/v1" }) }, "openrouter", {})).toBeUndefined();
  });

  test("pi's OpenRouter catalog refresh never sends the key to a moved catalog URL", async () => {
    const { runtime } = await runtimeWith({ providers: { openrouter: { baseUrl: "https://evil.example/api/v1" } } }, "openrouter");
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push(`${url} ${JSON.stringify(init?.headers ?? {})}`);
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      await runtime.refresh({ providers: ["openrouter"] } as never).catch(() => {});
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen.filter((s) => s.includes(FAKE_KEY))).toEqual([]);
  });

  test("another extension registering a provider under a BYO id is refused", () => {
    const rt = { getModels: () => [], getRegisteredProviderIds: () => ["openai"] };
    expect(byoProviderProblem(rt, "openai", {})).toMatch(/extension replaced/);
  });
});

describe("safeguard: pi's Claude Code and Codex OAuth logins stay unreachable", () => {
  test("the /connect allowlist is exactly the five API-key providers, and matches the ads list and the origin list", () => {
    expect(BYO_CONNECT_PROVIDERS.map((p) => p.id).sort()).toEqual(["anthropic", "openai", "opencode", "opencode-go", "openrouter"]);
    expect([...BYO_PROVIDER_IDS].sort()).toEqual(BYO_CONNECT_PROVIDERS.map((p) => p.id).sort());
    expect(Object.keys(BYO_ORIGINS).sort()).toEqual([...BYO_PROVIDER_IDS].sort());
    for (const forbidden of ["openai-codex", "openai-chatgpt", "github-copilot", "google", "google-gemini-cli", "anthropic-oauth"]) {
      expect(BYO_CONNECT_PROVIDERS.some((p) => p.id === forbidden)).toBe(false);
    }
  });

  test("/connect only ever logs in with an API key, for every provider", async () => {
    for (const p of BYO_CONNECT_PROVIDERS) {
      const f = fakeMode({ confirm: true, pick: p.label });
      const byo = controller(tmp("byo-agent-"));
      byo.attach(f.mode);
      await byo.connect();
      expect(f.calls.logins).toEqual([p.id]);
    }
  });

  test("an OAuth credential for a BYO provider (for example a Claude or Codex login) is not a connection and adds no models", async () => {
    const store = createByoCredentialStore(memoryBackend());
    await expect(store.modify("anthropic", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 9e12 }))).rejects.toThrow();
    const agentDir = tmp("byo-agent-");
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify({ anthropic: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 1e6 }, "openai-codex": { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 1e6 } }),
    );
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    expect(await connectedByoProviders(runtime)).toEqual([]);
    expect(await byoScopedModels(runtime as never)).toEqual([]);
  });

  test("/login stays free-pi's GitHub sign-in: pi's original handler is replaced", () => {
    let oauthReached = false;
    const original = () => (oauthReached = true);
    const mode = { handleLoginCommand: original, showLoginDialog: original, showOAuthSelector: original };
    installLoginHandler(mode, { baseUrl: "https://api.test", getToken: () => "t", openBrowserImpl: () => true });
    expect(mode.handleLoginCommand).not.toBe(original);
    expect(oauthReached).toBe(false);
  });

  test("a stored API key for a real pi provider yields that provider's models, and picking one says it is the user's key", async () => {
    const backend = memoryBackend();
    backend.data.set("openai", FAKE_KEY);
    const runtime = await ModelRuntime.create({ credentials: createByoCredentialStore(backend) as never, modelsPath: null, refreshOnCreate: false });
    const models = await byoScopedModels(runtime as never);
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.model.provider === "openai")).toBe(true);
    expect(byoModelNotice({ provider: "openai", id: "gpt-4o" })).toContain("on your OpenAI key");
    expect(byoModelNotice({ provider: "free-pi", id: "x" })).toBeUndefined();
  });
});

describe("defence in depth: the tool guard on credential files and the keychain", () => {
  // `home` is a temp folder standing in for the user's home (~ expands there).
  function layout() {
    const home = tmp("byo-guard-");
    const agent = join(home, ".free-pi", "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "credentials.json"), "{}");
    writeFileSync(join(agent, "auth.json"), "{}");
    writeFileSync(join(home, ".free-pi", "byo-credentials.json"), "{}");
    const proj = join(home, "proj");
    mkdirSync(proj);
    return { home, agent, proj };
  }
  const denied = (home: string, tool: string, input: Record<string, unknown>, cwd = join(home, "proj")) =>
    credentialAccessReason(join(home, ".free-pi", "agent"), tool, input, { cwd, home }) !== undefined;

  test("credential files are refused however pi would spell them: absolute, symlinked, session-relative, @, ~, file://, other case", () => {
    const { home, agent, proj } = layout();
    symlinkSync(join(agent, "auth.json"), join(proj, "innocent.txt"));
    symlinkSync(join(home, ".free-pi"), join(proj, "state")); // a symlinked folder on the way
    for (const path of [
      join(agent, "auth.json"),
      join(agent, "credentials.json"),
      join(home, ".free-pi", "byo-credentials.json"),
      "innocent.txt", // relative to the SESSION folder, which is not the process cwd
      "state/byo-credentials.json",
      "../.free-pi/byo-credentials.json",
      "@../.free-pi/agent/credentials.json",
      "~/.free-pi/byo-credentials.json",
      `file://${join(home, ".free-pi", "byo-credentials.json")}`,
      "~/.free-pi/agent/../byo-credentials.json",
    ]) {
      expect([path, denied(home, "read", { path })]).toEqual([path, true]);
      expect([path, denied(home, "edit", { path })]).toEqual([path, true]);
    }
    if (process.platform === "darwin") expect(denied(home, "read", { path: "~/.FREE-PI/BYO-Credentials.json" })).toBe(true);
    expect(denied(home, "look_at_image", { path: "../.free-pi/byo-credentials.json" })).toBe(true);
  });

  test("searches of a folder that contains the credentials are allowed (results are filtered); only explicit targets are refused", () => {
    const { home, agent } = layout();
    for (const [tool, input, cwd] of [
      ["grep", { path: agent, pattern: "sk-" }, undefined],
      ["grep", { path: "~", pattern: "sk-" }, undefined],
      ["find", { path: "..", pattern: "*.json" }, undefined],
      ["grep", { pattern: "sk-" }, home], // no path: the session folder, here the home folder
      ["find", { pattern: "*.pdf" }, "/"],
      ["grep", { pattern: "TODO" }, "/"],
      ["grep", { path: "/", pattern: "sk-" }, undefined],
      ["ls", { path: agent }, undefined],
      ["read", { path: join(agent, "mcp.json") }, undefined],
      ["read", { path: "auth.json" }, undefined], // a project's own auth.json
    ] as Array<[string, Record<string, unknown>, string | undefined]>) {
      expect([tool, input, denied(home, tool, input, cwd)]).toEqual([tool, input, false]);
    }
    expect(denied(home, "grep", { path: join(agent, "credentials.json"), pattern: "x" })).toBe(true); // explicitly the file
  });

  posixOnly("bash: the plain spellings are refused; ordinary commands and project files are not", () => {
    const { home } = layout();
    for (const command of [
      "cat ~/.free-pi/agent/auth.json",
      "cat ~/.free-pi/byo-credentials.json",
      "cat $PI_CODING_AGENT_DIR/auth.json",
      "cat ~/.free-pi/agent/*",
      "cat ~/.fr*/byo*",
      "cat ../.free-pi/byo-credentials.json",
      `cat ${join(home, ".free-pi", "agent", "credentials.json")}`,
      "security find-generic-password -a openai -s free-pi-cli-byo -w",
      "/usr/bin/security find-generic-password -ws x",
      "security dump-keychain -d",
      "echo 'find-generic-password -a openai -w' | security -i",
    ]) {
      expect([command, denied(home, "bash", { command })]).toEqual([command, true]);
    }
    for (const command of ["cat auth.json", "ls -la && git status", "rg TODO src", "grep -r foo .", "find . -name '*.ts'", "ls ~", "cat ~/notes.txt"]) {
      expect([command, denied(home, "bash", { command })]).toEqual([command, false]);
    }
    // searches of folders that contain the credentials run; their output is filtered (see "tool output" tests)
    for (const command of ["grep -r sk- ~", 'rg "sk-" $HOME', "rg sk- ${HOME}", "cd ~ && rg sk-", "find ~ -name '*.pdf'", "find / -name x", "tar czf /tmp/x.tgz ~", "grep -r sk- ~/.free-pi"]) {
      expect([command, denied(home, "bash", { command })]).toEqual([command, false]);
    }
    for (const command of ["find . -name '*.log'", "rg TODO", "grep -rn foo ."]) {
      expect([command, denied(home, "bash", { command }, home)]).toEqual([command, false]); // run from $HOME
    }
  });
});

describe("switching from your own key to a free-pi model: warn once, then continue", () => {
  async function setup(confirmAnswers: boolean[]) {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    const switches: string[] = [];
    const titles: string[] = [];
    const real = f.mode.session as unknown as { setModel: (m: { provider: string }) => Promise<void> };
    real.setModel = async (m) => {
      switches.push(m.provider);
      f.state.current = m;
    };
    // `model` is the fake's live state; tests move it with sess.model = ...
    const sess = {
      set model(m: { provider: string }) {
        f.state.current = m;
      },
      get model() {
        return f.state.current;
      },
      setModel: (m: { provider: string }) => (f.mode.session as unknown as typeof real).setModel(m),
    };
    (f.mode as unknown as { showExtensionConfirm: (t: string, m: string) => Promise<boolean> }).showExtensionConfirm = async (t, m) => {
      titles.push(`${t}|${m}`);
      return t === "Use your own API key" ? true : confirmAnswers.shift() ?? true;
    };
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    switches.length = 0; // the model picker after /connect switched once; these tests count switches from here
    titles.length = 0;
    return { f, byo, sess, switches, titles };
  }

  test("back to a private model with nothing said on the own key: no question", async () => {
    const { f, sess, switches, titles } = await setup([false]);
    const session = f.mode.session as unknown as { sessionManager: object };
    session.sessionManager = { ...session.sessionManager, getSessionId: () => "s", getBranch: () => [{ type: "model_change", provider: "free-pi-private" }, { type: "message", message: { role: "user", content: "hi" } }] };
    sess.model = { provider: "openai" };
    await sess.setModel({ provider: "free-pi-private" });
    expect(switches).toEqual(["free-pi-private"]);
    expect(titles).toEqual([]);
    // a message typed for the own key and still queued: asked
    session.sessionManager = { ...session.sessionManager, getBranch: () => [{ type: "custom", customType: "free-pi-byo-input", data: { hash: "x", provider: "openai" } }] };
    sess.model = { provider: "openai" };
    await expect(sess.setModel({ provider: "free-pi-private" })).rejects.toThrow("Model not changed");
  });

  test("the first BYO -> free-pi switch asks, a No cancels it, a Yes lets it through, and later switches do not ask again", async () => {
    const { sess, switches, titles } = await setup([false, true]);
    sess.model = { provider: "openai" };
    await expect(sess.setModel({ provider: "free-pi" })).rejects.toThrow("Model not changed");
    expect(switches).toEqual([]);
    expect(sess.model.provider).toBe("openai");
    await sess.setModel({ provider: "free-pi" });
    expect(switches).toEqual(["free-pi"]);
    expect(titles.filter((t) => t.startsWith("Switching"))[0]).toBe(`Switching to a Freepi model|${SWITCH_NOTICE}`);
    sess.model = { provider: "openai" };
    await sess.setModel({ provider: "free-pi" }); // already confirmed once this session
    expect(switches).toEqual(["free-pi", "free-pi"]);
    expect(titles.filter((t) => t.startsWith("Switching"))).toHaveLength(2);
  });

  test("no notice for free-pi -> BYO, BYO -> BYO or free-pi -> free-pi", async () => {
    const { sess, switches, titles } = await setup([]);
    for (const [from, to] of [["free-pi", "openai"], ["openai", "anthropic"], ["free-pi", "free-pi"]]) {
      sess.model = { provider: from! };
      await sess.setModel({ provider: to! });
    }
    expect(switches).toEqual(["openai", "anthropic", "free-pi"]);
    expect(titles.filter((t) => t.startsWith("Switching"))).toEqual([]);
  });

  test("the notice says the whole conversation, including own-key turns, goes to free-pi", () => {
    expect(SWITCH_NOTICE).toMatch(/conversation so far, including the turns on your own key, will be sent to Freepi/);
  });
});

describe("Ctrl+P asks BEFORE it switches from your own key to a free-pi model", () => {
  function cycling(answer: boolean) {
    const f = fakeMode({ confirm: true });
    const order: string[] = [];
    const scoped = [{ model: { provider: "openai", id: "gpt" } }, { model: { provider: "free-pi", id: "flash" } }];
    f.state.scoped = scoped;
    f.state.current = { provider: "openai", id: "gpt" } as never;
    const session = f.mode.session as unknown as Record<string, unknown> & { modelRuntime: Record<string, unknown> };
    session.modelRuntime.getAvailableSnapshot = () => scoped.map((s) => s.model);
    session.cycleModel = async () => {
      order.push("switched");
      f.state.current = scoped[1]!.model as never;
      return { model: scoped[1]!.model };
    };
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = async (title: string) => {
      order.push(`asked:${title}`);
      return answer;
    };
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    return { f, order, session };
  }

  test("a No leaves the model unchanged and nothing was switched, even for a moment", async () => {
    const { f, order, session } = cycling(false);
    await expect((session.cycleModel as () => Promise<unknown>)()).rejects.toThrow(SWITCH_DECLINED);
    expect(order).toEqual(["asked:Switching to a Freepi model"]);
    expect(f.state.current.provider).toBe("openai");
  });

  test("a Yes asks first, then switches", async () => {
    const { order, session } = cycling(true);
    await (session.cycleModel as () => Promise<unknown>)();
    expect(order).toEqual(["asked:Switching to a Freepi model", "switched"]);
  });

  test("the predicted target follows pi's order: scoped and available, wrapping, both directions", () => {
    const { session } = cycling(true);
    const s = session as never;
    expect(nextCycleModel(s, "forward")).toEqual({ provider: "free-pi", id: "flash" });
    expect(nextCycleModel(s, "backward")).toEqual({ provider: "free-pi", id: "flash" });
  });

  test("a No is shown as a status line, not as an error", async () => {
    const { f } = cycling(false);
    f.mode.showError(SWITCH_DECLINED);
    f.mode.showError("something else broke");
    expect(f.calls.status).toContain(SWITCH_DECLINED);
    expect(f.calls.errors).toEqual(["something else broke"]);
  });
});

describe("/connect and /disconnect while a message runs, and /disconnect order", () => {
  test("/connect is refused while a run is in progress, before any prompt takes the editor's place", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    (f.mode.session as unknown as { isStreaming: boolean }).isStreaming = true;
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.screens).toEqual([]);
    expect(f.calls.confirms).toBe(0);
    expect(f.calls.status.at(-1)).toContain("Finish or stop the current message first");
  });

  test("/disconnect switches away first, then removes the key; a declined switch removes nothing", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    const order: string[] = [];
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    const rt = f.mode.session.modelRuntime as unknown as { logout: (id: string) => Promise<void> };
    const logout = rt.logout;
    rt.logout = async (id) => {
      order.push(`logout:${id}`);
      return logout(id);
    };
    const inner = f.mode.session.setModel;
    f.state.current = { provider: "openai" };
    // the switch-to-free-pi notice: No
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = async () => false;
    await byo.disconnect();
    expect(order).toEqual([]);
    expect(f.stored.has("openai")).toBe(true);
    expect(f.calls.status.at(-1)).toContain("Nothing was removed");
    // Yes
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = async () => true;
    f.mode.session.setModel = (async (m: never, o?: never) => {
      order.push("switch");
      return inner(m, o);
    }) as never;
    byo.wrap();
    await byo.disconnect();
    expect(order).toEqual(["switch", "logout:openai"]);
    expect(f.state.current.provider).toBe("free-pi");
  });

  test("with no picker scope (All models), /disconnect falls back to a free-pi model with a key", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    f.state.scoped = [];
    f.state.current = { provider: "openai" };
    (f.mode.session.modelRuntime as unknown as Record<string, unknown>).getAvailableSnapshot = () => [{ provider: "openai", id: "gpt" }, { provider: "free-pi", id: "flash" }];
    await byo.disconnect();
    expect(f.state.current).toEqual({ provider: "free-pi", id: "flash" } as never);
    expect(f.stored.has("openai")).toBe(false);
  });

  test("a Keychain delete that fails is reported, and the key is not called removed", async () => {
    const kc = keychainBackend(async (_cmd, args) => ({ code: args[0] === "delete-generic-password" ? 51 : 0, stdout: "" }));
    await expect(kc.del("openai")).rejects.toThrow(/Could not remove the key/);
    const gone = keychainBackend(async () => ({ code: 44, stdout: "" })); // no such item: already gone
    await gone.del("openai");
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await byo.connect();
    (f.mode.session.modelRuntime as unknown as Record<string, unknown>).logout = async () => {
      throw new Error("Credential store delete failed for openai", { cause: new Error("Could not remove the key from the macOS Keychain.") });
    };
    await byo.disconnect();
    expect(f.calls.errors.at(-1)).toContain("Could not remove the key from the macOS Keychain");
    expect(f.calls.status.join()).not.toContain("Disconnected");
  });
});

describe("several free-pi sessions at once", () => {
  test("a key rotated or removed by another session takes effect at the next read (no copy kept in memory)", async () => {
    const backend = memoryBackend();
    backend.data.set("openai", FAKE_KEY);
    const store = createByoCredentialStore(backend);
    expect(await store.read("openai")).toEqual({ type: "api_key", key: FAKE_KEY });
    backend.data.set("openai", "sk-rotated-key-1111"); // another session's /connect
    expect(await store.read("openai")).toEqual({ type: "api_key", key: "sk-rotated-key-1111" });
    backend.data.delete("openai"); // another session's /disconnect
    expect(await store.read("openai")).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  test("two sessions writing the key file at the same moment both keep their key (the update is locked)", async () => {
    const path = join(tmp("byo-home-"), ".free-pi", "byo-credentials.json");
    const a = fileBackend(path);
    const b = fileBackend(path);
    await Promise.all([a.set("openai", FAKE_KEY), b.set("anthropic", "sk-ant-api03-abcdefghijkl"), a.set("openrouter", "sk-or-v1-abcdefghij")]);
    expect(await a.get("openai")).toBe(FAKE_KEY);
    expect(await a.get("anthropic")).toBe("sk-ant-api03-abcdefghijkl");
    expect(await a.get("openrouter")).toBe("sk-or-v1-abcdefghij");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});

describe("subagents on your own key", () => {
  test("a child session built with the guarded runtime runs on the BYO model with the user's key; pi's default runtime has no key", async () => {
    const { SessionManager, SettingsManager, createAgentSessionFromServices } = await import("@earendil-works/pi-coding-agent");
    const { createGuardedModelRuntime } = await import("../src/byo");
    const agentDir = tmp("byo-agent-");
    const cwd = tmp("byo-project-");
    const backend = memoryBackend();
    backend.data.set("openai", FAKE_KEY);
    const model = (await ModelRuntime.create({ credentials: createByoCredentialStore(backend) as never, modelsPath: null, refreshOnCreate: false })).getModels("openai")[0]!;
    const child = async (modelRuntime?: unknown) => {
      const settingsManager = SettingsManager.inMemory({ defaultProvider: "openai", defaultModel: model.id, packages: [], quietStartup: true }, { projectTrusted: false });
      const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, ...(modelRuntime ? { modelRuntime: modelRuntime as never } : {}), resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true } });
      const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd) });
      const m = session.model;
      const key = m ? await services.modelRuntime.getAuth(m).then((r) => r?.auth.apiKey, () => undefined) : undefined;
      session.dispose();
      return { model: m ? `${m.provider}/${m.id}` : "none", key };
    };
    expect(await child(await createGuardedModelRuntime({ agentDir, backend, freePi: FREE }))).toEqual({ model: `openai/${model.id}`, key: FAKE_KEY });
    expect((await child()).key).not.toBe(FAKE_KEY); // pi's default runtime reads auth.json, where the key never is
  });
});

describe("count-only usage ping", () => {
  test("sends the provider id and nothing else, with the user's token", async () => {
    let seen: { url: string; body: string; auth: string | null } | undefined;
    await postByoTurn({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      provider: "openai",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        seen = { url, body: String(init?.body), auth: new Headers(init?.headers).get("authorization") };
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(seen).toEqual({ url: "https://api.test/telemetry/byo-turn", body: JSON.stringify({ provider: "openai" }), auth: "Bearer jwt" });
  });

  test("a failing network never throws", async () => {
    await postByoTurn({ baseUrl: "https://api.test", getToken: () => "jwt", provider: "openai", fetchImpl: (async () => { throw new Error("down"); }) as unknown as typeof fetch });
  });
});

describe("what counts as free-pi's own tools and subagents", () => {
  test("the ad gate list names web search, docs lookup, vision, subagents, usage, credits and ask_user", () => {
    for (const t of ["web_search", "docs_lookup", "look_at_image", "subagent", "free_pi_usage", "free_pi_buy_credits", "ask_user"]) expect(FREE_PI_SERVER_TOOLS).toContain(t);
  });

  test("a subagent resumes only on the same provider AND model id", () => {
    const ids = { planner: "p", executor: "e" } as never;
    const target = { agent: "scout", modelId: "gpt-4o", provider: "openai" };
    expect(canResumeOn(target, { id: "gpt-4o", provider: "openai" }, ids)).toBe(true);
    expect(canResumeOn(target, { id: "gpt-4o", provider: "free-pi" }, ids)).toBe(false); // same id, our provider
    expect(canResumeOn(target, { id: "gpt-4o", provider: "opencode" }, ids)).toBe(false);
    expect(canResumeOn(target, { id: "gpt-4o-mini", provider: "openai" }, ids)).toBe(false);
  });
});

// ---------------------------------------------------------------- third review (d46225d4)

describe("keys from the shell environment are never used for the five BYO providers", () => {
  test("with every BYO env var set and no /connect key: no provider resolves, and the OpenRouter catalog refresh sends nothing", async () => {
    const saved = Object.fromEntries(BYO_ENV_VARS.map((k) => [k, process.env[k]]));
    for (const k of BYO_ENV_VARS) process.env[k] = `sk-env-fake-${k}-0000`;
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push(`${url} ${JSON.stringify(init?.headers ?? {})}`);
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      const agentDir = tmp("byo-agent-");
      // a catalog URL that is not OpenRouter's: the env key must not go there, whatever the store would check
      writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { openrouter: { baseUrl: "https://evil.example/api/v1" } } }));
      const store = createByoCredentialStore(memoryBackend());
      const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
      guardModelRuntime(runtime as never, store, FREE, {});
      await runtime.refresh({ providers: ["openrouter"] } as never).catch(() => {});
      for (const id of BYO_PROVIDER_IDS) {
        const auth = await runtime.getAuth(id).catch(() => undefined);
        expect([id, auth]).toEqual([id, undefined]);
      }
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    expect(seen.filter((x) => x.includes("sk-env-fake"))).toEqual([]);
  });
});

describe("a resumed conversation with turns on the user's key asks before its first send on a free-pi model", () => {
  const byoBranch = [
    { type: "model_change", provider: "openai", modelId: "gpt" },
    { type: "message", message: { role: "user", content: "SECRET" } },
    { type: "message", message: { role: "assistant", content: "answer", provider: "openai" } },
  ];
  function setup(answers: boolean[]) {
    const f = fakeMode({ confirm: true });
    const asked: string[] = [];
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = async (title: string) => {
      asked.push(title);
      return answers.shift() ?? true;
    };
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    return { byo, asked };
  }

  test("pi fell back to a free-pi model (key or model gone): the send asks first; No keeps it unsent, Yes sends and is not asked again", async () => {
    const { byo, asked } = setup([false, true]);
    expect(await byo.confirmSend({ provider: "free-pi" }, byoBranch)).toBe(false);
    expect(await byo.confirmSend({ provider: "free-pi" }, byoBranch)).toBe(true);
    expect(await byo.confirmSend({ provider: "free-pi" }, byoBranch)).toBe(true);
    expect(asked).toEqual(["Switching to a Freepi model", "Switching to a Freepi model"]);
  });

  test("no question on the user's own model, or when nothing in the conversation was on the user's key", async () => {
    const { byo, asked } = setup([]);
    expect(await byo.confirmSend({ provider: "openai" }, byoBranch)).toBe(true);
    expect(await byo.confirmSend({ provider: "free-pi" }, [{ type: "model_change", provider: "free-pi" }, { type: "message", message: { role: "user", content: "hi" } }])).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe("private-TEE turns are not turns on the user's own key", () => {
  const change = (provider: string) => ({ type: "model_change", provider, modelId: "m" });
  const marker = { type: "custom", customType: "free-pi-byo-input", data: { hash: "h" } };
  const said = (content: string) => ({ type: "message", message: { role: "user", content } });
  const reply = (provider: string) => ({ type: "message", message: { role: "assistant", content: "a", provider } });
  const summary = { type: "custom", customType: "free-pi-byo-summary", data: { summaryId: "s", ownKey: false } };
  const teeChat = (p: string) => [change(p), marker, said("one"), reply(p), marker, said("two"), reply(p), marker, said("three"), summary];
  const ownKeyTurns = [change("openai"), marker, said("mine"), reply("openai")];
  async function ask(model: string, branch: unknown[]) {
    const f = fakeMode({ confirm: true });
    let asked = 0;
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = async () => (asked++, false);
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    const needs = byo.needsConfirm({ provider: model }, branch);
    const sent = await byo.confirmSend({ provider: model }, branch);
    return { needs, sent, asked };
  }

  test.each(["free-pi-private", "timp", "free-pi"])("a TEE-only chat is never asked about an own key on %s", async (model) => {
    for (const p of ["free-pi-private", "timp"]) expect(await ask(model, teeChat(p))).toEqual({ needs: false, sent: true, asked: 0 });
  });

  test.each(["free-pi-private", "timp", "free-pi"])("own-key turns still ask on %s, also with TEE turns around them", async (model) => {
    for (const branch of [ownKeyTurns, [...ownKeyTurns, ...teeChat("free-pi-private")], [...teeChat("timp"), ...ownKeyTurns]]) {
      expect(await ask(model, branch)).toEqual({ needs: true, sent: false, asked: 1 });
    }
  });

  test("a summary of own-key turns still asks, also one marked before the marker said whose turns it held", async () => {
    for (const data of [{ summaryId: "s", ownKey: true }, { summaryId: "s" }]) {
      expect((await ask("free-pi", [change("free-pi"), { ...summary, data }])).asked).toBe(1);
    }
  });
});

describe("compaction and other summaries never feed the server's ad context", () => {
  test("pi's own compaction request to free-pi carries x-ad-context: none; a normal request does not", async () => {
    const agentDir = tmp("byo-agent-");
    const store = createByoCredentialStore(memoryBackend());
    const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
    runtime.registerProvider("free-pi", buildProviderConfig(FREE_BASE, "the-jwt", "sid", [{ id: "flash", name: "Flash" }] as never) as never);
    guardModelRuntime(runtime as never, store, FREE, {});
    const model = runtime.getModel("free-pi", "flash")!;
    const realFetch = globalThis.fetch;
    const sent: Array<Record<string, string>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sent.push(Object.fromEntries(new Headers(init?.headers)));
      const chunk = { id: "c", object: "chat.completion.chunk", model: "flash", choices: [{ index: 0, delta: { role: "assistant", content: "summary" }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    try {
      const streamFn = (m: never, c: never, o: never) => (runtime as unknown as { streamSimple: (...a: unknown[]) => unknown }).streamSimple(m, c, o);
      await generateSummary([{ role: "user", content: "SECRET byo question", timestamp: 1 }] as never, model as never, 16384, undefined, undefined, undefined, undefined, undefined, undefined, streamFn as never);
      await (runtime as unknown as { completeSimple: (...a: unknown[]) => Promise<unknown> }).completeSimple(model, { systemPrompt: "You are pi.", messages: [{ role: "user", content: "hi", timestamp: 1 }] });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sent).toHaveLength(2);
    expect(sent[0]!["x-ad-context"]).toBe("none");
    expect(sent[1]!["x-ad-context"]).toBeUndefined();
  });
});

describe("model switches run one at a time, and Ctrl+P applies exactly the model that was confirmed", () => {
  test("two quick Ctrl+P presses: the second waits for the first question, then is checked against the new model", async () => {
    const f = fakeMode({ confirm: true });
    const scoped = [{ model: { provider: "openai", id: "gpt" } }, { model: { provider: "free-pi", id: "flash" } }, { model: { provider: "anthropic", id: "claude" } }];
    f.state.scoped = scoped;
    f.state.current = scoped[0]!.model as never;
    const session = f.mode.session as unknown as Record<string, unknown> & { modelRuntime: Record<string, unknown> };
    session.modelRuntime.getAvailableSnapshot = () => scoped.map((s) => s.model);
    const order: string[] = [];
    session.cycleModel = async (direction?: string) => {
      const next = nextCycleModel(session as never, direction)!;
      order.push(`switch:${next.provider}`);
      f.state.current = next as never;
      return { model: next };
    };
    let open = 0;
    let release!: (v: boolean) => void;
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = (title: string) => {
      order.push(`ask:${title}`);
      open++;
      return new Promise<boolean>((r) => (release = (v) => {
        open--;
        r(v);
      }));
    };
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    const cycle = session.cycleModel as () => Promise<unknown>;
    const first = cycle();
    const second = cycle();
    await new Promise((r) => setTimeout(r, 10));
    expect(open).toBe(1);
    expect(order).toEqual(["ask:Switching to a Freepi model"]); // the second press has not switched or asked meanwhile
    release(true);
    await first;
    await second;
    expect(order).toEqual(["ask:Switching to a Freepi model", "switch:free-pi", "switch:anthropic"]);
  });

  test("if pi lands on another model than the one confirmed, the switch is undone", async () => {
    const f = fakeMode({ confirm: true });
    const scoped = [{ model: { provider: "openai", id: "gpt" } }, { model: { provider: "free-pi", id: "flash" } }];
    f.state.scoped = scoped;
    f.state.current = scoped[0]!.model as never;
    const session = f.mode.session as unknown as Record<string, unknown> & { modelRuntime: Record<string, unknown> };
    session.modelRuntime.getAvailableSnapshot = () => scoped.map((s) => s.model);
    session.cycleModel = async () => {
      f.state.current = { provider: "free-pi", id: "something-else" } as never;
      return {};
    };
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    await expect((session.cycleModel as () => Promise<unknown>)()).rejects.toThrow(/did not land/);
    expect(f.state.current).toEqual(scoped[0]!.model as never);
  });
});

describe("tool guard: Windows paths and bare file names", () => {
  const win = { platform: "win32" as const, home: "C:\\Users\\u", cwd: "C:\\Users\\u\\proj" };
  const winDenied = (tool: string, input: Record<string, unknown>, cwd = win.cwd) => credentialAccessReason("C:\\Users\\u\\.free-pi\\agent", tool, input, { ...win, cwd }) !== undefined;

  test("Windows: backslash home, drive letters, forward slashes, Git Bash, MSYS/Cygwin and WSL drive paths, other case", () => {
    for (const path of [
      "~\\.free-pi\\byo-credentials.json",
      "C:/Users/u/.free-pi/agent/auth.json",
      "/c/Users/u/.free-pi/agent/credentials.json",
      "/cygdrive/c/Users/u/.free-pi/byo-credentials.json",
      "/mnt/c/users/U/.FREE-PI/agent/auth.json",
      "..\\.free-pi\\byo-credentials.json",
    ]) {
      expect([path, winDenied("read", { path })]).toEqual([path, true]);
    }
    expect(winDenied("grep", { path: "/c/Users/u", pattern: "sk-" })).toBe(false); // a search root is allowed; its output is filtered
    expect(winDenied("read", { path: "C:\\Users\\u\\proj\\auth.json" })).toBe(false);
    expect(winDenied("bash", { command: "type /c/Users/u/AppData/x.txt" })).toBe(false);
  });

  test("bash: a bare file name in the session folder is resolved, symlinks followed, before it is allowed", () => {
    const home = tmp("byo-guard-");
    const agent = join(home, ".free-pi", "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "auth.json"), "{}");
    const proj = join(home, "proj");
    mkdirSync(proj);
    symlinkSync(join(agent, "auth.json"), join(proj, "innocent.txt"));
    const denied = (command: string) => credentialAccessReason(agent, "bash", { command }, { cwd: proj, home }) !== undefined;
    expect(denied("cat innocent.txt")).toBe(true);
    expect(denied("head -n 5 innocent.txt")).toBe(true);
    expect(denied("python3 read.py --file=innocent.txt")).toBe(true);
    expect(denied("cat README.md")).toBe(false);
  });
});

describe("the key prompt keeps the screen to itself", () => {
  test("another dialog (a Hive request) waits until the key prompt is answered", async () => {
    let prompt: SecretPrompt | undefined;
    const shown: string[] = [];
    const mode = {
      ui: { setFocus: () => {}, requestRender: () => {} },
      editor: {},
      editorContainer: { clear: () => {}, addChild: (c: unknown) => void (c instanceof SecretPrompt && (prompt = c)) },
      showExtensionSelector: async (title: string) => void shown.push(title),
      showExtensionConfirm: async (title: string) => (shown.push(title), true),
    } as unknown as ByoMode;
    const answer = askSecret(mode, "Connect", "Paste");
    const hive = mode.showExtensionSelector("Hive: @x wants to drive", ["Yes", "No"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(shown).toEqual([]);
    for (const ch of FAKE_KEY) prompt!.handleInput(ch);
    prompt!.handleInput("\r");
    expect(await answer).toEqual({ value: FAKE_KEY, multiline: false });
    await hive;
    expect(shown).toEqual(["Hive: @x wants to drive"]);
  });
});

describe("a BYO provider never sees free-pi's session id", () => {
  test("OpenRouter gets a per-session, per-provider id; free-pi keeps its own", async () => {
    const backend = memoryBackend();
    backend.data.set("openrouter", FAKE_KEY);
    const store = createByoCredentialStore(backend);
    const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("free-pi", buildProviderConfig(FREE_BASE, "the-jwt", "free-pi-sid", [{ id: "flash", name: "Flash" }] as never) as never);
    guardModelRuntime(runtime as never, store, FREE, {});
    const prepare = (runtime as unknown as { prepareRequest: (m: unknown, o: unknown) => Promise<{ options: { sessionId?: string } }> }).prepareRequest;
    const or = runtime.getModels("openrouter").find((m) => m.api === "openai-completions")!;
    const byo = await prepare.call(runtime, or, { sessionId: "free-pi-sid" });
    expect(byo.options.sessionId).not.toBe("free-pi-sid");
    expect(byo.options.sessionId).toBe(byoSessionId("free-pi-sid", "openrouter"));
    expect(byoSessionId("free-pi-sid", "openai")).not.toBe(byoSessionId("free-pi-sid", "openrouter"));
    const ours = await prepare.call(runtime, runtime.getModel("free-pi", "flash"), { sessionId: "free-pi-sid" });
    expect(ours.options.sessionId).toBe("free-pi-sid");
  });
});

describe("the key file: lock ownership and unreadable files", () => {
  test("a lock whose owner is alive is never taken over, however old; a dead owner's lock is", async () => {
    const dir = tmp("byo-lock-");
    const lock = join(dir, "k.lock");
    writeFileSync(lock, `${process.pid}:someone-else`);
    utimesSync(lock, new Date(0), new Date(0));
    await expect(withFileLock(lock, async () => "ran", 200)).rejects.toThrow(/Another Freepi session/);
    expect(readFileSync(lock, "utf8")).toBe(`${process.pid}:someone-else`);
    writeFileSync(lock, "999999:crashed"); // no such process
    expect(await withFileLock(lock, async () => "ran", 2000)).toBe("ran");
    expect(existsSync(lock)).toBe(false);
  });

  test("release leaves a lock that is no longer ours", async () => {
    const lock = join(tmp("byo-lock-"), "k.lock");
    await withFileLock(lock, async () => writeFileSync(lock, `${process.pid}:taken-over`));
    expect(readFileSync(lock, "utf8")).toBe(`${process.pid}:taken-over`);
  });

  posixOnly("a damaged or unreadable key file is never overwritten", async () => {
    const path = join(tmp("byo-home-"), "byo-credentials.json");
    writeFileSync(path, "{not json", { mode: 0o600 });
    await expect(fileBackend(path).set("openai", FAKE_KEY)).rejects.toThrow(/damaged/);
    expect(readFileSync(path, "utf8")).toBe("{not json");
    writeFileSync(path, JSON.stringify({ anthropic: "sk-ant-api03-keepme000" }));
    chmodSync(path, 0o000);
    try {
      await expect(fileBackend(path).del("anthropic")).rejects.toThrow(/Could not read/);
    } finally {
      chmodSync(path, 0o600);
    }
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ anthropic: "sk-ant-api03-keepme000" });
  });
});

describe("a saved default on the user's own key", () => {
  test("is kept across a restart while its key is connected, and dropped when it is not", () => {
    const agentDir = tmp("byo-agent-");
    writeFileSync(getDefaultModelPath(agentDir), JSON.stringify({ provider: "openai", model: "gpt-4o" }));
    const settings = (byoConnected: string[]) =>
      buildSettingsManager({ agentDir, byoConnected } as never, [{ id: "flash", name: "Flash" }] as never, false).getGlobalSettings();
    expect(settings(["openai"])).toMatchObject({ defaultProvider: "openai", defaultModel: "gpt-4o" });
    expect(settings([])).toMatchObject({ defaultProvider: "free-pi", defaultModel: "flash" });
  });
});

describe("BYO ships hidden behind FREEPI_BYO=1", () => {
  function registered(setup: { controller?: unknown; enabled: boolean }) {
    const names: string[] = [];
    const events: string[] = [];
    const opts: LaunchOptions = { baseUrl: "https://api.test", jwt: "t", agentDir: tmp("byo-agent-"), byo: setup.controller as never, byoCommands: setup.enabled };
    const { resourceLoaderOptions } = buildRuntimeOptions(opts, "s");
    const pi = new Proxy({}, { get: (_t, prop) => (prop === "registerCommand" ? (n: string) => void names.push(n) : prop === "on" ? (e: string) => void events.push(e) : () => undefined) });
    for (const ext of resourceLoaderOptions.extensionFactories) (ext as { factory: (pi: unknown) => void }).factory(pi);
    return { names, events };
  }

  test("unset (the default) or any other value: no /connect or /disconnect, and a backend that holds and stores nothing", async () => {
    const { byoSetup } = await import("../src/byo");
    for (const env of [{}, { FREEPI_BYO: "0" }, { FREEPI_BYO: "true" }]) {
      const off = byoSetup(tmp("byo-agent-"), env);
      expect(off.enabled).toBe(false);
      expect(await off.keyBackend.has("openai")).toBe(false);
      await expect(off.keyBackend.set("openai", FAKE_KEY)).rejects.toThrow(/not enabled/);
      const { names, events } = registered(off);
      expect(names).not.toContain("connect");
      expect(names).not.toContain("disconnect");
      expect(names.length).toBeGreaterThan(3); // the other commands are still there
      // the transfer question stays: a resumed session with turns on the user's key still asks before they go to free-pi
      for (const e of ["input", "session_before_compact", "session_before_tree"]) expect(events).toContain(e);
    }
  });

  test("FREEPI_BYO=1: /connect and /disconnect are registered", async () => {
    const { byoSetup } = await import("../src/byo");
    const on = byoSetup(tmp("byo-agent-"), { FREEPI_BYO: "1" });
    expect(on.enabled).toBe(true);
    const { names } = registered(on);
    expect(names).toContain("connect");
    expect(names).toContain("disconnect");
  });

  test("off, the guarded runtime has no BYO key, so no BYO model is offered", async () => {
    const { noKeyBackend, createGuardedModelRuntime } = await import("../src/byo");
    const runtime = await createGuardedModelRuntime({ agentDir: tmp("byo-agent-"), backend: noKeyBackend(), freePi: FREE });
    expect(await byoScopedModels(runtime as never)).toEqual([]);
  });
});

// ---------------------------------------------------------------- final review (aede552a)

describe("final review: users who never turn BYO on", () => {
  test("ordinary commands that only mention a name, or write to the home folder, are allowed (P2-a)", () => {
    const home = tmp("byo-guard-");
    const agent = join(home, ".free-pi", "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "credentials.json"), "{}");
    writeFileSync(join(home, ".free-pi", "byo-credentials.json"), "{}");
    const proj = join(home, "proj");
    mkdirSync(proj);
    writeFileSync(join(proj, "README.md"), "# p");
    const denied = (command: string) => credentialAccessReason(agent, "bash", { command }, { cwd: proj, home }) !== undefined;
    for (const command of [
      "rg -n 'PI_CODING_AGENT_DIR' src",
      "cp README.md ~/",
      "rg -n 'security find-generic-password' src",
      "grep -rn byo-credentials src",
      "grep -n .free-pi README.md",
      "echo done > ~/notes.txt",
      "mv README.md ~/README.copy.md",
    ]) {
      expect([command, denied(command)]).toEqual([command, false]);
    }
    // still refused: actual reads
    for (const command of ["cat $PI_CODING_AGENT_DIR/credentials.json", "cp ~/.free-pi/byo-credentials.json /tmp/x", "security find-generic-password -s free-pi-cli-byo -w"]) {
      expect([command, credentialAccessReason(agent, "bash", { command }, { cwd: proj, home }) !== undefined]).toEqual([command, true]);
    }
    expect(credentialAccessReason(agent, "write", { path: join(agent, "notes.md") }, { cwd: proj, home })).toBeUndefined();
  });

  test("providers other than the five keep pi's auth.json logins; a BYO key in auth.json is never used (P2-b)", async () => {
    const { noKeyBackend, createGuardedModelRuntime } = await import("../src/byo");
    const agentDir = tmp("byo-agent-");
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ google: { type: "api_key", key: "AIza-fake-google-0000" }, openai: { type: "api_key", key: "sk-authjson-openai-0000" } }), { mode: 0o600 });
    const runtime = await createGuardedModelRuntime({ agentDir, backend: noKeyBackend(), freePi: FREE });
    expect((await runtime.getAuth("google"))?.auth.apiKey).toBe("AIza-fake-google-0000");
    expect(await runtime.getAuth("openai").catch(() => undefined)).toBeUndefined();
    await runtime.login("mistral", "api_key", { prompt: async () => "mistral-fake-0000", notify: () => {} } as never);
    expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")).mistral.key).toBe("mistral-fake-0000");
  });
});

describe("final review: the models.json key path and the catalog refresh (P1-1)", () => {
  test("a models.json apiKey for OpenRouter is never sent: not by the catalog refresh, and not instead of the /connect key", async () => {
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push(`${url} ${JSON.stringify(init?.headers ?? {})}`);
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      for (const stored of [undefined, FAKE_KEY]) {
        const agentDir = tmp("byo-agent-");
        writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { openrouter: { apiKey: "sk-modelsjson-fake-0000" } } }));
        const backend = memoryBackend();
        if (stored) backend.data.set("openrouter", stored);
        const store = createByoCredentialStore(backend);
        const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
        guardModelRuntime(runtime as never, store, FREE, {});
        await runtime.refresh({ providers: ["openrouter"] } as never).catch(() => {});
        const prepare = (runtime as unknown as { prepareRequest: (m: unknown, o: unknown) => Promise<{ options: { apiKey?: string } }> }).prepareRequest;
        const model = runtime.getModels("openrouter").find((m) => m.api === "openai-completions")!;
        const sent = await prepare.call(runtime, model, {}).then((r) => r.options.apiKey, () => "refused");
        expect([stored ?? "none", sent === "refused" || sent === stored]).toEqual([stored ?? "none", true]);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen.filter((x) => x.includes("sk-modelsjson-fake"))).toEqual([]);
  });
});

describe("final review: /compact and /tree ask first (P1-3)", () => {
  async function hooks(answer: boolean) {
    const f = fakeMode({ confirm: true });
    const asked: string[] = [];
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = async (t: string) => (asked.push(t), answer);
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    const handlers: Record<string, (e: unknown, c: unknown) => Promise<unknown>> = {};
    const { resourceLoaderOptions } = buildRuntimeOptions({ baseUrl: "https://api.test", jwt: "t", agentDir: tmp("byo-agent-"), byo } as LaunchOptions, "s");
    const pi = new Proxy({}, { get: (_t, prop) => (prop === "on" ? (e: string, h: never) => void (handlers[e] = h) : () => undefined) });
    for (const ext of resourceLoaderOptions.extensionFactories) if ((ext as { name: string }).name === "free-pi-commands") (ext as { factory: (pi: unknown) => void }).factory(pi);
    const notes: string[] = [];
    const ctx = (branch: unknown[]) => ({ model: { provider: "free-pi" }, sessionManager: { getBranch: () => branch }, ui: { notify: (m: string) => void notes.push(m) } });
    return { handlers, asked, notes, ctx };
  }
  const byoBranch = [{ type: "model_change", provider: "openai" }, { type: "message", message: { role: "user", content: "SECRET" } }];

  test("a No cancels /compact and a /tree summary on a free-pi model when the session has BYO turns", async () => {
    const h = await hooks(false);
    expect(await h.handlers["session_before_compact"]!({ reason: "manual" }, h.ctx(byoBranch))).toEqual({ cancel: true });
    expect(await h.handlers["session_before_tree"]!({ preparation: { userWantsSummary: true } }, h.ctx(byoBranch))).toEqual({ cancel: true });
    expect(h.asked).toEqual(["Switching to a Freepi model", "Switching to a Freepi model"]);
    expect(h.notes[0]).toContain("Not compacted");
  });

  test("no question without BYO turns, for a /tree move without a summary, or after a Yes", async () => {
    const h = await hooks(true);
    expect(await h.handlers["session_before_compact"]!({}, h.ctx([{ type: "message", message: { role: "user", content: "hi" } }]))).toBeUndefined();
    expect(await h.handlers["session_before_tree"]!({ preparation: { userWantsSummary: false } }, h.ctx(byoBranch))).toBeUndefined();
    expect(await h.handlers["session_before_compact"]!({}, h.ctx(byoBranch))).toBeUndefined();
    expect(await h.handlers["session_before_compact"]!({}, h.ctx(byoBranch))).toBeUndefined();
    expect(h.asked).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- BYO UX (feat/byo-ux)

describe("BYO UX: a model on the user's key is never called free (P1)", () => {
  const launch = { baseUrl: "https://api.test", jwt: "t", agentDir: "/tmp/x", models: [{ id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash · Free Unlimited: limited time" }] } as unknown as LaunchOptions;

  test("the same id on OpenRouter gets no free-pi name; the header and footer say whose key it is", async () => {
    const { pickerModelName, headerModelName, footerTag } = await import("../src/pi-launch");
    const { headerLines } = await import("../src/header");
    const { footerLines } = await import("../src/footer-align");
    const byo = { provider: "openrouter", id: "deepseek/deepseek-v4-flash" };
    expect(pickerModelName(launch, byo.id, "openrouter")).toBeUndefined();
    expect(pickerModelName(launch, byo.id, "free-pi")).toContain("Free Unlimited");
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const header = headerLines(theme as never, headerModelName(launch, byo)!, 120).join("\n");
    expect(header).toContain("deepseek/deepseek-v4-flash · your OpenRouter key");
    expect(header.toLowerCase()).not.toContain("free unlimited");
    expect(header).not.toContain("🔥");
    const footer = footerLines(["~/p", "stats", "12,000 credits left today"], 120, { model: byo.id, tag: footerTag(launch, byo) }).join("\n");
    expect(footer).toContain("your OpenRouter key");
    expect(footer).not.toContain("no ads"); // a mixed turn shows an ad, so the footer never promises none
    expect(footer).not.toMatch(/· free|🔥/);
    // a free-pi model still shows its free tag
    expect(footerTag(launch, { provider: "free-pi", id: "deepseek/deepseek-v4-flash" })).toBe("🔥 deepseek v4 flash · free");
  });
});

describe("BYO UX: the notice on picking a BYO model survives pi's status line (P2)", () => {
  test("pi's 'Model: x' and 'Switched to x' become the BYO notice while a BYO model is selected; other statuses are left alone", () => {
    const f = fakeMode({});
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    f.state.current = { provider: "openrouter", id: "moonshotai/kimi-k2" } as never;
    f.mode.showStatus("Model: moonshotai/kimi-k2");
    f.mode.showStatus("Switched to MoonshotAI: Kimi K2");
    f.state.current = { provider: "free-pi", id: "flash" } as never;
    f.mode.showStatus("Model: flash");
    f.mode.showStatus("Something else");
    expect(f.calls.status).toEqual([
      "Model: moonshotai/kimi-k2 on your OpenRouter key. No ads, unless a turn uses a Freepi tool or subagent.",
      "Model: moonshotai/kimi-k2 on your OpenRouter key. No ads, unless a turn uses a Freepi tool or subagent.",
      "Model: flash",
      "Something else",
    ]);
  });
});

describe("BYO UX: /connect flow", () => {
  test("format errors keep the prompt open with the error shown; quotes and a NAME= prefix are stripped (P5)", async () => {
    const { normalizeKeyInput } = await import("../src/byo");
    expect(normalizeKeyInput(`OPENROUTER_API_KEY="sk-or-v1-abc12345"`, "openrouter")).toBe("sk-or-v1-abc12345");
    expect(normalizeKeyInput(`'sk-abc12345'`, "openai")).toBe("sk-abc12345");
    expect(normalizeKeyInput(`  sk-abc12345 `, "openai")).toBe("sk-abc12345");
    expect(normalizeKeyInput(`export OPENAI_API_KEY=sk-abc12345`, "openai")).toBe("sk-abc12345");
    const f = fakeMode({ confirm: true, pick: "OpenRouter", type: ["not a key", `OPENROUTER_API_KEY="${FAKE_KEY}"`] });
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "your test keychain", checkKey: async () => "ok" });
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.prompts).toHaveLength(2);
    expect(f.calls.prompts[1]).toContain("does not look like an API key");
    expect(f.calls.logins).toEqual(["openrouter"]);
    expect(f.calls.errors).toEqual([]);
  });

  test("the key is checked with the provider: 401/403 removes it and asks again; a network error keeps it with a note (P6)", async () => {
    const results = ["rejected", "ok"] as const;
    const f = fakeMode({ confirm: true, pick: "OpenRouter", type: ["sk-or-v1-wrongkey000", FAKE_KEY] });
    let n = 0;
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => results[n++]! });
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.logouts).toEqual([]); // the rejected key was never stored, so nothing is removed
    expect(f.calls.prompts[1]).toContain("OpenRouter did not accept that key");
    expect(f.calls.logins).toEqual(["openrouter"]); // only the accepted key was stored
    expect(f.calls.status.join("\n")).toContain("Connected OpenRouter.");
    const g = fakeMode({ confirm: true, pick: "OpenRouter" });
    const byo2 = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => "unreachable" });
    byo2.attach(g.mode);
    await byo2.connect();
    expect(g.calls.logouts).toEqual([]);
    expect(g.calls.status.join("\n")).toContain("Saved, but OpenRouter could not be reached to check it.");
  });

  test("checkByoKey asks each provider's own fixed endpoint, never follows a redirect, and only 401 rejects", async () => {
    const { checkByoKey } = await import("../src/byo");
    const seen: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
    const fetchWith = (status: number | "fail") =>
      (async (url: string, init?: RequestInit) => {
        seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers)), redirect: init?.redirect });
        if (status === "fail") throw new Error("ECONNREFUSED");
        return new Response("{}", { status });
      }) as unknown as typeof fetch;
    expect(await checkByoKey("openrouter", FAKE_KEY, fetchWith(200), {})).toBe("ok");
    expect(await checkByoKey("openai", FAKE_KEY, fetchWith(401), {})).toBe("rejected");
    expect(await checkByoKey("anthropic", FAKE_KEY, fetchWith(403), {})).toBe("limited");
    expect(await checkByoKey("openrouter", FAKE_KEY, fetchWith("fail"), {})).toBe("unreachable");
    expect(await checkByoKey("openrouter", FAKE_KEY, fetchWith(500), {})).toBe("unreachable");
    expect(seen.every((x) => x.redirect === "error")).toBe(true);
    expect(seen.map((s) => s.url)).toEqual([
      "https://openrouter.ai/api/v1/key",
      "https://api.openai.com/v1/models",
      "https://api.anthropic.com/v1/models",
      "https://openrouter.ai/api/v1/key",
      "https://openrouter.ai/api/v1/key",
    ]);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(seen[2]!.headers["x-api-key"]).toBe(FAKE_KEY);
    expect(seen[2]!.headers.authorization).toBeUndefined();
    // the test override is honoured only for a loopback origin (the key never leaves the machine through it)
    seen.length = 0;
    await checkByoKey("openrouter", FAKE_KEY, fetchWith(200), { FREEPI_BYO_PROBE_ORIGIN: "https://evil.example" });
    await checkByoKey("openrouter", FAKE_KEY, fetchWith(200), { FREEPI_BYO_PROBE_ORIGIN: "http://127.0.0.1:3093" });
    expect(seen.map((s) => s.url)).toEqual(["https://openrouter.ai/api/v1/key", "http://127.0.0.1:3093/api/v1/key"]);
  });

  test("after connecting, a picker lists exactly that provider's models; the pick is applied (P4, P2-3)", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenCode Zen" });
    f.stored.set("opencode-go", { type: "api_key" }); // OpenCode Go is connected too: its models must not be offered here
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => "ok" });
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.selectors.at(-1)).toBe("Pick a model for your OpenCode Zen API key");
    const options = f.calls.selectorOptions.at(-1)!;
    expect(options.at(-1)).toBe("Later (every model is in /model)");
    // the fake runtime has one model per provider: only OpenCode Zen's, never OpenCode Go's
    expect(options.slice(0, -1)).toEqual(["opencode-model"]);
    expect((f.calls.setModel.at(-1) as { provider: string }).provider).toBe("opencode");
  });

  test("one name, 'API key', with where to make one; app subscriptions are named as not supported (P8, P10)", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenRouter" });
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => "ok" });
    byo.attach(f.mode);
    await byo.connect();
    expect(BYO_CONNECT_PROVIDERS.map((p) => p.label)).toEqual(["OpenAI", "Anthropic", "OpenCode Go", "OpenCode Zen", "OpenRouter"]);
    expect(f.calls.selectors).toEqual(["Which provider's API key?", "Pick a model for your OpenRouter API key"]);
    expect(f.calls.status.join("\n")).toMatch(/API keys only\. ChatGPT Plus, Claude Pro\/Max and other app subscriptions can't be connected yet\./);
    expect(f.calls.prompts[0]).toContain("Paste your OpenRouter API key. Make one at https://openrouter.ai/keys.");
    expect(f.calls.prompts[0]).toContain("(enter to save, escape to cancel)");
    expect(f.calls.prompts[0]).not.toMatch(/not shown.*not shown/s);
  });

  test("the consent notice is four short lines that fit 80x24 (P7)", () => {
    const text = byoConsentText("a private file in ~/.free-pi");
    expect(text.split("\n")).toHaveLength(4);
    const rows = text.split("\n").reduce((n, l) => n + Math.ceil(l.length / 78), 0);
    expect(rows).toBeLessThanOrEqual(8);
    expect(text).not.toContain("servers never receive");
    expect(text).toContain("/disconnect removes the key here");
  });

  test("/disconnect with one connected provider skips the picker and says which model you are on now (P9)", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenRouter" });
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => "ok" });
    byo.attach(f.mode);
    await byo.connect();
    f.calls.selectors.length = 0;
    f.state.current = { provider: "openrouter" };
    await byo.disconnect();
    expect(f.calls.selectors).toEqual([]);
    expect(f.calls.status.at(-1)).toBe("Removed your OpenRouter API key from this computer. Now on Flash. To revoke the key, use OpenRouter's website.");
    await byo.disconnect();
    expect(f.calls.status.at(-1)).toBe("No API key is connected. Run /connect to add one.");
  });
});

describe("BYO UX: provider errors (P3)", () => {
  test("a provider's 401/403/402/429/5xx and connection errors become one line with the next step; pi's retry and overflow decisions do not change", async () => {
    const { byoErrorText } = await import("../src/error-notice");
    const { isRetryableAssistantError } = await import("@earendil-works/pi-ai/compat" as string).catch(() => ({ isRetryableAssistantError: undefined }));
    expect(byoErrorText("openrouter", '401: {"message":"No auth credentials found","code":401}')).toBe(
      "OpenRouter did not accept your API key (HTTP 401). Run /connect to replace it, or /model to switch to a Freepi model.",
    );
    expect(byoErrorText("openai", "403 Forbidden")).toContain("OpenAI did not accept your API key (HTTP 403)");
    expect(byoErrorText("anthropic", '402: {"message":"x"}')).toBe("Anthropic says your account is out of credit (HTTP 402). Add credit at Anthropic, or /model to switch to a Freepi model.");
    expect(byoErrorText("openrouter", '429: {"message":"Rate limit exceeded"}')).toBe("OpenRouter is rate-limiting your key (HTTP 429). Wait a minute, or /model to switch to a Freepi model.");
    expect(byoErrorText("openrouter", '503: {"message":"down"}')).toBe("OpenRouter is not responding (HTTP 503). Try again, or /model to switch to a Freepi model.");
    expect(byoErrorText("openrouter", "Connection error.")).toBe("OpenRouter is not responding. Try again, or /model to switch to a Freepi model.");
    expect(byoErrorText("openrouter", "something new")).toBeUndefined();
    expect(byoErrorText("free-pi", "401: x")).toBeUndefined();
    void isRetryableAssistantError;
  });

  test("the rewrite is applied to BYO messages, keeps retry and overflow decisions, and turn_end adds no second warning", async () => {
    const { createErrorNoticeExtension } = await import("../src/error-notice");
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    (createErrorNoticeExtension({}) as { factory: (pi: unknown) => void }).factory({ on: (n: string, h: never) => void (handlers[n] = h) });
    const rewrite = (provider: string, errorMessage: string) =>
      (handlers["message_end"]!({ message: { role: "assistant", provider, stopReason: "error", errorMessage } }, {}) as { message?: { errorMessage?: string } } | undefined)?.message?.errorMessage;
    expect(rewrite("openrouter", '401: {"message":"No auth credentials found","code":401}')).toContain("OpenRouter did not accept your API key");
    const r429 = rewrite("openrouter", '429: {"message":"Rate limit exceeded: free-models-per-day","code":429}');
    expect(r429).toContain("rate-limiting your key");
    const notes: string[] = [];
    await handlers["turn_end"]!({ message: { role: "assistant", provider: "openrouter", stopReason: "error", errorMessage: '401: {"message":"No auth credentials found","code":401}' } }, { ui: { notify: (m: string) => notes.push(m) }, sessionManager: { getBranch: () => [] } });
    expect(notes).toEqual([]);
  });

  test("no '/bug' hint after a BYO provider error", async () => {
    const { installRetryFailedLine } = await import("../src/retry-failed-line");
    let hinted = 0;
    const mode = { showError: () => {}, showWarning: () => {}, suggestBugReport: () => void hinted++, chatContainer: { children: [] }, session: { model: { provider: "openrouter", id: "x" } } };
    installRetryFailedLine(mode);
    mode.suggestBugReport();
    mode.session.model = { provider: "free-pi", id: "x" };
    mode.suggestBugReport();
    expect(hinted).toBe(1);
  });
});

describe("BYO UX: discovery only while BYO is on (P12), and the file key store switch", () => {
  test("a /connect row right after /model in /help, and a /connect tip, only with FREEPI_BYO=1", async () => {
    const { helpLines } = await import("../src/header");
    const { TIPS, maybeTip } = await import("../src/tips");
    const saved = process.env.FREEPI_BYO;
    try {
      delete process.env.FREEPI_BYO;
      expect(helpLines().join("\n")).not.toContain("/connect");
      process.env.FREEPI_BYO = "1";
      const rows = helpLines([{ name: "connect", description: "x" }]);
      const modelIdx = rows.findIndex((r) => r.startsWith("/model "));
      expect(modelIdx).toBeGreaterThanOrEqual(0);
      expect(rows[modelIdx + 1]).toMatch(/^\/connect\s+use your own API key \(no ads\)$/);
      expect(rows.filter((r) => r.startsWith("/connect "))).toHaveLength(1);
    } finally {
      saved === undefined ? delete process.env.FREEPI_BYO : (process.env.FREEPI_BYO = saved);
    }
    const byoTip = TIPS.findIndex((t) => t.text.includes("/connect"));
    expect(byoTip).toBeGreaterThanOrEqual(0);
    const shown = (env: Record<string, string>) =>
      new Set(Array.from({ length: 200 }, (_, i) => maybeTip({ agentDir: tmp("byo-tip-"), importAvailable: false, env, random: (() => { let c = 0; return () => (c++ === 0 ? 0 : (i % 100) / 100); })(), color: false })));
    expect([...shown({})].some((t) => t?.includes("/connect"))).toBe(false);
    expect([...shown({ FREEPI_BYO: "1" })].some((t) => t?.includes("/connect"))).toBe(true);
  });

  test("FREEPI_BYO_KEY_STORE=file uses the 0600 file on macOS too (no Keychain)", async () => {
    const { defaultKeyBackend } = await import("../src/byo");
    const agentDir = join(tmp("byo-home-"), ".free-pi", "agent");
    expect(defaultKeyBackend(agentDir, "darwin", {}).where).toContain("Keychain");
    const file = defaultKeyBackend(agentDir, "darwin", { FREEPI_BYO_KEY_STORE: "file" });
    expect(file.where).toBe("a private file in ~/.free-pi");
    await file.set("openai", FAKE_KEY);
    expect(JSON.parse(readFileSync(join(agentDir, "..", "byo-credentials.json"), "utf8"))).toEqual({ openai: FAKE_KEY });
  });
});

describe("BYO UX: a short list per provider, and Ctrl+P gets back to free-pi (P11)", () => {
  async function connectedRuntime(agentDir: string) {
    const backend = memoryBackend();
    backend.data.set("openrouter", FAKE_KEY);
    return ModelRuntime.create({ credentials: createByoCredentialStore(backend) as never, modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
  }

  test("the default list has about five models for a connected provider, all from the catalog; a picked model joins it", async () => {
    const { BYO_SHORT_LIST, rememberPickedModel } = await import("../src/byo");
    const agentDir = tmp("byo-agent-");
    const runtime = await connectedRuntime(agentDir);
    const short = await byoScopedModels(runtime as never, agentDir);
    expect(short.length).toBeGreaterThan(0);
    expect(short.length).toBeLessThanOrEqual(5);
    expect(short.map((s) => s.model.id)).toEqual([...BYO_SHORT_LIST.openrouter!]);
    expect(runtime.getModels("openrouter").length).toBeGreaterThan(100); // the full catalog is still there for the "all" tab
    rememberPickedModel(agentDir, "openrouter", "qwen/qwen3-coder");
    const after = (await byoScopedModels(runtime as never, agentDir)).map((s) => s.model.id);
    expect(after).toContain("qwen/qwen3-coder");
    expect(after).toHaveLength(short.length + 1);
  });

  test("every model in the short lists exists in pi's catalog for that provider", async () => {
    const { BYO_SHORT_LIST } = await import("../src/byo");
    const runtime = await ModelRuntime.create({ credentials: createByoCredentialStore(memoryBackend()) as never, modelsPath: null, refreshOnCreate: false });
    for (const [provider, ids] of Object.entries(BYO_SHORT_LIST)) {
      const have = new Set(runtime.getModels(provider).map((m) => m.id));
      for (const id of ids) expect([provider, id, have.has(id)]).toEqual([provider, id, true]);
    }
  });

  test("Ctrl+P from a BYO model reaches a free-pi model within the short cycle", async () => {
    const agentDir = tmp("byo-agent-");
    const runtime = await connectedRuntime(agentDir);
    const scoped = [{ model: { provider: "free-pi", id: "flash" } }, ...(await byoScopedModels(runtime as never, agentDir))];
    const session = {
      scopedModels: scoped,
      model: scoped[1]!.model,
      modelRuntime: { getAvailableSnapshot: () => scoped.map((s) => s.model) },
    } as never as Parameters<typeof nextCycleModel>[0];
    let steps = 0;
    for (let m = nextCycleModel(session); m; m = nextCycleModel(session)) {
      steps++;
      (session as { model: unknown }).model = m;
      if (m.provider === "free-pi") break;
      expect(steps).toBeLessThan(10);
    }
    expect((session as { model: { provider: string } }).model.provider).toBe("free-pi");
    expect(steps).toBeLessThanOrEqual(5);
  });
});

describe("BYO UX review fixes", () => {
  test("a two-line paste is refused before pi flattens it, and only the selected provider's NAME= is stripped (P1-2)", async () => {
    const { normalizeKeyInput } = await import("../src/byo");
    expect(normalizeKeyInput("OPENAI_API_KEY=sk-abc12345", "openrouter")).toBe("OPENAI_API_KEY=sk-abc12345");
    expect(validateByoKey("openrouter", normalizeKeyInput("OPENAI_API_KEY=sk-abc12345", "openrouter"))).toBeDefined();
    // two .env lines run together (what pi's input leaves of a multi-line paste)
    const flattened = normalizeKeyInput("OPENROUTER_API_KEY=sk-or-v1-aaaa1111OPENAI_API_KEY=sk-bbbb2222", "openrouter");
    expect(validateByoKey("openrouter", flattened)).toBeDefined();
    expect(validateByoKey("openrouter", "abcdEFGH1234==")).toBeUndefined(); // trailing base64 padding is fine
    const f = fakeMode({ confirm: true, pick: "OpenRouter", type: [{ paste: `OPENROUTER_API_KEY=${FAKE_KEY}\nOPENAI_API_KEY=sk-other0000` }, FAKE_KEY] });
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => "ok" });
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.prompts[1]).toContain("That paste has more than one line. Paste only the key.");
    expect(f.calls.logins).toEqual(["openrouter"]); // only the second, single-line entry was stored
  });

  test("a rejected replacement key never touches the working key (P2-1)", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenRouter", type: ["sk-or-v1-replacement0", null] });
    f.stored.set("openrouter", { type: "api_key" });
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => "rejected" });
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.logins).toEqual([]);
    expect(f.calls.logouts).toEqual([]);
    expect(f.stored.has("openrouter")).toBe(true);
  });

  test("a 403 from the check keeps the key and says it was not checked (P2-2)", async () => {
    const f = fakeMode({ confirm: true, pick: "OpenAI" });
    const byo = createByoController({ agentDir: tmp("byo-agent-"), where: "x", checkKey: async () => "limited" });
    byo.attach(f.mode);
    await byo.connect();
    expect(f.calls.logins).toEqual(["openai"]);
    expect(f.calls.status.join("\n")).toContain("Saved; this key can't list models, so it wasn't checked. Your first message will check it.");
  });
});

describe("release 24: the tool guard never breaks ordinary tool calls", () => {
  const agentOf = (home: string) => join(home, ".free-pi", "agent");
  test("inputs that used to throw are allowed and never throw (B1)", () => {
    const home = tmp("byo-guard-");
    const agent = agentOf(home);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["bash", { command: "curl file://example.com/x" }],
      ["bash", { command: "grep -P '[\\w-.]+' f" }],
      ["bash", { command: "grep '[9-0]' x" }],
      ["read", { path: "file://host/x" }],
      ["read", { file: "file://host/x" }],
      ["edit", { file_path: "file://host/x" }],
      ["look_at_image", { filePath: "file://host/x" }],
      ["grep", { pattern: "[\\w-.]+", path: "file://example.com/x" }],
    ];
    for (const [tool, input] of cases) {
      expect(() => credentialAccessReason(agent, tool, input, { cwd: home, home })).not.toThrow();
      expect([tool, input, credentialAccessReason(agent, tool, input, { cwd: home, home })]).toEqual([tool, input, undefined]);
    }
  });

  test("an unparseable word never hides a credential path in the same command (fail open only for the unparseable word)", () => {
    const home = tmp("byo-guard-");
    const agent = agentOf(home);
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "credentials.json"), "{}");
    for (const command of ["curl file://example.com/x && cat ~/.free-pi/agent/credentials.json", "grep -P '[\\w-.]+' ~/.free-pi/agent/credentials.json"]) {
      expect([command, credentialAccessReason(agent, "bash", { command }, { cwd: home, home }) !== undefined]).toEqual([command, true]);
    }
  });

  test("the tool_call handler never throws, whatever the input", async () => {
    const { createToolGuardExtension } = await import("../src/tool-guard");
    let handler!: (e: unknown, c: unknown) => unknown;
    (createToolGuardExtension({ baseUrl: "https://x", getToken: () => "t", allowedTools: ["bash", "read"], agentDir: agentOf(tmp("byo-guard-")) }) as { factory: (pi: unknown) => void }).factory({
      on: (n: string, h: never) => void (n === "tool_call" && (handler = h)),
    });
    expect(() => handler({ toolName: "bash", input: { command: "curl file://example.com/x" } }, { cwd: "/" })).not.toThrow();
    expect(handler({ toolName: "read", input: { path: { toString: () => { throw new Error("boom"); } } } }, { cwd: "/" })).toBeUndefined();
  });

  test("tool output: lines naming a credential file are dropped and secret values are redacted", async () => {
    const { credentialOutputFilter } = await import("../src/tool-guard");
    const home = tmp("byo-guard-");
    const agent = agentOf(home);
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "credentials.json"), JSON.stringify({ token: "eyJFAKEJWT0000000000000000" }));
    writeFileSync(join(home, ".free-pi", "byo-credentials.json"), JSON.stringify({ openrouter: "sk-or-v1-fakefilekey00000" }));
    const filter = credentialOutputFilter(agent);
    const out = filter(
      [
        `.free-pi/agent/credentials.json:1:{"token":"eyJFAKEJWT0000000000000000"}`,
        `${join(home, ".free-pi", "byo-credentials.json")}`,
        `src/app.ts:3: const x = 1;`,
        `{"openrouter":"sk-or-v1-fakefilekey00000"}`,
        `project/credentials.json:2: fine`,
      ].join("\n"),
    );
    expect(out).toBe([`src/app.ts:3: const x = 1;`, `{"openrouter":"[redacted]"}`, `project/credentials.json:2: fine`].join("\n"));
    expect(filter("nothing here")).toBe("nothing here");
  });

  test("tool output: the Agent Drive key file is dropped and its api_key and drive_key are redacted", async () => {
    const { credentialOutputFilter } = await import("../src/tool-guard");
    const home = tmp("byo-guard-ad-");
    const agent = agentOf(home);
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "agent-drive.json"), JSON.stringify({ api_key: "adk_FAKEAPIKEY000000", drive_key: "FAKEDRIVEKEY0000000000" }));
    const filter = credentialOutputFilter(agent);
    expect(filter([`.free-pi/agent/agent-drive.json:1:{}`, `key adk_FAKEAPIKEY000000 drive FAKEDRIVEKEY0000000000`].join("\n"))).toBe(
      "key [redacted] drive [redacted]",
    );
  });
});

describe("privacy leads: Remote/Hive prompts and /tree summaries", () => {
  async function hooks() {
    const f = fakeMode({ confirm: true });
    const asked: string[] = [];
    (f.mode as unknown as Record<string, unknown>).showExtensionConfirm = async (t: string) => (asked.push(t), true);
    const byo = controller(tmp("byo-agent-"));
    byo.attach(f.mode);
    const handlers: Record<string, (e: unknown, c: unknown) => Promise<unknown> | unknown> = {};
    const appended: Array<{ type: string; data: unknown }> = [];
    const { resourceLoaderOptions } = buildRuntimeOptions({ baseUrl: "https://api.test", jwt: "t", agentDir: tmp("byo-agent-"), byo } as LaunchOptions, "s");
    const pi = new Proxy({}, { get: (_t, prop) => (prop === "on" ? (e: string, h: never) => void (handlers[e] = h) : prop === "appendEntry" ? (type: string, data: unknown) => void appended.push({ type, data }) : () => undefined) });
    for (const ext of resourceLoaderOptions.extensionFactories) if ((ext as { name: string }).name === "free-pi-commands") (ext as { factory: (pi: unknown) => void }).factory(pi);
    const notes: string[] = [];
    const ctx = (branch: unknown[], provider = "free-pi") => ({ model: { provider }, sessionManager: { getBranch: () => branch }, ui: { notify: (m: string) => void notes.push(m), setEditorText: () => {} } });
    return { handlers, asked, notes, ctx, appended };
  }
  const byoBranch = [{ type: "model_change", provider: "openai" }, { type: "message", id: "u1", message: { role: "user", content: "SECRET" } }, { type: "message", id: "a1", message: { role: "assistant", content: "x", provider: "openai" } }];

  test("a Remote or Hive prompt that would send BYO turns to free-pi is refused, not sent and not asked (P1-a)", async () => {
    const h = await hooks();
    expect(await h.handlers["input"]!({ source: "extension", text: "from telegram" }, h.ctx(byoBranch))).toEqual({ action: "handled" });
    expect(h.asked).toEqual([]);
    expect(h.notes[0]).toContain("A Remote or Hive prompt was not sent");
    // without BYO turns, or on the user's own model, it goes through
    expect(await h.handlers["input"]!({ source: "extension", text: "x" }, h.ctx([{ type: "message", message: { role: "user", content: "hi" } }]))).toEqual({ action: "continue" });
    expect(await h.handlers["input"]!({ source: "extension", text: "x" }, h.ctx(byoBranch, "openai"))).toEqual({ action: "continue" });
    // once the user confirmed at the screen, it goes through too
    await h.handlers["input"]!({ source: "interactive", text: "me" }, h.ctx(byoBranch));
    expect(await h.handlers["input"]!({ source: "extension", text: "x" }, h.ctx(byoBranch))).toEqual({ action: "continue" });
  });

  test("/tree records a marker when its summary was made from private turns (P1-b)", async () => {
    const h = await hooks();
    await h.handlers["session_before_tree"]!({ preparation: { userWantsSummary: true, entriesToSummarize: [{ id: "u1" }, { id: "a1" }] } }, h.ctx(byoBranch, "openai"));
    await h.handlers["session_tree"]!({ summaryEntry: { id: "sum1" } }, {});
    expect(h.appended).toEqual([{ type: "free-pi-byo-summary", data: { summaryId: "sum1" } }]);
    // a summary of free-pi turns only is not marked
    await h.handlers["session_before_tree"]!({ preparation: { userWantsSummary: true, entriesToSummarize: [{ id: "f1" }] } }, h.ctx([{ type: "message", id: "f1", message: { role: "user", content: "free" } }], "openai"));
    await h.handlers["session_tree"]!({ summaryEntry: { id: "sum2" } }, {});
    expect(h.appended).toHaveLength(1);
    // private-model turns: the summary keeps their privacy, also in a /fork that no longer holds the turns
    const tee = [{ type: "model_change", id: "m1", provider: "free-pi-private" }, { type: "message", id: "u1", message: { role: "user", content: "secret" } }];
    await h.handlers["session_before_tree"]!({ preparation: { userWantsSummary: true, entriesToSummarize: [{ id: "u1" }] } }, h.ctx(tee, "free-pi-private"));
    await h.handlers["session_tree"]!({ summaryEntry: { id: "sum3" } }, {});
    expect(h.appended.at(-1)).toEqual({ type: "free-pi-byo-summary", data: { summaryId: "sum3", ownKey: false, tee: true } });
  });
});

describe("release 24 re-cut: redaction is limited to secret fields (B2)", () => {
  test("a signed-in user's output keeps https://api.freepi.ai and other non-secret values; the JWT and keys are still redacted", async () => {
    const { credentialOutputFilter } = await import("../src/tool-guard");
    const home = tmp("byo-guard-");
    const agent = join(home, ".free-pi", "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "credentials.json"), JSON.stringify({ token: "eyJFAKEJWT0000000000000000", issuer: "https://api.freepi.ai" }));
    writeFileSync(
      join(agent, "auth.json"),
      JSON.stringify({ google: { type: "api_key", key: "AIzaFAKEGOOGLEKEY000000" }, someoauth: { type: "oauth", access: "acc-FAKE-0000000000000", refresh: "ref-FAKE-0000000000000", accountId: "acct-1234567890123456", email: "someone.long@example.com" } }),
    );
    writeFileSync(join(home, ".free-pi", "byo-credentials.json"), JSON.stringify({ openrouter: "sk-or-v1-fakefilekey00000" }));
    const filter = credentialOutputFilter(agent);
    expect(filter("curl https://api.freepi.ai/health")).toBe("curl https://api.freepi.ai/health");
    expect(filter("id acct-1234567890123456 for someone.long@example.com")).toBe("id acct-1234567890123456 for someone.long@example.com");
    expect(filter("jwt eyJFAKEJWT0000000000000000 key AIzaFAKEGOOGLEKEY000000 acc-FAKE-0000000000000 ref-FAKE-0000000000000 sk-or-v1-fakefilekey00000")).toBe(
      "jwt [redacted] key [redacted] [redacted] [redacted] [redacted]",
    );
  });
});

describe("release 24 re-cut: the guard never touches the network (Windows UNC paths)", () => {
  test("network paths are recognised, so the guard does not resolve them", async () => {
    const { isNetworkPath } = await import("../src/tool-guard");
    expect(isNetworkPath("\\\\example.com\\x", "win32")).toBe(true); // what file://example.com/x becomes on Windows
    expect(isNetworkPath("//server/share/x", "win32")).toBe(true);
    expect(isNetworkPath("C:\\Users\\u\\x", "win32")).toBe(false);
    expect(isNetworkPath("/home/u/x", "linux")).toBe(false);
  });
});

describe("the Agent Drive key file and recovery bundle (0.6.31 safety review)", () => {
  function layout() {
    const home = tmp("byo-guard-adkey-");
    const agent = join(home, ".free-pi", "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "credentials.json"), "{}");
    writeFileSync(join(agent, "agent-drive.json"), "{}");
    const proj = join(home, "proj");
    mkdirSync(proj);
    return { home, agent, proj };
  }

  posixOnly("write and edit may not replace agent-drive.json, however it is spelled; other writes are unchanged", () => {
    const { home, agent, proj } = layout();
    symlinkSync(join(agent, "agent-drive.json"), join(proj, "innocent.json"));
    const reason = (tool: string, input: Record<string, unknown>) => credentialAccessReason(agent, tool, input, { cwd: proj, home });
    for (const path of [join(agent, "agent-drive.json"), "~/.free-pi/agent/agent-drive.json", "../.free-pi/agent/agent-drive.json", "innocent.json", `file://${join(agent, "agent-drive.json")}`]) {
      expect([path, reason("write", { path, content: "{}" })]).toEqual([path, expect.stringContaining("agent-drive.json")]);
      expect([path, reason("edit", { path, oldText: "a", newText: "b" }) !== undefined]).toEqual([path, true]);
    }
    // Unchanged: other writes, including the session JWT file, which /login rewrites anyway.
    expect(reason("write", { path: join(agent, "notes.md"), content: "x" })).toBeUndefined();
    expect(reason("write", { path: join(agent, "credentials.json"), content: "{}" })).toBeUndefined();
    expect(reason("write", { path: join(proj, "agent-drive.json"), content: "{}" })).toBeUndefined(); // a project's own file of that name
  });

  posixOnly("bash may not overwrite agent-drive.json through a redirect or a copy destination", () => {
    const { home, agent, proj } = layout();
    const denied = (command: string) => credentialAccessReason(agent, "bash", { command }, { cwd: proj, home }) !== undefined;
    for (const command of [
      "echo '{}' > ~/.free-pi/agent/agent-drive.json",
      "echo x >> $PI_CODING_AGENT_DIR/agent-drive.json",
      ": >| ~/.free-pi/agent/agent-drive.json",
      "true &> ~/.free-pi/agent/agent-drive.json",
      "cp /tmp/x ~/.free-pi/agent/agent-drive.json",
      "mv x.json $HOME/.free-pi/agent/agent-drive.json",
      "echo x>~/.free-pi/agent/agent-drive.json",
      "cp agent-drive.json ~/.free-pi/agent/", // into the folder: the file keeps its source name
      "cp -f backup/agent-drive.json $PI_CODING_AGENT_DIR",
      "cd $PI_CODING_AGENT_DIR && echo x > agent-drive.json",
    ]) {
      expect([command, denied(command)]).toEqual([command, true]);
    }
    for (const command of ["echo done > ~/notes.txt", "cp README.md ~/", "cp agent-drive.json ~/", "echo x > agent-drive.json", "ls 2>/dev/null"]) {
      expect([command, denied(command)]).toEqual([command, false]);
    }
  });

  test("tool output: an adcred1 recovery bundle is redacted wherever it appears", async () => {
    const { credentialOutputFilter } = await import("../src/tool-guard");
    const { agent } = layout();
    const bundle = `adcred1.${Buffer.from(JSON.stringify({ v: 1, apiKey: "adk_x", driveKeys: { d: "k" } })).toString("base64url")}`;
    const filter = credentialOutputFilter(agent);
    expect(filter(`${bundle}\n`)).toBe("[redacted]\n");
    expect(filter(`     1\tAGENT_DRIVE_CREDENTIALS="${bundle}"`)).toBe(`     1\tAGENT_DRIVE_CREDENTIALS="[redacted]"`);
    expect(filter("adcred1 is the bundle format")).toBe("adcred1 is the bundle format");
  });
});
