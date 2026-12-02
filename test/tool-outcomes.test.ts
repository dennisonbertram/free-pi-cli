import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { freePiRequestScope } from "@freepi/pi-ads";
import { createToolOutcomesExtension } from "../src/tool-outcomes";

function harness() {
  const handlers: Record<string, (event: unknown) => unknown> = {};
  const ext = createToolOutcomesExtension();
  (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
  const headers = (): Record<string, string | null> => {
    const h: Record<string, string | null> = {};
    freePiRequestScope.run(true, () => handlers["before_provider_headers"]!({ type: "before_provider_headers", headers: h }));
    return h;
  };
  const result = (id: string, isError: boolean) =>
    handlers["message_end"]!({ type: "message_end", message: { role: "toolResult", toolCallId: id, isError, content: [] } });
  return { headers, result };
}

describe("free-pi-tool-outcomes extension", () => {
  test("a request outside free-pi's scope gets none of our headers, even one that carries x-client-version (models.json can add it)", () => {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    (createToolOutcomesExtension() as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
    const h: Record<string, string | null> = { "x-client-version": "0" };
    handlers["before_provider_headers"]!({ headers: h });
    expect(h).toEqual({ "x-client-version": "0" });
  });

  test("sends an empty v1 list before any failure, so the server can tell 'all ok' from 'unknown'", () => {
    expect(harness().headers()["x-freepi-tool-errors"]).toBe("v1:");
  });
  test("lists only the ids of failed tool results", () => {
    const h = harness();
    h.result("a", false);
    h.result("b", true);
    h.result("c", true);
    expect(h.headers()["x-freepi-tool-errors"]).toBe("v1:b,c");
  });
  test("keeps only the most recent 50 failures and skips ids with unsafe characters", () => {
    const h = harness();
    for (let i = 0; i < 60; i++) h.result(`id${i}`, true);
    h.result("bad,id", true);
    const header = h.headers()["x-freepi-tool-errors"]!;
    expect(header.startsWith("v1x:")).toBe(true);
    const ids = header.slice(4).split(",");
    expect(ids).toHaveLength(50);
    expect(ids[49]).toBe("id59");
    expect(ids[0]).toBe("id10");
  });
});

describe("tool telemetry and compaction headers", () => {
  function h2() {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    const ext = createToolOutcomesExtension();
    (ext as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
    const headers = () => { const h: Record<string, string | null> = {}; freePiRequestScope.run(true, () => handlers["before_provider_headers"]!({ headers: h })); return h; };
    const end = (e: Record<string, unknown>) => handlers["tool_execution_end"]!({ type: "tool_execution_end", ...e });
    return { headers, end, handlers };
  }
  test("records duration, exit code and truncation per tool call", () => {
    const h = h2();
    h.end({ toolCallId: "a", toolName: "bash", isError: true, durationMs: 120.4, result: { content: [{ text: "boom\n\nCommand exited with code 3" }] } });
    h.end({ toolCallId: "b", toolName: "bash", isError: false, durationMs: 5, result: { content: [{ text: "ok" }], details: { truncation: { truncated: true } } } });
    h.end({ toolCallId: "c", toolName: "read", isError: false, durationMs: 2, result: { content: [] } });
    expect(h.headers()["x-freepi-tool-meta"]).toBe("v1:a~120~3~0,b~5~0~1,c~2~-~0");
  });
  test("ignores exit-code text in earlier output and skips oversized entries", () => {
    const h = h2();
    h.end({ toolCallId: "a", toolName: "bash", isError: false, durationMs: 1, result: { content: [{ text: "Command exited with code 9" }] } });
    h.end({ toolCallId: "b", toolName: "bash", isError: true, durationMs: 1, result: { content: [{ text: "Command exited with code 9\nmore\n\nCommand exited with code 3" }] } });
    h.end({ toolCallId: "c", toolName: "bash", isError: true, durationMs: 1, result: { content: [{ text: "Command exited with code " + "9".repeat(17000) }] } });
    expect(h.headers()["x-freepi-tool-meta"]).toBe("v1:a~1~0~0,b~1~3~0,c~1~-~0");
  });
  test("sends nothing without telemetry and drops oldest entries past the byte budget", () => {
    const h = h2();
    expect(h.headers()["x-freepi-tool-meta"]).toBeUndefined();
    for (let i = 0; i < 200; i++) h.end({ toolCallId: `call_${i}_${"x".repeat(30)}`, toolName: "bash", isError: false, durationMs: i, result: { content: [] } });
    const v = h.headers()["x-freepi-tool-meta"]!;
    expect(v.length).toBeLessThanOrEqual(1500);
    expect(v).toContain("call_199_");
    expect(v).not.toContain("call_0_");
  });
  test("marks only the next request after a compaction with the dropped message count", () => {
    const h = h2();
    h.handlers["session_before_compact"]!({ preparation: { messagesToSummarize: [1, 2, 3], turnPrefixMessages: [4] } });
    h.handlers["session_compact"]!({});
    expect(h.headers()["x-freepi-compacted"]).toBe("v1:4");
    expect(h.headers()["x-freepi-compacted"]).toBeUndefined();
  });
});
