import { expect, test } from "bun:test";
import { buildSettingsManager } from "../src/pi-launch";
import { buildProviderConfig } from "../src/provider";

test("thinking blocks are collapsed by default", () => {
  const sm = buildSettingsManager({} as never, [{ id: "m" }] as never, false);
  expect(sm.getHideThinkingBlock()).toBe(true);
});

test("thinking starts at medium; pi clamps it to off for a model that cannot reason", () => {
  const sm = buildSettingsManager({} as never, [{ id: "m" }] as never, false);
  expect(sm.getDefaultThinkingLevel()).toBe("medium");
});

test("every provider model is reasoning:true so pi's thinking-level control works", () => {
  const config = buildProviderConfig("http://example.test", "jwt", "s", [{ id: "a", name: "A" }, { id: "b", name: "B" }]);
  const models = config.models as Array<{ reasoning: boolean; compat?: { supportsDeveloperRole?: boolean } }>;
  expect(models.map((m) => m.reasoning)).toEqual([true, true]);
  // reasoning:true would otherwise turn the system prompt into a `developer` message.
  expect(models.every((m) => m.compat?.supportsDeveloperRole === false)).toBe(true);
});
