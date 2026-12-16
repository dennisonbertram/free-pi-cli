import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { freeModelBase } from "../src/header";
import { bottomPadding, installBottomPin, footerLines, shortModelName, installEditorPlaceholder, installFooterRightAlign, thinkingTag, withPlaceholder } from "../src/footer-align";

const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const STATUS = "14,383 credits left today · resets 7:00 PM";
const STATS = "↑1.2k ↓300 0.0%/200k (auto)   deepseek-v4-flash • thinking off";

describe("footerLines", () => {
  test("model and folder left, credits right; pi's stats line (context meter, thinking) dropped", () => {
    const out = footerLines([dim("~/develop"), STATS, STATUS], 80, { model: "DeepSeek V4 Flash" });
    expect(out).toHaveLength(1);
    expect(visibleWidth(out[0]!)).toBe(80);
    expect(strip(out[0]!)).toStartWith("DeepSeek V4 Flash  ~/develop");
    expect(strip(out[0]!)).toEndWith("14,383 credits left · resets 7:00 PM");
    expect(strip(out[0]!)).not.toMatch(/auto|thinking|200k/);
  });

  test("the time zone abbreviation after the reset time is dropped", () => {
    const out = footerLines([dim("~/develop"), STATS, "100 credits left today · resets 7:00 PM EST"], 90);
    expect(strip(out[0]!)).toEndWith("100 credits left · resets 7:00 PM");
  });

  test("separate statuses are joined with a dot, not run together", () => {
    const out = footerLines([dim("~/develop"), STATS, "x"], 100, { statuses: ["41,200 credits · resets 9:27 PM", "0 premium credits"] });
    expect(strip(out[0]!)).toEndWith("41,200 credits · resets 9:27 PM · 0 premium credits");
  });

  test("the context meter shows only once the context is half full", () => {
    expect(strip(footerLines([dim("~/d"), STATS, STATUS], 90, { contextPercent: 12 })[0]!)).not.toContain("context");
    expect(strip(footerLines([dim("~/d"), STATS, STATUS], 90, { contextPercent: 62.4 })[0]!)).toEndWith("62% context · 14,383 credits left · resets 7:00 PM");
    expect(strip(footerLines([dim("~/d"), STATS, STATUS], 90, { contextPercent: null })[0]!)).not.toContain("context");
  });

  test("a free model gets the fire and a free tag next to its name", () => {
    const out = footerLines([dim("~/develop"), STATS, STATUS], 90, { model: "Particle", free: true });
    expect(strip(out[0]!)).toStartWith("🔥 Particle · free  ~/develop");
  });

  test("a model on the user's key shows whose key it is, never free", () => {
    const out = strip(footerLines([dim("~/p"), STATS, STATUS], 120, { model: "deepseek/deepseek-v4-flash", tag: "your OpenRouter key" })[0]!);
    expect(out).toStartWith("deepseek/deepseek-v4-flash · your OpenRouter key  ~/p");
    expect(out).not.toMatch(/· free|🔥/);
  });

  test("the thinking mode sits dim and bare after the model, like Codex's reasoning effort", () => {
    const out = strip(footerLines([dim("~/develop"), STATS, STATUS], 100, { model: "Particle", free: true, thinking: "high" })[0]!);
    expect(out).toStartWith("🔥 Particle · free · high  ~/develop");
    // off is a mode too: shift+tab can leave it there, and nothing else on screen would say so
    expect(strip(footerLines([dim("~/d"), STATS, STATUS], 100, { model: "Particle", free: true, thinking: "off" })[0]!)).toStartWith("🔥 Particle · free · off");
    // a model on the user's key still shows its mode, after whose key it is
    expect(strip(footerLines([dim("~/d"), STATS, STATUS], 120, { model: "deepseek/deepseek-v4-flash", tag: "your OpenRouter key", thinking: "medium" })[0]!)).toStartWith(
      "deepseek/deepseek-v4-flash · your OpenRouter key · medium",
    );
    // no session mode yet: nothing is invented
    expect(strip(footerLines([dim("~/d"), STATS, STATUS], 100, { model: "Particle", free: true })[0]!)).toStartWith("🔥 Particle · free  ~/d");
  });

  test("a junk thinking mode is dropped, never drawn", () => {
    const first = (thinking: unknown) => strip(footerLines([dim("~/d"), STATS, STATUS], 100, { model: "Particle", free: true, thinking: thinking as string })[0]!);
    // blank, not a string, a phrase, or something absurdly long says nothing about the mode: the footer says nothing either
    for (const junk of [undefined, null, 42, "", "   ", "two words", "a whole sentence sits here", "x".repeat(40)]) expect(first(junk)).toStartWith("🔥 Particle · free  ~/d");
    // styling in the value is stripped, not printed raw, and the word is kept as pi spells it
    expect(first("HIGH\x1b[2m")).toStartWith("🔥 Particle · free · HIGH  ~/d");
  });

  test("thinkingTag keeps one plain mode name and nothing else", () => {
    expect(thinkingTag("off")).toBe("off");
    expect(thinkingTag("  xhigh ")).toBe("xhigh");
    expect(thinkingTag("medium\x1b[0m")).toBe("medium");
    expect(thinkingTag("high\u0007")).toBe("high");
    for (const junk of [undefined, null, "", " ", "\x1b[2m", "high low", "minimal please", "x".repeat(17), 7, {}, ["high"]]) expect(thinkingTag(junk)).toBeUndefined();
  });

  test("no credits status yet: just the left side", () => {
    expect(strip(footerLines([dim("~/develop"), STATS], 60, { model: "Particle", free: true })[0]!)).toBe("🔥 Particle · free  ~/develop");
    expect(footerLines([dim("~/develop"), STATS], 60)).toEqual([dim("~/develop")]);
  });

  test("shortModelName drops the picker's cost note and fire marks", () => {
    expect(shortModelName("DeepSeek V4.1 Flash Ultrafast 🔥🔥🔥 · ~105x usage")).toBe("DeepSeek V4.1 Flash Ultrafast");
    expect(shortModelName("Particle · 🔥 Free Unlimited: limited time")).toBe("Particle");
    expect(shortModelName(undefined)).toBeUndefined();
  });

  test("a long folder is truncated (dim kept) to make room for the right side", () => {
    const out = footerLines([dim("~/a/very/long/path/to/some/project"), STATS, STATUS], 70, { model: "Flash" });
    expect(out).toHaveLength(1);
    expect(visibleWidth(out[0]!)).toBeLessThanOrEqual(70);
    expect(out[0]!).toContain("...");
    expect(strip(out[0]!)).toStartWith("Flash  ~/a");
    expect(strip(out[0]!)).toEndWith("resets 7:00 PM");
  });

  test("no room for a readable folder next to the model: the folder is dropped, the model stays", () => {
    const out = footerLines([dim("~/a/long/folder/name"), STATS, STATUS], 62, { model: "DeepSeek V4 Flash" });
    expect(strip(out[0]!)).toStartWith("DeepSeek V4 Flash  ");
    expect(strip(out[0]!)).not.toContain("~/");
    expect(visibleWidth(out[0]!)).toBe(62);
  });

  test("too narrow for a readable left side: the right side goes on its own line", () => {
    expect(footerLines([dim("~/proj"), STATS, STATUS], 40)).toHaveLength(2);
  });

  test("installFooterRightAlign reads the active model, context and statuses from pi's footer on every draw", () => {
    let model = { name: "Particle · 🔥 Free Unlimited", free: true };
    const m = {
      footer: {
        render: (_w: number) => ["cwd", "stats", "a b"],
        getSessionStats: () => ({ contextUsage: { percent: 75 } }),
        footerData: { getExtensionStatuses: () => new Map([["b", "second  two"], ["freepi-credits", "first\nline   gap"]]) },
      },
    };
    installFooterRightAlign(m, () => model);
    expect(strip(m.footer.render(80)[0]!)).toStartWith("🔥 Particle · free  cwd");
    expect(strip(m.footer.render(80)[0]!)).toEndWith("75% context · second two · first line · gap");
    model = { name: "DeepSeek V4 Pro · 2x usage", free: false }; // /model switch to a paid model
    expect(strip(m.footer.render(80)[0]!)).toStartWith("DeepSeek V4 Pro  cwd");
    expect(strip(m.footer.render(80)[0]!)).not.toContain("🔥");
  });
});

describe("narrow terminals", () => {
  test("no footer line is ever wider than the terminal, with or without the free tag", () => {
    for (const width of [1, 5, 10, 20, 30, 40, 60]) {
      for (const free of [false, true]) {
        for (const thinking of [undefined, "off", "xhigh"]) {
          for (const l of footerLines([dim("~/some/folder"), STATS, STATUS], width, { model: "Particle", free, thinking, contextPercent: 90 }))
            expect(visibleWidth(l)).toBeLessThanOrEqual(width);
        }
      }
    }
  });
});

describe("bottom pin", () => {
  const fake = (n: number) => ({ render: (_w: number) => Array<string>(n).fill("x") });
  const mode = (rows: number, chat: number) => {
    const headerContainer = fake(1);
    Object.defineProperty(process.stdout, "rows", { value: rows, configurable: true });
    return {
      headerContainer,
      documentContainer: { children: [headerContainer, fake(chat)] },
      pendingMessagesContainer: fake(0),
      statusContainer: fake(0),
      widgetContainerAbove: fake(0),
      editorContainer: fake(3),
      widgetContainerBelow: fake(0),
      footerContainer: fake(2),
    };
  };

  test("padding fills the gap so the rest starts at the bottom, and is zero when full", () => {
    expect(bottomPadding(1, 5, 40)).toBe(34);
    expect(bottomPadding(1, 50, 40)).toBe(0);
  });

  test("header container pads to the terminal height, shrinks as chat grows, never pads when full", () => {
    const m = mode(40, 0);
    installBottomPin(m);
    expect(m.headerContainer.render(80)).toHaveLength(40 - 5); // header + padding = rows - others
    const m2 = mode(40, 10);
    installBottomPin(m2);
    expect(m2.headerContainer.render(80)).toHaveLength(40 - 15);
    const m3 = mode(40, 60);
    installBottomPin(m3);
    expect(m3.headerContainer.render(80)).toHaveLength(1);
  });
});

describe("bottom pin transcript renders", () => {
  test("the transcript renders once per frame and the next frame sees fresh content", async () => {
    let renders = 0;
    let text = "a";
    const chat = { render: (_w: number) => (renders++, [text]) };
    const headerContainer = { render: (_w: number) => ["h"] };
    const f = (n: number) => ({ render: (_w: number) => Array<string>(n).fill("x") });
    Object.defineProperty(process.stdout, "rows", { value: 40, configurable: true });
    const m = { headerContainer, documentContainer: { children: [headerContainer, chat] }, pendingMessagesContainer: f(0), statusContainer: f(0), widgetContainerAbove: f(0), editorContainer: f(3), widgetContainerBelow: f(0), footerContainer: f(2) };
    installBottomPin(m);
    const frame = () => ({ header: m.headerContainer.render(80), chat: chat.render(80) });
    expect(frame().header).toHaveLength(40 - 1 - 5);
    expect(renders).toBe(1);
    await Promise.resolve();
    text = "b";
    expect(frame().chat).toEqual(["b"]);
    expect(renders).toBe(2);
  });

  test("a second draw of the transcript in the same frame (fullscreen search) reuses the measurement", async () => {
    let renders = 0;
    const chat = { render: (_w: number) => (renders++, ["a"]) };
    const headerContainer = { render: (_w: number) => ["h"] };
    const f = (n: number) => ({ render: (_w: number) => Array<string>(n).fill("x") });
    Object.defineProperty(process.stdout, "rows", { value: 40, configurable: true });
    const m = { headerContainer, documentContainer: { children: [headerContainer, chat] }, pendingMessagesContainer: f(0), statusContainer: f(0), widgetContainerAbove: f(0), editorContainer: f(3), widgetContainerBelow: f(0), footerContainer: f(2) };
    installBottomPin(m);
    m.headerContainer.render(80);
    chat.render(80);
    chat.render(80);
    expect(renders).toBe(1);
    await Promise.resolve();
    chat.render(80);
    expect(renders).toBe(2);
  });
});

describe("input placeholder", () => {
  const rows = ["─".repeat(80), "\x1b_pi:c\x07\x1b[7m \x1b[0m" + " ".repeat(79), "─".repeat(80)];

  test("empty input shows the hint after the cursor, one row only", () => {
    const out = withPlaceholder(rows, 80, true);
    expect(out).toHaveLength(3);
    expect(strip(out[1]!)).toContain('Try "explain this repo" · /help for commands');
    expect(out[1]).toContain("\x1b[7m \x1b[0m"); // cursor kept
    expect(out[0]).toBe(rows[0]!);
  });

  test("typed text hides it", () => {
    expect(withPlaceholder(rows, 80, false)).toEqual(rows);
  });

  test("installEditorPlaceholder wraps the editor's render and tracks its text", () => {
    let text = "";
    const m = { defaultEditor: { render: (_w: number) => rows, getText: () => text } };
    installEditorPlaceholder(m);
    expect(strip(m.defaultEditor.render(80)[1]!)).toContain("/help for commands");
    text = "hi";
    expect(m.defaultEditor.render(80)).toEqual(rows);
  });
});

describe("model status", () => {
  const names = (id: string) => ({ flash: "DeepSeek V4 Flash", pro: "DeepSeek V4 Pro · 2x usage" })[id];
  test("pi's /model status names the model as the picker does", async () => {
    const { modelStatusText, installModelStatus } = await import("../src/footer-align");
    expect(modelStatusText("Model: flash", names)).toBe("✓ Model set to DeepSeek V4 Flash");
    expect(modelStatusText("Default model: free-pi/pro", names)).toBe("✓ Default model set to DeepSeek V4 Pro");
    // Not a free-pi model (a BYO pick): pi's line is left for byo.ts to replace with its notice.
    expect(modelStatusText("Model: some-byo-model", names)).toBe("Model: some-byo-model");
    expect(modelStatusText("Model: deepseek/deepseek-v4-flash", (id) => (id === "deepseek/deepseek-v4-flash" ? "DeepSeek V4 Flash" : undefined))).toBe("✓ Model set to DeepSeek V4 Flash");
    expect(modelStatusText("Session compacted", names)).toBe("Session compacted");
    const shown: string[] = [];
    const m = { showStatus: (s: string) => shown.push(s) };
    installModelStatus(m, names);
    m.showStatus("Model: flash");
    expect(shown).toEqual(["✓ Model set to DeepSeek V4 Flash"]);
  });
});

describe("input hint while working, and user prompt spacing", () => {
  test("the empty input says it can steer while a turn runs", async () => {
    const { installEditorPlaceholder, STEER_PLACEHOLDER, INPUT_PLACEHOLDER } = await import("../src/footer-align");
    const m = { session: { isStreaming: false }, defaultEditor: { render: (_w: number) => ["───", "▌" + " ".repeat(60), "───"], getText: () => "" } };
    installEditorPlaceholder(m);
    expect(strip(m.defaultEditor.render(80)[1]!)).toContain(INPUT_PLACEHOLDER);
    m.session.isStreaming = true;
    expect(strip(m.defaultEditor.render(80)[1]!)).toContain(STEER_PLACEHOLDER);
  });

  test("a user prompt loses its blank padding rows and keeps pi's prompt-zone codes on the new edges", async () => {
    const { trimBlankEdges, installCompactUserMessages } = await import("../src/footer-align");
    const S = "\x1b]133;A\x07", E = "\x1b]133;B\x07\x1b]133;C\x07";
    const band = (t: string) => `\x1b[48;5;236m${t}\x1b[49m`;
    expect(trimBlankEdges([S + band("   "), band(" hi "), band(" two "), E + band("   ")])).toEqual([S + band(" hi "), E + band(" two ")]);
    expect(trimBlankEdges([S + "", " hi", E + " "])).toEqual([S + E + " hi"]); // the prompt-start code leads the row
    expect(trimBlankEdges(["a", "b"])).toEqual(["a", "b"]);
    expect(trimBlankEdges(["", ""])).toEqual(["", ""]); // all blank: left alone
    class Fake { render(_w: number) { return ["", " hi", ""]; } }
    installCompactUserMessages(Fake);
    installCompactUserMessages(Fake); // once only
    expect(new Fake().render(10)).toEqual([" hi"]);
  });
});
