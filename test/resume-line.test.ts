import { describe, expect, test } from "bun:test";
import { brandProcessTitle, patchResumeLine, reportHerdrDisplayName, rewriteResumeLine, rewriteTerminalTitle, type WritableLike } from "../src/resume-line";

describe("rewriteResumeLine", () => {
  test("rebrands pi's plain resume line", () => {
    expect(rewriteResumeLine("To resume this session: pi --session abc-123\n")).toBe(
      "To resume this session: npx -y free-pi-cli@latest --session abc-123\n",
    );
  });

  test("drops a plain --session-dir (free-pi derives it from the cwd and rejects the flag)", () => {
    const line = "To resume this session: pi --session-dir /home/u/.free-pi/agent/sessions/--proj-- --session abc-123\n";
    expect(rewriteResumeLine(line)).toBe("To resume this session: npx -y free-pi-cli@latest --session abc-123\n");
  });

  test("drops a quoted --session-dir, including embedded quotes", () => {
    const spaced = "To resume this session: pi --session-dir '/tmp/my sessions' --session abc-123\n";
    expect(rewriteResumeLine(spaced)).toBe("To resume this session: npx -y free-pi-cli@latest --session abc-123\n");
    const quoted = "To resume this session: pi --session-dir '/tmp/it'\\''s here' --session abc-123\n";
    expect(rewriteResumeLine(quoted)).toBe("To resume this session: npx -y free-pi-cli@latest --session abc-123\n");
  });

  test("drops --session-dir behind pi's dim ANSI label", () => {
    const styled = "\u001b[2mTo resume this session:\u001b[22m pi --session-dir '/a b' --session abc\n";
    expect(rewriteResumeLine(styled)).toBe("\u001b[2mTo resume this session:\u001b[22m npx -y free-pi-cli@latest --session abc\n");
  });

  test("rewrites through the dim ANSI styling pi wraps the label in", () => {
    const styled = "\u001b[2mTo resume this session:\u001b[22m pi --session abc-123\n";
    expect(rewriteResumeLine(styled)).toContain("npx -y free-pi-cli@latest --session abc-123");
    expect(rewriteResumeLine(styled)).not.toMatch(/:\[22m pi /);
  });

  test("leaves an unrelated chunk byte-identical", () => {
    const chunk = "some other output mentioning pi and a session\n";
    expect(rewriteResumeLine(chunk)).toBe(chunk);
  });

  test("never rewrites a bare 'pi' elsewhere in a resume-line chunk", () => {
    // The word must directly follow the label to be treated as the command.
    const chunk = "To resume this session: pi --session x\nlater: pi is the harness\n";
    expect(rewriteResumeLine(chunk)).toBe(
      "To resume this session: npx -y free-pi-cli@latest --session x\nlater: pi is the harness\n",
    );
  });
});

describe("patchResumeLine", () => {
  function fakeStream(): { stream: WritableLike; written: (string | Uint8Array)[] } {
    const written: (string | Uint8Array)[] = [];
    const stream: WritableLike = {
      write(chunk: string | Uint8Array): boolean {
        written.push(chunk);
        return true;
      },
    };
    return { stream, written };
  }

  test("rewrites the resume line on the way through", () => {
    const { stream, written } = fakeStream();
    patchResumeLine(stream);
    stream.write("To resume this session: pi --session abc\n");
    expect(written[0]).toBe("To resume this session: npx -y free-pi-cli@latest --session abc\n");
  });

  test("passes non-string chunks through untouched (never corrupts TUI bytes)", () => {
    const { stream, written } = fakeStream();
    patchResumeLine(stream);
    const bytes = new Uint8Array([0x1b, 0x5b, 0x32, 0x4a]);
    stream.write(bytes);
    expect(written[0]).toBe(bytes);
  });

  test("restore() puts the original write back", () => {
    const { stream, written } = fakeStream();
    const restore = patchResumeLine(stream);
    restore();
    stream.write("To resume this session: pi --session abc\n");
    expect(written[0]).toBe("To resume this session: pi --session abc\n");
  });
});

describe("terminal and process title", () => {
  test("rewrites pi's OSC title name, with and without a session name", () => {
    expect(rewriteTerminalTitle("\u001b]0;π - proj\u0007")).toBe("\u001b]0;free-pi - proj\u0007");
    expect(rewriteTerminalTitle("\u001b]0;π - chat - proj\u0007")).toBe("\u001b]0;free-pi - chat - proj\u0007");
    expect(rewriteTerminalTitle("plain π text")).toBe("plain π text");
  });

  test("the patched stream rewrites the title write", () => {
    const written: (string | Uint8Array)[] = [];
    const stream: WritableLike = { write: (c) => (written.push(c), true) };
    patchResumeLine(stream);
    stream.write("\u001b]0;π - proj\u0007");
    expect(written[0]).toBe("\u001b]0;free-pi - proj\u0007");
  });

  test("brandProcessTitle sets the title to free-pi", () => {
    const proc = { title: "node" };
    brandProcessTitle(proc);
    expect(proc.title).toBe("free-pi");
  });
});

test("rewriteTerminalTitle only rewrites pi's own title prefix", () => {
  expect(rewriteTerminalTitle("\u001b]0;πx - proj\u0007")).toBe("\u001b]0;πx - proj\u0007");
  expect(rewriteTerminalTitle("\u001b]0;π\u0007")).toBe("\u001b]0;π\u0007");
  expect(rewriteTerminalTitle("\u001b]0;π - proj\u0007")).toBe("\u001b]0;free-pi - proj\u0007");
});

describe("reportHerdrDisplayName", () => {
  const inHerdr = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: "/bin/herdr" };

  test("reports free-pi as the pane's display name inside herdr", () => {
    const calls: [string, string[]][] = [];
    reportHerdrDisplayName(inHerdr, (b, a) => calls.push([b, a]));
    expect(calls).toEqual([["/bin/herdr", ["pane", "report-metadata", "w1:p1", "--source", "free-pi", "--display-agent", "free-pi"]]]);
  });

  test("does nothing outside herdr or with missing variables", () => {
    const run = () => {
      throw new Error("must not run");
    };
    reportHerdrDisplayName({}, run);
    reportHerdrDisplayName({ ...inHerdr, HERDR_ENV: "0" }, run);
    reportHerdrDisplayName({ ...inHerdr, HERDR_BIN_PATH: "" }, run);
  });

  test("swallows a failing spawn", () => {
    expect(() =>
      reportHerdrDisplayName(inHerdr, () => {
        throw new Error("ENOENT");
      }),
    ).not.toThrow();
  });
});
