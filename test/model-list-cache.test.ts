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
});
