import { describe, expect, test } from "bun:test";
import { buildProviderConfig } from "../src/provider";

describe("buildProviderConfig vision input modalities", () => {
  test("sets input to text+image for vision models and text-only otherwise", () => {
    const cfg = buildProviderConfig("https://api.freepi.ai", "jwt", "sess-1", [
      { id: "particle", name: "Particle-1", vision: true },
      { id: "glm-5.3-flash", name: "GLM 5.3 Flash", vision: true },
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", vision: false },
      { id: "ling-3.1-flash", name: "Ling 3.1 Flash" },
    ]);
    const byId = new Map((cfg.models ?? []).map((m) => [m.id, m.input]));
    expect(byId.get("particle")).toEqual(["text", "image"]);
    expect(byId.get("glm-5.3-flash")).toEqual(["text", "image"]);
    expect(byId.get("deepseek-v4.1-flash")).toEqual(["text"]);
    expect(byId.get("ling-3.1-flash")).toEqual(["text"]);
  });
});
