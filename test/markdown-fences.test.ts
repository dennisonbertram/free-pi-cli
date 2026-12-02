// Feedback #1891: a fenced code block whose fence lines are indented (by a few spaces, or
// nested under a list item) must render as a formatted code block, not as literal backtick
// lines. Renders real AssistantMessageComponents the way the TUI transcript does: pi draws a
// code block as a codeBlockBorder-styled ``` fence line, styled code lines, and a styled
// closing fence, while a fence that failed to parse survives as plain text.
import { describe, expect, test } from "bun:test";
import { AssistantMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

initTheme("dark");
const mdTheme = getMarkdownTheme();

const render = (text: string, w = 80): string[] =>
  new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never, false, undefined, "Thinking…", 1).render(w);

const plain = (lines: string[]) => lines.map((l) => stripTerminalSequences(l).trim()).filter(Boolean);

// pi always draws a code block with dim ``` border lines, even for an unindented fence, so the
// backticks themselves are not the bug signal. A fence that failed to parse is not border-styled
// and its code lines are unhighlighted. These tests therefore compare against the unindented render.
const baseline = plain(render("Steps:\n\n```js\nconst x = 1;\n```\n\nDone."));
const sameAsBaseline = (lines: string[]) => expect(plain(lines)).toEqual(baseline);

/** Counts fence lines drawn through the code-block path (border-styled) vs leaked as plain/code text. */
const fences = (lines: string[], lang = "js") => ({
  open: lines.filter((l) => l.includes(mdTheme.codeBlockBorder("```" + lang))).length,
  close: lines.filter((l) => l.includes(mdTheme.codeBlockBorder("```"))).length,
  all: lines.filter((l) => l.includes("```")).length,
});

describe("indented fenced code blocks (#1891)", () => {
  for (const n of [1, 2, 3]) {
    test(`a fence indented ${n} space${n === 1 ? "" : "s"} renders as a code block`, () => {
      const pad = " ".repeat(n);
      const lines = render(`Steps:\n\n${pad}\`\`\`js\n${pad}const x = 1;\n${pad}\`\`\`\n\nDone.`);
      const f = fences(lines);
      expect(f).toEqual({ open: 1, close: 1, all: 2 });
      sameAsBaseline(lines);
    });
  }

  test("a fence nested inside a list item renders as a code block", () => {
    const lines = render("- item\n  ```js\n  const x = 1;\n  ```");
    const f = fences(lines);
    expect(f).toEqual({ open: 1, close: 1, all: 2 });
    expect(plain(lines)).toContain("const x = 1;");
  });

  test("a fence nested inside an ordered list item renders as a code block", () => {
    const lines = render("1. step\n   ```js\n   const x = 1;\n   ```");
    const f = fences(lines);
    expect(f).toEqual({ open: 1, close: 1, all: 2 });
    expect(plain(lines)).toContain("const x = 1;");
  });

  test("mismatched fence indents (open 2, code 3, close 1) render as a code block", () => {
    const lines = render("Steps:\n\n  ```js\n   const x = 1;\n ```\n\nDone.");
    expect(fences(lines)).toEqual({ open: 1, close: 1, all: 2 });
    sameAsBaseline(lines);
  });

  test("an unindented fence still renders as before", () => {
    const lines = render("Steps:\n\n```js\nconst x = 1;\n```\n\nDone.");
    const f = fences(lines);
    expect(f).toEqual({ open: 1, close: 1, all: 2 });
    expect(plain(lines)).toContain("const x = 1;");
  });

  test("a fence indented four or more spaces stays an indented code block", () => {
    // CommonMark: a fence may be indented at most three spaces relative to its container;
    // deeper indentation is an indented code block and the fence text is literal content.
    const lines = render("Steps:\n\n    ```js\n    const x = 1;\n    ```");
    expect(fences(lines).open).toBe(0);
    expect(plain(lines).some((l) => l.includes("```js"))).toBe(true);
  });
});
