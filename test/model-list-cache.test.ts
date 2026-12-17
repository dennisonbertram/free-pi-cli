import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientVersionCheck } from "../src/update-check";
import { NO_LIST_NOTE, STALE_LIST_NOTE, withModelListFallback } from "../src/model-list-cache";

const FULL = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
const good = (extra: Partial<ClientVersionCheck> = {}): ClientVersionCheck => ({ action: "ok", models: FULL, fusion: { planner: "a", executor: "b" }, ...extra });
const bad: ClientVersionCheck = { action: "ok", failed: true };

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "mlc-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(results: ClientVersionCheck[], origin = "https://api.test") {
  const notes: string[] = [];
  let calls = 0;
  const check = withModelListFallback({
    check: async () => results[Math.min(calls++, results.length - 1)]!,
    agentDir: dir,
    origin,
    addNote: (t) => void notes.push(t),
    dropNote: (t) => void notes.splice(notes.indexOf(t), 1),
  });
  return { check, notes, calls: () => calls };
}

describe("withModelListFallback", () => {
  test("fromSavedList is true only while the saved list is served", async () => {
    const s = setup([good(), bad, good()]);
    await s.check("tok");
    expect(s.check.fromSavedList()).toBe(false);
    await s.check("tok");
    expect(s.check.fromSavedList()).toBe(true);
    await s.check("tok");
    expect(s.check.fromSavedList()).toBe(false);
    const none = setup([bad], "https://other.test");
    await none.check("tok");
    expect(none.check.fromSavedList()).toBe(false);
  });
  test("failure with a saved list: full list plus stale notice, no retry", async () => {
    await setup([good()]).check("tok");
    const s = setup([bad]);
    const r = await s.check("tok");
    expect(r.models).toEqual(FULL);
    expect(r.fusion).toEqual({ planner: "a", executor: "b" });
    expect(r.failed).toBe(true);
    expect(s.notes).toEqual([STALE_LIST_NOTE]);
    expect(s.calls()).toBe(1);
  });

  test("failure without a saved list: one retry, then the no-list notice", async () => {
    const s = setup([bad, bad]);
    const r = await s.check("tok");
    expect(r.models).toBeUndefined();
    expect(s.notes).toEqual([NO_LIST_NOTE]);
    expect(s.calls()).toBe(2);
  });

  test("a successful retry gives the list and no notice", async () => {
    const s = setup([bad, good()]);
    expect((await s.check("tok")).models).toEqual(FULL);
    expect(s.notes).toEqual([]);
  });

  test("a different account or server never sees the saved list", async () => {
    await setup([good()]).check("tok");
    expect((await setup([bad, bad]).check("other")).models).toBeUndefined();
    const s = setup([bad, bad], "https://other.test");
    expect((await s.check("tok")).models).toBeUndefined();
    expect(s.notes).toEqual([NO_LIST_NOTE]);
  });

  test("a saved list older than a day is not used", async () => {
    await setup([good()]).check("tok");
    const path = join(dir, "model-list-cache.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...saved, saved_at: Date.now() - 25 * 3_600_000 }));
    const s = setup([bad, bad]);
    expect((await s.check("tok")).models).toBeUndefined();
    expect(s.notes).toEqual([NO_LIST_NOTE]);
  });

  test("the token is not stored", async () => {
    await setup([good()]).check("secret-token");
    expect(readFileSync(join(dir, "model-list-cache.json"), "utf8")).not.toContain("secret-token");
  });

  test("a corrupt or invalid saved file is ignored", async () => {
    for (const body of ["{not json", JSON.stringify({ key: "x", models: [{ id: 1 }] })]) {
      writeFileSync(join(dir, "model-list-cache.json"), body);
      const s = setup([bad, bad]);
      expect((await s.check("tok")).models).toBeUndefined();
      expect(s.notes).toEqual([NO_LIST_NOTE]);
    }
  });

  test("a later success replaces an earlier failure note; a later failure keeps the good list", async () => {
    const s = setup([bad, bad, good(), bad]);
    await s.check("tok");
    expect(s.notes).toEqual([NO_LIST_NOTE]);
    expect((await s.check("tok")).models).toEqual(FULL);
    expect(s.notes).toEqual([]);
    const r = await s.check("tok");
    expect(r.models).toEqual(FULL);
    expect(s.notes).toEqual([STALE_LIST_NOTE]);
  });

  test("block and notice results pass through unchanged", async () => {
    const block: ClientVersionCheck = { action: "block", latest: "2.0.0", min: "1.0.0" };
    const s = setup([block]);
    expect(await s.check("tok")).toEqual(block);
    expect(s.notes).toEqual([]);
  });

  test("an unwritable agentDir does not break a good check", async () => {
    const s = withModelListFallback({ check: async () => good(), agentDir: join(dir, "model-list-cache.json", "x"), origin: "o", addNote: () => {}, dropNote: () => {} });
    expect((await s("tok")).models).toEqual(FULL);
  });

  test("a refreshed JWT for the same sub reuses the cached list on timeout while a different sub cannot", async () => {
    const fakeJwt = (sub: string) =>
      `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;
    const withCheckpoint = [{ id: "a", name: "A", checkpoint: "1214" }, { id: "b", name: "B" }];
    await setup([good({ models: withCheckpoint })]).check(fakeJwt("user-1"));

    const sameUser = setup([bad]);
    const res = await sameUser.check(fakeJwt("user-1-reissued".slice(0, 6))); // same "user-1"
    expect(res.models).toEqual(withCheckpoint);
    expect(sameUser.check.fromSavedList()).toBe(true);
    expect(sameUser.notes).toEqual([STALE_LIST_NOTE]);

    const otherUser = setup([bad, bad]);
    const resOther = await otherUser.check(fakeJwt("user-2"));
    expect(resOther.models).toBeUndefined();
    expect(otherUser.check.fromSavedList()).toBe(false);
    expect(otherUser.notes).toEqual([NO_LIST_NOTE]);
  });

  test("run() preserves earlier model list when post-login /client-version times out", async () => {
    const { run } = await import("../src/run");
    const { checkClientVersion } = await import("../src/update-check");
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/auth/guest") {
          return Response.json({
            token: "guest-jwt",
            guest: true,
            allowance_usd: "0.030000",
            remaining_usd: "0.030000",
          });
        }
        if (req.method === "GET" && url.pathname === "/me") {
          return Response.json({
            user_id: "u1",
            handle: "guest",
            guest: true,
            consent_version: "2026-10-20",
            remaining_usd_today: 0.03,
            cap_usd_today: 0.03,
            tier: "new",
            credit_usd: 0,
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const credPath = join(dir, "credentials.json");
      let launchOpts: { models?: unknown[]; listIsSaved?: () => boolean; startupNotes?: string[] } | undefined;
      let checkCount = 0;
      const exitCode = await run(
        {
          baseUrl: `http://127.0.0.1:${server.port}`,
          agentDir: dir,
          credentialsPath: credPath,
          promptConsent: async () => true,
          openBrowser: () => true,
          sleep: async () => {},
          log: () => {},
          maybeSelfUpdate: async () => "notice",
          stdinIsTTY: false,
          checkClientVersion: async (url, ver, jwt) => {
            checkCount++;
            if (checkCount === 1) {
              return { action: "ok", models: FULL, model: "a" };
            }
            const hang = ((_u: unknown, init: RequestInit) =>
              new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(new Error("timeout"))))) as unknown as typeof fetch;
            return checkClientVersion(url, ver, hang, jwt, 10);
          },
          launchPi: async (opts) => {
            launchOpts = opts;
            return "s1";
          },
        },
        ["node", "freepi"],
      );
      expect(exitCode).toBe(0);
      expect(checkCount).toBe(3); // 1 initial + 2 retries on failed guest check
      expect(launchOpts?.models).toEqual(FULL);
      expect(launchOpts?.listIsSaved?.()).toBe(true);
      expect(launchOpts?.startupNotes).toContain(STALE_LIST_NOTE);
    } finally {
      server.stop(true);
    }
  });
});
