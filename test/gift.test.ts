import { describe, expect, test } from "bun:test";
import { createFreePiCommandsExtension, type CreateCommandsOptions } from "../src/commands";
import { giftCommand } from "../src/gift-tool";

type Handler = (args: string, ctx: { ui: { notify(m: string, t?: string): void } }) => unknown;
const names = (opts: CreateCommandsOptions): string[] => {
  const seen: string[] = [];
  (createFreePiCommandsExtension(opts) as unknown as { factory: (pi: unknown) => void }).factory({ on: () => {}, registerCommand: (n: string, _c: { handler: Handler }) => seen.push(n) });
  return seen;
};
const base = { baseUrl: "https://api.test", getToken: () => "jwt" };

describe("/gift", () => {
  test("is registered only for an owner account", () => {
    expect(names(base)).not.toContain("gift");
    expect(names({ ...base, gift: true })).toContain("gift");
  });
  test("mints through POST /me/gift-codes and prints the code and share line", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = (async (u: URL, i: RequestInit) => { calls.push({ url: String(u), body: String(i.body) }); return Response.json({ code: "ABCD2345", credits: 100, share: "Redeem: /redeem ABCD2345" }); }) as unknown as typeof fetch;
    const r = await giftCommand({ ...base, fetchImpl }, "100");
    expect(calls[0]).toEqual({ url: "https://api.test/me/gift-codes", body: '{"credits":100}' });
    expect(r.text).toContain("ABCD2345");
  });
  test("a bad amount shows usage without a request; a 403 shows the server's message", async () => {
    let n = 0;
    const fetchImpl = (async () => { n++; return Response.json({ code: "not_available", message: "This command is not available for your account." }, { status: 403 }); }) as unknown as typeof fetch;
    expect((await giftCommand({ ...base, fetchImpl }, "abc")).text).toContain("Usage");
    expect(n).toBe(0);
    expect((await giftCommand({ ...base, fetchImpl }, "5")).text).toContain("not available");
  });
});
