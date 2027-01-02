import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultModelPath, readSavedThinking, resolveStartModel } from "../src/default-model";
import { buildRuntimeOptions, buildSettingsManager, installThinkingPersistence } from "../src/pi-launch";

const models = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
const tmp = () => mkdtempSync(join(tmpdir(), "fp-default-"));
const build = (dir: string, m: object[] = models, extra: object = {}) => buildSettingsManager({ agentDir: dir, models: m, ...extra } as never, m as never, false);

test("a model picked in one chat (Ctrl+S included) is not the next chat's model, and nothing is written for it", async () => {
  const dir = tmp();
  const first = build(dir);
  expect(first.getDefaultModel()).toBe("a");
  first.setDefaultModelAndProvider("free-pi", "b");
  await first.flush();
  expect(() => readFileSync(getDefaultModelPath(dir))).toThrow();
  expect(build(dir).getDefaultModel()).toBe("a");
});

test.each([
  ["a served model", { provider: "free-pi", model: "b" }],
  ["a model that left the catalog", { provider: "free-pi", model: "gone" }],
  ["a private model", { provider: "free-pi-private", model: "private/qwen4" }],
  ["a model on the user's own key", { provider: "openai", model: "gpt-4o" }],
])("a default saved by an older version (%s) is ignored without a notice; its thinking level stays", async (_label, saved) => {
  const dir = tmp();
  const file = JSON.stringify({ ...saved, thinkingLevel: "high", modelThinkingLevels: { "free-pi/b": "low" } });
  writeFileSync(getDefaultModelPath(dir), file);
  const startupNotes: string[] = [];
  const rt = buildRuntimeOptions({ baseUrl: "http://127.0.0.1:1", jwt: "test", agentDir: dir, models, startupNotes } as never, "sess");
  expect(rt.settingsManager.getDefaultProvider()).toBe("free-pi");
  expect(rt.settingsManager.getDefaultModel()).toBe("a");
  expect(rt.settingsManager.getDefaultThinkingLevel()).toBe("high");
  expect(startupNotes).toEqual([]);
  expect(readFileSync(getDefaultModelPath(dir), "utf8")).toBe(file);
  // The next saved thinking level rewrites the file without the model keys.
  rt.settingsManager.setDefaultThinkingLevel("low");
  await rt.settingsManager.flush();
  expect(JSON.parse(readFileSync(getDefaultModelPath(dir), "utf8"))).toEqual({ thinkingLevel: "low", modelThinkingLevels: { "free-pi/b": "low" } });
});

test("with the server default unavailable, a new chat starts on the first available model", () => {
  expect(build(tmp(), [{ id: "a", name: "A", unavailable: true }, { id: "b", name: "B" }]).getDefaultModel()).toBe("b");
});

test("--model wins for this launch only", () => {
  const dir = tmp();
  const picked = resolveStartModel("b", models);
  expect(picked).toEqual({ start: { provider: "free-pi", model: "b" } });
  expect(build(dir, models, { startModel: (picked as { start: object }).start }).getDefaultModel()).toBe("b");
  expect(build(dir).getDefaultModel()).toBe("a");
});

test.each([["nope", "nope"], [undefined, "give a model id"], ["off", "off"]])("--model %s cannot be used: a note says so", (id, text) => {
  const picked = resolveStartModel(id, [...models, { id: "off", unavailable: true }]);
  expect("problem" in picked && picked.problem).toContain(text);
});

test("thinking levels persist across chats, global and per model", async () => {
  const dir = tmp();
  const first = build(dir);
  expect(first.getDefaultThinkingLevel()).toBe("medium");
  first.setDefaultThinkingLevel("low");
  first.setModelThinkingLevel("free-pi", "b", "xhigh");
  await first.flush();
  expect(readSavedThinking(dir)).toEqual({ thinkingLevel: "low", modelThinkingLevels: { "free-pi/b": "xhigh" } });
  // The server's new default model is used at once.
  const second = build(dir, [{ id: "c", name: "C" }, { id: "b", name: "B" }]);
  expect(second.getDefaultModel()).toBe("c");
  expect(second.getDefaultThinkingLevel()).toBe("low");
  expect(second.getModelThinkingLevel("free-pi", "b")).toBe("xhigh");
});

test("interactive thinking choices persist (Shift+Tab, /thinking); model switches redraw the footer and save nothing", async () => {
  const dir = tmp();
  const sm = build(dir);
  const session = {
    thinkingLevel: "medium",
    settingsManager: sm,
    supportsThinking: () => true,
    async setModel(_model: object, _opts?: object) { return true; },
    async cycleModel() { return { model: { provider: "free-pi", id: "b" } }; },
  };
  let redraws = 0;
  const mode = {
    session,
    settingsManager: sm,
    ui: { requestRender: () => { redraws++; } },
    cycleThinkingLevel() { session.thinkingLevel = "high"; },
    selectThinkingLevel(level: string, _persist?: boolean) { session.thinkingLevel = level; },
  };
  installThinkingPersistence(mode, { session }, dir);

  expect(await session.setModel({ provider: "free-pi", id: "b" }, { persist: false })).toBe(true);
  expect(await session.cycleModel()).toEqual({ model: { provider: "free-pi", id: "b" } });
  await sm.flush();
  expect(redraws).toBe(2);
  expect(readSavedThinking(dir)).toBeUndefined();

  mode.cycleThinkingLevel();
  await sm.flush();
  expect(build(dir).getDefaultThinkingLevel()).toBe("high");
  mode.selectThinkingLevel("low", false);
  await sm.flush();
  expect(build(dir).getDefaultThinkingLevel()).toBe("low");
  expect(build(dir).getDefaultModel()).toBe("a");
});
