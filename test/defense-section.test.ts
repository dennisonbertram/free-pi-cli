import { describe, expect, test } from "bun:test";
import { buildProviderConfig, contextWindowFor, DEFENSE_PROVIDER_NAME, PROVIDER_NAME, splitCatalogModels } from "../src/provider";

const MODELS = [
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "abliterated-large-flash", name: "Abliterated Large Flash", section: "defense" },
];

describe("defense picker section", () => {
  test("defense models go under a second provider that sorts after free-pi", () => {
    const { main, defense } = splitCatalogModels(MODELS);
    expect(main.map((m) => m.id)).toEqual(["deepseek-v4-flash"]);
    expect(defense.map((m) => m.id)).toEqual(["abliterated-large-flash"]);
    expect(DEFENSE_PROVIDER_NAME.localeCompare(PROVIDER_NAME)).toBeGreaterThan(0);
  });

  test("the defense provider shares base URL, JWT and session headers", () => {
    const a = buildProviderConfig("http://x.test", "jwt", "s1", MODELS);
    // Every model, both providers, reports its own window (contextWindowFor) so pi compacts above window - 16,384.
    const b0 = buildProviderConfig("http://x.test", "jwt", "s1", MODELS, DEFENSE_PROVIDER_NAME);
    for (const m of [...a.models!, ...b0.models!]) expect("contextWindow" in m && m.contextWindow).toBe(contextWindowFor(m.id));
    const b = buildProviderConfig("http://x.test", "jwt", "s1", [MODELS[1]!], DEFENSE_PROVIDER_NAME);
    expect(b.name).toBe(DEFENSE_PROVIDER_NAME);
    expect(b.baseUrl).toBe(a.baseUrl);
    expect(b.apiKey).toBe(a.apiKey);
    expect(b.headers).toEqual(a.headers);
  });

  test("an unknown section is shown in the normal list (older server or CLI mismatch is harmless)", () => {
    expect(splitCatalogModels([{ id: "a", name: "A", section: "future" }]).main).toHaveLength(1);
  });
});

test("checkClientVersion keeps each model's section", async () => {
  const { checkClientVersion } = await import("../src/update-check");
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ min: "0.1.0", latest: "0.1.0", models: MODELS }))) as unknown as typeof fetch;
  const r = await checkClientVersion("http://x.test", "0.1.0", fetchImpl);
  expect(r.models?.[1]?.section).toBe("defense");
});

describe("launch wiring", () => {
  const { mkdtempSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const base = () => ({ baseUrl: "http://example.test", jwt: "t", agentDir: mkdtempSync(join(tmpdir(), "free-pi-def-")) });

  async function registered(models: Array<{ id: string; name: string; section?: string }> | undefined) {
    const { buildRuntimeOptions } = await import("../src/pi-launch");
    const opts = buildRuntimeOptions({ ...base(), models }, "s1");
    const ext = opts.resourceLoaderOptions.extensionFactories!.find((e: any) => e.name === "free-pi-provider") as any;
    const seen: Array<{ name: string; ids: string[] }> = [];
    ext.factory({ on: () => {}, registerProvider: (name: string, cfg: any) => seen.push({ name, ids: cfg.models.map((m: any) => m.id) }) });
    return { seen, opts };
  }

  test("registers free-pi-defense only when the server sends a defense row", async () => {
    expect((await registered(MODELS)).seen).toEqual([
      { name: PROVIDER_NAME, ids: ["deepseek-v4-flash"] },
      { name: DEFENSE_PROVIDER_NAME, ids: ["abliterated-large-flash"] },
    ]);
    expect((await registered([MODELS[0]!])).seen).toEqual([{ name: PROVIDER_NAME, ids: ["deepseek-v4-flash"] }]);
    expect((await registered(undefined)).seen.map((s) => s.name)).toEqual([PROVIDER_NAME]);
  });

  test("retired Defense ids are not registered, so neither the scoped nor the Tab 'all' picker view lists them", async () => {
    const withBoth = [
      { id: "abliterated-large-flash", name: "A", section: "defense" },
      { id: "deepseek-v4.1-flash-abliterated", name: "B", section: "defense" },
    ];
    const all = (await registered(withBoth)).seen.flatMap((s) => s.ids);
    expect(all).not.toContain("defense-flash");
    expect(all).not.toContain("defense-flash-2");
  });

  test("default model stays the first normal model, and the scope lists Defense directly under Fusion", async () => {
    const { opts } = await registered(MODELS);
    expect(opts.settingsManager.getDefaultModel()).toBe("deepseek-v4-flash");
    expect(opts.settingsManager.getDefaultProvider()).toBe(PROVIDER_NAME);
    const { pickerScopeFor } = await import("../src/pi-launch");
    const known = new Map([
      [`${PROVIDER_NAME}/deepseek-v4-flash`, { provider: PROVIDER_NAME, id: "deepseek-v4-flash" }],
      [`${DEFENSE_PROVIDER_NAME}/abliterated-large-flash`, { provider: DEFENSE_PROVIDER_NAME, id: "abliterated-large-flash" }],
    ]);
    const runtime = { getModel: (p: string, id: string) => known.get(`${p}/${id}`) as never };
    const scope = pickerScopeFor(runtime, { baseUrl: "x", jwt: "t", agentDir: "x", models: MODELS });
    expect(scope.map((s) => (s.model as { id: string }).id)).toEqual(["abliterated-large-flash", "deepseek-v4-flash"]);
  });

  test("scope order: Fusion, then Defense, then the other models; unchanged without Defense", async () => {
    const { pickerScopeFor } = await import("../src/pi-launch");
    const { FUSION_PICKER_ID } = await import("../src/fusion");
    const models = [
      { id: "deepseek-v4-flash", name: "A" },
      { id: "other", name: "B" },
      { id: "abliterated-large-flash", name: "D", section: "defense" },
    ];
    const mk = (ids: Record<string, string[]>) => ({
      getModel: (p: string, id: string) => (ids[p]?.includes(id) ? ({ provider: p, id } as never) : undefined),
    });
    const order = (rt: ReturnType<typeof mk>, m: typeof models) =>
      pickerScopeFor(rt, { baseUrl: "x", jwt: "t", agentDir: "x", models: m }).map((s) => (s.model as { id: string }).id);
    const withFusion = mk({
      [PROVIDER_NAME]: [FUSION_PICKER_ID, "deepseek-v4-flash", "other"],
      [DEFENSE_PROVIDER_NAME]: ["abliterated-large-flash"],
    });
    expect(order(withFusion, models)).toEqual([FUSION_PICKER_ID, "abliterated-large-flash", "deepseek-v4-flash", "other"]);
    const noFusion = mk({ [PROVIDER_NAME]: ["deepseek-v4-flash", "other"], [DEFENSE_PROVIDER_NAME]: ["abliterated-large-flash"] });
    expect(order(noFusion, models)).toEqual(["abliterated-large-flash", "deepseek-v4-flash", "other"]);
    expect(order(withFusion, models.slice(0, 2))).toEqual([FUSION_PICKER_ID, "deepseek-v4-flash", "other"]);
  });
});

describe("credit tiers picker order", () => {
  test("tiers do not reorder the picker: all alphabetical by id, with or without tiers", async () => {
    const { pickerScopeFor } = await import("../src/pi-launch");
    const { FUSION_PICKER_ID } = await import("../src/fusion");
    const mk = (ids: Record<string, string[]>) => ({
      getModel: (p: string, id: string) => (ids[p]?.includes(id) ? ({ provider: p, id } as never) : undefined),
    });
    const rt = mk({ [PROVIDER_NAME]: [FUSION_PICKER_ID, "default", "kimi", "haiku", "mid"], [DEFENSE_PROVIDER_NAME]: ["lf"] });
    const tiered = [
      { id: "default", name: "D", tier: "regular" as const },
      { id: "kimi", name: "K", tier: "premium" as const },
      { id: "mid", name: "M", tier: "regular" as const },
      { id: "haiku", name: "H", tier: "premium" as const },
      { id: "lf", name: "L", section: "defense", tier: "premium" as const },
    ];
    const order = (models: Array<{ id: string; name: string; section?: string; tier?: "regular" | "premium" }>) =>
      pickerScopeFor(rt, { baseUrl: "x", jwt: "t", agentDir: "x", models }).map((s) => (s.model as { id: string }).id);
    expect(order(tiered)).toEqual([FUSION_PICKER_ID, "default", "haiku", "kimi", "lf", "mid"]);
    expect(order(tiered.map(({ tier: _t, ...m }) => m))).toEqual([FUSION_PICKER_ID, "default", "haiku", "kimi", "lf", "mid"]);
  });
});
