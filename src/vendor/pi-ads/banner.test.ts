// U3: proves the click-URL handoff — createBannerRenderer's onBannerAd option
// mirrors the currently-shown banner's click URL out to free-pi-cli's
// caller, and clears it (undefined) whenever no ad is shown.
import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config";
import { createBannerRenderer } from "./banner";
import type { AdsDeps } from "./api";

function fakeCtx(widgetCalls?: Array<{ id: string; content: unknown; options?: unknown }>): ExtensionContext {
  const ui = {
    setWidget: (id: string, content: unknown, options?: unknown) => void widgetCalls?.push({ id, content, options }),
    theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
  };
  return { ui } as unknown as ExtensionContext;
}

function adResponse(clickUrl: string) {
  return Response.json({
    ad_id: "ad-1",
    click_token: `tok-${Math.random()}`,
    creative: { headline: "Try it", body: "The best", cta: "Learn more", accent: "#ff00ff" },
    click_url: clickUrl,
  });
}

const deps: AdsDeps = { baseUrl: "https://api.test", getToken: () => "jwt", sessionId: "s1" };
const config = loadConfig({});

describe("createBannerRenderer onBannerAd", () => {
  test("successful fetch → onBannerAd called with the ad's click_url", async () => {
    const calls: Array<string | undefined> = [];
    const fetchImpl = (async () => adResponse("https://api.freepi.ai/c/tok-1")) as unknown as typeof fetch;
    const banner = createBannerRenderer({ onBannerAd: (u) => calls.push(u) });
    await banner.render({ ...deps, fetchImpl }, fakeCtx(), config);
    expect(calls).toEqual(["https://api.freepi.ai/c/tok-1"]);
  });

  test("204 (no ad) → onBannerAd called with undefined", async () => {
    const calls: Array<string | undefined> = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const banner = createBannerRenderer({ onBannerAd: (u) => calls.push(u) });
    await banner.render({ ...deps, fetchImpl }, fakeCtx(), config);
    expect(calls).toEqual([undefined]);
  });

  test("success then a refresh returning 204 → holder ends undefined (stale-link case)", async () => {
    let holder: string | undefined = "unset";
    let status: 200 | 204 = 200;
    const fetchImpl = (async () =>
      status === 200 ? adResponse("https://api.freepi.ai/c/tok-2") : new Response(null, { status: 204 })) as unknown as typeof fetch;
    const banner = createBannerRenderer({ onBannerAd: (u) => (holder = u) });

    await banner.render({ ...deps, fetchImpl }, fakeCtx(), config);
    expect(holder).toBe("https://api.freepi.ai/c/tok-2");

    status = 204;
    await banner.render({ ...deps, fetchImpl }, fakeCtx(), config);
    expect(holder).toBeUndefined();
  });

  test("onBannerAd not passed → render still works (option is optional)", async () => {
    const fetchImpl = (async () => adResponse("https://api.freepi.ai/c/tok-3")) as unknown as typeof fetch;
    const banner = createBannerRenderer();
    await expect(banner.render({ ...deps, fetchImpl }, fakeCtx(), config)).resolves.toBe(true);
  });

  test("a UI without setWidget (print/headless) does not throw and reports not shown", async () => {
    const banner = createBannerRenderer();
    const fetchOk = (async () => adResponse("https://api.freepi.ai/c/tok-5")) as unknown as typeof fetch;
    const headless = { ui: { theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } } } as unknown as ExtensionContext;
    await expect(banner.render({ ...deps, fetchImpl: fetchOk }, headless, config)).resolves.toBe(false);
    const fetch204 = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await expect(banner.render({ ...deps, fetchImpl: fetch204 }, headless, config)).resolves.toBe(false);
  });

  test("render resolves whether an ad actually showed (#64 launch cadence)", async () => {
    const noFill = createBannerRenderer();
    const fetch204 = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await expect(noFill.render({ ...deps, fetchImpl: fetch204 }, fakeCtx(), config)).resolves.toBe(false);
    const filled = createBannerRenderer();
    const fetchOk = (async () => adResponse("https://api.freepi.ai/c/tok-4")) as unknown as typeof fetch;
    await expect(filled.render({ ...deps, fetchImpl: fetchOk }, fakeCtx(), config)).resolves.toBe(true);
  });

  test("the banner is placed below the editor (below the slash-command list), like inline ads (#25)", async () => {
    const calls: Array<{ id: string; content: unknown; options?: unknown }> = [];
    const fetchOk = (async () => adResponse("https://api.freepi.ai/c/tok-6")) as unknown as typeof fetch;
    await createBannerRenderer().render({ ...deps, fetchImpl: fetchOk }, fakeCtx(calls), config);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options).toEqual({ placement: "belowEditor" });
  });
});
