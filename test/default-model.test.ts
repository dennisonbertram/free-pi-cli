import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyStartModel, getDefaultModelPath, readDefaultModel, withoutModelPersistence } from "../src/default-model";
import { buildRuntimeOptions, buildSettingsManager, installModelAndThinkingPersistence } from "../src/pi-launch";

const models = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
const build = (dir: string, m = models) => buildSettingsManager({ agentDir: dir, models: m } as never, m as never, false);

test("Ctrl+S default is written to disk and read back on the next start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  const first = build(dir);
  expect(first.getDefaultModel()).toBe("a");
  first.setDefaultModelAndProvider("free-pi", "b");
  await first.flush();
  expect(JSON.parse(readFileSync(getDefaultModelPath(dir), "utf8"))).toEqual({ provider: "free-pi", model: "b" });
  const second = build(dir);
  expect(second.getDefaultModel()).toBe("b");
  expect(second.getDefaultProvider()).toBe("free-pi");
});

test("a saved default that left the catalog falls back to the server's first model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  const sm = build(dir);
  sm.setDefaultModelAndProvider("free-pi", "gone");
  await sm.flush();
  expect(build(dir).getDefaultModel()).toBe("a");
});

test("a fresh start writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  build(dir);
  expect(() => readFileSync(getDefaultModelPath(dir))).toThrow();
});

test("a default saved under the old fire-emoji Ultrafast id starts on the renamed picker id", async () => {
  const { writeFileSync } = await import("node:fs");
  const { ULTRAFAST_CATALOG_ID, ULTRAFAST_PICKER_ID } = await import("../src/ultrafast");
  expect(ULTRAFAST_PICKER_ID).toBe("deepseek-v4.1-flash-600tps");
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  writeFileSync(getDefaultModelPath(dir), JSON.stringify({ provider: "free-pi", model: "🔥🔥🔥 ultrafast" }));
  const withUf = [...models, { id: ULTRAFAST_CATALOG_ID, name: "DeepSeek V4.1 Flash 600tps" }];
  const sm = buildSettingsManager({ agentDir: dir, models: withUf } as never, withUf as never, false);
  expect(sm.getDefaultModel()).toBe(ULTRAFAST_PICKER_ID);
  // Without Ultrafast in the catalog the old id is not offered, so it falls back to the first model.
  expect(build(dir).getDefaultModel()).toBe("a");
});

test("--model saves a served catalog id as the default, so the session starts on it; an unknown id saves nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  expect(applyStartModel(dir, "nope", models)).toContain("nope");
  expect(build(dir).getDefaultModel()).toBe("a");
  expect(applyStartModel(dir, "b", models)).toBeUndefined();
  expect(JSON.parse(readFileSync(getDefaultModelPath(dir), "utf8"))).toEqual({ provider: "free-pi", model: "b" });
  expect(build(dir).getDefaultModel()).toBe("b");
});

test("thinking level changes persist across sessions without pinning the default model when unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  const first = build(dir);
  expect(first.getDefaultThinkingLevel()).toBe("medium");
  first.setDefaultThinkingLevel("high");
  await first.flush();
  expect(JSON.parse(readFileSync(getDefaultModelPath(dir), "utf8"))).toEqual({ thinkingLevel: "high" });
  // When the server changes the default model from "a" to "c", only thinkingLevel is restored.
  const nextCatalog = [{ id: "c", name: "C" }, { id: "b", name: "B" }];
  const second = build(dir, nextCatalog);
  expect(second.getDefaultModel()).toBe("c");
  expect(second.getDefaultThinkingLevel()).toBe("high");
});

test("per-model thinking levels and applyStartModel preserve existing thinking preferences", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  const first = build(dir);
  first.setDefaultThinkingLevel("low");
  first.setModelThinkingLevel("free-pi", "b", "xhigh");
  await first.flush();
  expect(applyStartModel(dir, "b", models)).toBeUndefined();
  const saved = readDefaultModel(dir);
  expect(saved).toEqual({ provider: "free-pi", model: "b", thinkingLevel: "low", modelThinkingLevels: { "free-pi/b": "xhigh" } });
  const second = build(dir);
  expect(second.getDefaultModel()).toBe("b");
  expect(second.getDefaultThinkingLevel()).toBe("low");
  expect(second.getModelThinkingLevel("free-pi", "b")).toBe("xhigh");
});

test("unavailable saved model falls back to default, preserves thinkingLevel, clears stale model, and notifies once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  writeFileSync(getDefaultModelPath(dir), JSON.stringify({ provider: "free-pi", model: "b", thinkingLevel: "high" }));
  const notes: string[] = [];
  const catalogWithUnavailable = [
    { id: "a", name: "A", display_name: "Model A" },
    { id: "b", name: "B · unavailable", unavailable: true },
  ];
  const rt = buildRuntimeOptions(
    {
      baseUrl: "http://127.0.0.1:1",
      jwt: "test",
      agentDir: dir,
      models: catalogWithUnavailable,
      startupNotes: notes,
    } as never,
    "sess-1",
  );
  expect(rt.settingsManager.getDefaultModel()).toBe("a");
  expect(rt.settingsManager.getDefaultThinkingLevel()).toBe("high");
  expect(notes).toEqual(['Saved model "b" is no longer available; using Model A.']);
  // Stale model was cleared on disk while thinkingLevel stayed, so a second build does not notify again.
  expect(readDefaultModel(dir)).toEqual({ thinkingLevel: "high" });
  const notes2: string[] = [];
  const rt2 = buildRuntimeOptions(
    {
      baseUrl: "http://127.0.0.1:1",
      jwt: "test",
      agentDir: dir,
      models: catalogWithUnavailable,
      startupNotes: notes2,
    } as never,
    "sess-2",
  );
  expect(rt2.settingsManager.getDefaultModel()).toBe("a");
  expect(rt2.settingsManager.getDefaultThinkingLevel()).toBe("high");
  expect(notes2).toEqual([]);
});

test("interactive model (Enter, /model, Ctrl+P) and thinking (Shift+Tab, /thinking) choices persist while compaction fallback does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp-default-"));
  const sm = build(dir);
  const session: {
    model?: { provider: string; id: string };
    thinkingLevel: string;
    settingsManager: typeof sm;
    supportsThinking: () => boolean;
    setModel: (model: { provider: string; id: string }, opts?: { persist?: boolean }) => Promise<void>;
    cycleModel: () => Promise<{ model: { provider: string; id: string } }>;
  } = {
    model: { provider: "free-pi", id: "a" },
    thinkingLevel: "medium",
    settingsManager: sm,
    supportsThinking: () => true,
    async setModel(model, opts) {
      session.model = model;
      if (opts?.persist) sm.setDefaultModelAndProvider(model.provider, model.id);
    },
    async cycleModel() {
      const next = { provider: "free-pi", id: "b" };
      session.model = next;
      return { model: next };
    },
  };
  const mode = {
    session,
    settingsManager: sm,
    cycleThinkingLevel() {
      session.thinkingLevel = "high";
    },
    selectThinkingLevel(level: string, persist?: boolean) {
      session.thinkingLevel = level;
      if (persist) sm.setDefaultThinkingLevel(level as Parameters<typeof sm.setDefaultThinkingLevel>[0]);
    },
  };
  installModelAndThinkingPersistence(mode, { session }, dir);

  // /model Enter (persist: false) persists.
  await session.setModel({ provider: "free-pi", id: "b" }, { persist: false });
  await sm.flush();
  expect(build(dir).getDefaultModel()).toBe("b");

  // Temporary compaction fallback does NOT overwrite the saved model.
  await withoutModelPersistence(() => session.setModel({ provider: "free-pi", id: "a" }));
  await sm.flush();
  expect(build(dir).getDefaultModel()).toBe("b");

  // Shift+Tab (cycleThinkingLevel) persists.
  mode.cycleThinkingLevel();
  await sm.flush();
  expect(build(dir).getDefaultThinkingLevel()).toBe("high");

  // /thinking low (persist: false) persists.
  mode.selectThinkingLevel("low", false);
  await sm.flush();
  const nextStart = build(dir);
  expect(nextStart.getDefaultModel()).toBe("b");
  expect(nextStart.getDefaultThinkingLevel()).toBe("low");

  // Ctrl+P (cycleModel) persists.
  await session.cycleModel();
  await sm.flush();
  expect(build(dir).getDefaultModel()).toBe("b");
});
