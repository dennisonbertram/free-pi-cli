import { expect, test } from "bun:test";
import { adWidget } from "./style";
import { noteRenderedAd, takeRenderedAdToken } from "./turn";

const theme = { fg: (_: string, t: string) => t, bold: (t: string) => t } as never;

test("token is taken once, then cleared", () => {
  noteRenderedAd("tok-1");
  expect(takeRenderedAdToken()).toBe("tok-1");
  expect(takeRenderedAdToken()).toBeUndefined();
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
