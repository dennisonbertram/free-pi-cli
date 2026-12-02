// Fullscreen mode: a plain click on an ad opens its tracking URL; a drag is a text selection.
import { describe, expect, test } from "bun:test";
import { TuiAltScreen, type Terminal } from "@earendil-works/pi-tui";
import { installSafeUrlOpen } from "../src/safe-url-open";
import { adWidget } from "../src/vendor/pi-ads/style";

const URL_ = "https://freepi.ai/c/tok-1";
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const creative = { headline: "Headline", body: "Body copy", cta: "Click here", accent: "#fff" };

class FakeTerminal implements Terminal {
  out = "";
  onInput: (d: string) => void = () => {};
  constructor(public columns: number, public rows = 20) {}
  start(onInput: (d: string) => void) { this.onInput = onInput; }
  stop() {}
  async drainInput() {}
  write(d: string) { this.out += d; }
  get kittyProtocolActive() { return false; }
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(columns: number) {
  const term = new FakeTerminal(columns);
  const opened: string[] = [];
  const tui = new TuiAltScreen(term, false, undefined, { openUrl: (u) => void opened.push(u), copyOnSelect: false });
  tui.addChild(adWidget(creative, URL_, 60)(undefined, theme));
  tui.start();
  await wait(100);
  const rows = tui.getScreenLines().flatMap((l, i) => (l.includes(`;${URL_}`) ? [i + 1] : []));
  return { term, tui, opened, rows };
}

describe.each([24, 80, 120])("ad mouse handling at %d columns", (columns) => {
  test("click opens the ad once; drag does not; mouse mode is toggled", async () => {
    const { term, tui, opened, rows } = await setup(columns);
    expect(term.out).toContain("\x1b[?1006h");
    expect(rows.length).toBe(columns < 40 ? 1 : 5);
    for (const row of rows) {
      opened.length = 0;
      term.onInput(`\x1b[<0;4;${row}M`);
      term.onInput(`\x1b[<0;4;${row}m`);
      await wait(20);
      expect(opened).toEqual([URL_]);

      opened.length = 0;
      term.onInput(`\x1b[<0;4;${row}M`);
      term.onInput(`\x1b[<32;9;${row}M`);
      term.onInput(`\x1b[<0;9;${row}m`);
      await wait(20);
      expect(opened).toEqual([]);
    }
    tui.stop();
    expect(term.out).toContain("\x1b[?1006l");
  });
});

describe("click URL safety", () => {
  async function clickUrl(url: string) {
    const term = new FakeTerminal(80);
    const opened: string[] = [];
    const tui = new TuiAltScreen(term, false, undefined, { openUrl: () => {}, copyOnSelect: false });
    // Stand-in for pi's InteractiveMode: it owns `renderer` and may replace it.
    const mode = { renderer: tui };
    installSafeUrlOpen(mode, (u) => void opened.push(u as string));
    tui.addChild(adWidget(creative, url, 60)(undefined, theme));
    tui.start();
    await wait(100);
    const row = tui.getScreenLines().findIndex((l) => l.includes("Headline")) + 1;
    term.onInput(`\x1b[<0;4;${row}M`);
    term.onInput(`\x1b[<0;4;${row}m`);
    await wait(20);
    tui.stop();
    return opened;
  }
  test("https opens", async () => expect(await clickUrl(URL_)).toEqual([URL_]));
  test.each(["file:///etc/passwd", "javascript:alert(1)"])("%s is ignored", async (u) => expect(await clickUrl(u)).toEqual([]));

  test("a replacement renderer is patched too", async () => {
    const opened: string[] = [];
    const mode: { renderer: { openUrl: (u: string) => void } } = { renderer: { openUrl: () => {} } };
    installSafeUrlOpen(mode, (u) => void opened.push(u as string));
    mode.renderer = { openUrl: () => {} };
    mode.renderer.openUrl("file:///x");
    mode.renderer.openUrl(URL_);
    expect(opened).toEqual([URL_]);
  });
});

test("a press on a hovered card drops the highlight so the drag selection is visible", async () => {
  const term = new FakeTerminal(80);
  const opened: string[] = [];
  const copied: string[] = [];
  const tui = new TuiAltScreen(term, false, undefined, {
    openUrl: (u) => void opened.push(u),
    copySelection: async (t) => (copied.push(t), true),
  });
  // A distinct SGR code per colour name: the hover recolour (warning) shows up
  // on screen as \x1b[34m, the normal accent/borderAccent as 31/32.
  const sgrTheme = {
    fg: (c: string, t: string) => `\x1b[${c === "warning" ? 34 : c === "accent" ? 31 : c === "borderAccent" ? 32 : 35}m${t}\x1b[0m`,
    bold: (t: string) => t,
  };
  tui.addChild(adWidget(creative, URL_, 60)(tui, sgrTheme));
  tui.start();
  await wait(100);
  const row = tui.getScreenLines().findIndex((l) => l.includes("Headline")) + 1;

  // Hover over the card: it repaints in the warning hover colour.
  term.onInput(`\x1b[<35;4;${row}M`);
  await wait(50);
  expect(tui.getScreenLines().join("\n")).toContain("\x1b[34m");

  // Press: the hover colour drops so pi-tui's own selection inverse stays visible.
  term.onInput(`\x1b[<0;4;${row}M`);
  await wait(50);
  expect(tui.getScreenLines().join("\n")).not.toContain("\x1b[34m");

  // The press still falls through: dragging selects and copies the same text.
  term.onInput(`\x1b[<32;12;${row}M`);
  term.onInput(`\x1b[<0;12;${row}m`);
  await wait(50);
  tui.stop();
  expect(opened).toEqual([]);
  expect(copied.join("")).toContain("eadl");
});

test("a drag selects text and copies it without opening the link", async () => {
  const term = new FakeTerminal(80);
  const opened: string[] = [];
  const copied: string[] = [];
  const tui = new TuiAltScreen(term, false, undefined, {
    openUrl: (u) => void opened.push(u),
    copySelection: async (t) => (copied.push(t), true),
  });
  tui.addChild(adWidget(creative, URL_, 60)(undefined, theme));
  tui.start();
  await wait(100);
  const row = tui.getScreenLines().findIndex((l) => l.includes("Headline")) + 1;
  term.onInput(`\x1b[<0;4;${row}M`);
  term.onInput(`\x1b[<32;12;${row}M`);
  term.onInput(`\x1b[<0;12;${row}m`);
  await wait(50);
  tui.stop();
  expect(opened).toEqual([]);
  expect(copied.join("")).toContain("eadl");
});
