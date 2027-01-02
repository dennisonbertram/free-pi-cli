import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "@freepi/shared";
import { fetchAdNext, postImpression, type AdsDeps } from "./api";
import { BANNER_WIDGET_ID, createBannerRenderer } from "./banner";
import { inferErrorFromRemainingBudget, mapErrorCode } from "./errors";
import { createInlineRenderer, INLINE_WIDGET_ID } from "./inline";
import { CONFIRM_TURNS, LOW_CREDIT_FRACTION, creditAddedMessage, METER_STATUS_KEY, METER_WIDGET_ID, renderMeter, resetMeterState } from "./meter";
import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { AD_HOVER_COLOR, AD_HOVER_TTL_MS, adWidget, renderAdCard, renderPlainAdLine, sanitizeText } from "./style";

const config = loadConfig({}); // defaults: adInlineTurnFrequency=5, adMinColumns=60

interface WidgetCall {
  id: string;
  content: unknown;
  options?: unknown;
}

function fakeCtx(): { ctx: ExtensionContext; widgetCalls: WidgetCall[]; statusCalls: { key: string; text: string | undefined }[] } {
  const widgetCalls: WidgetCall[] = [];
  const statusCalls: { key: string; text: string | undefined }[] = [];
  const ui = {
    setStatus: (key: string, text: string | undefined) => {
      statusCalls.push({ key, text });
    },
    setWidget: (id: string, content: unknown, options?: unknown) => {
      widgetCalls.push({ id, content, options });
    },
    theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
  };
  const ctx = { ui } as unknown as ExtensionContext;
  return { ctx, widgetCalls, statusCalls };
}

/** What pi draws for a widget at `width`: ad widgets are factories that render at the live width. */
function drawAt(content: unknown, width: number): string[] {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  return (content as (tui: unknown, theme: unknown) => { render(w: number): string[] })(undefined, theme).render(width);
}

function jsonResponse(body: unknown, status = 200): Response {
  if (status === 204) return new Response(null, { status: 204 });
  return Response.json(body, { status });
}

const AD_BODY = {
  ad_id: "ad-1",
  click_token: "tok-1",
  creative: { headline: "Headline", body: "Body copy", cta: "Click here", accent: "#fff" },
  click_url: "https://freepi.ai/c/tok-1",
};

function deps(fetchImpl: typeof fetch): AdsDeps {
  return { baseUrl: "https://api.test", getToken: () => "jwt", sessionId: "session-test", fetchImpl };
}

describe("inline vs banner duplicate", () => {
  test("inline card with the banner's ad_id is skipped and its impression not posted", async () => {
    let impressions = 0;
    const fetchImpl = (async (input: string) => {
      if (String(input).includes("/ads/impression")) {
        impressions += 1;
        return jsonResponse({ ok: true });
      }
      return jsonResponse(AD_BODY);
    }) as unknown as typeof fetch;
    const screen = {};
    const banner = createBannerRenderer({ screen });
    const inline = createInlineRenderer(screen);
    const { ctx, widgetCalls } = fakeCtx();
    await banner.render(deps(fetchImpl), ctx, config);
    drawAt(widgetCalls.at(-1)?.content, 80); // the ad is shown once pi paints it
    await Bun.sleep(0);
    for (let turn = 1; turn <= 5; turn++) await inline.onTurnEnd(deps(fetchImpl), ctx, config);
    expect(widgetCalls.filter((w) => w.content !== undefined).map((w) => w.id)).toEqual([BANNER_WIDGET_ID]);
    expect(impressions).toBe(1);
  });
});

describe("session lease headers", () => {
  test("sends the stable session id on ad next and impression requests", async () => {
    const headers: Headers[] = [];
    const fetchImpl = (async (_input: string, init?: RequestInit) => {
      headers.push(new Headers(init?.headers));
      return jsonResponse(AD_BODY);
    }) as unknown as typeof fetch;

    await fetchAdNext(deps(fetchImpl), "banner");
    await postImpression(deps(fetchImpl), AD_BODY.ad_id, AD_BODY.click_token);

    expect(headers).toHaveLength(2);
    expect(headers[0]?.get("x-session-id")).toBe("session-test");
    expect(headers[1]?.get("x-session-id")).toBe("session-test");
  });

  test("sends the card layout version on /ads/next so the server can pick the v2 placement", async () => {
    const headers: Headers[] = [];
    const fetchImpl = (async (_input: string, init?: RequestInit) => {
      headers.push(new Headers(init?.headers));
      return jsonResponse(AD_BODY);
    }) as unknown as typeof fetch;

    await fetchAdNext(deps(fetchImpl), "banner");
    await postImpression(deps(fetchImpl), AD_BODY.ad_id, AD_BODY.click_token);

    expect(headers[0]?.get("x-ad-layout")).toBe("2");
    expect(headers[1]?.get("x-ad-layout")).toBeNull(); // /ads/impression carries no layout header
  });
});

// ---------------------------------------------------------------------------
// (2) Sanitizer
// ---------------------------------------------------------------------------

describe("sanitizeText", () => {
  test("strips an OSC title-injection sequence", () => {
    expect(sanitizeText("\x1b]0;title\x07Buy now")).toBe("Buy now");
  });

  test("strips CSI (ANSI color) sequences", () => {
    expect(sanitizeText("\x1b[31mRED\x1b[0m text")).toBe("RED text");
  });

  test("strips raw C0 control characters and lone ESC bytes", () => {
    expect(sanitizeText("a\x00b\x07c\x1bd")).toBe("abcd");
  });

  test("collapses embedded newlines/tabs to a single space", () => {
    expect(sanitizeText("line one\nline\ttwo")).toBe("line one line two");
  });
});

// ---------------------------------------------------------------------------
// (3) Inline cadence: turns 5 and 10, not 1-4
// ---------------------------------------------------------------------------

describe("inline cadence", () => {
  test("ad card appears on turn 5 and 10, not on 1-4", async () => {
    let impressionCalls = 0;
    let nextCalls = 0;
    const fetchImpl = (async (input: string) => {
      const url = new URL(input.toString());
      // /ads/next always mints a fresh click_token server-side (see
      // apps/server/src/routes/ads.ts) — mirror that here so turn 5 and
      // turn 10 are two genuinely distinct impressions, not a repaint.
      if (url.pathname === "/ads/next") {
        nextCalls += 1;
        return jsonResponse({ ...AD_BODY, click_token: `tok-${nextCalls}` });
      }
      if (url.pathname === "/ads/impression") {
        impressionCalls += 1;
        return jsonResponse({ ok: true });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const inline = createInlineRenderer();
    const { ctx, widgetCalls } = fakeCtx();

    for (let turn = 1; turn <= 4; turn++) {
      await inline.onTurnEnd(deps(fetchImpl), ctx, config);
    }
    expect(widgetCalls.length).toBe(0);

    await inline.onTurnEnd(deps(fetchImpl), ctx, config); // turn 5
    expect(widgetCalls.length).toBe(1);
    expect(widgetCalls[0]?.id).toBe(INLINE_WIDGET_ID);
    expect(widgetCalls[0]?.content).not.toBeUndefined();
    drawAt(widgetCalls[0]?.content, 80);
    await Bun.sleep(0);

    for (let turn = 6; turn <= 9; turn++) {
      await inline.onTurnEnd(deps(fetchImpl), ctx, config);
    }
    // turn 6 clears the turn-5 card; turns 7-9 are no-ops.
    expect(widgetCalls.length).toBe(2);
    expect(widgetCalls[1]?.content).toBeUndefined();

    await inline.onTurnEnd(deps(fetchImpl), ctx, config); // turn 10
    expect(widgetCalls.length).toBe(3);
    expect(widgetCalls[2]?.content).not.toBeUndefined();
    drawAt(widgetCalls[2]?.content, 80);
    await Bun.sleep(0);

    expect(impressionCalls).toBe(2); // one per distinct ad shown (turn 5, turn 10)
  });
});

// ---------------------------------------------------------------------------
// (4) 204 / fetch-failure -> no widget content
// ---------------------------------------------------------------------------

describe("banner: empty slot and fetch failure", () => {
  test("204 (no active ad) clears the widget", async () => {
    const fetchImpl = (async () => jsonResponse(null, 204)) as unknown as typeof fetch;
    const banner = createBannerRenderer();
    const { ctx, widgetCalls } = fakeCtx();

    await banner.render(deps(fetchImpl), ctx, config);

    expect(widgetCalls.length).toBe(1);
    expect(widgetCalls[0]?.id).toBe(BANNER_WIDGET_ID);
    expect(widgetCalls[0]?.content).toBeUndefined();
  });

  test("a fetch failure keeps the current banner instead of blanking it, and never throws (#27)", async () => {
    let fail = false;
    const fetchImpl = (async () => {
      if (fail) throw new Error("ECONNREFUSED");
      return jsonResponse(AD_BODY);
    }) as unknown as typeof fetch;
    const banner = createBannerRenderer();
    const { ctx, widgetCalls } = fakeCtx();

    // nothing shown yet: a failure sets nothing and reports not shown
    fail = true;
    expect(await banner.render(deps(fetchImpl), ctx, config)).toBe(false);
    expect(widgetCalls.length).toBe(0);

    // an ad is shown, then a transient failure: the banner stays on screen (no clear call)
    fail = false;
    expect(await banner.render(deps(fetchImpl), ctx, config)).toBe(true);
    const shownCalls = widgetCalls.length;
    fail = true;
    expect(await banner.render(deps(fetchImpl), ctx, config)).toBe(false);
    expect(widgetCalls.length).toBe(shownCalls);
    expect(widgetCalls.at(-1)?.content).not.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (5) Impression POST fires once per rendered ad, not per repaint
// ---------------------------------------------------------------------------

describe("impression tracking", () => {
  test("re-rendering the same fetched ad does not double-post the impression", async () => {
    let impressionCalls = 0;
    const fetchImpl = (async (input: string) => {
      const url = new URL(input.toString());
      if (url.pathname === "/ads/next") return jsonResponse(AD_BODY); // same click_token every time
      if (url.pathname === "/ads/impression") {
        impressionCalls += 1;
        return jsonResponse({ ok: true });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const banner = createBannerRenderer();
    const { ctx, widgetCalls } = fakeCtx();

    await banner.render(deps(fetchImpl), ctx, config);
    drawAt(widgetCalls.at(-1)?.content, 80);
    await Bun.sleep(0);
    await banner.render(deps(fetchImpl), ctx, config); // repaint: same ad, same click_token
    drawAt(widgetCalls.at(-1)?.content, 80);
    await Bun.sleep(0);

    expect(impressionCalls).toBe(1);
  });

  test("no impression and no token are recorded until the widget actually paints", async () => {
    let impressionCalls = 0;
    const fetchImpl = (async (input: string) => {
      const url = new URL(input.toString());
      if (url.pathname === "/ads/next") return jsonResponse(AD_BODY);
      if (url.pathname === "/ads/impression") {
        impressionCalls += 1;
        return jsonResponse({ ok: true });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const banner = createBannerRenderer();
    const { ctx } = fakeCtx();
    await banner.render(deps(fetchImpl), ctx, config);
    await Bun.sleep(0);
    expect(impressionCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// (6) Narrow terminal (<60 cols) -> plain single line
// ---------------------------------------------------------------------------

describe("narrow terminal fallback", () => {
  test("below adMinColumns renders a single plain line, no frame", async () => {
    const fetchImpl = (async (input: string) => {
      const url = new URL(input.toString());
      if (url.pathname === "/ads/next") return jsonResponse(AD_BODY);
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    const banner = createBannerRenderer();
    const { ctx, widgetCalls } = fakeCtx();

    await banner.render(deps(fetchImpl), ctx, config);

    const lines = drawAt(widgetCalls[0]?.content, 40); // < adMinColumns (60)
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain("┌");
    expect(lines[0]).not.toContain("│");
  });

  test("at or above adMinColumns renders the framed multi-line card", async () => {
    const fetchImpl = (async (input: string) => {
      const url = new URL(input.toString());
      if (url.pathname === "/ads/next") return jsonResponse(AD_BODY);
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    const banner = createBannerRenderer();
    const { ctx, widgetCalls } = fakeCtx();

    await banner.render(deps(fetchImpl), ctx, config);

    const lines = drawAt(widgetCalls[0]?.content, 80);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toContain("┌");
  });
});

// ---------------------------------------------------------------------------
// (7) Error-code mapping
// ---------------------------------------------------------------------------

describe("mapErrorCode", () => {
  test("daily_cap contains the exact reset-time message", () => {
    expect(mapErrorCode("daily_cap")).toBe("out of free credits today — refills at UTC midnight");
    expect(mapErrorCode("queue_wait")).toBe("Freepi is near its daily budget — wait and retry");
  });

  test("every error code maps to a non-empty message", () => {
    const codes = [
      "daily_cap",
      "concurrent",
      "context_ceiling",
      "upstream_error",
      "global_cap",
      "consent_required",
    ] as const;
    for (const code of codes) {
      expect(mapErrorCode(code).length).toBeGreaterThan(0);
    }
  });

  test("auth and install errors remain outside the meter mapping", () => {
    for (const code of ["access_denied", "expired_token", "failed", "install_in_use"] as const) {
      expect(() => mapErrorCode(code)).toThrow(`unhandled error code: ${code}`);
    }
  });
});

describe("inferErrorFromRemainingBudget", () => {
  test("exhausted or negative budget infers daily_cap", () => {
    expect(inferErrorFromRemainingBudget(0)).toBe("daily_cap");
    expect(inferErrorFromRemainingBudget(-0.01)).toBe("daily_cap");
  });

  test("positive remaining budget infers no error", () => {
    expect(inferErrorFromRemainingBudget(1.23)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (8) #61: link the CTA, never show the raw /c/<token> tracker as visible text
// ---------------------------------------------------------------------------

describe("#61 ad link: CTA visible, tracker URL only as the OSC-8 target", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const creative = { headline: "H", body: "B", cta: "get the skill @ slop.cash", accent: "#fff" };
  const clickUrl = "https://api.freepi.ai/c/8eb56276-fda6-4aae-a800-b40ad39abcde";
  // Strip OSC-8 open (`ESC ] 8 ; [id=..];  <url> BEL`) + close so only visible text remains.
  const stripOsc8 = (s: string) => s.replace(/\x1b\]8;[^;\x07]*;[^\x07]*\x07/g, "");

  test("framed card shows the CTA, hides the raw tracker, keeps the link target", () => {
    const lines = renderAdCard(creative, clickUrl, theme, 80);
    const joined = lines.join("\n");
    const visible = stripOsc8(joined);
    expect(visible).toContain("get the skill @ slop.cash");
    expect(visible).not.toContain("/c/");
    expect(visible).not.toContain(clickUrl);
    expect(joined).toContain(`;${clickUrl}\x07`); // still clickable/tracked
  });

  test("narrow plain line does the same", () => {
    const line = renderPlainAdLine(creative, clickUrl, theme, 80);
    const visible = stripOsc8(line);
    expect(visible).toContain("get the skill @ slop.cash");
    expect(visible).not.toContain("/c/");
    expect(line).toContain(`\x1b]8;;${clickUrl}\x07`);
  });
});

// ---------------------------------------------------------------------------
// U1: whole card is one OSC 8 link with a shared id (R1, R2, R3, R4)
// ---------------------------------------------------------------------------

describe("U1: whole ad card is one clickable link", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const creative = { headline: "Headline", body: "Body copy", cta: "Click here", accent: "#fff" };
  const clickUrl = "https://api.freepi.ai/c/tok";
  const stripOsc8 = (s: string) => s.replace(/\x1b\]8;[^;\x07]*;[^\x07]*\x07/g, "");
  const idOf = (line: string): string => {
    const m = line.match(/\x1b\]8;id=([0-9a-f]+);/);
    if (!m) throw new Error(`no OSC 8 id found in: ${JSON.stringify(line)}`);
    return m[1]!;
  };

  test("every one of the five lines carries the same id and the click URL, plus a close sequence", () => {
    const lines = renderAdCard(creative, clickUrl, theme, 80);
    expect(lines.length).toBe(5);
    const ids = lines.map(idOf);
    expect(new Set(ids).size).toBe(1);
    for (const line of lines) {
      expect(line).toContain(`;${clickUrl}\x07`);
      expect(line).toContain("\x1b]8;;\x07"); // close sequence
    }
  });

  test("the id is stable across two renders of the same URL and differs for a different URL", () => {
    const idA1 = idOf(renderAdCard(creative, clickUrl, theme, 80)[0]!);
    const idA2 = idOf(renderAdCard(creative, clickUrl, theme, 80)[0]!);
    const idB = idOf(renderAdCard(creative, "https://api.freepi.ai/c/other", theme, 80)[0]!);
    expect(idA1).toBe(idA2);
    expect(idA1).not.toBe(idB);
  });

  test("visible text with escapes stripped at 60, 80, 140 cols: CTA right-aligned, everything else pinned", () => {
    const expected: Record<number, string[]> = {
      60: [
        "┌ Sponsored ─────────────────────────────────────────────┐",
        "│ Headline                                               │",
        "│ Body copy                                              │",
        "│                                           ▸ Click here │",
        "└────────────────────────────────────────────────────────┘",
      ],
      80: [
        "┌ Sponsored ─────────────────────────────────────────────────────────────────┐",
        "│ Headline                                                                   │",
        "│ Body copy                                                                  │",
        "│                                                               ▸ Click here │",
        "└────────────────────────────────────────────────────────────────────────────┘",
      ],
      140: [
        "┌ Sponsored ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐",
        "│ Headline                                                                                                                               │",
        "│ Body copy                                                                                                                              │",
        "│                                                                                                                           ▸ Click here │",
        "└────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘",
      ],
    };
    for (const width of [60, 80, 140] as const) {
      const lines = renderAdCard(creative, clickUrl, theme, width).map(stripOsc8);
      expect(lines).toEqual(expected[width]!);
    }
  });

  test("the CTA text is still visible and the raw /c/ URL is still not visible", () => {
    const lines = renderAdCard(creative, clickUrl, theme, 80).map(stripOsc8);
    const joined = lines.join("\n");
    expect(joined).toContain("Click here");
    expect(joined).not.toContain("/c/");
  });

  test("renderPlainAdLine output is unchanged (still the id-less single-URL form)", () => {
    const line = renderPlainAdLine(creative, clickUrl, theme, 80);
    expect(line).toContain(`\x1b]8;;${clickUrl}\x07`);
    expect(line).not.toMatch(/\x1b\]8;id=/);
  });

  test("a creative with an injected OSC 8 sequence in the headline is sanitized: no second link target appears", () => {
    const evilCreative = { ...creative, headline: "hi\x1b]8;;evil\x07click\x1b]8;;\x07" };
    const lines = renderAdCard(evilCreative, clickUrl, theme, 80);
    const joined = lines.join("\n");
    expect(joined).not.toContain("evil");
    // exactly one distinct link target across the whole card: the click URL.
    const targets = new Set([...joined.matchAll(/\x1b\]8;[^;\x07]*;([^\x07]*)\x07/g)].map((m) => m[1]).filter((t) => t));
    expect(targets).toEqual(new Set([clickUrl]));
  });
});

// ---------------------------------------------------------------------------
// Layout 2: CTA sits at the bottom-right of the card (Gravity feedback 2026-11-24)
// ---------------------------------------------------------------------------

describe("layout 2: CTA right-aligned on the bottom row", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const creative = { headline: "Headline", body: "Body copy", cta: "Click here", accent: "#fff" };
  const clickUrl = "https://api.freepi.ai/c/tok";
  const stripOsc8 = (s: string) => s.replace(/\x1b\]8;[^;\x07]*;[^\x07]*\x07/g, "");

  for (const columns of [80, 120]) {
    test(`at ${columns} columns the third row ends with the CTA flush against the right border`, () => {
      const lines = renderAdCard(creative, clickUrl, theme, columns);
      const visible = lines.map(stripOsc8);

      expect(visible.length).toBe(5);
      // `│ ` + left pad + `▸ Click here` + ` │`: nothing between the CTA and the border.
      expect(visible[3]).toMatch(/▸ Click here │$/);
      expect(visible[3]!.endsWith("Click here  │")).toBe(false);
      // borders and rows all share one width, inside columns - 2 (the card's existing width rule).
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(columns - 2);
      expect(new Set(lines.map(visibleWidth)).size).toBe(1);
      // every line is still one OSC 8 link to the click URL.
      for (const line of lines) {
        expect(line).toContain(`;${clickUrl}\x07`);
        expect(line).toContain("\x1b]8;;\x07");
      }
    });
  }

  test("an over-long CTA still fits the row and keeps the link", () => {
    const long = { ...creative, cta: "Click here to get the skill @ slop.cash and keep going".repeat(4) };
    const lines = renderAdCard(long, clickUrl, theme, 80);
    expect(lines.length).toBe(5);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(78);
    // truncateToWidth closes the ellipsis with an SGR reset before the border.
    expect(stripOsc8(lines[3]!)).toMatch(/…(\x1b\[[0-9;]*m)* │$/);
  });

  test("house ads with 3-row logo art (headline prefixed with the art marker) keep the CTA left-aligned so the art lines up", () => {
    const art = { headline: "░ █ █ headline", body: "░ █▀█ body", cta: "█▄█ honcho.dev", accent: "#fff" };
    const visible = renderAdCard(art, clickUrl, theme, 80).map(stripOsc8);
    expect(visible[3]).toMatch(/^│ ▸ █▄█ honcho\.dev +│$/);
  });

  test("headline and body keep their left alignment", () => {
    const visible = renderAdCard(creative, clickUrl, theme, 80).map(stripOsc8);
    expect(visible[1]).toMatch(/^│ Headline +│$/);
    expect(visible[2]).toMatch(/^│ Body copy +│$/);
  });
});

// ---------------------------------------------------------------------------
// Layout 2: hover highlight (pi-tui "move" events; timeout revert — no leave event exists)
// ---------------------------------------------------------------------------

describe("layout 2: hover highlight", () => {
  const creative = { headline: "Headline", body: "Body copy", cta: "Click here", accent: "#fff" };
  const clickUrl = "https://api.freepi.ai/c/tok";
  // fg tags the colour name so a test can read exactly which theme colour each
  // piece of the card was drawn in; inverse is marked too, so the tests can
  // prove it is never used for the hover.
  const theme = {
    fg: (c: string, t: string) => `[${c}]${t}[/]`,
    bold: (t: string) => `[b]${t}[/b]`,
    inverse: (t: string) => `[inv]${t}[/inv]`,
  };
  const moveEvent: TuiMouseEvent = {
    type: "move",
    button: "none",
    x: 2,
    y: 1,
    screenX: 3,
    screenY: 2,
    width: 78,
    height: 5,
    shift: false,
    alt: false,
    ctrl: false,
  };

  test("the normal render colours the side borders borderAccent and the text accent", () => {
    const lines = renderAdCard(creative, clickUrl, theme, 80);
    expect(lines[0]).toMatch(/^\[borderAccent\]/);
    expect(lines[4]).toMatch(/^\[borderAccent\]/);
    for (const line of lines.slice(1, 4)) {
      expect(line).toContain("[borderAccent]│[/]");
      expect(line).toContain("[accent]");
      expect(line).not.toContain(`[${AD_HOVER_COLOR}]`);
    }
  });

  test("the hovered render draws text and every frame piece in AD_HOVER_COLOR, with no inverse; un-hovered matches normal", () => {
    const normal = renderAdCard(creative, clickUrl, theme, 80);
    const hovered = renderAdCard(creative, clickUrl, theme, 80, true);
    expect(hovered).not.toEqual(normal);

    const joined = hovered.join("\n");
    expect(joined).not.toContain("[inv]");
    expect(joined).not.toContain("[accent]");
    expect(joined).not.toContain("[borderAccent]");

    // Top and bottom frame lines are drawn wholly in the hover colour.
    expect(hovered[0]).toMatch(new RegExp(`^\\[${AD_HOVER_COLOR}\\]`));
    expect(hovered[4]).toMatch(new RegExp(`^\\[${AD_HOVER_COLOR}\\]`));
    // On the content rows both side `│` borders and the text carry it too.
    for (const line of hovered.slice(1, 4)) {
      expect(line).toContain(`[${AD_HOVER_COLOR}]│[/]`);
      expect(line.match(new RegExp(`\\[${AD_HOVER_COLOR}\\]`, "g"))!.length).toBeGreaterThanOrEqual(3);
    }

    expect(renderAdCard(creative, clickUrl, theme, 80, false)).toEqual(normal);
    expect(renderAdCard(creative, clickUrl, theme, 80)).toEqual(normal);
  });

  test("a move event over the widget highlights it; the hover expires and requests one repaint", async () => {
    let repaints = 0;
    const widget = adWidget(creative, clickUrl, 60)({ requestRender: () => repaints++ }, theme) as {
      render(w: number): string[];
      handleMouse(e: typeof moveEvent): { handled?: boolean; render?: boolean } | undefined;
      invalidate(): void;
      dispose(): void;
    };
    const normal = widget.render(80);

    expect(widget.handleMouse(moveEvent)).toEqual({ handled: true, render: true });
    const hovered = widget.render(80);
    expect(hovered).not.toEqual(normal);
    // Repeated moves stay highlighted without another repaint.
    expect(widget.handleMouse(moveEvent)).toEqual({ handled: true });
    expect(repaints).toBe(0);

    await new Promise((r) => setTimeout(r, AD_HOVER_TTL_MS + 250));
    expect(repaints).toBe(1);
    expect(widget.render(80)).toEqual(normal);
    widget.dispose();
  });

  test("press, click, drag and wheel events fall through so link clicks and selection still work", () => {
    const widget = adWidget(creative, clickUrl, 60)(undefined, theme) as {
      handleMouse(e: typeof moveEvent): { handled?: boolean } | undefined;
      render(w: number): string[];
      invalidate(): void;
      dispose(): void;
    };
    for (const type of ["press", "release", "click", "drag", "wheel"] as const) {
      expect(widget.handleMouse({ ...moveEvent, type, button: "left" })).toBeUndefined();
    }
    widget.dispose();
  });

  test("a left-button press clears the highlight and requests a repaint, but still falls through for selection", () => {
    let repaints = 0;
    const widget = adWidget(creative, clickUrl, 60)({ requestRender: () => repaints++ }, theme) as {
      handleMouse(e: typeof moveEvent): { handled?: boolean; render?: boolean } | undefined;
      render(w: number): string[];
      invalidate(): void;
      dispose(): void;
    };
    const normal = widget.render(80);
    expect(widget.handleMouse(moveEvent)).toEqual({ handled: true, render: true });
    expect(widget.render(80)).not.toEqual(normal);

    expect(widget.handleMouse({ ...moveEvent, type: "press", button: "left" })).toBeUndefined();
    expect(repaints).toBe(1);
    expect(widget.render(80)).toEqual(normal);
    widget.dispose();
  });

  test("the one-line fallback ignores hover: no highlight, no repaint, move falls through", () => {
    let repaints = 0;
    const widget = adWidget(creative, clickUrl, 60)({ requestRender: () => repaints++ }, theme) as {
      handleMouse(e: typeof moveEvent): { handled?: boolean; render?: boolean } | undefined;
      render(w: number): string[];
      invalidate(): void;
      dispose(): void;
    };
    const lines = widget.render(40); // below adMinColumns: the plain line
    expect(lines.length).toBe(1);
    expect(widget.handleMouse(moveEvent)).toBeUndefined();
    expect(repaints).toBe(0);
    widget.dispose();
  });
});

describe("layout 2: hovered truncated rows keep the hover colour", () => {
  const creative = { headline: "Headline", body: "Body copy ".repeat(20), cta: "Click here", accent: "#fff" };
  const clickUrl = "https://api.freepi.ai/c/tok";
  const theme = { fg: (c: string, t: string) => `[${c}]${t}[/]`, bold: (t: string) => t };
  const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const stripOsc8 = (s: string) => s.replace(/\x1b\]8;[^;\x07]*;[^\x07]*\x07/g, "");

  test("a truncated row at 60 columns still ends with a hover-coloured side border", () => {
    const body = renderAdCard(creative, clickUrl, theme, 60, true)[2]!;
    expect(body).toContain("…");
    // The row is truncated, but the closing `│` is still drawn in AD_HOVER_COLOR.
    expect(stripOsc8(body).endsWith(`[${AD_HOVER_COLOR}]│[/]`)).toBe(true);
    // The ellipsis sits inside the same hover-coloured span: no reset between the colour and "…".
    expect(body).not.toContain("\x1b[0m");
    expect(stripOsc8(body)).toMatch(new RegExp(`\\[${AD_HOVER_COLOR}\\][^\\[]*…[^\\[]*\\[/\\]`));
    // The visible layout is unchanged: every line still fits and shares one width.
    const lines = renderAdCard(creative, clickUrl, plainTheme, 60, true);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(58);
    expect(new Set(lines.map(visibleWidth)).size).toBe(1);
  });
});

describe("meter: server-supplied notice (#225)", () => {
  function meFetch(body: Record<string, unknown>): typeof fetch {
    return (async () => jsonResponse({ user_id: "u1", handle: "octocat", cap_usd_today: 5, tier: "established", ...body })) as unknown as typeof fetch;
  }

  test("a non-empty notice is rendered verbatim as the widget's one line, even with budget left", async () => {
    const { ctx, widgetCalls } = fakeCtx();
    const notice = "out of free usage today (established tier). Buy more at https://api.test/buy/tok — $5 or $10, card or USDC. Free usage resets at 00:00 UTC.";
    await renderMeter(deps(meFetch({ remaining_usd_today: 0, notice })), ctx);
    expect(widgetCalls).toEqual([{ id: METER_WIDGET_ID, content: [notice], options: undefined }]);
  });

  test("a notice is plain text: terminal control sequences are stripped, never interpreted", async () => {
    const { ctx, widgetCalls } = fakeCtx();
    await renderMeter(deps(meFetch({ remaining_usd_today: 0, notice: "buy \u001b]0;pwned\u0007more \u001b[31mnow\u001b[0m" })), ctx);
    expect(widgetCalls[0]!.content).toEqual(["buy more now"]);
  });

  test("no notice + exhausted budget → the baked daily_cap string, byte-identical to before", async () => {
    const { ctx, widgetCalls } = fakeCtx();
    await renderMeter(deps(meFetch({ remaining_usd_today: 0 })), ctx);
    expect(widgetCalls).toEqual([{ id: METER_WIDGET_ID, content: [mapErrorCode("daily_cap")], options: undefined }]);
  });

  test("no notice (or an empty one) + budget left on an old server → no widget, as before", async () => {
    for (const body of [{ remaining_usd_today: 4.5 }, { remaining_usd_today: 4.5, notice: "" }, { remaining_usd_today: 4.5, notice: "   " }]) {
      const { ctx, widgetCalls } = fakeCtx();
      await renderMeter(deps(meFetch(body)), ctx);
      expect(widgetCalls).toEqual([{ id: METER_WIDGET_ID, content: undefined, options: undefined }]);
    }
  });

  test("Phase 0: standard lane shows only the remaining credits in the footer status, no widget", async () => {
    const { ctx, widgetCalls, statusCalls } = fakeCtx();
    await renderMeter(
      deps(
        meFetch({
          remaining_usd_today: 0.93,
          allowance_credits: 15_000,
          remaining_credits_today: 14_984,
          refill_at: "2026-10-15T00:00:00.000Z",
          lane: "standard",
        }),
      ),
      ctx,
    );
    expect(statusCalls.at(-1)).toEqual({ key: METER_STATUS_KEY, text: "14,984 free credits" });
    expect(widgetCalls).toEqual([{ id: METER_WIDGET_ID, content: undefined, options: undefined }]);
  });

  test("Phase 0: standard lane footer adds purchased credits when bonus_credits > 0", async () => {
    const run = async (extra: Record<string, unknown>) => {
      const { ctx, statusCalls } = fakeCtx();
      await renderMeter(
        deps(meFetch({ remaining_usd_today: 0.93, allowance_credits: 15_000, remaining_credits_today: 14_613,
          refill_at: "2026-10-15T00:00:00.000Z", lane: "standard", ...extra })),
        ctx,
      );
      return statusCalls.at(-1)!.text;
    };
    expect(await run({ bonus_credits: 100_000 })).toBe("14,613 free credits, 100,000 Premium credits");
    expect(await run({ bonus_credits: 0 })).toBe("14,613 free credits");
    expect(await run({})).toBe("14,613 free credits");
  });

  test("Phase 0: fallback lane shows '0 credits · running on spare capacity' in the footer plus the spare-capacity notice", async () => {
    const { ctx, widgetCalls, statusCalls } = fakeCtx();
    await renderMeter(
      deps(
        meFetch({
          remaining_usd_today: 0,
          allowance_credits: 15_000,
          remaining_credits_today: 0,
          refill_at: "2026-10-15T00:00:00.000Z",
          lane: "fallback",
        }),
      ),
      ctx,
    );
    expect(statusCalls.at(-1)).toEqual({ key: METER_STATUS_KEY, text: "0 credits · running on spare capacity" });
    expect(widgetCalls.at(-1)!.content).toEqual(["You're out of free credits for today. You can keep working on our spare capacity while it lasts, or use /buy-credits to keep going at full speed."]);
  });

  test("old server without credit fields and a notice both leave the footer status cleared", async () => {
    for (const body of [{ remaining_usd_today: 4.5 }, { remaining_usd_today: 0, notice: "buy more" }]) {
      const { ctx, statusCalls } = fakeCtx();
      await renderMeter(deps(meFetch(body)), ctx);
      expect(statusCalls.at(-1)).toEqual({ key: METER_STATUS_KEY, text: undefined });
    }
  });
});

describe("meter: low-credit and slow-lane nudges", () => {
  const BUY = "https://api.test/buy/SECRET.TOKEN.xyz";
  function me(remaining: number, extra: Record<string, unknown> = {}): typeof fetch {
    return (async () =>
      jsonResponse({
        user_id: "u1", handle: "o", cap_usd_today: 5, tier: "established", remaining_usd_today: 0.5,
        allowance_credits: 15_000, remaining_credits_today: remaining, refill_at: "2026-10-15T00:00:00.000Z",
        lane: "standard", buy_url: BUY, ...extra,
      })) as unknown as typeof fetch;
  }
  function colorCtx() {
    const r = fakeCtx();
    (r.ctx.ui as unknown as { theme: unknown }).theme = { fg: (c: string, t: string) => `<${c}>${t}</${c}>`, bold: (t: string) => t };
    return r;
  }
  const link = (t: string) => `\x1b]8;;${BUY}\x07${t}\x1b]8;;\x07`;

  test("exactly 10% shows a warning-colored widget with a clickable link; footer unchanged", async () => {
    const { ctx, widgetCalls, statusCalls } = colorCtx();
    await renderMeter(deps(me(LOW_CREDIT_FRACTION * 15_000)), ctx);
    expect(widgetCalls.at(-1)!.content).toEqual([`<warning>Low on credits: 1,500 left today · Buy more: ${link("freepi.ai/buy")}</warning>`]);
    expect(statusCalls.at(-1)!.text).toBe("<muted>1,500 free credits</muted>");
  });

  test("just above 10% and zero-remaining standard have no warning", async () => {
    const { ctx, widgetCalls } = colorCtx();
    await renderMeter(deps(me(1_501)), ctx);
    expect(widgetCalls.at(-1)!.content).toBeUndefined();
  });

  test("the raw buy_url is only the link target, never visible text", async () => {
    const { ctx, widgetCalls } = colorCtx();
    await renderMeter(deps(me(1_200)), ctx);
    const line = (widgetCalls.at(-1)!.content as string[])[0]!;
    const visible = line.replace(/\x1b\]8;;[^\x07]*\x07/g, "");
    expect(visible).not.toContain("SECRET");
    expect(visible).not.toContain("error");
  });

  test("a buy_url carrying control bytes cannot break out of the OSC 8 target", async () => {
    const { ctx, widgetCalls } = colorCtx();
    await renderMeter(deps(me(1_200, { buy_url: `${BUY}\x07\x1b[2J` })), ctx);
    const line = (widgetCalls.at(-1)!.content as string[])[0]!;
    expect(line).not.toContain("\x1b[2J");
    expect(line).toContain(link("freepi.ai/buy"));
  });

  test("no buy_url → warning without a link", async () => {
    const { ctx, widgetCalls } = colorCtx();
    await renderMeter(deps(me(1_200, { buy_url: undefined })), ctx);
    expect(widgetCalls.at(-1)!.content).toEqual(["<warning>Low on credits: 1,200 left today</warning>"]);
  });

  test("treatment: footer uses the visible allowance status and warning includes local reset", async () => {
    const { ctx, widgetCalls, statusCalls } = colorCtx();
    await renderMeter(deps(me(1_500, { visible_allowance: true })), ctx);
    expect(statusCalls.at(-1)!.text).toMatch(/1,500 free credits · Free credits reset at /);
    expect(String(widgetCalls.at(-1)!.content)).toMatch(
      /Low on credits: 1,500 left today · resets .+ · Buy more:/,
    );
    expect(String(widgetCalls.at(-1)!.content)).toContain(link("freepi.ai/buy"));
    const visible = String(widgetCalls.at(-1)!.content).replace(/\x1b\]8;;[^\x07]*\x07/g, "");
    expect(visible).not.toMatch(/handoff|trace|session logging|training data/i);
  });

  test("treatment guest warning omits today and reset", async () => {
    const { ctx, widgetCalls, statusCalls } = colorCtx();
    await renderMeter(deps(me(40, { visible_allowance: true, guest: true, allowance_credits: 400 })), ctx);
    expect(statusCalls.at(-1)!.text).toContain("40 free credits");
    expect(statusCalls.at(-1)!.text).not.toMatch(/today|resets/i);
    expect(widgetCalls.at(-1)!.content).toEqual([
      `<warning>Low on credits: 40 left · Buy more: ${link("freepi.ai/buy")}</warning>`,
    ]);
  });

  test("slow lane: footer plus warning widget with link", async () => {
    const { ctx, widgetCalls, statusCalls } = colorCtx();
    await renderMeter(deps(me(0, { lane: "fallback" })), ctx);
    expect(statusCalls.at(-1)!.text).toBe("<muted>0 credits · running on spare capacity</muted>");
    expect(widgetCalls.at(-1)!.content).toEqual([`<warning>You're out of free credits for today. You can keep working on our spare capacity while it lasts, or use /buy-credits to keep going at full speed. · Buy more: ${link("freepi.ai/buy")}</warning>`]);
  });
});

describe("meter: one-turn purchase confirmation when credit_usd rises", () => {
  function meAt(credit: number | undefined, remaining = 4.5): typeof fetch {
    return (async () => jsonResponse({ user_id: "u1", handle: "o", cap_usd_today: 5, tier: "established", remaining_usd_today: remaining, ...(credit === undefined ? {} : { credit_usd: credit }) })) as unknown as typeof fetch;
  }
  test("first poll sets the baseline silently; a rise shows the confirmation for CONFIRM_TURNS polls; then normal again", async () => {
    resetMeterState();
    const { ctx, widgetCalls } = fakeCtx();
    await renderMeter(deps(meAt(0)), ctx);
    expect(widgetCalls.at(-1)!.content).toBeUndefined();
    await renderMeter(deps(meAt(4)), ctx);
    expect(widgetCalls.at(-1)!.content).toEqual([creditAddedMessage(4)]);
    // Real $5-pack grant ($5.00) confirms as round credits, never the granted dollars.
    expect(creditAddedMessage(5)).toBe("Payment received — 50,000 credits added to your balance.");
    for (let i = 1; i < CONFIRM_TURNS; i++) {
      await renderMeter(deps(meAt(4)), ctx);
      expect(widgetCalls.at(-1)!.content).toEqual([creditAddedMessage(4)]);
    }
    await renderMeter(deps(meAt(4)), ctx);
    expect(widgetCalls.at(-1)!.content).toBeUndefined();
    // Spending credit (a fall) never triggers it.
    await renderMeter(deps(meAt(3.9)), ctx);
    expect(widgetCalls.at(-1)!.content).toBeUndefined();
  });
  test("an old server without credit_usd never triggers it", async () => {
    resetMeterState();
    const { ctx, widgetCalls } = fakeCtx();
    await renderMeter(deps(meAt(undefined)), ctx);
    await renderMeter(deps(meAt(undefined)), ctx);
    expect(widgetCalls.every((w) => w.content === undefined)).toBe(true);
  });
});
