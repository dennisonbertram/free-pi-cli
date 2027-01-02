import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionFactory, InlineExtension, ModelRoute } from "@earendil-works/pi-coding-agent";
import { CONTEXT_WINDOW, PROVIDER_NAME, buildProviderConfig, contextWindowFor } from "../src/provider";
import { MAX_OUTPUT_TOKENS } from "../src/output-limit";
import { ULTRAFAST_CATALOG_ID, ULTRAFAST_PICKER_ID, createUltrafastExtension } from "../src/ultrafast";
import { freeModelBase, headerLines } from "../src/header";
import { pickerModelName } from "../src/pi-launch";
import { footerLines, shortModelName } from "../src/footer-align";

const label = "DeepSeek V4.1 Flash Ultrafast 🔥🔥🔥 · ~324x usage";

function catalogModel() {
  return { id: ULTRAFAST_CATALOG_ID, name: label };
}

function inlineFactory(extension: InlineExtension): ExtensionFactory {
  if (typeof extension === "function") throw new Error("Expected an inline extension object");
  return extension.factory;
}

describe("Ultrafast virtual model", () => {
  test("registers only when the server catalog contains the physical model", () => {
    const registered: unknown[] = [];
    const pi = { registerVirtualModel: (definition: unknown) => registered.push(definition) };
    inlineFactory(createUltrafastExtension(undefined))(pi as unknown as ExtensionAPI);
    expect(registered).toEqual([]);
    inlineFactory(createUltrafastExtension(catalogModel()))(pi as unknown as ExtensionAPI);
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({ provider: PROVIDER_NAME, id: ULTRAFAST_PICKER_ID, name: label });
  });

  test("mirrors the catalog vision flag instead of hardcoding text-only", () => {
    const registered: Array<Record<string, unknown>> = [];
    const pi = { registerVirtualModel: (definition: Record<string, unknown>) => registered.push(definition) };
    inlineFactory(createUltrafastExtension(catalogModel()))(pi as unknown as ExtensionAPI);
    expect(registered[0]!.input).toEqual(["text"]);
    inlineFactory(createUltrafastExtension({ ...catalogModel(), vision: true }))(pi as unknown as ExtensionAPI);
    expect(registered[1]!.input).toEqual(["text", "image"]);
  });

  test("offers the same thinking levels and limits as a catalog model (pi would default a virtual model to off only)", () => {
    const registered: Array<Record<string, unknown>> = [];
    const pi = { registerVirtualModel: (definition: Record<string, unknown>) => registered.push(definition) };
    inlineFactory(createUltrafastExtension(catalogModel()))(pi as unknown as ExtensionAPI);
    expect(registered[0]!.thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(registered[0]!.contextWindow).toBe(200_000);
    expect(registered[0]!.maxTokens).toBe(MAX_OUTPUT_TOKENS);
  });

  test("routes the picker id to the physical catalog model", () => {
    const physical = { id: ULTRAFAST_CATALOG_ID, provider: PROVIDER_NAME } as ModelRoute["model"];
    let definition: { route: (request: unknown, ctx: unknown) => ModelRoute } | undefined;
    const pi = { registerVirtualModel: (value: typeof definition) => (definition = value) };
    inlineFactory(createUltrafastExtension(catalogModel()))(pi as unknown as ExtensionAPI);
    const route = definition!.route({}, { modelRegistry: { find: (provider: string, id: string) => provider === PROVIDER_NAME && id === ULTRAFAST_CATALOG_ID ? physical : undefined } });
    expect(route.model.id).toBe(ULTRAFAST_CATALOG_ID);
  });

  test("header and footer use the catalog label without calling Ultrafast free", () => {
    const opts = { models: [catalogModel()] } as never;
    const name = pickerModelName(opts, ULTRAFAST_PICKER_ID);
    expect(name).toBe(label);
    expect(freeModelBase(name)).toBeUndefined();
    expect(headerLines({ fg: (_c, text) => text, bold: (text) => text }, name!, 120).join("\n")).toContain(label);
    const footer = footerLines(["~/project", "stats", "100 credits left today"], 80, { model: shortModelName(name), free: freeModelBase(name) !== undefined });
    expect(footer.join("\n")).not.toContain("free");
  });
});

describe("per-model context window", () => {
  test("850k for known 1M-window models, the model's own window for smaller ones, 262,144 for unknown models", () => {
    expect(CONTEXT_WINDOW).toBe(850_000);
    for (const id of ["deepseek-v4.1-flash", "deepseek-v4-pro", "particle", "fusion", "🧨 fusion"]) expect(contextWindowFor(id)).toBe(850_000);
    expect(contextWindowFor("deepseek-v4.1-flash-1017-ultrafast")).toBe(200_000);
    expect(contextWindowFor("abliterated-large-v2")).toBe(200_000);
    expect(contextWindowFor("deepseek-v4.1-flash-600tps")).toBe(200_000);
    expect(contextWindowFor("solar-mini-4")).toBe(445_000);
    expect(contextWindowFor("ling-3.0-flash")).toBe(262_144);
    expect(contextWindowFor("qwen3.5-35b-darkbloom")).toBe(262_144);
    expect(contextWindowFor("qwen3.7-flash")).toBe(185_000);
    expect(contextWindowFor("gpt-6.2-astra")).toBe(195_000);
    // Savant 1.4: 4M-token window, server cap 4,000,000 estimated tokens; the same 85% margin as 850k under 1M.
    expect(contextWindowFor("savant-1.4")).toBe(3_400_000);
    expect(contextWindowFor("union-alpha")).toBe(262_144);
    expect(contextWindowFor("some-new-model")).toBe(262_144);
  });
  test("the provider config reports each model's window to pi", () => {
    const cfg = buildProviderConfig("https://x", "jwt", "sid", [{ id: "deepseek-v4-pro", name: "p" }, { id: "m", name: "m" }, { id: "ling-3.0-flash", name: "l" }]);
    expect((cfg.models as Array<{ contextWindow: number }>).map((m) => m.contextWindow)).toEqual([850_000, 262_144, 262_144]);
  });
});
