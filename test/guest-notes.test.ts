import { describe, expect, test } from "bun:test";
import { createGuestNotesExtension, GUEST_NOTES } from "../src/guest-handoff";

type Handler = (event: unknown, ctx: unknown) => unknown;

function harness(guest: { v: boolean }) {
  const handlers: Record<string, Handler> = {};
  createGuestNotesExtension({ isGuest: () => guest.v }).factory({ on: (e, h) => (handlers[e] = h) });
  const notes: string[] = [];
  const ctx = { ui: { notify: (m: string) => notes.push(m) } };
  const done = (reason = "stop") =>
    handlers.agent_end({ messages: [{ role: "user" }, { role: "assistant", stopReason: reason }] }, ctx);
  return { handlers, notes, done };
}

describe("guest notes", () => {
  test("turns 3, 6, 9, 12 show notes 1-4 in order; nothing after", () => {
    const h = harness({ v: true });
    for (let t = 1; t <= 20; t++) {
      h.done();
      expect(h.notes.length).toBe(Math.min(Math.floor(t / 3), 4));
    }
    expect([...h.notes]).toEqual([...GUEST_NOTES]);
  });
  test("failed or aborted turns do not count", () => {
    const h = harness({ v: true });
    for (let i = 0; i < 6; i++) h.done("error");
    expect(h.notes).toEqual([]);
  });
  test("signed-in users see nothing, and stop once they sign in", () => {
    const g = { v: false };
    const h = harness(g);
    for (let i = 0; i < 12; i++) h.done();
    expect(h.notes).toEqual([]);
    g.v = true;
    for (let i = 0; i < 3; i++) h.done();
    expect(h.notes.length).toBe(1);
    g.v = false;
    for (let i = 0; i < 12; i++) h.done();
    expect(h.notes.length).toBe(1);
  });
  test("UI only: no context or provider hook, handler returns nothing", () => {
    const h = harness({ v: true });
    expect(Object.keys(h.handlers)).toEqual(["agent_end"]);
    for (let i = 0; i < 3; i++) expect(h.done()).toBeUndefined();
  });
});
