import { afterEach, describe, expect, test } from "bun:test";
import { resolveFreePiScope } from "../src/provider-lock";
import { FUSION_PICKER_ID as FUSION_ID } from "../src/fusion";
import { ULTRAFAST_CATALOG_ID, ULTRAFAST_PICKER_ID } from "../src/ultrafast";

const FREE_PI_MODEL = { provider: "free-pi", id: "deepseek/deepseek-v4-flash" };

// Fake ModelRuntime.getModel: returns the free-pi model, undefined for anything else.
function finder() {
  return {
    getModel: (provider: string, id: string) =>
      provider === FREE_PI_MODEL.provider && id === FREE_PI_MODEL.id ? (FREE_PI_MODEL as never) : undefined,
  };
}

afterEach(() => {
  delete process.env.FREEPI_KEEP_ENV_PROVIDERS;
});

describe("resolveFreePiScope", () => {
  test("includes registered Fusion once, without exposing other providers", () => {
    const fusion = { provider: "free-pi", id: FUSION_ID };
    const runtime = { getModel: (provider: string, id: string) =>
      provider === "free-pi" && id === FUSION_ID ? fusion as never : finder().getModel(provider, id) };
    expect(resolveFreePiScope(runtime, "free-pi", [FREE_PI_MODEL.id, FUSION_ID], {}))
      .toEqual([{ model: fusion as never }, { model: FREE_PI_MODEL as never }]);
    expect(resolveFreePiScope(runtime, "free-pi", [FREE_PI_MODEL.id], { FREEPI_KEEP_ENV_PROVIDERS: "1" }))
      .toEqual([]);
  });

  test("scopes the picker to just the free-pi model", () => {
    const scope = resolveFreePiScope(finder(), "free-pi", ["deepseek/deepseek-v4-flash"], {});
    expect(scope).toEqual([{ model: FREE_PI_MODEL as never }]);
  });

  test("replaces the Ultrafast catalog id with its picker id when the virtual model is registered", () => {
    const fusion = { provider: "free-pi", id: FUSION_ID };
    const ultrafast = { provider: "free-pi", id: ULTRAFAST_PICKER_ID };
    const runtime = {
      getModel: (provider: string, id: string) => {
        if (provider !== "free-pi") return undefined;
        if (id === FUSION_ID) return fusion as never;
        if (id === ULTRAFAST_PICKER_ID) return ultrafast as never;
        if (id === FREE_PI_MODEL.id) return FREE_PI_MODEL as never;
        if (id === ULTRAFAST_CATALOG_ID) return { provider, id: ULTRAFAST_CATALOG_ID } as never;
        return undefined;
      },
    };
    const scope = resolveFreePiScope(runtime, "free-pi", [FREE_PI_MODEL.id, ULTRAFAST_CATALOG_ID], {});
    expect(scope.map(({ model }) => model.id)).toEqual([FUSION_ID, FREE_PI_MODEL.id, ULTRAFAST_PICKER_ID]);
  });

  test("leaves the scope unchanged when the Ultrafast catalog id is absent", () => {
    const scope = resolveFreePiScope(finder(), "free-pi", [FREE_PI_MODEL.id], {});
    expect(scope.map(({ model }) => model.id)).toEqual([FREE_PI_MODEL.id]);
    expect(scope.some(({ model }) => model.id === ULTRAFAST_PICKER_ID)).toBe(false);
  });

  test("FREEPI_KEEP_ENV_PROVIDERS opts out — empty scope means the picker shows everything", () => {
    const scope = resolveFreePiScope(finder(), "free-pi", ["deepseek/deepseek-v4-flash"], {
      FREEPI_KEEP_ENV_PROVIDERS: "1",
    });
    expect(scope).toEqual([]);
  });

  test.each([["0"], ["false"], ["no"], [""], ["FALSE"], ["No"], [" off "]])(
    "FREEPI_KEEP_ENV_PROVIDERS=%p is a falsy value, not an opt-out — the picker stays scoped",
    (value) => {
      const scope = resolveFreePiScope(finder(), "free-pi", ["deepseek/deepseek-v4-flash"], {
        FREEPI_KEEP_ENV_PROVIDERS: value,
      });
      expect(scope).toEqual([{ model: FREE_PI_MODEL as never }]);
    },
  );

  test.each([["1"], ["yes"], ["true"], ["anything"]])(
    "FREEPI_KEEP_ENV_PROVIDERS=%p opts out",
    (value) => {
      const scope = resolveFreePiScope(finder(), "free-pi", ["deepseek/deepseek-v4-flash"], {
        FREEPI_KEEP_ENV_PROVIDERS: value,
      });
      expect(scope).toEqual([]);
    },
  );

  test("fails open (empty scope) if the free-pi model isn't registered yet", () => {
    const scope = resolveFreePiScope(finder(), "free-pi", ["some-other-model"], {});
    expect(scope).toEqual([]);
  });

  test("defaults to process.env when no env is passed", () => {
    process.env.FREEPI_KEEP_ENV_PROVIDERS = "1";
    expect(resolveFreePiScope(finder(), "free-pi", ["deepseek/deepseek-v4-flash"])).toEqual([]);
  });
});
