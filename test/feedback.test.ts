import { describe, expect, test } from "bun:test";
import { FEEDBACK_MAX, FEEDBACK_PREFIX, FEEDBACK_USAGE, mapBugFailure, parseFeedbackArgs, sendBugReport } from "../src/bug-report";
import { createFreePiCommandsExtension, sendFeedback } from "../src/commands";

type Note = { msg: string; type?: string };
function notifyCtx() {
  const notes: Note[] = [];
  return {
    notes,
    ctx: { ui: { notify: (msg: string, type?: string) => notes.push({ msg, type }) }, sessionManager: { getSessionId: () => "sess-1" }, model: { id: "deepseek-v4-flash" } },
  };
}
const fake = (h: (url: string, init?: RequestInit) => Response) => ((u: string, i?: RequestInit) => Promise.resolve(h(u, i))) as unknown as typeof fetch;

describe("parseFeedbackArgs", () => {
  test("usage, send with prefix, and the 4000-char limit counting the prefix", () => {
    expect(parseFeedbackArgs("")).toEqual({ kind: "usage" });
    expect(parseFeedbackArgs("   ")).toEqual({ kind: "usage" });
    expect(parseFeedbackArgs("  love it \n")).toEqual({ kind: "send", description: "[feedback] love it" });
    const atLimit = parseFeedbackArgs("x".repeat(FEEDBACK_MAX));
    expect(atLimit.kind).toBe("send");
    expect((atLimit as { description: string }).description.length).toBe(4000);
    expect(parseFeedbackArgs("x".repeat(FEEDBACK_MAX + 1))).toEqual({ kind: "too_long" });
  });
});

describe("/feedback (sendFeedback)", () => {
  test("no text shows the usage line and sends nothing", async () => {
    const { ctx, notes } = notifyCtx();
    let calls = 0;
    await sendFeedback({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl: fake(() => (calls++, Response.json({ id: "x" }))) }, "  ", ctx);
    expect(notes).toEqual([{ msg: FEEDBACK_USAGE, type: "info" }]);
    expect(FEEDBACK_USAGE).toBe("Usage: /feedback <what you think>");
    expect(calls).toBe(0);
  });

  test("success posts the prefixed text to /bug-reports and thanks the user", async () => {
    const { ctx, notes } = notifyCtx();
    let seen: { url: string; init?: RequestInit } | undefined;
    await sendFeedback(
      { baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: fake((url, init) => ((seen = { url, init }), Response.json({ id: "42" }))) },
      "the picker is great",
      ctx,
    );
    expect(notes).toEqual([{ msg: "Thanks for the feedback (#42).", type: "info" }]);
    expect(seen?.url).toBe("https://api.test/bug-reports");
    const body = JSON.parse(seen!.init!.body as string);
    expect(body.description).toBe(`${FEEDBACK_PREFIX}the picker is great`);
    expect(body.session_id).toBe("sess-1");
    expect(body.model).toBe("deepseek-v4-flash");
  });

  test("failures show an error worded for feedback", async () => {
    for (const [status, text] of [[401, "signed out"], [429, "feedback messages"], [400, "too long"], [500, "500"]] as const) {
      const { ctx, notes } = notifyCtx();
      await sendFeedback({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl: fake(() => new Response("{}", { status })) }, "hi", ctx);
      expect(notes[0]!.type).toBe("error");
      expect(notes[0]!.msg).toContain(text);
      expect(notes[0]!.msg).toContain("feedback");
      expect(notes[0]!.msg).not.toContain("bug report");
    }
    const { ctx, notes } = notifyCtx();
    await sendFeedback({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl: (() => Promise.reject(new Error("down"))) as unknown as typeof fetch }, "hi", ctx);
    expect(notes[0]).toEqual({ msg: expect.stringContaining("send feedback"), type: "error" });
  });

  test("text over the limit is refused locally with the real limit and is not sent", async () => {
    const { ctx, notes } = notifyCtx();
    let calls = 0;
    await sendFeedback({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl: fake(() => (calls++, Response.json({ id: "x" }))) }, "x".repeat(FEEDBACK_MAX + 1), ctx);
    expect(calls).toBe(0);
    expect(notes[0]).toEqual({ msg: expect.stringContaining(String(FEEDBACK_MAX)), type: "error" });
  });
});

describe("registration", () => {
  test("the extension registers /feedback with its description", () => {
    const cmds: Record<string, { description: string }> = {};
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({
      on: () => {},
      registerCommand: (n: string, c: { description: string }) => (cmds[n] = c),
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    expect(cmds.feedback?.description).toBe("Send feedback to the free-pi team");
  });

  test("bug wording is unchanged", () => {
    expect(mapBugFailure(401)).toContain("the bug report");
    expect(sendBugReport).toBeDefined();
  });
});
