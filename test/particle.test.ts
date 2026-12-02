import { expect, test } from "bun:test";
import { buildSettingsManager, pickerScopeFor } from "../src/pi-launch";


test("the CLI starts on the first model the server lists (Particle when it is switched on)", () => {
  const sm = buildSettingsManager({} as never, [{ id: "particle" }, { id: "deepseek-v4-flash" }] as never, false);
  expect(sm.getDefaultModel()).toBe("particle");
});

test("the picker lists the free models first (any group), then every other model alphabetical by id", () => {
  const F = "· 🔥 Free Unlimited: limited time";
  const models = [
    { id: "particle", name: `Particle ${F}` },
    { id: "deepseek-v4.1-flash", name: `V4.1 ${F}` },
    { id: "glm-5.3-flash", name: `GLM ${F}` },
    { id: "zeta", name: "Zeta" },
    { id: "uncensored-1.2", name: "U", section: "defense" },
    { id: "claude-haiku-5.5", name: "Haiku" },
    { id: "deepseek-v4-flash", name: "DS" },
    { id: "gemma-4-uncensored", name: "G", section: "defense" },
  ];
  const runtime = {
    getModel: (provider: string, id: string) => {
      const m = models.find((x) => x.id === id);
      return m && (m.section === "defense") === (provider === "free-pi-defense") ? ({ id, name: m.name } as never) : undefined;
    },
  };
  const order = pickerScopeFor(runtime, { models } as never).map((s) => (s.model as { id: string }).id);
  expect(order).toEqual(["particle", "deepseek-v4.1-flash", "glm-5.3-flash", "claude-haiku-5.5", "deepseek-v4-flash", "gemma-4-uncensored", "uncensored-1.2", "zeta"]);
});
