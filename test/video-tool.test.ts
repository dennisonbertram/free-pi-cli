// create_video / resume_video (video-tool.ts): quote → user confirm → submit → poll →
// download; resume_video re-attaches to an already-paid job. Stubbed fetch and stubbed
// ctx.ui.confirm; every path runs in a temp dir, never the real HOME. Every stubbed
// response is built fresh per call — a Response body can only be read once.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ToolVideoModel } from "@freepi/shared";
import type { VideoLinkDeps } from "../src/video-link";
import { createVideoToolExtension, fetchVideoCatalog, RESUME_VIDEO_TOOL_NAME, VIDEO_GUIDELINES, VIDEO_TOOL_NAME } from "../src/video-tool";

type Tool = {
  name: string;
  executionMode?: string;
  description?: string;
  promptGuidelines?: string[];
  parameters?: { properties: Record<string, any>; required?: string[] };
  execute: (
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((r: unknown) => void) | undefined,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: any }>;
};

// The catalog GET /tools/video/models returns; the schema, the model list and the
// dialog's display name are all built from it.
const MODELS: ToolVideoModel[] = [
  {
    id: "wan-3.0", name: "Wan 3.0", vendor: "Alibaba",
    summary: "General-purpose video model with sound.",
    durations: { type: "range", min: 2, max: 30 },
    resolutions: [{ id: "480p", credits_per_second: 667 }, { id: "720p", credits_per_second: 1334 }],
    audio: "optional",
    accepts: { text: true, start_image: true, end_image: true, reference_images: 10, reference_videos: 3 },
    reference_videos: { total_seconds: 15 },
  },
  {
    id: "seedance-2.5", name: "Seedance 2.5", vendor: "ByteDance",
    summary: "High-end video model.",
    durations: { type: "range", min: 4, max: 30 },
    resolutions: [{ id: "480p", credits_per_second: 2940 }, { id: "720p", credits_per_second: 6307 }],
    audio: "optional",
    accepts: { text: true, start_image: true, end_image: true, reference_images: 30, reference_videos: 3 },
    reference_videos: { each_min_seconds: 2, each_max_seconds: 15 },
  },
  {
    // accepts.text === false: no text endpoint, a text-only spec 400s on the server.
    id: "mischief-1", name: "Mischief 1", vendor: "Mischief",
    summary: "Image-to-video model.",
    durations: { type: "list", values: [5] },
    resolutions: [{ id: "720p", credits_per_second: 2000 }],
    audio: "none",
    accepts: { text: false, start_image: true, end_image: false, reference_images: 0, reference_videos: 0 },
  },
  {
    // Also accepts.text === false but takes reference images alone — the line must say so.
    id: "vidu-q4", name: "Vidu Q4", vendor: "Vidu (Shengshu)",
    summary: "Image-to-video and reference-to-video model.",
    durations: { type: "range", min: 3, max: 16 },
    resolutions: [{ id: "720p", credits_per_second: 1267 }],
    audio: "optional",
    accepts: { text: false, start_image: true, end_image: false, reference_images: 4, reference_videos: 0 },
  },
];

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

const posixOnly = process.platform === "win32" ? test.skip : test;

function setup(fetchImpl: typeof fetch, linkDeps?: VideoLinkDeps) {
  const cwd = tempDir("vidtool-");
  const tools: Record<string, Tool> = {};
  const pi = new Proxy(
    {},
    {
      get: (_t, prop: string) => (prop === "registerTool" ? (t: Tool) => (tools[t.name] = t) : () => undefined),
    },
  ) as unknown as ExtensionAPI;
  (createVideoToolExtension({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl, cwd, pollMs: 1, models: MODELS, linkDeps }) as { factory: (p: ExtensionAPI) => void }).factory(pi);
  return { tool: tools[VIDEO_TOOL_NAME]!, resume: tools[RESUME_VIDEO_TOOL_NAME]!, cwd, tools };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// A minimal but REAL mp4 — ftyp + moov(mvhd + trak(mdia(mdhd + hdlr 'vide'))) —
// the same boxes the link path's duration check reads. `seconds` is the
// container's own declared duration. Same builder as video-link.test.ts;
// test files stay standalone.
const box = (type: string, payload: Buffer): Buffer => {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(8 + payload.length, 0);
  b.write(type, 4, "latin1");
  payload.copy(b, 8);
  return b;
};
const timeBox = (type: "mvhd" | "mdhd", seconds: number): Buffer => {
  const p = Buffer.alloc(type === "mvhd" ? 100 : 24); // v0 payloads
  p.writeUInt32BE(1000, 12);
  p.writeUInt32BE(Math.round(seconds * 1000), 16);
  return box(type, p);
};
const hdlr = box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("vide", "latin1")]));
const mdia = (seconds: number): Buffer => box("mdia", Buffer.concat([timeBox("mdhd", seconds), hdlr]));
const trak = (seconds: number): Buffer => box("trak", mdia(seconds));
const moov = (seconds: number): Buffer => box("moov", Buffer.concat([timeBox("mvhd", seconds), trak(seconds)]));
const ftyp = box("ftyp", Buffer.from("isom\x00\x00\x02\x00isom", "latin1"));
const mp4Fixture = (seconds: number): Buffer => Buffer.concat([ftyp, moov(seconds)]);
const freeBox = (bytes: number): Buffer => box("free", Buffer.alloc(bytes));

const MP4 = mp4Fixture(6);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

// Response factories: a body can be read once, so every call gets a fresh instance.
// The quote and job bodies are priced in whole credits (3,334 = the Wan 3.0 480p 5 s render at cost).
const quoteRes = () =>
  json(200, {
    price_usd: "0.250050",
    price_credits: 3334,
    model: "wan-3.0",
    resolution: "480p",
    duration_seconds: 5,
    premium_balance_usd: "5.000025",
    premium_balance_credits: 66667,
  });
const submitRes = () => json(202, { job_id: "job-1", price_usd: "0.250050", price_credits: 3334, model: "wan-3.0" });
const jobDone = (extra: object = {}) =>
  json(200, {
    job_id: "job-1",
    status: "completed",
    price_usd: "0.250050",
    price_credits: 3334,
    refunded: false,
    model: "wan-3.0",
    actual_prompt: "assembled prompt text",
    ...extra,
  });
const fileRes = () => new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });

const uiYes = { hasUI: true, ui: { confirm: async () => true } };
const uiNo = { hasUI: true, ui: { confirm: async () => false } };
const headless = { hasUI: false };

const spec = (extra: object = {}) => ({
  model: "wan-3.0",
  duration_seconds: 5,
  aspect_ratio: "16:9",
  subject: "a barista pouring milk",
  beats: ["0-3s milk pours", "3-5s a heart forms"],
  camera: "static close-up",
  setting: "cafe counter",
  lighting: "window light",
  style: "realistic",
  audio: "none",
  avoid: "text, logos",
  ...extra,
});

const run = (t: Tool, p: unknown, ctx: unknown = uiYes, signal?: AbortSignal, onUpdate?: (r: unknown) => void) => t.execute("id", p, signal, onUpdate, ctx);
const files = (cwd: string) => (existsSync(join(cwd, "videos")) ? readdirSync(join(cwd, "videos")) : []);

describe("create_video", () => {
  test("registers create_video and resume_video; create_video runs sequentially (one confirm dialog at a time)", () => {
    const { tools } = setup((async () => quoteRes()) as unknown as typeof fetch);
    expect(Object.keys(tools).sort()).toEqual(["create_video", "resume_video"]);
    expect(tools.create_video!.executionMode).toBe("sequential");
  });

  test("the parameters schema and the model list are built from the fetched catalog", () => {
    const { tool } = setup((async () => quoteRes()) as unknown as typeof fetch);
    const params = tool.parameters!;
    const ids = (params.properties.model.anyOf ?? []).map((s: { const?: string }) => s.const);
    expect(ids).toEqual(["wan-3.0", "seedance-2.5", "mischief-1", "vidu-q4"]);
    expect(params.properties).toHaveProperty("resolution");
    expect(params.properties).not.toHaveProperty("tier");
    // The guidelines carry one compact line per model — the agent's only catalog.
    const lines = tool.promptGuidelines!.filter((l) => l.includes("c/s"));
    expect(lines).toHaveLength(MODELS.length);
    expect(lines[0]).toBe("wan-3.0 — Wan 3.0: General-purpose video model with sound. · 480p@667c/s, 720p@1,334c/s · takes up to 3 reference videos");
    // A model without a text endpoint says so on its line, so it isn't picked for a
    // text-only clip — the wording names the inputs it takes, from its accepts.
    expect(lines[2]).toBe("mischief-1 — Mischief 1: Image-to-video model. · 720p@2,000c/s · needs a start image");
    expect(lines[3]).toBe("vidu-q4 — Vidu Q4: Image-to-video and reference-to-video model. · 720p@1,267c/s · needs a start image or reference images");
    // Nothing the agent reads prices a render in dollars.
    expect(tool.promptGuidelines!.join("\n")).not.toContain("$");
    expect(VIDEO_GUIDELINES.join("\n")).not.toContain("$");
  });

  test("the schema allows up to 6 beats and an optional cuts flag", () => {
    const { tool } = setup((async () => quoteRes()) as unknown as typeof fetch);
    const params = tool.parameters!;
    expect(params.properties.beats.maxItems).toBe(6);
    expect(params.properties.beats.minItems).toBe(1);
    expect(params.properties).toHaveProperty("cuts");
    expect(params.properties.cuts.type).toBe("boolean");
    expect(params.required ?? []).not.toContain("cuts");
  });

  test("cuts and up to 6 beats ride the quote and submit bodies; omitted cuts is not sent", async () => {
    const posts: Array<{ url: string; body: any }> = [];
    const { tool } = setup((async (url: string, init: RequestInit) => {
      if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body as string) });
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec({ cuts: true, beats: ["0-1s: a", "1-2s: b", "2-3s: c", "3-4s: d", "4-5s: e", "5-5s: f"] }));
    expect(r.details.ok).toBe(true);
    expect(posts.map((p) => p.url)).toEqual(["https://api.test/tools/video/quote", "https://api.test/tools/video"]);
    for (const p of posts) {
      expect(p.body.cuts).toBe(true);
      expect(p.body.beats).toHaveLength(6);
    }
    // A call without cuts does not send the flag at all — old servers see the old shape.
    posts.length = 0;
    const r2 = await run(tool, spec());
    expect(r2.details.ok).toBe(true);
    for (const p of posts) expect(p.body).not.toHaveProperty("cuts");
  });

  test("declined confirm: no submit call and the message says nothing was charged", async () => {
    const calls: string[] = [];
    const { tool } = setup((async (url: string) => {
      calls.push(url);
      return url.endsWith("/quote") ? quoteRes() : submitRes();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec(), uiNo);
    expect(r.content[0]!.text).toContain("declined");
    expect(r.content[0]!.text).toContain("nothing was charged");
    expect(calls).toEqual(["https://api.test/tools/video/quote"]);
  });

  test("accepted: quote, confirm shows model/tier/duration/price/balance, submit, poll, file saved under videos/ with wx", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const confirmArgs: string[] = [];
    let polls = 0;
    const { tool, cwd } = setup((async (url: string, init: RequestInit) => {
      const method = init?.method ?? "GET";
      const confirmation = new Headers(init.headers).get("x-freepi-video-confirmation");
      if (url === "https://api.test/tools/video") expect(confirmation).toMatch(/^[0-9a-f]{32}$/);
      else expect(confirmation).toBeNull();
      calls.push({ url, method });
      if (url.endsWith("/quote")) {
        calls[calls.length - 1]!.body = JSON.parse(init.body as string);
        return quoteRes();
      }
      if (url === "https://api.test/tools/video") {
        calls[calls.length - 1]!.body = JSON.parse(init.body as string);
        return submitRes();
      }
      if (url.endsWith("/file")) return fileRes();
      polls++;
      return polls === 1 ? json(200, { job_id: "job-1", status: "running" }) : jobDone();
    }) as unknown as typeof fetch);
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (title: string, message: string) => {
          confirmArgs.push(title, message);
          return true;
        },
      },
    };
    const updates: string[] = [];
    const r = await run(tool, spec({ name: "cafe-hero" }), ctx, undefined, (u) => updates.push((u as { content: Array<{ text: string }> }).content[0]!.text));
    // Order: quote → submit → status polls → file. No /enabled call inside execute.
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://api.test/tools/video/quote",
      "POST https://api.test/tools/video",
      "GET https://api.test/tools/video/job-1",
      "GET https://api.test/tools/video/job-1",
      "GET https://api.test/tools/video/job-1/file",
    ]);
    // The quote and submit bodies are the VideoSpec — never local paths, never name/job_id.
    for (const c of calls) {
      if (c.method !== "POST") continue;
      expect(c.body).toMatchObject({ model: "wan-3.0", duration_seconds: 5, subject: "a barista pouring milk" });
      expect(c.body).not.toHaveProperty("name");
      expect(c.body).not.toHaveProperty("job_id");
      expect(c.body).not.toHaveProperty("tier");
    }
    // The confirm dialog carries the numbers the user must see — whole credits, never dollars.
    expect(confirmArgs[0]).toBe("Render this video for 3,334 credits?");
    expect(confirmArgs[1]).toBe("Model: Wan 3.0 · 480p · 5 s\nPremium credits: 66,667\n\nCharged when the render starts.");
    expect(confirmArgs.join("\n")).not.toContain("$");
    // Progress updates reached the TUI while polling.
    expect(updates.some((u) => u.includes("running"))).toBe(true);
    // One mp4 saved under videos/<slug>-<6hex>.mp4; result names the path but not the price.
    const [f] = files(cwd);
    expect(f).toMatch(/^cafe-hero-[0-9a-f]{6}\.mp4$/);
    const text = r.content[0]!.text;
    expect(text).toContain(`videos/${f}`);
    expect(text).toContain("assembled prompt text");
    expect(text).not.toContain("$");
    expect(text).not.toContain("credits");
    expect(r.details.ok).toBe(true);
    expect(r.details.price_usd).toBe("0.250050");
    expect(r.details.price_credits).toBe(3334);
    expect(r.details.job_id).toBe("job-1");
  });

  test("a second call writes a second file and does not overwrite (wx)", async () => {
    const { tool, cwd } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    await run(tool, spec({ name: "dup" }));
    await run(tool, spec({ name: "dup" }));
    expect(files(cwd).length).toBe(2);
  });

  test.each([
    ["guest_login_required", 401, "/login"],
    ["video_disabled", 403, "not enabled"],
    ["video_unavailable_for_account", 403, "not available for this account"],
    ["not_configured", 503, "not available"],
    ["invalid_request", 400, "rejected"],
    ["premium_required", 402, "/buy-credits"],
    ["video_busy", 429, "already rendering"],
    ["rate_limited", 429, "Too many"],
    ["account_review", 403, "review"],
    ["content_rejected", 422, "rejected"],
    ["upstream_error", 502, "retry"],
  ])("contract error %s → friendly text, no throw", async (code, status, frag) => {
    // invalid_request deliberately echoes the server's message (it names what's allowed),
    // so that row gets a real-looking message; every other code's raw text must not leak.
    const message = code === "invalid_request" ? "the duration must be between 2 and 30" : "raw";
    const { tool } = setup((async (url: string) => (url.endsWith("/quote") ? quoteRes() : json(status, { error: code, message }))) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toContain(frag);
    expect(r.content[0]!.text).not.toContain("raw");
  });

  test("premium_required says exactly: Video uses premium credits only. Get some with /buy-credits.", async () => {
    const { tool } = setup((async (url: string) => (url.endsWith("/quote") ? quoteRes() : json(402, { error: "premium_required", message: "raw" }))) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toBe("Video uses premium credits only. Get some with /buy-credits.");
  });

  test("premium_required with paid_with purchased says purchased credits only", async () => {
    const { tool } = setup((async (url: string) => (url.endsWith("/quote") ? quoteRes() : json(402, { error: "premium_required", paid_with: "purchased", message: "raw" }))) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toBe("Video uses purchased credits only. Get some with /buy-credits.");
  });

  test("paid_with purchased on the quote changes the short-balance wording", async () => {
    const { tool } = setup((async (url: string) => (url.endsWith("/quote")
      ? json(200, { price_usd: "0.250050", price_credits: 3334, model: "wan-3.0", resolution: "480p", duration_seconds: 5, paid_with: "purchased", premium_balance_usd: "0.099975", premium_balance_credits: 1333 })
      : submitRes())) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toBe("Video uses purchased credits only. This render costs 3,334 credits and you have 1,333. Get more with /buy-credits.");
  });

  test("a submit-time content rejection names the refund destination: premium credit", async () => {
    const { tool } = setup((async (url: string) => (url.endsWith("/quote") ? quoteRes() : json(422, { error: "content_rejected", message: "raw", refunded: true, paid_with: "premium" }))) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toBe("The video provider rejected this prompt. The charge was refunded as premium credit. Do not retry the same prompt; tell the user and offer to reword it.");
  });

  test("a submit-time content rejection under purchased-only warns the refund cannot pay for video", async () => {
    const { tool } = setup((async (url: string) => (url.endsWith("/quote") ? quoteRes() : json(422, { error: "content_rejected", message: "raw", refunded: true, paid_with: "purchased" }))) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toBe(
      "The video provider rejected this prompt. The charge was refunded as premium credit (usable for premium chat models; video needs purchased credit while purchased-only is on). Do not retry the same prompt; tell the user and offer to reword it.",
    );
  });

  test("an upstream_error refunded as premium credit says so; refunded false claims nothing", async () => {
    for (const [body, want] of [
      [{ error: "upstream_error", message: "raw", refunded: true }, "The video provider failed. The charge was refunded as premium credit. You may retry once."],
      [{ error: "upstream_error", message: "raw", refunded: true, paid_with: "purchased" }, "The video provider failed. The charge was refunded as premium credit (usable for premium chat models; video needs purchased credit while purchased-only is on). You may retry once."],
      [{ error: "upstream_error", message: "raw", refunded: false }, "The video provider failed. You may retry once."],
    ] as const) {
      const { tool } = setup((async (url: string) => (url.endsWith("/quote") ? quoteRes() : json(502, body))) as unknown as typeof fetch);
      const r = await run(tool, spec());
      expect(r.content[0]!.text).toBe(want);
    }
  });

  test("a content_rejected job outcome follows the refunded flag", async () => {
    // refunded true: the refusal the queue issued at submit. false: the one Fal reported
    // after the job ran — the charge is kept.
    for (const [refunded, frag] of [[true, "refunded as premium credit"], [false, "charge is not refunded"]] as const) {
      const { tool } = setup((async (url: string) => {
        if (url.endsWith("/quote")) return quoteRes();
        if (url === "https://api.test/tools/video") return submitRes();
        return json(200, { job_id: "job-1", status: "failed", error: "content_rejected", refunded });
      }) as unknown as typeof fetch);
      const r = await run(tool, spec());
      expect(r.content[0]!.text).toContain(frag);
      expect(r.content[0]!.text).toContain("job-1");
    }
  });

  test("a balance below the quoted price skips the dialog and the submit; the reply names the price and balance in credits", async () => {
    const calls: string[] = [];
    let confirmed = 0;
    const { tool } = setup((async (url: string) => {
      calls.push(url);
      return url.endsWith("/quote")
        ? json(200, { price_usd: "0.250050", price_credits: 3334, model: "wan-3.0", resolution: "480p", duration_seconds: 5, premium_balance_usd: "0.099975", premium_balance_credits: 1333 })
        : submitRes();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec(), { hasUI: true, ui: { confirm: async () => (confirmed++, true) } });
    expect(confirmed).toBe(0);
    expect(calls).toEqual(["https://api.test/tools/video/quote"]);
    expect(r.details.ok).toBe(false);
    expect(r.content[0]!.text).toBe(
      "Video uses premium credits only. This render costs 3,334 credits and you have 1,333. Get more with /buy-credits.",
    );
  });

  test("the balance check compares whole credits: one credit short refuses, equal covers", async () => {
    const quote = (price: number, balance: number) =>
      json(200, { price_usd: "x", price_credits: price, model: "wan-3.0", resolution: "480p", duration_seconds: 5, premium_balance_usd: "x", premium_balance_credits: balance });
    const short = setup((async (url: string) => (url.endsWith("/quote") ? quote(5000, 4999) : json(500, { error: "unexpected" }))) as unknown as typeof fetch);
    let confirmed = 0;
    const r = await run(short.tool, spec(), { hasUI: true, ui: { confirm: async () => (confirmed++, false) } });
    expect(confirmed).toBe(0);
    expect(r.content[0]!.text).toContain("costs 5,000 credits and you have 4,999");
    // Equal whole-credit integers mean the balance covers the price: the dialog must still ask.
    const exact = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quote(5000, 5000);
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    confirmed = 0;
    const ok = await run(exact.tool, spec(), { hasUI: true, ui: { confirm: async () => (confirmed++, true) } });
    expect(confirmed).toBe(1);
    expect(ok.details.ok).toBe(true);
  });

  test("live progress reaches the footer status line via setStatus and is cleared at the end", async () => {
    const statuses: Array<string | undefined> = [];
    let polls = 0;
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      polls++;
      return polls === 1 ? json(200, { job_id: "job-1", status: "running" }) : jobDone();
    }) as unknown as typeof fetch);
    const ctx = {
      hasUI: true,
      ui: { confirm: async () => true, setStatus: (key: string, text: string | undefined) => { keys.push(key); statuses.push(text); } },
    };
    const keys: string[] = [];
    const r = await run(tool, spec(), ctx);
    expect(r.details.ok).toBe(true);
    const shown = statuses.filter((s): s is string => s !== undefined);
    expect(shown.some((s) => s.startsWith("Video running ·"))).toBe(true);
    expect(shown.some((s) => s.startsWith("Video downloading ·"))).toBe(true);
    // One key per call, prefixed freepi-video-, and the slot is cleared at the end.
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]!.startsWith("freepi-video-")).toBe(true);
    expect(statuses[statuses.length - 1]).toBeUndefined();
  });

  test("resume_video clears its own status line on abort and on a 404, and two calls use different keys", async () => {
    const calls: Array<[string, string | undefined]> = [];
    const ui = { setStatus: (key: string, text: string | undefined) => calls.push([key, text]) };
    const gone = setup((async () => json(404, { error: "not_found", message: "no" })) as unknown as typeof fetch);
    const r404 = await run(gone.resume, { job_id: "job-404" }, { hasUI: true, ui });
    expect(r404.content[0]!.text).toContain("No such video job.");
    const ac = new AbortController();
    const slow = setup((async () => { ac.abort(); return json(200, { job_id: "job-2", status: "running" }); }) as unknown as typeof fetch);
    await run(slow.resume, { job_id: "job-2" }, { hasUI: true, ui }, ac.signal);
    const keys = [...new Set(calls.map(([k]) => k))];
    expect(keys.length).toBe(2);
    for (const k of keys) {
      const last = calls.filter(([key]) => key === k).at(-1)!;
      expect(last[1]).toBeUndefined();
    }
  });

  test("an error at quote returns the text and never asks for confirmation", async () => {
    let confirmed = 0;
    const { tool } = setup(
      (async (url: string) => (url.endsWith("/quote") ? json(403, { error: "video_disabled", message: "raw" }) : submitRes())) as unknown as typeof fetch,
    );
    const r = await run(tool, spec(), { hasUI: true, ui: { confirm: async () => (confirmed++, true) } });
    expect(r.content[0]!.text).toContain("not enabled");
    expect(confirmed).toBe(0);
  });

  test.each([
    ["a non-numeric credit price", { price_credits: "5000", model: "wan-3.0", resolution: "480p", duration_seconds: 5 }],
    ["a missing credit price", { model: "wan-3.0", resolution: "480p", duration_seconds: 5 }],
    ["a negative credit price", { price_credits: -5, model: "wan-3.0", resolution: "480p", duration_seconds: 5 }],
    ["a zero credit price", { price_credits: 0, model: "wan-3.0", resolution: "480p", duration_seconds: 5 }],
    ["a fractional credit price", { price_credits: 5000.5, model: "wan-3.0", resolution: "480p", duration_seconds: 5 }],
    ["an empty model", { price_credits: 5000, model: "", resolution: "480p", duration_seconds: 5 }],
    ["a missing model", { price_credits: 5000, resolution: "480p", duration_seconds: 5 }],
  ])("quote with %s never reaches the dialog: %s", async (_label, quoteBody) => {
    const calls: string[] = [];
    let confirmed = 0;
    const { tool } = setup((async (url: string) => {
      calls.push(url);
      return url.endsWith("/quote") ? json(200, quoteBody) : submitRes();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec(), { hasUI: true, ui: { confirm: async () => (confirmed++, true) } });
    expect(r.content[0]!.text).toBe("Could not get a price, so nothing was charged.");
    expect(confirmed).toBe(0);
    expect(calls).toEqual(["https://api.test/tools/video/quote"]);
  });

  test("images: wrong magic bytes, >10 MiB and outside paths are all refused before any request", async () => {
    let calls = 0;
    const { tool, cwd } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch);
    writeFileSync(join(cwd, "bad.png"), "definitely not a png");
    let r = await run(tool, spec({ start_image: "bad.png" }));
    expect(r.content[0]!.text).toContain("not a PNG, JPEG or WebP");

    // GIF and non-WebP RIFF pass the preview sniffer but must be refused for upload.
    writeFileSync(join(cwd, "g.gif"), Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00", "latin1"));
    writeFileSync(join(cwd, "a.bin"), Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("AVI ")]));
    for (const path of ["g.gif", "a.bin"]) {
      r = await run(tool, spec({ start_image: path }));
      expect(r.content[0]!.text).toContain("not a PNG, JPEG or WebP");
    }

    r = await run(tool, spec({ start_image: "nope.png" }));
    expect(r.content[0]!.text).toContain("No file at");

    writeFileSync(join(cwd, "big.png"), Buffer.alloc(10 * 1024 * 1024 + 1));
    r = await run(tool, spec({ start_image: "big.png" }));
    expect(r.content[0]!.text).toContain("10 MB");

    r = await run(tool, spec({ start_image: "../outside.png" }));
    expect(r.content[0]!.text).toContain("inside the project folder");

    r = await run(tool, spec({ end_image: "bad.png" }));
    expect(r.content[0]!.text).toContain("end_image only works together with start_image");

    r = await run(tool, spec({ start_image: "bad.png", reference_images: ["bad.png"] }));
    expect(r.content[0]!.text).toContain("cannot be used together");

    expect(calls).toBe(0);
  });

  posixOnly("a FIFO image path is refused (opened non-blocking, not a regular file) before any request", async () => {
    let calls = 0;
    const { tool, cwd } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch);
    await Bun.spawn(["mkfifo", join(cwd, "pipe.png")]).exited;
    const r = await run(tool, spec({ start_image: "pipe.png" }));
    expect(r.content[0]!.text).toContain("is not a file");
    expect(calls).toBe(0);
  });

  test("images go only to the submit body: the quote carries the spec plus planned_inputs hints", async () => {
    const posts: Array<{ url: string; body: any }> = [];
    const { tool, cwd } = setup((async (url: string, init: RequestInit) => {
      if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body as string) });
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    writeFileSync(join(cwd, "frame.png"), PNG);
    const r = await run(tool, spec({ start_image: "frame.png" }));
    expect(r.details.ok).toBe(true);
    expect(posts.map((p) => p.url)).toEqual(["https://api.test/tools/video/quote", "https://api.test/tools/video"]);
    // Price is quoted on the spec plus boolean hints — never image bytes.
    expect(posts[0]!.body).not.toHaveProperty("start_image");
    expect(posts[0]!.body).not.toHaveProperty("end_image");
    expect(posts[0]!.body).not.toHaveProperty("reference_images");
    expect(posts[0]!.body.planned_inputs).toEqual({ start_image: true, end_image: false, reference_images: 0 });
    expect(posts[1]!.body.start_image).toEqual({ data_b64: PNG.toString("base64"), media_type: "image/png" });
    expect(posts[1]!.body.planned_inputs).toEqual({ start_image: true, end_image: false, reference_images: 0 });
  });

  test("reference clips ride the quote AND the submit — their seconds are billed, so the price must see them", async () => {
    const posts: Array<{ url: string; body: any }> = [];
    const { tool, cwd } = setup((async (url: string, init: RequestInit) => {
      if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body as string) });
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    writeFileSync(join(cwd, "move.mp4"), MP4);
    writeFileSync(join(cwd, "move.mov"), MP4);
    const r = await run(tool, spec({ reference_videos: ["move.mp4", "move.mov"] }));
    expect(r.details.ok).toBe(true);
    expect(posts.map((p) => p.url)).toEqual(["https://api.test/tools/video/quote", "https://api.test/tools/video"]);
    const clips = [
      { data_b64: MP4.toString("base64"), media_type: "video/mp4" },
      { data_b64: MP4.toString("base64"), media_type: "video/quicktime" },
    ];
    expect(posts[0]!.body.reference_videos).toEqual(clips); // the quote carries the bytes, unlike images
    expect(posts[1]!.body.reference_videos).toEqual(clips);
    for (const p of posts) {
      expect(p.body).not.toHaveProperty("name");
      expect(p.body).not.toHaveProperty("job_id");
    }
  });

  test("reference clips: wrong container or extension, >20 MiB each, >40 MiB together, outside paths and start_image are all refused before any request", async () => {
    let calls = 0;
    const { tool, cwd } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch);
    writeFileSync(join(cwd, "bad.mp4"), "definitely not a video");
    let r = await run(tool, spec({ reference_videos: ["bad.mp4"] }));
    expect(r.content[0]!.text).toContain("not an MP4 or MOV clip");

    writeFileSync(join(cwd, "sneaky.txt"), MP4); // right bytes, wrong extension
    r = await run(tool, spec({ reference_videos: ["sneaky.txt"] }));
    expect(r.content[0]!.text).toContain("not an MP4 or MOV clip");

    writeFileSync(join(cwd, "big.mp4"), Buffer.alloc(20 * 1024 * 1024 + 1));
    r = await run(tool, spec({ reference_videos: ["big.mp4"] }));
    expect(r.content[0]!.text).toContain("20 MB");

    r = await run(tool, spec({ reference_videos: ["../outside.mp4"] }));
    expect(r.content[0]!.text).toContain("inside the project folder");

    r = await run(tool, spec({ start_image: "frame.png", reference_videos: ["bad.mp4"] }));
    expect(r.content[0]!.text).toContain("cannot be used together");

    // Each clip must carry a real ftyp header so the aggregate 40 MB check is what fires.
    const clip15 = () => Buffer.concat([MP4, Buffer.alloc(15 * 1024 * 1024 - MP4.length)]);
    writeFileSync(join(cwd, "a.mp4"), clip15());
    writeFileSync(join(cwd, "b.mp4"), clip15());
    writeFileSync(join(cwd, "c.mp4"), clip15());
    r = await run(tool, spec({ reference_videos: ["a.mp4", "b.mp4", "c.mp4"] }));
    expect(r.content[0]!.text).toContain("40 MB");

    expect(calls).toBe(0);
  });

  test("a 409 price_changed re-quotes and asks again: the second submit carries the new confirmed price", async () => {
    let submits = 0;
    let confirms = 0;
    const bodies: any[] = [];
    const { tool } = setup((async (url: string, init: RequestInit) => {
      if (url.endsWith("/quote")) {
        // The price moves up between the first quote and the first submit.
        return json(200, { price_usd: "x", price_credits: 3334 + submits * 100, model: "wan-3.0", resolution: "480p", duration_seconds: 5, premium_balance_usd: "x", premium_balance_credits: 99999 });
      }
      if (url === "https://api.test/tools/video") {
        bodies.push(JSON.parse(init.body as string));
        submits++;
        if (submits === 1) return json(409, { error: "price_changed", message: "the price changed since the quote" });
        return submitRes();
      }
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    const ctx = { hasUI: true, ui: { confirm: async () => (confirms++, true) } };
    const r = await run(tool, spec(), ctx);
    expect(r.details.ok).toBe(true);
    expect(submits).toBe(2);
    expect(confirms).toBe(2); // the user saw the new price and confirmed again
    expect(bodies[0].confirmed_price_credits).toBe(3334);
    expect(bodies[1].confirmed_price_credits).toBe(3434);
  });

  test("price_changed three times in a row stops the loop — the last refusal surfaces, no charge", async () => {
    let submits = 0;
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") {
        submits++;
        return json(409, { error: "price_changed", message: "the price changed since the quote" });
      }
      return jobDone();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(submits).toBe(3); // bounded: initial submit + two re-quotes, then it gives up
    expect(r.details.ok).toBe(false);
    expect(r.content[0]!.text).toContain("price changed");
  });

  test("the session's ctx.cwd wins over opts.cwd for image reads and the videos dir", async () => {
    const sessionDir = tempDir("sess-");
    const { tool, cwd: optDir } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    // The image exists only under the session dir, never under the extension's cwd.
    writeFileSync(join(sessionDir, "frame.png"), PNG);
    const ctx = { hasUI: true, cwd: sessionDir, ui: { confirm: async () => true } };
    const r = await run(tool, spec({ start_image: "frame.png", name: "ctxdir" }), ctx);
    expect(r.details.ok).toBe(true);
    const [f] = files(sessionDir);
    expect(f).toMatch(/^ctxdir-[0-9a-f]{6}\.mp4$/);
    expect(files(optDir)).toEqual([]);
  });

  test("submit that throws (network fail or timeout after sending) warns it may have been charged", async () => {
    let confirmed = 0;
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") throw new Error("fetch failed");
      return jobDone();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec(), { hasUI: true, ui: { confirm: async () => (confirmed++, true) } });
    expect(confirmed).toBe(1);
    expect(r.details.ok).toBe(false);
    expect(r.content[0]!.text).toBe(
      "The render may have been submitted and charged. Do not submit again; check /usage, and if a job is running the server will refuse a second one.",
    );
  });

  test("Esc during the submit POST still captures the job id (submit is not on the user signal)", async () => {
    const ac = new AbortController();
    const calls: string[] = [];
    const { tool } = setup((async (url: string) => {
      calls.push(url);
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") {
        ac.abort(); // Esc lands while the submit is in flight
        return submitRes();
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch);
    const r = await run(tool, spec(), uiYes, ac.signal);
    // The submit finished inside its own timeout and the job id survived the abort.
    expect(calls).toEqual(["https://api.test/tools/video/quote", "https://api.test/tools/video"]);
    expect(r.details.job_id).toBe("job-1");
    expect(r.content[0]!.text).toContain("stays paid");
    expect(r.content[0]!.text).toContain("resume_video with job_id job-1");
  });

  test("abort during polling returns the job id and points at resume_video", async () => {
    const ac = new AbortController();
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.includes("/tools/video/job-1")) {
        ac.abort();
        return json(200, { job_id: "job-1", status: "running" });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch);
    const r = await run(tool, spec(), uiYes, ac.signal);
    expect(r.details.job_id).toBe("job-1");
    expect(r.content[0]!.text).toContain("job-1");
    expect(r.content[0]!.text).toContain("stays paid");
    expect(r.content[0]!.text).toContain("resume_video with job_id job-1");
  });

  test("a status-poll 404 stops at once: No such video job, no retry", async () => {
    let polls = 0;
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      polls++;
      return json(404, { error: "not_found", message: "raw" });
    }) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toContain("No such video job.");
    expect(r.content[0]!.text).toContain("job-1");
    expect(r.details.job_id).toBe("job-1");
    expect(polls).toBe(1);
  });

  test("another permanent 4xx on the status poll also stops without retrying", async () => {
    let polls = 0;
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      polls++;
      return json(403, { error: "account_review", message: "raw" });
    }) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toContain("under review");
    expect(r.details.job_id).toBe("job-1");
    expect(polls).toBe(1);
  });

  test("transient status failures (429, 5xx, network) keep polling and recover", async () => {
    let polls = 0;
    const { tool, cwd } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      polls++;
      if (polls === 1) return json(429, { error: "rate_limited", message: "raw" });
      if (polls === 2) return json(502, { error: "upstream_error", message: "raw" });
      if (polls === 3) throw new Error("fetch failed");
      return jobDone();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec({ name: "recovered" }));
    expect(polls).toBe(4);
    expect(r.details.ok).toBe(true);
    const [f] = files(cwd);
    expect(f).toMatch(/^recovered-[0-9a-f]{6}\.mp4$/);
  });

  test("a download failure keeps the paid job id in the text and details", async () => {
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return json(500, { error: "upstream_error", message: "raw" });
      return jobDone();
    }) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.details.ok).toBe(false);
    expect(r.details.job_id).toBe("job-1");
    expect(r.content[0]!.text).toContain("job job-1 is paid");
    expect(r.content[0]!.text).toContain("resume_video with job_id job-1");
  });

  posixOnly("a symlinked videos dir is refused and the paid job id is kept", async () => {
    const { tool, cwd } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      if (url.endsWith("/file")) return fileRes();
      return jobDone();
    }) as unknown as typeof fetch);
    const realVideos = tempDir("vidsym-");
    symlinkSync(realVideos, join(cwd, "videos"));
    const r = await run(tool, spec({ name: "linked" }));
    expect(r.details.ok).toBe(false);
    expect(r.details.job_id).toBe("job-1");
    expect(r.content[0]!.text).toContain("symlink");
    expect(r.content[0]!.text).toContain("job-1");
    expect(r.content[0]!.text).toContain("resume_video");
    expect(readdirSync(realVideos)).toEqual([]);
  });

  test("a failed job returns its mapped error, the refund state and the job id", async () => {
    const { tool } = setup((async (url: string) => {
      if (url.endsWith("/quote")) return quoteRes();
      if (url === "https://api.test/tools/video") return submitRes();
      return json(200, { job_id: "job-1", status: "failed", error: "upstream_error", refunded: true });
    }) as unknown as typeof fetch);
    const r = await run(tool, spec());
    expect(r.content[0]!.text).toContain("provider failed");
    expect(r.content[0]!.text).toContain("refunded");
    expect(r.details.job_id).toBe("job-1");
  });

  test("no interactive UI: refuses before any request and nothing was charged", async () => {
    let calls = 0;
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch);
    const r = await run(tool, spec(), headless);
    expect(r.content[0]!.text).toContain("premium credits");
    expect(r.content[0]!.text.toLowerCase()).toContain("no terminal ui");
    expect(calls).toBe(0);
  });
});

describe("reference_video_links", () => {
  const YT = { url: "https://www.youtube.com/watch?v=abc", start_seconds: 12, end_seconds: 18 };
  const linkSpec = (links: unknown, extra: object = {}) => spec({ reference_video_links: links, ...extra });

  // Fake process plumbing — the same pattern as video-link.test.ts (test files
  // stay standalone). pid is huge so the posix group-kill misses with ESRCH and
  // the child's own kill() is what a test asserts.
  type FakeChild = EventEmitter & { pid: number; stderr: EventEmitter; kills: string[]; kill: (sig?: string) => boolean };
  const fakeChild = (opts: { code?: number | null; stderr?: string; silent?: boolean } = {}): FakeChild => {
    const child = new EventEmitter() as FakeChild;
    child.pid = 2_000_000_000;
    child.stderr = new EventEmitter();
    child.kills = [];
    child.kill = (sig) => {
      child.kills.push(sig ?? "SIGTERM");
      if (opts.silent) queueMicrotask(() => child.emit("close", null, null));
      return true;
    };
    if (!opts.silent) {
      queueMicrotask(() => {
        if (opts.stderr !== undefined) child.stderr.emit("data", Buffer.from(opts.stderr));
        child.emit("close", opts.code ?? 0, null);
      });
    }
    return child;
  };
  type SpawnCall = { cmd: string; args: string[]; opts: Record<string, unknown> };
  const spawnRecorder = (handler: (cmd: string, args: string[]) => FakeChild) => {
    const calls: SpawnCall[] = [];
    const spawnImpl = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args: [...args], opts });
      return handler(cmd, args);
    }) as unknown as NonNullable<VideoLinkDeps["spawnImpl"]>;
    return { calls, spawnImpl };
  };
  // A bin dir with placeholder binaries for the PATH lookup; spawn is mocked, so
  // they never actually run. yt-dlp writes the -o file, ffmpeg the last arg.
  const fakeBin = () => {
    const bin = tempDir("linkbin-");
    writeFileSync(join(bin, "yt-dlp"), "");
    writeFileSync(join(bin, "ffmpeg"), "");
    return bin;
  };
  // yt-dlp calls carry --download-sections; everything else is ffmpeg. Writes the
  // file each is expected to produce: a small real mp4 for the download, a real
  // mp4 of exactly the -t duration for the encode (the duration check reads it).
  const okHandler = (cmd: string, args: string[]): FakeChild => {
    if (args.includes("--download-sections")) writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
    else writeFileSync(args[args.length - 1]!, mp4Fixture(Number(args[args.indexOf("-t") + 1])));
    return fakeChild({ code: 0 });
  };
  const okDeps = (extra: Partial<VideoLinkDeps> = {}): VideoLinkDeps => ({ env: { PATH: fakeBin() }, ...extra });

  test("a link is downloaded, cut and sent as clip bytes on quote AND submit; the confirm line names the source and temp is cleaned", async () => {
    const posts: Array<{ url: string; body: any }> = [];
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const { tool, cwd } = setup(
      (async (url: string, init: RequestInit) => {
        if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body as string) });
        if (url.endsWith("/quote")) return quoteRes();
        if (url === "https://api.test/tools/video") return submitRes();
        if (url.endsWith("/file")) return fileRes();
        return jobDone();
      }) as unknown as typeof fetch,
      okDeps({ spawnImpl }),
    );
    const confirmArgs: string[] = [];
    const statuses: Array<string | undefined> = [];
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (t: string, m: string) => (confirmArgs.push(t, m), true),
        setStatus: (_k: string, s: string | undefined) => statuses.push(s),
      },
    };
    const r = await run(tool, linkSpec([YT]), ctx);
    expect(r.details.ok).toBe(true);
    // The downloaded clip lands in reference_videos on BOTH posts — the quote prices its seconds.
    const clips = [{ data_b64: MP4.toString("base64"), media_type: "video/mp4" }];
    expect(posts[0]!.body.reference_videos).toEqual(clips);
    expect(posts[1]!.body.reference_videos).toEqual(clips);
    // yt-dlp ran once; ffmpeg re-encoded to link-1.mp4 — no shell anywhere.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args.at(-1)).toBe("https://www.youtube.com/watch?v=abc");
    expect(calls[0]!.opts).not.toHaveProperty("shell");
    // The work dir is a private mkdtemp under the OS temp root, never the project —
    // and it is gone when the call ends.
    const workDir = calls[0]!.opts.cwd as string;
    expect(workDir.startsWith(join(tmpdir(), "freepi-vref-"))).toBe(true);
    expect(workDir.startsWith(cwd)).toBe(false);
    expect(existsSync(workDir)).toBe(false);
    // The confirm line names the source and the seconds.
    expect(confirmArgs[1]).toContain("Camera reference: youtube.com/watch?v=abc 0:12–0:18");
    // The footer showed the fetch and was cleared afterwards.
    expect(statuses).toContain("Fetching camera reference 1/1");
    expect(statuses.at(-1)).toBeUndefined();
    // Nothing of the download is left in the project.
    expect(existsSync(join(cwd, ".free-pi"))).toBe(false);
  });

  test("files and links share one clip array — files first, links second", async () => {
    const posts: Array<{ url: string; body: any }> = [];
    const { spawnImpl } = spawnRecorder(okHandler);
    const { tool, cwd } = setup(
      (async (url: string, init: RequestInit) => {
        if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body as string) });
        if (url.endsWith("/quote")) return quoteRes();
        if (url === "https://api.test/tools/video") return submitRes();
        if (url.endsWith("/file")) return fileRes();
        return jobDone();
      }) as unknown as typeof fetch,
      okDeps({ spawnImpl }),
    );
    writeFileSync(join(cwd, "move.mov"), MP4);
    const r = await run(tool, spec({ reference_videos: ["move.mov"], reference_video_links: [YT] }));
    expect(r.details.ok).toBe(true);
    expect(posts[0]!.body.reference_videos.map((c: { media_type: string }) => c.media_type)).toEqual(["video/quicktime", "video/mp4"]);
  });

  test("a hostile-looking https URL reaches yt-dlp as exactly one argv element", async () => {
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const { tool } = setup(
      (async (url: string) => {
        if (url.endsWith("/quote")) return quoteRes();
        if (url === "https://api.test/tools/video") return submitRes();
        if (url.endsWith("/file")) return fileRes();
        return jobDone();
      }) as unknown as typeof fetch,
      okDeps({ spawnImpl }),
    );
    const r = await run(tool, linkSpec([{ url: "https://x.com/a;rm -rf ~", start_seconds: 0, end_seconds: 5 }]));
    expect(r.details.ok).toBe(true);
    expect(calls[0]!.args.at(-1)).toBe("https://x.com/a;rm%20-rf%20~");
  });

  test.each([
    ["file:///etc/passwd", "http(s)"],
    ["/etc/passwd", "does not look like"],
    ["ftp://example.com/v.mp4", "http(s)"],
  ])("a non-http(s) link (%s) is refused before any request or spawn", async (url, frag) => {
    let calls = 0;
    const { calls: spawned, spawnImpl } = spawnRecorder(okHandler);
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps({ spawnImpl }));
    const r = await run(tool, linkSpec([{ url, start_seconds: 0, end_seconds: 5 }]));
    expect(r.content[0]!.text).toContain(frag);
    expect(calls).toBe(0);
    expect(spawned).toHaveLength(0);
  });

  test("missing binaries: the install hint matches the OS, nothing spawns, no request goes out", async () => {
    let calls = 0;
    const { calls: spawned, spawnImpl } = spawnRecorder(okHandler);
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, {
      env: { PATH: tempDir("emptybin-") },
      platform: "darwin",
      spawnImpl,
    });
    const r = await run(tool, linkSpec([YT]));
    expect(r.content[0]!.text).toContain("yt-dlp and ffmpeg");
    expect(r.content[0]!.text).toContain("brew install yt-dlp ffmpeg");
    expect(r.content[0]!.text).toContain("Nothing was charged");
    expect(calls).toBe(0);
    expect(spawned).toHaveLength(0);
  });

  test("on linux the hint is pipx + the OS package manager", async () => {
    const { tool } = setup((async () => quoteRes()) as unknown as typeof fetch, { env: { PATH: tempDir("emptybin-") }, platform: "linux" });
    const r = await run(tool, linkSpec([YT]));
    expect(r.content[0]!.text).toContain("pipx install yt-dlp");
    expect(r.content[0]!.text).toContain("apt install ffmpeg");
  });

  test("sections outside the model's clip bounds fail before any download or request", async () => {
    let calls = 0;
    const { calls: spawned, spawnImpl } = spawnRecorder(okHandler);
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps({ spawnImpl }));
    // Seedance declares each 2–15 s; Wan only the 15 s combined total.
    let r = await run(tool, spec({ model: "seedance-2.5", reference_video_links: [{ ...YT, start_seconds: 0, end_seconds: 1 }] }));
    expect(r.content[0]!.text).toContain("at least 2 s");
    r = await run(tool, spec({ model: "seedance-2.5", reference_video_links: [{ ...YT, start_seconds: 0, end_seconds: 16 }] }));
    expect(r.content[0]!.text).toContain("at most 15 s");
    r = await run(tool, linkSpec([{ ...YT, start_seconds: 0, end_seconds: 16 }]));
    expect(r.content[0]!.text).toContain("at most 15 s"); // Wan's per-clip max falls back to its total
    r = await run(tool, linkSpec([{ ...YT, start_seconds: 10, end_seconds: 5 }]));
    expect(r.content[0]!.text).toContain("later than start_seconds");
    expect(calls).toBe(0);
    expect(spawned).toHaveLength(0);
  });

  test("Wan has no per-clip minimum — a 1 s link is cut and sent like a local clip", async () => {
    const posts: Array<{ url: string; body: any }> = [];
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const { tool } = setup(
      (async (url: string, init: RequestInit) => {
        if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body as string) });
        if (url.endsWith("/quote")) return quoteRes();
        if (url === "https://api.test/tools/video") return submitRes();
        if (url.endsWith("/file")) return fileRes();
        return jobDone();
      }) as unknown as typeof fetch,
      okDeps({ spawnImpl }),
    );
    const r = await run(tool, linkSpec([{ ...YT, start_seconds: 0, end_seconds: 1 }]));
    expect(r.details.ok).toBe(true);
    // The section was downloaded for real (validation did not invent a 2 s floor).
    expect(calls.length).toBe(2);
    expect(calls[0]!.args).toContain("*0-1");
    expect(calls[1]!.args[calls[1]!.args.indexOf("-t") + 1]).toBe("1");
    expect(posts[0]!.body.reference_videos).toHaveLength(1);
    expect(posts[0]!.body.reference_videos[0].media_type).toBe("video/mp4");
  });

  test("linked seconds alone can bust a model's total (Wan: 15 s) before any download", async () => {
    let calls = 0;
    const { calls: spawned, spawnImpl } = spawnRecorder(okHandler);
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps({ spawnImpl }));
    const nine = { url: YT.url, start_seconds: 0, end_seconds: 9 };
    const r = await run(tool, linkSpec([nine, nine]));
    expect(r.content[0]!.text).toContain("allows 15 s of reference video in total");
    expect(r.content[0]!.text).toContain("18 s");
    expect(calls).toBe(0);
    expect(spawned).toHaveLength(0);
  });

  test("a model that takes no reference videos refuses links up front", async () => {
    let calls = 0;
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps());
    const r = await run(tool, spec({ model: "vidu-q4", reference_video_links: [YT] }));
    expect(r.content[0]!.text).toContain("does not take reference videos");
    expect(calls).toBe(0);
  });

  test("files + links over 3 refuse even when the model is unknown to the catalog", async () => {
    let calls = 0;
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps());
    const r = await run(tool, spec({ model: "ghost-9", reference_videos: ["a", "b", "c"], reference_video_links: [YT] }));
    expect(r.content[0]!.text).toContain("at most 3");
    expect(calls).toBe(0);
  });

  test("start_image and reference_video_links refuse together", async () => {
    let calls = 0;
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps());
    const r = await run(tool, spec({ start_image: "frame.png", reference_video_links: [YT] }));
    expect(r.content[0]!.text).toContain("cannot be used together");
    expect(calls).toBe(0);
  });

  test("a failed download is a friendly error: private video text, no request, temp cleaned", async () => {
    let calls = 0;
    const { calls: spawned, spawnImpl } = spawnRecorder(() => fakeChild({ code: 1, stderr: "ERROR: Private video" }));
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps({ spawnImpl }));
    const r = await run(tool, linkSpec([YT]));
    expect(r.content[0]!.text).toContain("private");
    expect(r.content[0]!.text).toContain("Nothing was charged");
    expect(calls).toBe(0);
    // The work dir the download ran in is gone, and nothing touched the project.
    expect(existsSync(spawned[0]!.opts.cwd as string)).toBe(false);
  });

  test("a stalled download is killed at the timeout; the temp dir is cleaned", async () => {
    let lastChild: FakeChild | undefined;
    const { calls: spawned, spawnImpl } = spawnRecorder(() => {
      const c = fakeChild({ silent: true });
      lastChild ??= c;
      return c;
    });
    const { tool } = setup((async () => quoteRes()) as unknown as typeof fetch, okDeps({ spawnImpl, downloadTimeoutMs: 25 }));
    const r = await run(tool, linkSpec([YT]));
    expect(r.content[0]!.text).toContain("took over");
    expect(r.content[0]!.text).toContain("Nothing was charged");
    expect(lastChild!.kills.length).toBeGreaterThan(0);
    expect(existsSync(spawned[0]!.opts.cwd as string)).toBe(false);
  });

  test("aborting the tool call kills the download; the temp dir is cleaned", async () => {
    const ac = new AbortController();
    let lastChild: FakeChild | undefined;
    const { calls: spawned, spawnImpl } = spawnRecorder(() => {
      const c = fakeChild({ silent: true });
      lastChild ??= c;
      queueMicrotask(() => ac.abort());
      return c;
    });
    const { tool } = setup((async () => quoteRes()) as unknown as typeof fetch, okDeps({ spawnImpl }));
    const r = await run(tool, linkSpec([YT]), uiYes, ac.signal);
    expect(r.content[0]!.text).toContain("Stopped while downloading");
    expect(lastChild!.kills.length).toBeGreaterThan(0);
    expect(existsSync(spawned[0]!.opts.cwd as string)).toBe(false);
  });

  test("a re-encoded clip over 20 MB is refused like a local clip; the temp dir is cleaned", async () => {
    // A free box pads the fixture to 20 MB — still a valid mp4 that duration-parses.
    const big = () => Buffer.concat([mp4Fixture(6), freeBox(20 * 1024 * 1024)]);
    const { calls: spawned, spawnImpl } = spawnRecorder((cmd, args) => {
      if (args.includes("--download-sections")) writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
      else writeFileSync(args[args.length - 1]!, big());
      return fakeChild({ code: 0 });
    });
    let calls = 0;
    const { tool } = setup((async () => (calls++, quoteRes())) as unknown as typeof fetch, okDeps({ spawnImpl }));
    const r = await run(tool, linkSpec([YT]));
    expect(r.content[0]!.text).toContain("20 MB");
    expect(calls).toBe(0);
    expect(existsSync(spawned[0]!.opts.cwd as string)).toBe(false);
  });
});

describe("resume_video", () => {
  test("resumes a paid job with only {job_id}, headless, GETs only, and saves the file", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const { resume, cwd } = setup((async (url: string, init: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (method !== "GET") throw new Error(`unexpected ${method} ${url}`);
      if (url.endsWith("/file")) return fileRes();
      return jobDone({ job_id: "job-9", actual_prompt: undefined });
    }) as unknown as typeof fetch);
    const r = await run(resume, { job_id: "job-9" }, headless); // no UI needed: nothing new is charged
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.test/tools/video/job-9",
      "GET https://api.test/tools/video/job-9/file",
    ]);
    const [f] = files(cwd);
    expect(f).toMatch(/^video-[0-9a-f]{6}\.mp4$/);
    expect(r.content[0]!.text).toContain(`videos/${f}`);
    expect(r.details.ok).toBe(true);
    expect(r.details.job_id).toBe("job-9");
  });

  test("resume on a job the server has never seen: No such video job, id kept", async () => {
    const { resume } = setup((async () => json(404, { error: "not_found", message: "raw" })) as unknown as typeof fetch);
    const r = await run(resume, { job_id: "job-gone" }, headless);
    expect(r.content[0]!.text).toContain("No such video job.");
    expect(r.details.job_id).toBe("job-gone");
  });

  test("an interrupted resume keeps the same job id in the result", async () => {
    const ac = new AbortController();
    const { resume } = setup((async (url: string) => {
      if (url.endsWith("/file")) return fileRes();
      ac.abort();
      return json(200, { job_id: "job-9", status: "running" });
    }) as unknown as typeof fetch);
    const r = await run(resume, { job_id: "job-9" }, headless, ac.signal);
    expect(r.details.job_id).toBe("job-9");
    expect(r.content[0]!.text).toContain("resume_video with job_id job-9");
  });
});

describe("fetchVideoCatalog", () => {
  const opts = (fetchImpl: typeof fetch) => ({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl });
  const modelsRes = () => json(200, { models: MODELS });

  test("fetches /tools/video/models in a single request and returns the validated catalog", async () => {
    const calls: string[] = [];
    const on = (async (url: string) => {
      calls.push(url);
      return modelsRes();
    }) as unknown as typeof fetch;
    expect(await fetchVideoCatalog(opts(on))).toEqual(MODELS);
    expect(calls).toEqual(["https://api.test/tools/video/models"]);
  });

  test("a catalog from an older server without accepts.text still registers the tool", async () => {
    // Pre-accepts.text /models: accepts has no text flag. The tool must still register —
    // only an explicit false shows the "needs inputs" warning.
    const oldCatalog = JSON.parse(JSON.stringify({ models: MODELS })) as { models: Array<{ accepts: { text?: boolean } }> };
    for (const m of oldCatalog.models) delete m.accepts.text;
    const f = (async () => json(200, oldCatalog)) as unknown as typeof fetch;
    const models = await fetchVideoCatalog(opts(f));
    expect(models).toHaveLength(MODELS.length);
    expect(models.every((m) => m.accepts.text === true)).toBe(true);
  });

  test("any failure — 401/403/503/500, malformed catalog, empty body, throw — means the tool stays unregistered", async () => {
    const cases: Array<typeof fetch> = [
      (async () => json(401, { error: "guest_login_required" })) as unknown as typeof fetch,
      (async () => json(403, { error: "video_disabled" })) as unknown as typeof fetch,
      (async () => json(503, { error: "not_configured" })) as unknown as typeof fetch,
      (async () => json(500, {})) as unknown as typeof fetch,
      (async () => json(200, { models: [{ bogus: 1 }] })) as unknown as typeof fetch,
      (async () => json(200, {})) as unknown as typeof fetch,
      (async () => { throw new Error("offline"); }) as unknown as typeof fetch,
    ];
    for (const f of cases) {
      expect(await fetchVideoCatalog(opts(f))).toEqual([]);
    }
  });
});

describe("wiring", () => {
  test("buildRuntimeOptions registers the video tools and the create-video skill only with a non-empty catalog", async () => {
    const { buildRuntimeOptions } = await import("../src/pi-launch");
    const base = { baseUrl: "http://t", jwt: "t" };
    const gated = join("skills-gated", "create-video");
    const on = buildRuntimeOptions({ ...base, agentDir: tempDir("agentdir-"), videoModels: MODELS }, "s");
    expect(on.extensionNames).toContain("free-pi-video-tool");
    expect(on.tools).toContain("create_video");
    expect(on.tools).toContain("resume_video");
    const gatedPath = on.resourceLoaderOptions.additionalSkillPaths.find((p) => p.endsWith(gated));
    expect(gatedPath).toBeTruthy();
    // The path the loader is given really is a shipped skill dir.
    expect(existsSync(join(gatedPath!, "SKILL.md"))).toBe(true);
    // An empty catalog (any probe failure) means no tools and no skill.
    const off = buildRuntimeOptions({ ...base, agentDir: tempDir("agentdir-"), videoModels: [] }, "s");
    expect(off.extensionNames).not.toContain("free-pi-video-tool");
    expect(off.tools).not.toContain("create_video");
    expect(off.tools).not.toContain("resume_video");
    expect(off.resourceLoaderOptions.additionalSkillPaths.some((p) => p.endsWith(gated))).toBe(false);
    // The always-on bundled skills dir is present either way.
    expect(off.resourceLoaderOptions.additionalSkillPaths.some((p) => p.endsWith("skills"))).toBe(true);
  });
});
