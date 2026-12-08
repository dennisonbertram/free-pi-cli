import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyStartModel, getDefaultModelPath } from "../src/default-model";
import { buildSettingsManager } from "../src/pi-launch";

const models = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
const build = (dir: string) => buildSettingsManager({ agentDir: dir, models } as never, models as never, false);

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
