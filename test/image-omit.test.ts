// #3101 / #3099: a refused image in history or a tool result must not be resent
// on later text turns, retries, or compaction. Detection is by structured code.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  IMAGE_OMIT_NOTICE,
  IMAGE_OMIT_PLACEHOLDER,
  collectImageHashes,
  createImageOmitState,
  hashImagePayload,
  isImageRefusalError,
  modelSupportsImages,
  stripImagesFromContext,
  wrapStreamFnForImageOmit,
} from "../src/image-omit";
import { isImageInputRefusalError } from "../src/compact-fallback";
import { COMPACTION_IMAGE_PLACEHOLDER } from "../src/compact-fallback";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function envelope(status: number, code: string, message: string): string {
  return `${status}: ${JSON.stringify({
    code,
    message,
    error: { type: "free_pi_error", code, message },
  })}`;
}

const visionModel = { id: "particle", input: ["text", "image"] };
const textModel = { id: "deepseek-v4.1-flash", input: ["text"] };

function imageContext(data = SAMPLE_PNG_B64) {
  return {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image", data, mimeType: "image/png" },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "tc-shot",
        toolName: "capture_screenshot",
        content: [{ type: "image", data, mimeType: "image/png" }],
      },
    ],
  };
}

describe("image-omit helpers", () => {
  test("modelSupportsImages follows the catalog input list, fail-closed", () => {
    expect(modelSupportsImages(visionModel)).toBe(true);
    expect(modelSupportsImages(textModel)).toBe(false);
    expect(modelSupportsImages({ id: "x" })).toBe(false);
    expect(modelSupportsImages(null)).toBe(false);
  });

  test("isImageRefusalError uses structured codes, not string matching", () => {
    expect(isImageRefusalError(envelope(400, "image_input_unsupported_model", "DeepSeek does not accept image inputs."))).toBe(true);
    expect(isImageRefusalError(envelope(403, "image_input_not_allowed", "Image input is not available"))).toBe(true);
    expect(isImageRefusalError(envelope(403, "image_rejected", "This image cannot be used"))).toBe(true);
    expect(isImageRefusalError("403: the server refused this image for the account")).toBe(false);
    expect(isImageRefusalError(envelope(400, "bad_request", "this model does not accept image inputs"))).toBe(false);
    expect(isImageInputRefusalError(envelope(400, "image_input_unsupported_model", "DeepSeek does not accept image inputs."))).toBe(true);
    expect(isImageInputRefusalError("403: image_input_not_allowed mentioned in prose")).toBe(false);
  });

  test("stripImagesFromContext replaces typed parts and tool-result images with the placeholder", () => {
    const stripped = stripImagesFromContext(imageContext(), { omitAll: true, hashes: new Set() });
    const raw = JSON.stringify(stripped);
    expect(raw).toContain(IMAGE_OMIT_PLACEHOLDER);
    expect(raw).not.toContain(SAMPLE_PNG_B64);
    expect(collectImageHashes(stripped).size).toBe(0);
  });

  test("an inline data URI followed by instructions keeps the instructions", () => {
    const text = `see data:image/png;base64,${SAMPLE_PNG_B64} Please fix the blue button.`;
    const stripped = stripImagesFromContext({ messages: [{ role: "user", content: text }] }, { omitAll: false, hashes: collectImageHashes(text) });
    const out = JSON.stringify(stripped);
    expect(out).toContain(IMAGE_OMIT_PLACEHOLDER);
    expect(out).toContain("Please fix the blue button.");
    expect(out).not.toContain(SAMPLE_PNG_B64);
    expect(out).toContain(`${IMAGE_OMIT_PLACEHOLDER} Please fix the blue button.`);
  });

  test("a data URI inside text stays when only attached images are left out, so a file being edited is not corrupted", () => {
    const ctx = { messages: [{ role: "toolResult", content: [{ type: "text", text: `a { background: url(data:image/png;base64,${SAMPLE_PNG_B64}) }` }] }] };
    expect(stripImagesFromContext(ctx, { omitAll: true, hashes: new Set() })).toBe(ctx);
  });

  test("only the payload of a refused data URI is replaced; the code after it stays", () => {
    const css = `a{background:url(data:image/png;base64,${SAMPLE_PNG_B64});color:red}`;
    const ctx = { messages: [{ role: "toolResult", content: [{ type: "text", text: css }] }] };
    const out = stripImagesFromContext(ctx, { omitAll: false, hashes: collectImageHashes(css) });
    expect(out.messages[0]!.content[0]!.text).toBe(`a{background:url(${IMAGE_OMIT_PLACEHOLDER});color:red}`);
  });

  test("tool-call arguments and tool schemas are never treated as attachments", () => {
    const ctx = {
      tools: [{ name: "read", parameters: { anyOf: [{ type: "file" }] } }],
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: "t", name: "read", arguments: { files: [{ type: "file", path: "src/index.ts" }] } }] }],
    };
    expect(stripImagesFromContext(ctx, { omitAll: true, hashes: new Set() })).toBe(ctx);
    const mixed = { ...ctx, messages: [...ctx.messages, ...imageContext().messages] };
    const out = stripImagesFromContext(mixed, { omitAll: true, hashes: new Set() });
    expect(out.tools).toBe(ctx.tools);
    expect(out.messages[0]).toBe(ctx.messages[0]!);
    expect(JSON.stringify(out)).not.toContain(SAMPLE_PNG_B64);
  });

  test("per-hash strip leaves a different image in place", () => {
    const other = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxISEhUTExMWFhUXGBgYGBgYGBgYGBgYGBgYGBgYGBgYHSggGBolGxgXITEhJSkrLi4uGB8zODMtNygtLisBCgoKDg0OGxAQGy0lHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAAEAAQMBIgACEQEDEQH/xAAbAAABBQEBAAAAAAAAAAAAAAADAAECBAUGB//EABQBAQAAAAAAAAAAAAAAAAAAAAD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwC1QAH/2Q==";
    const ctx = {
      messages: [
        { role: "user", content: [{ type: "image", data: SAMPLE_PNG_B64, mimeType: "image/png" }] },
        { role: "user", content: [{ type: "image", data: other, mimeType: "image/png" }] },
      ],
    };
    const stripped = stripImagesFromContext(ctx, { omitAll: false, hashes: new Set([hashImagePayload(SAMPLE_PNG_B64)]) });
    const raw = JSON.stringify(stripped);
    expect(raw).toContain(IMAGE_OMIT_PLACEHOLDER);
    expect(raw).toContain(other);
    expect(raw).not.toContain(`"data":"${SAMPLE_PNG_B64}"`);
  });
});

describe("wrapStreamFnForImageOmit", () => {
  test("a text-only model omits images on the first send and shows the notice once", async () => {
    const sent: unknown[] = [];
    const notices: string[] = [];
    const state = createImageOmitState();
    const wrapped = wrapStreamFnForImageOmit(
      (_m, ctx) => {
        sent.push(ctx);
        return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }) };
      },
      state,
      { notify: (m) => notices.push(m) },
    )!;
    const stream = wrapped(textModel, imageContext()) as { result: () => Promise<unknown> };
    await stream.result();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain(IMAGE_OMIT_PLACEHOLDER);
    expect(JSON.stringify(sent[0])).not.toContain(SAMPLE_PNG_B64);
    expect(notices).toEqual([IMAGE_OMIT_NOTICE]);

    await (wrapped(textModel, imageContext()) as { result: () => Promise<unknown> }).result();
    expect(notices).toHaveLength(1);
  });

  test("a vision model retries once on image_input_unsupported_model and does not resend the image", async () => {
    const sent: unknown[] = [];
    const notices: string[] = [];
    const state = createImageOmitState();
    const wrapped = wrapStreamFnForImageOmit(
      (_m, ctx) => {
        sent.push(ctx);
        const raw = JSON.stringify(ctx);
        if (raw.includes(SAMPLE_PNG_B64)) {
          return {
            result: async () => {
              throw new Error(envelope(400, "image_input_unsupported_model", "deepseek-v4.1-flash does not accept image inputs."));
            },
          };
        }
        return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "continued" }] }) };
      },
      state,
      { notify: (m) => notices.push(m) },
    )!;
    const msg = await (wrapped(visionModel, imageContext()) as { result: () => Promise<{ content?: Array<{ text?: string }> }> }).result();
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[0])).toContain(SAMPLE_PNG_B64);
    expect(JSON.stringify(sent[1])).toContain(IMAGE_OMIT_PLACEHOLDER);
    expect(JSON.stringify(sent[1])).not.toContain(SAMPLE_PNG_B64);
    expect(msg.content?.[0]?.text).toBe("continued");
    expect(notices).toEqual([IMAGE_OMIT_NOTICE]);
  });

  test("an account-level refusal omits every later image on the next text turn", async () => {
    const sent: unknown[] = [];
    const state = createImageOmitState();
    const wrapped = wrapStreamFnForImageOmit((_m, ctx) => {
      sent.push(ctx);
      const raw = JSON.stringify(ctx);
      if (raw.includes(SAMPLE_PNG_B64)) {
        return {
          result: async () => {
            throw new Error(envelope(403, "image_input_not_allowed", "this account currently has a restriction"));
          },
        };
      }
      return { result: async () => ({ stopReason: "stop" }) };
    }, state)!;

    await (wrapped(visionModel, imageContext()) as { result: () => Promise<unknown> }).result();
    await (wrapped(visionModel, imageContext()) as { result: () => Promise<unknown> }).result();
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(sent[sent.length - 1])).not.toContain(SAMPLE_PNG_B64);
    expect(JSON.stringify(sent[sent.length - 1])).toContain(IMAGE_OMIT_PLACEHOLDER);
  });

  test("a per-image unscreenable refusal does not omit a later different image", async () => {
    const jpeg =
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxISEhUTExMWFhUXGBgYGBgYGBgYGBgYGBgYGBgYGBgYHSggGBolGxgXITEhJSkrLi4uGB8zODMtNygtLisBCgoKDg0OGxAQGy0lHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAAEAAQMBIgACEQEDEQH/xAAbAAABBQEBAAAAAAAAAAAAAAADAAECBAUGB//EABQBAQAAAAAAAAAAAAAAAAAAAAD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwC1QAH/2Q==";
    const sent: string[] = [];
    const state = createImageOmitState();
    const wrapped = wrapStreamFnForImageOmit((_m, ctx) => {
      const raw = JSON.stringify(ctx);
      sent.push(raw);
      if (raw.includes(SAMPLE_PNG_B64)) {
        return {
          result: async () => {
            throw new Error(envelope(400, "image_unscreenable", "Unsupported image or file format (GIF)."));
          },
        };
      }
      return { result: async () => ({ stopReason: "stop" }) };
    }, state)!;

    await (wrapped(visionModel, imageContext()) as { result: () => Promise<unknown> }).result();
    await (wrapped(visionModel, imageContext(jpeg)) as { result: () => Promise<unknown> }).result();
    expect(sent[sent.length - 1]).toContain(jpeg);
    expect(sent[sent.length - 1]).not.toContain(SAMPLE_PNG_B64);
  });

  /** Refuses the first request with `code`, accepts the rest; returns what was sent. */
  function refuseOnce(status: number, code: string) {
    const sent: string[] = [];
    const wrapped = wrapStreamFnForImageOmit((_m, ctx) => {
      sent.push(JSON.stringify(ctx));
      const first = sent.length === 1;
      return { result: async () => (first ? { stopReason: "error", errorMessage: envelope(status, code, "m") } : { stopReason: "stop" }) };
    }, createImageOmitState())!;
    const turn = async (model: unknown, ctx: unknown = imageContext()) => (wrapped(model, ctx) as { result: () => Promise<{ stopReason?: string }> }).result();
    return { sent, turn };
  }

  test("a screening outage is not a refusal: the error is shown and the same image goes out again", async () => {
    for (const code of ["image_screen_unavailable", "attribution_unavailable"]) {
      const { sent, turn } = refuseOnce(503, code);
      expect((await turn(visionModel)).stopReason).toBe("error");
      expect(sent).toHaveLength(1);
      await turn(visionModel);
      expect(sent[1]).toContain(SAMPLE_PNG_B64);
    }
  });

  test("after image_input_unsupported_model, switching to a vision model sends the image again", async () => {
    const { sent, turn } = refuseOnce(400, "image_input_unsupported_model");
    await turn(visionModel);
    await turn(visionModel);
    expect(sent).toHaveLength(3); // refused, retried, and left out at once on the next turn
    expect(sent[2]).not.toContain(SAMPLE_PNG_B64);
    await turn({ id: "glm-5.3-flash", input: ["text", "image"] });
    expect(sent[3]).toContain(SAMPLE_PNG_B64);
  });

  test("a refused image in this turn does not remove an accepted image from an earlier turn", async () => {
    const { sent, turn } = refuseOnce(403, "image_rejected");
    const old = "/9j/accepted-earlier";
    await turn(visionModel, {
      messages: [{ role: "user", content: [{ type: "image", data: old, mimeType: "image/jpeg" }] }, ...imageContext().messages],
    });
    expect(sent[1]).toContain(old);
    expect(sent[1]).not.toContain(SAMPLE_PNG_B64);
  });

  const user = (...images: string[]) => ({ role: "user", content: images.map((data) => ({ type: "image", data, mimeType: "image/png" })) });

  test("when several images are refused together, a good one goes out again on the next turn", async () => {
    const { sent, turn } = refuseOnce(400, "image_unscreenable");
    const first = user(SAMPLE_PNG_B64, "good-image-data");
    await turn(visionModel, { messages: [first] });
    await turn(visionModel, { messages: [first, { role: "toolResult", content: [] }] }); // same turn: not sent, not refused again
    expect(sent).toHaveLength(3);
    expect(sent[2]).not.toContain("good-image-data");
    await turn(visionModel, { messages: [first, user("good-image-data")] });
    expect(sent[3]).toContain("good-image-data");
  });

  test("an account refusal is checked again on the next turn, so images work once it ends", async () => {
    const { sent, turn } = refuseOnce(403, "image_input_not_allowed");
    await turn(visionModel, { messages: [user(SAMPLE_PNG_B64)] });
    await turn(visionModel, { messages: [user(SAMPLE_PNG_B64), user("new-image-data")] });
    expect(sent[2]).toContain("new-image-data");
  });

  test("a refused retry is not sent a third time, and asking for the result twice does not repeat it", async () => {
    let sent = 0;
    const wrapped = wrapStreamFnForImageOmit(() => {
      sent++;
      return { result: async () => { throw new Error(envelope(403, "image_rejected", "m")); } };
    }, createImageOmitState())!;
    const stream = wrapped(visionModel, imageContext()) as { result: () => Promise<unknown> };
    await expect(stream.result()).rejects.toThrow("image_rejected");
    await expect(stream.result()).rejects.toThrow("image_rejected");
    expect(sent).toBe(2);
  });

  test("a cancelled turn is not retried", async () => {
    let sent = 0;
    const wrapped = wrapStreamFnForImageOmit(() => {
      sent++;
      return { result: async () => ({ stopReason: "error", errorMessage: envelope(403, "image_rejected", "m") }) };
    }, createImageOmitState())!;
    await (wrapped(visionModel, imageContext(), { signal: AbortSignal.abort() }) as { result: () => Promise<unknown> }).result();
    expect(sent).toBe(1);
  });

  test("a Freepi account-wide refusal does not omit images on a personal-key vision model", async () => {
    const sent: string[] = [];
    const state = createImageOmitState();
    const wrapped = wrapStreamFnForImageOmit((_m, ctx) => {
      const raw = JSON.stringify(ctx);
      sent.push(raw);
      if (raw.includes(SAMPLE_PNG_B64) && sent.length === 1) {
        return {
          result: async () => {
            throw new Error(envelope(403, "image_input_not_allowed", "this account currently has a restriction"));
          },
        };
      }
      return { result: async () => ({ stopReason: "stop" }) };
    }, state)!;

    await (wrapped(visionModel, imageContext()) as { result: () => Promise<unknown> }).result();
    const byo = { id: "gpt-4o", provider: "openai", input: ["text", "image"] };
    await (wrapped(byo, imageContext()) as { result: () => Promise<unknown> }).result();
    expect(sent[sent.length - 1]).toContain(SAMPLE_PNG_B64);
  });

  test("stopReason error with a structured code is retried the same as a thrown envelope", async () => {
    const sent: unknown[] = [];
    const state = createImageOmitState();
    const wrapped = wrapStreamFnForImageOmit((_m, ctx) => {
      sent.push(ctx);
      if (JSON.stringify(ctx).includes(SAMPLE_PNG_B64)) {
        return {
          result: async () => ({
            stopReason: "error",
            errorMessage: envelope(403, "image_rejected", "This image cannot be used."),
          }),
        };
      }
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }) };
    }, state)!;
    const msg = await (wrapped(visionModel, imageContext()) as { result: () => Promise<{ stopReason?: string }> }).result();
    expect(sent).toHaveLength(2);
    expect(msg.stopReason).toBe("stop");
  });
});

const previousHome = process.env.HOME;
process.env.HOME = mkdtempSync(join(tmpdir(), "image-omit-home-"));
afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const frame = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;
function reply(text: string): Response {
  const base = { id: "r", object: "chat.completion.chunk", created: 1, model: "particle" };
  const body =
    frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
    frame({ ...base, usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function makeUiContext(notices: Array<{ message: string; level?: string }>) {
  return {
    notify: (message: string, level?: string) => notices.push({ message, level }),
    setWidget: () => {},
    setStatus: () => {},
    setHeader: () => {},
    setHiddenThinkingLabel: () => {},
    onTerminalInput: () => () => {},
  } as never;
}

describe("session: refused image in history and tool results (#3101, #3099)", () => {
  test("next text turn retries once, omits the image, shows the notice once, and compaction does not resend it", async () => {
    const requests: Array<{ raw: string }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("nf", { status: 404 });
        const raw = await req.text();
        requests.push({ raw });
        if (raw.includes(SAMPLE_PNG_B64) || raw.includes("data:image/")) {
          return Response.json(
            {
              code: "image_input_unsupported_model",
              message: "deepseek-v4.1-flash does not accept image inputs.",
              error: {
                type: "free_pi_error",
                code: "image_input_unsupported_model",
                message: "deepseek-v4.1-flash does not accept image inputs.",
              },
            },
            { status: 400 },
          );
        }
        return reply("ok without image");
      },
    });
    cleanup.push(() => void server.stop(true));

    const opts: LaunchOptions = {
      baseUrl: server.url.toString().replace(/\/$/, ""),
      jwt: "test-jwt",
      agentDir: tmp("fp-omit-agentdir-"),
      models: [{ id: "particle", name: "Particle", vision: true }],
    };
    const cwd = tmp("fp-omit-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "sess-omit");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const sessionManager = SessionManager.inMemory(cwd);
    const model = services.modelRuntime.getModel(PROVIDER_NAME, "particle")!;
    const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [...tools], model });
    const notices: Array<{ message: string; level?: string }> = [];
    await session.bindExtensions({ uiContext: makeUiContext(notices) });
    cleanup.push(() => session.dispose());

    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    sessionManager.appendMessage({
      role: "user",
      content: [
        { type: "text", text: "Inspect this screenshot" },
        { type: "image", data: SAMPLE_PNG_B64, mimeType: "image/png" },
      ],
      timestamp: Date.now(),
    } as never);
    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-1", name: "capture_screenshot", arguments: {} }],
      api: model.api, provider: model.provider, model: model.id, usage, stopReason: "toolUse", timestamp: Date.now(),
    } as never);
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "capture_screenshot",
      content: [{ type: "image", data: SAMPLE_PNG_B64, mimeType: "image/png" }],
      isError: false,
      timestamp: Date.now(),
    } as never);

    await session.prompt("what color is the button");
    const afterFirst = requests.length;
    expect(afterFirst).toBeGreaterThanOrEqual(1);
    expect(requests.some((r) => r.raw.includes(SAMPLE_PNG_B64))).toBe(true);
    expect(requests[afterFirst - 1]!.raw).not.toContain(SAMPLE_PNG_B64);
    expect(requests[afterFirst - 1]!.raw).toContain(IMAGE_OMIT_PLACEHOLDER);
    expect(notices.filter((n) => n.message === IMAGE_OMIT_NOTICE)).toHaveLength(1);

    await session.prompt("continue in text");
    expect(requests.slice(afterFirst).every((r) => !r.raw.includes(SAMPLE_PNG_B64))).toBe(true);
    expect(notices.filter((n) => n.message === IMAGE_OMIT_NOTICE)).toHaveLength(1);

    const big = "word ".repeat(1_600);
    for (let i = 0; i < 40; i++) {
      sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: `req ${i} ${big}` }],
        timestamp: Date.now(),
      } as never);
      sessionManager.appendMessage({
        role: "assistant", content: [{ type: "text", text: `ans ${i} ${big}` }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now(),
      } as never);
    }
    const beforeCompact = requests.length;
    await (session as unknown as { _runAutoCompaction: (reason: string, force: boolean) => Promise<unknown> })._runAutoCompaction("threshold", false);
    const compactReqs = requests.slice(beforeCompact);
    expect(compactReqs.length).toBeGreaterThan(0);
    expect(compactReqs.every((r) => !r.raw.includes(SAMPLE_PNG_B64))).toBe(true);
    expect(compactReqs.some((r) => r.raw.includes(IMAGE_OMIT_PLACEHOLDER) || r.raw.includes(COMPACTION_IMAGE_PLACEHOLDER))).toBe(true);
    expect(notices.filter((n) => n.message === IMAGE_OMIT_NOTICE)).toHaveLength(1);
  }, 40_000);
});
