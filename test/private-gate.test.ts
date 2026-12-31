// Private history must not reach another model until the user chose to send it: the request check every model call passes,
// and the question asked before a message is sent.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BYO_INPUT_ENTRY, BYO_SUMMARY_ENTRY } from "@freepi/pi-ads";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createByoCredentialStore, guardModelRuntime } from "../src/byo";
import { buildRuntimeOptions, freePiEndpoint } from "../src/pi-launch";
import {
  createPrivateGate,
  createPrivateModeGuardExtension,
  hasUnreleasedPrivateHistory,
  isPrivateChat,
  LEAVE_CLEAR_AND_SWITCH_OPTION,
  LEAVE_KEEP_AND_SWITCH_OPTION,
  LEAVE_STAY_OPTION,
  PRIVATE_NOT_SENT,
  PRIVATE_RELEASE_ENTRY,
} from "../src/private-mode-guard";
import { buildProviderConfig, PRIVATE_PROVIDER_NAME, PROVIDER_NAME, TIMP_PROVIDER_NAME } from "../src/provider";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const change = (provider: string) => ({ type: "model_change", provider, modelId: "m" });
const user = { type: "message", message: { role: "user", content: "secret" } };
const assistant = (provider: string) => ({ type: "message", message: { role: "assistant", provider } });
const release = { type: "custom", customType: PRIVATE_RELEASE_ENTRY };
/** A private chat resumed on a normal model: pi records no model_change for the fallback. */
const privateChat = [change(PRIVATE_PROVIDER_NAME), user, assistant(PRIVATE_PROVIDER_NAME)];

describe("hasUnreleasedPrivateHistory", () => {
  test.each([
    ["a private chat", privateChat, true],
    ["a private message with no reply yet, then a switch", [change(TIMP_PROVIDER_NAME), user, change(PROVIDER_NAME)], true],
    ["a private model picked but never used", [change(PROVIDER_NAME), user, change(PRIVATE_PROVIDER_NAME), change(PROVIDER_NAME)], false],
    ["a normal chat", [change(PROVIDER_NAME), user, assistant(PROVIDER_NAME)], false],
    ["after the user chose to keep history", [...privateChat, release, user, assistant(PROVIDER_NAME)], false],
    ["private again after that choice", [...privateChat, release, change(PRIVATE_PROVIDER_NAME), user], true],
    ["a message queued while private, not delivered yet", [change(PROVIDER_NAME), user, { type: "custom", customType: BYO_INPUT_ENTRY, data: { hash: "x", provider: PRIVATE_PROVIDER_NAME } }, change(PROVIDER_NAME)], true],
    ["a message queued on the user's own key", [change("openai"), { type: "custom", customType: BYO_INPUT_ENTRY, data: { hash: "x", provider: "openai" } }], false],
    ["a summary of private turns, without the turns (/fork)", [change(PROVIDER_NAME), { type: "branch_summary" }, { type: "custom", customType: BYO_SUMMARY_ENTRY, data: { summaryId: "s", tee: true } }], true],
  ])("%s", (_name, entries, expected) => {
    expect(hasUnreleasedPrivateHistory(entries)).toBe(expected);
  });
});

describe("the request check (byo.ts guardModelRuntime)", () => {
  test("nothing reaches a normal model until the history is released", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests++;
        return new Response("{}", { status: 400 });
      },
    });
    try {
      const agentDir = mkdtempSync(join(tmpdir(), "private-gate-"));
      dirs.push(agentDir);
      const store = createByoCredentialStore({ where: "memory", has: async () => false, get: async () => undefined, set: async () => {}, del: async () => {} });
      const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: null, refreshOnCreate: false });
      const base = server.url.toString().replace(/\/$/, "");
      runtime.registerProvider(PROVIDER_NAME, buildProviderConfig(base, "jwt", "sid", [{ id: "flash", name: "Flash" }] as never) as never);
      const gate = createPrivateGate();
      const entries: unknown[] = [...privateChat];
      gate.watch({ getBranch: () => entries });
      guardModelRuntime(runtime as never, store, freePiEndpoint({ baseUrl: base }), {}, gate);
      const send = () =>
        runtime.streamSimple(runtime.getModel(PROVIDER_NAME, "flash")!, { messages: [{ role: "user", content: "secret", timestamp: 0 }] }, { maxRetries: 0 }).result();

      const refused = await send();
      expect(refused.errorMessage).toContain(PRIVATE_NOT_SENT);
      expect(isRetryableAssistantError(refused)).toBe(false);
      expect(requests).toBe(0);

      entries.push(release);
      await send();
      expect(requests).toBe(1);
    } finally {
      void server.stop(true);
    }
  });

  test("a model on the user's own key is refused too; the private models are not", () => {
    const gate = createPrivateGate();
    gate.watch({ getBranch: () => privateChat });
    expect(gate.refusal("openai")).toBe(PRIVATE_NOT_SENT);
    expect(gate.refusal(PRIVATE_PROVIDER_NAME)).toBeUndefined();
    expect(gate.refusal(TIMP_PROVIDER_NAME)).toBeUndefined();
  });
});

describe("private text elsewhere in the session still counts", () => {
  test("after /tree back to a normal branch, nothing goes to a normal model", () => {
    const gate = createPrivateGate();
    gate.watch({ getBranch: () => [change(PROVIDER_NAME), user], getEntries: () => [change(PROVIDER_NAME), user, ...privateChat] });
    expect(gate.refusal(PROVIDER_NAME)).toBe(PRIVATE_NOT_SENT);
    expect(isPrivateChat(gate, PROVIDER_NAME)).toBe(true);
  });
});

describe("tools that hand chat text to another model or service", () => {
  function toolCall(entries: unknown[], provider: string, toolName: string) {
    const gate = createPrivateGate();
    gate.watch({ getBranch: () => entries });
    const handlers: Record<string, (e: unknown, ctx: unknown) => unknown> = {};
    (createPrivateModeGuardExtension({ gate }) as { factory: (pi: never) => void }).factory({ on: (n: string, h: (e: unknown, ctx: unknown) => unknown) => { handlers[n] = h; } } as never);
    return handlers["tool_call"]!({ toolName }, { model: { provider } });
  }
  test.each(["delegate_external_agent", "generate_image", "draft_tweet", "create_video", "image_to_svg", "freepi_stack"])("%s is refused in a private chat only", (tool) => {
    expect(toolCall([], PRIVATE_PROVIDER_NAME, tool)).toMatchObject({ block: true }); // the first private message
    expect(toolCall(privateChat, PROVIDER_NAME, tool)).toMatchObject({ block: true }); // switched away, not released
    expect(toolCall([...privateChat, release], PROVIDER_NAME, tool)).toBeUndefined();
    expect(toolCall([change(PROVIDER_NAME), user], PROVIDER_NAME, tool)).toBeUndefined();
  });
  test("tools that stay on this computer run", () => {
    expect(toolCall(privateChat, PRIVATE_PROVIDER_NAME, "read")).toBeUndefined();
  });
});

describe("private text pi moves without telling extensions", () => {
  type H = Record<string, (e: unknown, ctx: unknown) => unknown>;
  const load = (gate: ReturnType<typeof createPrivateGate>, entries: unknown[]) => {
    const handlers: H = {};
    (createPrivateModeGuardExtension({ gate, deferDialog: () => {} }) as { factory: (pi: never) => void }).factory({
      on: (n: string, h: H[string]) => { handlers[n] = h; },
      appendEntry: (customType: string, data: unknown) => void entries.push({ type: "custom", customType, data }),
    } as never);
    return { handlers, ctx: { hasUI: true, sessionManager: { getBranch: () => entries, getEntries: () => entries } } };
  };
  const summary = { type: "branch_summary", id: "s1" };
  const mark = { type: "custom", customType: BYO_SUMMARY_ENTRY, data: { summaryId: "s1", ownKey: false, tee: true } };

  test("/clone at a private summary keeps it private; after a release it does not", async () => {
    for (const [extra, expected] of [[[], PRIVATE_NOT_SENT], [[release], undefined]] as const) {
      const gate = createPrivateGate();
      const from = load(gate, [change(PROVIDER_NAME), user, ...privateChat, summary, mark, ...extra]);
      await from.handlers["session_before_fork"]!({}, from.ctx);
      const copy = load(gate, [change(PROVIDER_NAME), user, summary]); // a new session: pi loads the extension again
      await copy.handlers["session_start"]!({ reason: "fork" }, copy.ctx);
      expect(gate.refusal(PROVIDER_NAME)).toBe(expected as string);
    }
  });

  test("leaving a private model during /compact: text queued meanwhile is not sent to the next model", async () => {
    const gate = createPrivateGate();
    const switchAway = (s: ReturnType<typeof load>) =>
      s.handlers["model_select"]!({ source: "set", model: { provider: PROVIDER_NAME, id: "m" }, previousModel: { provider: PRIVATE_PROVIDER_NAME, id: "m" } }, s.ctx);
    const s = load(gate, [change(PROVIDER_NAME), user]);
    await switchAway(s);
    expect(gate.refusal(PROVIDER_NAME)).toBeUndefined();
    await s.handlers["session_before_compact"]!({}, s.ctx);
    await switchAway(s);
    await s.handlers["session_compact"]!({}, s.ctx);
    expect(gate.refusal(PROVIDER_NAME)).toBe(PRIVATE_NOT_SENT);
  });
});

describe("Stay on Ultra Private", () => {
  test("a switch back that fails is not reported as done", async () => {
    const handlers: Record<string, (e: unknown, ctx: unknown) => unknown> = {};
    const notices: string[] = [];
    (createPrivateModeGuardExtension({ deferDialog: (fn) => fn(), revertModel: async () => { throw new Error("declined"); } }) as { factory: (pi: never) => void }).factory({
      on: (n: string, h: (e: unknown, ctx: unknown) => unknown) => { handlers[n] = h; },
    } as never);
    await handlers["model_select"]!(
      { source: "set", model: { provider: "openai", id: "gpt" }, previousModel: { provider: PRIVATE_PROVIDER_NAME, id: "m" } },
      { hasUI: true, sessionManager: { getBranch: () => privateChat }, ui: { select: async () => LEAVE_STAY_OPTION, notify: (m: string) => notices.push(m) } },
    );
    expect(notices.join()).not.toContain("Stayed on Ultra Private");
    expect(notices.join()).toContain("Could not switch back");
  });
});

describe("the question before a message leaves a private chat", () => {
  async function send(choice: string | undefined) {
    const handlers: Record<string, (e: unknown, ctx: unknown) => unknown> = {};
    const appended: string[] = [];
    const setModels: unknown[] = [];
    const editor: string[] = [];
    const asked: string[] = [];
    const cleared: unknown[] = [];
    const ext = createPrivateModeGuardExtension({ clearSessionAndSelectModel: async (m) => { cleared.push(m); return true; } });
    (ext as { factory: (pi: never) => void }).factory({
      on: (name: string, h: (e: unknown, ctx: unknown) => unknown) => { handlers[name] = h; },
      appendEntry: (t: string) => void appended.push(t),
      setModel: async (m: unknown) => { setModels.push(m); return true; },
    } as never);
    const result = await handlers["input"]!(
      { type: "input", text: "go on", source: "interactive" },
      {
        hasUI: true,
        model: { provider: "openai", id: "gpt" },
        modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
        sessionManager: { getBranch: () => privateChat },
        ui: {
          select: async (title: string) => { asked.push(title); return choice; },
          notify: () => {},
          setEditorText: (t: string) => void editor.push(t),
        },
      },
    );
    await new Promise((r) => setTimeout(r, 10));
    return { result, appended, setModels, editor, asked, cleared };
  }

  test("keep history: recorded, and the message is sent", async () => {
    const r = await send(LEAVE_KEEP_AND_SWITCH_OPTION);
    expect(r.asked).toHaveLength(1);
    expect(r.appended).toEqual([PRIVATE_RELEASE_ENTRY]);
    expect(r.result).toEqual({ action: "continue" });
  });

  test.each([LEAVE_STAY_OPTION, undefined])("stay or Escape (%s): not sent, back on the private model", async (choice) => {
    const r = await send(choice);
    expect(r.result).toEqual({ action: "handled" });
    expect(r.appended).toEqual([]);
    expect(r.setModels).toEqual([{ provider: PRIVATE_PROVIDER_NAME, id: "m" }]);
    expect(r.editor).toEqual(["go on"]);
  });

  test("clear history: a new session, with the message back in the editor", async () => {
    const r = await send(LEAVE_CLEAR_AND_SWITCH_OPTION);
    expect(r.result).toEqual({ action: "handled" });
    expect(r.cleared).toHaveLength(1);
    expect(r.editor).toEqual(["go on"]);
  });
});

describe("direct TIMP subagents", () => {
  test("a child session registers the timp provider", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "private-gate-timp-"));
    dirs.push(agentDir);
    const { subagentExtensionsFor } = buildRuntimeOptions(
      { baseUrl: "http://127.0.0.1:1", jwt: "t", agentDir, models: [{ id: "flash", name: "Flash" }], directTimpBridge: { baseUrl: "http://127.0.0.1:1", localToken: "x" } } as never,
      "sid",
    );
    const registered: string[] = [];
    const pi = new Proxy({}, { get: (_t, prop) => (prop === "registerProvider" ? (n: string) => registered.push(n) : () => undefined) });
    const provider = subagentExtensionsFor("sid~sub-1").find((e) => (e as { name?: string }).name === "free-pi-subagent-provider");
    (provider as { factory: (pi: unknown) => void }).factory(pi);
    expect(registered).toContain(TIMP_PROVIDER_NAME);
  });
});
