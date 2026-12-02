import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createOutputLimitExtension, MAX_OUTPUT_TOKENS, OUTPUT_LIMIT_MESSAGE } from "../src/output-limit";

function harness() {
  const handlers: Record<string, (event: unknown) => unknown> = {};
  const ext = createOutputLimitExtension();
  (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
  return handlers["message_end"]!;
}
const assistant = (stopReason: string, ids: string[]) => ({
  role: "assistant",
  stopReason,
  content: ids.map((id) => ({ type: "toolCall", id, name: "write", arguments: {} })),
});
const toolResult = (toolCallId: string, text: string, isError = true) => ({
  role: "toolResult", toolCallId, toolName: "write", isError, content: [{ type: "text", text }], timestamp: 1,
});

describe("free-pi-output-limit extension", () => {
  test("a tool result for a call cut off by the output limit tells the model to split the work", () => {
    const h = harness();
    expect(h({ type: "message_end", message: assistant("length", ["a", "b"]) })).toBeUndefined();
    const r = h({ type: "message_end", message: toolResult("a", "Tool call \"write\" was not executed: ...") }) as { message: { content: unknown[]; isError: boolean; toolCallId: string } };
    expect(r.message.content).toEqual([{ type: "text", text: OUTPUT_LIMIT_MESSAGE }] as never);
    expect(r.message.isError).toBe(true);
    expect(r.message.toolCallId).toBe("a");
    expect(OUTPUT_LIMIT_MESSAGE).toMatch(/cut off by the output limit.*smaller parts/);
  });
  test("results of calls from a normal assistant message, and unknown ids, are untouched", () => {
    const h = harness();
    h({ type: "message_end", message: assistant("toolUse", ["c"]) });
    expect(h({ type: "message_end", message: toolResult("c", "ok", false) })).toBeUndefined();
    expect(h({ type: "message_end", message: toolResult("zzz", "boom") })).toBeUndefined();
  });
  test("a truncated id is rewritten once, and a later normal message resets tracking", () => {
    const h = harness();
    h({ type: "message_end", message: assistant("length", ["a"]) });
    h({ type: "message_end", message: assistant("toolUse", ["d"]) });
    expect(h({ type: "message_end", message: toolResult("a", "x") })).toBeUndefined();
  });
  test("a toolUse message whose output usage hit the cap is treated as truncated (live shape)", () => {
    const h = harness();
    h({ type: "message_end", message: { ...assistant("toolUse", ["w"]), usage: { output: MAX_OUTPUT_TOKENS } } });
    const r = h({ type: "message_end", message: toolResult("w", "Successfully wrote to big.txt", false) }) as { message: { content: unknown[]; isError: boolean } };
    expect(r.message.content).toEqual([{ type: "text", text: OUTPUT_LIMIT_MESSAGE }] as never);
    expect(r.message.isError).toBe(true);
  });
  test("at the cap, only the final tool call is rewritten; earlier completed calls keep their results", () => {
    const h = harness();
    h({ type: "message_end", message: { ...assistant("toolUse", ["a", "b"]), usage: { output: MAX_OUTPUT_TOKENS } } });
    expect(h({ type: "message_end", message: toolResult("a", "ok", false) })).toBeUndefined();
    expect(h({ type: "message_end", message: toolResult("b", "ok", false) })).toBeDefined();
  });
  test("a toolUse message under the cap is untouched", () => {
    const h = harness();
    h({ type: "message_end", message: { ...assistant("toolUse", ["w"]), usage: { output: MAX_OUTPUT_TOKENS - 1 } } });
    expect(h({ type: "message_end", message: toolResult("w", "ok", false) })).toBeUndefined();
  });
});
