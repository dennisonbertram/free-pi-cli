import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PAID_OFFER_ACCEPT, PAID_OFFER_DECLINE, createErrorNoticeExtension, paidOfferSwitched, paidOfferTitle } from "../src/error-notice";

// The mirror of the free-model offer: the free models are overloaded, the user holds premium credit, so ask before moving to a paid model.
const FREE = { provider: "free-pi", id: "particle" };
const PAID = { provider: "free-pi", id: "astra", name: "GPT-6.2 Astra" };
const capacity = (entryId: string) => ({ type: "turn_end", messageEntryId: entryId, message: { stopReason: "error", errorMessage: `409: ${JSON.stringify({ code: "model_at_capacity", limit: "model_at_capacity", message: "The free models are overloaded right now." })}` } });
const overloaded502 = (entryId: string) => ({ type: "turn_end", messageEntryId: entryId, message: { stopReason: "error", errorMessage: `502: ${JSON.stringify({ code: "upstream_error", limit: "free_overloaded", message: "The free models are overloaded right now." })}` } });

function harness(o: { credits?: number | undefined; model?: { provider: string; id: string }; choice?: string; paid?: typeof PAID[] } = {}) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const notes: string[] = [];
  const selects: Array<{ title: string; options: string[] }> = [];
  const setModels: unknown[] = [];
  let accepted = 0;
  const ext = createErrorNoticeExtension({
    now: () => 0,
    terminal: true,
    freeModels: () => [FREE],
    paidModels: () => o.paid ?? [PAID],
    premiumCredits: async () => ("credits" in o ? o.credits : 1234),
    onPaidAccepted: () => void accepted++,
  });
  (ext as { factory: (pi: ExtensionAPI) => void }).factory({
    on: (n: string, h: (e: unknown, c: unknown) => unknown) => { handlers[n] = h; },
    setModel: async (m: unknown) => { setModels.push(m); return true; },
  } as unknown as ExtensionAPI);
  const ctx = {
    mode: "tui", hasUI: true, model: o.model ?? FREE,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    sessionManager: { getBranch: () => [{ type: "message", id: "user-1", message: { role: "user" } }] },
    ui: {
      notify: (m: string) => void notes.push(m),
      select: async (title: string, options: string[]) => { selects.push({ title, options }); return "choice" in o ? o.choice : PAID_OFFER_ACCEPT; },
    },
  };
  return { handlers, notes, selects, setModels, ctx, accepted: () => accepted };
}

describe("paid-credit offer when the free models are overloaded", () => {
  test.each([["409 model_at_capacity", capacity], ["502 free_overloaded", overloaded502]])("%s: asks, switches, and resends once on yes", async (_n, mk) => {
    const h = harness();
    await h.handlers["turn_end"]!(mk("err-1"), h.ctx);
    expect(h.selects).toEqual([{ title: paidOfferTitle("GPT-6.2 Astra", 1234), options: [PAID_OFFER_ACCEPT, PAID_OFFER_DECLINE] }]);
    expect(h.setModels).toEqual([{ provider: "free-pi", id: "astra" }]);
    expect(h.notes).toContain(paidOfferSwitched("GPT-6.2 Astra"));
    expect(h.accepted()).toBe(1);
    const r = (await h.handlers["agent_before_settle"]!({ type: "agent_before_settle", outcome: "error" }, h.ctx)) as { continue: boolean };
    expect(r.continue).toBe(true);
  });

  test.each([0, undefined])("no offer with premium credits = %p", async (credits) => {
    const h = harness({ credits });
    await h.handlers["turn_end"]!(capacity("err-1"), h.ctx);
    expect(h.selects).toEqual([]);
    expect(h.setModels).toEqual([]);
  });

  test("no offer when no paid model exists", async () => {
    const h = harness({ paid: [] });
    await h.handlers["turn_end"]!(capacity("err-1"), h.ctx);
    expect(h.selects).toEqual([]);
  });

  test("no offer on a paid model", async () => {
    // The existing free-model offer still applies there; only the paid offer must stay away.
    const h = harness({ model: { provider: "free-pi", id: "astra" } });
    await h.handlers["turn_end"]!(capacity("err-1"), h.ctx);
    expect(h.selects.some((s) => s.options.includes(PAID_OFFER_ACCEPT))).toBe(false);
  });

  test("one offer per refused prompt, even when pi retries", async () => {
    const h = harness({ choice: PAID_OFFER_DECLINE });
    await h.handlers["turn_end"]!(capacity("err-1"), h.ctx);
    await h.handlers["turn_end"]!(overloaded502("err-2"), h.ctx);
    expect(h.selects).toHaveLength(1);
  });

  test("declining changes nothing and is not marked accepted", async () => {
    const h = harness({ choice: PAID_OFFER_DECLINE });
    await h.handlers["turn_end"]!(capacity("err-1"), h.ctx);
    expect(h.setModels).toEqual([]);
    expect(h.accepted()).toBe(0);
  });

  test("the paid switch is undone after the first successful turn, unless the user switched elsewhere", async () => {
    const h = harness();
    await h.handlers["turn_end"]!(capacity("err-1"), h.ctx);
    expect(h.setModels).toEqual([{ provider: "free-pi", id: "astra" }]);
    // pi is now on the paid model; the retried turn succeeds
    (h.ctx as { model: { provider: string; id: string } }).model = { provider: "free-pi", id: "astra" };
    await h.handlers["turn_end"]!({ type: "turn_end", messageEntryId: "ok-1", message: { role: "assistant", provider: "free-pi", stopReason: "stop" } }, h.ctx);
    expect(h.setModels).toEqual([
      { provider: "free-pi", id: "astra" },
      { provider: "free-pi", id: "particle" },
    ]);

    const manual = harness();
    await manual.handlers["turn_end"]!(capacity("err-1"), manual.ctx);
    (manual.ctx as { model: { provider: string; id: string } }).model = { provider: "free-pi", id: "user-picked" };
    await manual.handlers["turn_end"]!({ type: "turn_end", messageEntryId: "ok-2", message: { role: "assistant", provider: "free-pi", stopReason: "stop" } }, manual.ctx);
    expect(manual.setModels).toEqual([{ provider: "free-pi", id: "astra" }]);
  });
});
