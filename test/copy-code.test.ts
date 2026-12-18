import { describe, expect, test } from "bun:test";
import { createFreePiCommandsExtension } from "../src/commands";
import { copyCode, extractCodeBlocks, extractCodeBlocksWithMeta, formatCodeBlockOption } from "../src/copy-code";

function msg(role: string, content: unknown) {
  return { id: "e", type: "message", message: { role, content } };
}

function assistant(content: unknown) {
  return msg("assistant", content);
}

function copyCtx(
  branch: unknown[] = [],
  idle = true,
  selectImpl?: (title: string, options: string[]) => Promise<string | undefined>,
) {
  const notes: Array<{ msg: string; type?: string }> = [];
  const copied: string[] = [];
  const ctx = {
    ui: {
      notify: (msg: string, type?: "info" | "warning" | "error") => notes.push({ msg, type }),
      ...(selectImpl ? { select: selectImpl } : {}),
    },
    sessionManager: { getBranch: () => branch },
    isIdle: () => idle,
  };
  return { ctx, notes, copied, copy: async (t: string) => void copied.push(t) };
}

describe("extractCodeBlocks", () => {
  test("pulls fenced contents verbatim — no fences, borders or padding", () => {
    const branch = [
      assistant([{ type: "text", text: "Here you go:\n```ts\nconst x = 1;\n  indented();\n```\nDone." }]),
    ];
    expect(extractCodeBlocks(branch)).toEqual(["const x = 1;\n  indented();"]);
  });

  test("finds several blocks across messages, oldest first; ignores non-message entries", () => {
    const branch = [
      { type: "custom", customType: "ad" },
      assistant([{ type: "text", text: "```\nfirst\n```" }]),
      assistant("string content:\n```py\nsecond\n```"),
      assistant([{ type: "text", text: "tail\n```\nthird\n```" }]),
    ];
    expect(extractCodeBlocks(branch)).toEqual(["first", "second", "third"]);
  });

  test("only assistant messages count — user, system and tool-result text is skipped", () => {
    const branch = [
      msg("user", [{ type: "text", text: "```\nuserCode();\n```" }]),
      msg("user", "user string:\n```\nuserString();\n```"),
      { id: "s", type: "message", message: { role: "system", content: "```\nsysCode();\n```" } },
      msg("toolResult", [{ type: "text", text: "```\ntoolOut();\n```" }]),
      assistant([{ type: "text", text: "```\nkept();\n```" }]),
    ];
    expect(extractCodeBlocks(branch)).toEqual(["kept();"]);
  });

  test("non-text assistant parts are skipped (thinking, tool calls)", () => {
    const branch = [
      assistant([
        { type: "thinking", thinking: "```\nthought();\n```" },
        { type: "toolCall", name: "bash", arguments: { command: "```\ntoolCode();\n```" } },
        { type: "text", text: "```\nreal();\n```" },
      ]),
    ];
    expect(extractCodeBlocks(branch)).toEqual(["real();"]);
  });

  test("a longer opener needs an equally long closer; inner short fences are content", () => {
    const branch = [assistant([{ type: "text", text: "````\n```js\nnested();\n```\n````" }])];
    expect(extractCodeBlocks(branch)).toEqual(["```js\nnested();\n```"]);
  });

  test("an unterminated fence still counts (mid-stream block)", () => {
    expect(extractCodeBlocks([assistant([{ type: "text", text: "```js\npartial();" }])])).toEqual(["partial();"]);
  });

  test("tilde fences behave", () => {
    expect(extractCodeBlocks([assistant([{ type: "text", text: "~~~\ntilde\n~~~" }])])).toEqual(["tilde"]);
  });

  test("fences inside blockquotes and list items are found, markdown indentation stripped", () => {
    const text =
      "> note\n> ```ts\n> quoted();\n>   indented();\n> ```\n\n- item\n  ```\n  listed();\n  ```";
    expect(extractCodeBlocks([assistant([{ type: "text", text }])])).toEqual(["quoted();\n  indented();", "listed();"]);
  });

  test("CRLF input is normalized — the block copies with LF only", () => {
    const branch = [assistant([{ type: "text", text: "intro\r\n```js\r\nexample\r\n```\r\noutro" }])];
    expect(extractCodeBlocks(branch)).toEqual(["example"]);
  });

  test("an inline triple-backtick span does not open a block", () => {
    const branch = [
      assistant([{ type: "text", text: "Before:\n```x```\n\nAfter" }]),
      assistant([{ type: "text", text: "Use ```inline``` in prose.\n```\nreal();\n```" }]),
    ];
    expect(extractCodeBlocks(branch)).toEqual(["real();"]);
  });

  test("an indented (4-space) code block is not a fenced block", () => {
    const branch = [assistant([{ type: "text", text: "para\n\n    ```\n    notFence\n    ```" }])];
    expect(extractCodeBlocks(branch)).toEqual([]);
  });
});

describe("/copy-code (copyCode)", () => {
  test("copies the newest block exactly and confirms", async () => {
    const branch = [
      assistant([{ type: "text", text: "```\nold();\n```" }]),
      assistant([{ type: "text", text: "answer:\n```\n exact;\n```" }]),
    ];
    const { ctx, notes, copied, copy } = copyCtx(branch);
    await copyCode("", ctx, copy);
    expect(copied).toEqual([" exact;"]);
    expect(notes[0]?.msg).toContain("latest code block");
  });

  test("/copy-code 2 picks the second-newest block", async () => {
    const branch = [
      assistant([{ type: "text", text: "```\nA\n```" }]),
      assistant([{ type: "text", text: "```\nB\n```\nand\n```\nC\n```" }]),
    ];
    const { ctx, copied, copy } = copyCtx(branch);
    await copyCode("2", ctx, copy);
    expect(copied).toEqual(["B"]);
  });

  test("no blocks → says so, copies nothing", async () => {
    const { ctx, notes, copied, copy } = copyCtx([assistant([{ type: "text", text: "no code" }])]);
    await copyCode("", ctx, copy);
    expect(copied).toEqual([]);
    expect(notes[0]?.msg).toContain("No code blocks");
  });

  test("out-of-range or bad N → usage line, copies nothing", async () => {
    const { ctx, notes, copied, copy } = copyCtx([assistant([{ type: "text", text: "```\nA\n```" }])]);
    await copyCode("5", ctx, copy);
    await copyCode("abc", ctx, copy);
    expect(copied).toEqual([]);
    expect(notes).toHaveLength(2);
    expect(notes[0]?.msg).toContain("Usage: /copy-code");
  });

  test("a clipboard error → one error notice, no success notice, nothing escapes", async () => {
    const { ctx, notes, copied } = copyCtx([assistant([{ type: "text", text: "```\nA\n```" }])]);
    await copyCode("", ctx, async () => {
      throw new Error("Clipboard unavailable: install `xclip` or `xsel`");
    });
    expect(copied).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.type).toBe("error");
    expect(notes[0]?.msg).toContain("Couldn't copy to the clipboard:");
    expect(notes[0]?.msg).toContain("xclip");
  });

  test("a non-Error clipboard failure still reports, never throws", async () => {
    const { ctx, notes } = copyCtx([assistant([{ type: "text", text: "```\nA\n```" }])]);
    await copyCode("", ctx, async () => {
      throw "spawn pbcopy EPIPE";
    });
    expect(notes[0]?.type).toBe("error");
    expect(notes[0]?.msg).toContain("Couldn't copy to the clipboard:");
  });

  test("agent still streaming → wait notice, copy not called, branch not read", async () => {
    let branchReads = 0;
    const notes: Array<{ msg: string; type?: string }> = [];
    const copied: string[] = [];
    const ctx = {
      ui: { notify: (msg: string, type?: "info" | "warning" | "error") => notes.push({ msg, type }) },
      sessionManager: {
        getBranch: () => {
          branchReads++;
          return [assistant([{ type: "text", text: "```\nA\n```" }])];
        },
      },
      isIdle: () => false,
    };
    await copyCode("", ctx, async (t: string) => void copied.push(t));
    expect(branchReads).toBe(0);
    expect(copied).toEqual([]);
    expect(notes).toEqual([{ msg: "Wait for the reply to finish, then run /copy-code again.", type: "info" }]);
  });

  test("the registered /copy-code handler calls through to copying", async () => {
    const cmds: Record<string, { description: string; handler: (a: string, c: unknown) => unknown }> = {};
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({
      on: () => {},
      registerCommand: (n: string, c: (typeof cmds)[string]) => (cmds[n] = c),
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    expect(cmds["copy-code"]).toBeDefined();
    const { ctx, notes } = copyCtx([assistant([{ type: "text", text: "```\nblock();\n```" }])]);
    // A no-op handler would leave notes empty. Reaching the copy path either copies
    // (success notice) or reports why not (error notice) — both prove call-through.
    await cmds["copy-code"]!.handler("", ctx);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.msg).toMatch(/copy|clipboard/i);
    expect(notes[0]!.msg).not.toContain("No code blocks");
    expect(notes[0]!.msg).not.toContain("Wait for the reply");
  });

  test("extractCodeBlocksWithMeta captures language, lineCount, and preview cleanly", () => {
    const branch = [
      assistant([{ type: "text", text: "```ts\nconst a = 1;\nconst b = 2;\n```\n```\n\n```" }]),
    ];
    const meta = extractCodeBlocksWithMeta(branch);
    expect(meta).toEqual([
      { code: "const a = 1;\nconst b = 2;", lang: "ts", lineCount: 2, preview: "const a = 1;" },
      { code: "", lang: "", lineCount: 0, preview: "(empty)" },
    ]);
    expect(formatCodeBlockOption(meta[0]!, 2)).toBe("#2 · ts (2 lines) — const a = 1;");
  });

  test("/copy-code pick lets the user select a block newest-first and copies verbatim", async () => {
    const branch = [
      assistant([{ type: "text", text: "```bash\necho old\n```" }]),
      assistant([{ type: "text", text: "```ts\nconst x = 42;\n```" }]),
    ];
    let seenOptions: string[] = [];
    const { ctx, notes, copied, copy } = copyCtx(branch, true, async (_title, options) => {
      seenOptions = options;
      return options[1]; // #2 (the older bash block)
    });
    await copyCode("pick", ctx, copy);
    expect(seenOptions).toEqual([
      "#1 · ts (1 line) — const x = 42;",
      "#2 · bash (1 line) — echo old",
    ]);
    expect(copied).toEqual(["echo old"]);
    expect(notes[0]?.msg).toContain("code block 2 (bash, 1 line)");
  });

  test("/copy-code pick copies immediately when only one block exists, and cancels silently when dismissed", async () => {
    const singleBranch = [assistant([{ type: "text", text: "```py\nprint(1)\n```" }])];
    let selectCalled = false;
    const single = copyCtx(singleBranch, true, async () => {
      selectCalled = true;
      return undefined;
    });
    await copyCode("pick", single.ctx, single.copy);
    expect(selectCalled).toBe(false);
    expect(single.copied).toEqual(["print(1)"]);

    const multiBranch = [
      assistant([{ type: "text", text: "```\nfirst\n```\n```\nsecond\n```" }]),
    ];
    const cancelled = copyCtx(multiBranch, true, async () => undefined);
    await copyCode("pick", cancelled.ctx, cancelled.copy);
    expect(cancelled.copied).toEqual([]);
    expect(cancelled.notes).toEqual([]);
  });

  test("/copy-code pick lists blocks when ui.select is unavailable", async () => {
    const branch = [assistant([{ type: "text", text: "```\na()\n```\n```\nb()\n```" }])];
    const { ctx, notes, copied, copy } = copyCtx(branch);
    await copyCode("list", ctx, copy);
    expect(copied).toEqual([]);
    expect(notes[0]?.msg).toContain("#1 · 1 line — b()");
    expect(notes[0]?.msg).toContain("/copy-code N");
  });

  test("registers alt+c (latest) and shift+ctrl+x (pick) one-keystroke shortcuts", async () => {
    const shortcuts: Record<string, { description: string; handler: (c: unknown) => unknown }> = {};
    const ext = createFreePiCommandsExtension({ baseUrl: "https://api.test", getToken: () => "t" });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({
      on: () => {},
      registerCommand: () => {},
      registerShortcut: (k: string, s: (typeof shortcuts)[string]) => (shortcuts[k] = s),
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    expect(shortcuts["alt+c"]).toBeDefined();
    expect(shortcuts["shift+ctrl+x"]).toBeDefined();

    const branch = [assistant([{ type: "text", text: "```ts\nconsole.log('one');\n```\n```ts\nconsole.log('two');\n```" }])];
    const oneKey = copyCtx(branch);
    await shortcuts["alt+c"]!.handler(oneKey.ctx);
    expect(oneKey.notes[0]?.msg).toMatch(/copy|clipboard/i);

    let pickedCalled = false;
    const picker = copyCtx(branch, true, async (_t, opts) => {
      pickedCalled = true;
      return opts[0];
    });
    await shortcuts["shift+ctrl+x"]!.handler(picker.ctx);
    expect(pickedCalled).toBe(true);
  });
});
