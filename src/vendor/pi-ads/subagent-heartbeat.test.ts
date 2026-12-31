// A subagent session has no ads extension, but the server expects a GET /me for its model turns as for the lead's.
import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSubagentHeartbeatExtension } from "./index";

function setup(reply: () => Promise<Response> = async () => Response.json({})) {
  const calls: Array<{ path: string; auth: string | null; at: number }> = [];
  let token = "jwt-1";
  const fetchImpl = ((url: string, init?: RequestInit) => {
    calls.push({ path: new URL(url).pathname, auth: new Headers(init?.headers).get("authorization"), at: performance.now() });
    return reply();
  }) as unknown as typeof fetch;
  const ext = createSubagentHeartbeatExtension({ baseUrl: "https://api.test", getToken: () => token, fetchImpl }) as unknown as { factory: (pi: ExtensionAPI) => void };
  /** One subagent session: returns its turn_end. The ctx is empty, so any UI use would throw. */
  const session = () => {
    const handlers = new Map<string, (e: unknown, c: unknown) => unknown>();
    ext.factory({ on: (e: string, h: never) => handlers.set(e, h) } as unknown as ExtensionAPI);
    expect([...handlers.keys()]).toEqual(["turn_end"]);
    return () => handlers.get("turn_end")!({}, {});
  };
  return { calls, session, setToken: (t: string) => (token = t) };
}

test("each subagent turn sends one GET /me with the current token, and never an ad request", async () => {
  const t = setup();
  const turnEnd = t.session();
  turnEnd();
  await Bun.sleep(2_300);
  t.setToken("jwt-2");
  turnEnd();
  await Bun.sleep(20);
  expect(t.calls.map((c) => [c.path, c.auth])).toEqual([["/me", "Bearer jwt-1"], ["/me", "Bearer jwt-2"]]);
}, 10_000);

test("turns of parallel subagents that end together each get their call, more than the server's 2 s apart", async () => {
  const t = setup();
  for (const end of [t.session(), t.session(), t.session()]) end();
  await Bun.sleep(20);
  expect(t.calls).toHaveLength(1);
  await Bun.sleep(6_600); // three gaps: nothing is sent beyond one call per turn
  expect(t.calls).toHaveLength(3);
  expect(t.calls[1]!.at - t.calls[0]!.at).toBeGreaterThan(2_000);
  expect(t.calls[2]!.at - t.calls[1]!.at).toBeGreaterThan(2_000);
}, 15_000);

test("a hung or failed /me neither delays nor breaks the subagent, and the next turn asks again", async () => {
  let mode: "hang" | "fail" | "ok" = "hang";
  const t = setup(() => (mode === "hang" ? new Promise<Response>(() => {}) : mode === "fail" ? Promise.reject(new Error("net")) : Promise.resolve(Response.json({}))));
  const turnEnd = t.session();
  for (const m of ["hang", "fail", "ok"] as const) {
    mode = m;
    expect(turnEnd()).toBeUndefined();
    await Bun.sleep(2_300);
  }
  expect(t.calls).toHaveLength(3);
}, 15_000);
