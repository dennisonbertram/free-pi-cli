import { expect, test } from "bun:test";
import { adWidget } from "./style";
import { currentTurnId, noteRenderedAd, peekRenderedAdToken, startTurn } from "./turn";

const theme = { fg: (_: string, t: string) => t, bold: (t: string) => t } as never;

test("the token rides on every request of its turn, not just the first (#64)", () => {
  startTurn();
  noteRenderedAd("tok-1");
  expect(peekRenderedAdToken()).toBe("tok-1");
  expect(peekRenderedAdToken()).toBe("tok-1");
  expect(peekRenderedAdToken()).toBe("tok-1");
});
test("a new turn forgets the previous turn's token instead of leaking it forward", () => {
  startTurn();
  noteRenderedAd("tok-1");
  startTurn();
  expect(peekRenderedAdToken()).toBeUndefined();
});
test("a token stamped for an older turn never authenticates the current one", () => {
  const t1 = startTurn();
  const t2 = startTurn();
  // a widget painted late (after the turn moved on) stamps the turn it was fetched for
  noteRenderedAd("tok-1", t1);
  expect(currentTurnId()).toBe(t2);
  expect(peekRenderedAdToken()).toBeUndefined();
  // …and the current turn's own ad still works
  noteRenderedAd("tok-2", t2);
  expect(peekRenderedAdToken()).toBe("tok-2");
});
test("widget reports painted only on the first non-empty render", () => {
  let n = 0;
  const w = adWidget({ headline: "h", body: "b", cta: "c" } as never, "https://x", 40, () => n++)(undefined, theme) as { render(w: number): string[] };
  w.render(0);
  expect(n).toBe(0);
  w.render(80);
  w.render(80);
  expect(n).toBe(1);
});
