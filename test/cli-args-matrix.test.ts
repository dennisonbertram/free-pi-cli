// Unified CLI-argument matrix test. Locks down the contract across parseCliArgs,
// parseResumeFlags, parseAttributionFlags, parseModelFlag, parseRedeemFlag, and
// parseImportFlag before unifying or extending argument parsing.
import { describe, expect, test } from "bun:test";
import {
  parseAttributionFlags,
  parseCliArgs,
  parseImportFlag,
  parseModelFlag,
  parseRedeemFlag,
} from "../src/cli-args";
import { parseResumeFlags } from "../src/resume-on-launch";
import { argvWithSession } from "../src/update-resume-on-426";

describe("parseCliArgs — full command & flag matrix", () => {
  test.each<[string[], ReturnType<typeof parseCliArgs>]>([
    [[], { kind: "run" }],
    [["--help"], { kind: "help" }],
    [["-h"], { kind: "help" }],
    [["help"], { kind: "help" }],
    [["--version"], { kind: "version" }],
    [["-v"], { kind: "version" }],
    [["logout"], { kind: "logout" }],
    [["mcp"], { kind: "mcp", args: [] }],
    [["mcp", "add", "srv", "--", "npx", "foo"], { kind: "mcp", args: ["add", "srv", "--", "npx", "foo"] }],
    [["-c"], { kind: "run" }],
    [["--continue"], { kind: "run" }],
    [["--resume"], { kind: "run" }],
    [["--new"], { kind: "run" }],
    [["--device-login"], { kind: "run" }],
    [["--session", "s-123"], { kind: "run" }],
    [["--session=s-123"], { kind: "run" }],
    [["--session="], { kind: "run" }],
    [["--import"], { kind: "run" }],
    [["--import", "claude"], { kind: "run" }],
    [["--import", "codex"], { kind: "run" }],
    [["--import", "opencode"], { kind: "run" }],
    [["--import=claude"], { kind: "run" }],
    [["--import=codex"], { kind: "run" }],
    [["--import=opencode"], { kind: "run" }],
    [["--model", "savant-1.4"], { kind: "run" }],
    [["--model=savant-1.4"], { kind: "run" }],
    [["--model="], { kind: "run" }],
    [["--redeem", "FREEPI-ABCD"], { kind: "run" }],
    [["--redeem=FREEPI-ABCD"], { kind: "run" }],
    [["--ref", "Abcd1234"], { kind: "run" }],
    [["--ref=Abcd1234"], { kind: "run" }],
    [["--ref=!!"], { kind: "run" }],
    [["--src", "twitter"], { kind: "run" }],
    [["--src=twitter"], { kind: "run" }],
    // Single-dash values after value flags are consumed as values (not startsWith("--"))
    [["--model", "-h"], { kind: "run" }],
    [["--session", "-h"], { kind: "run" }],
    // Combined flags in mixed orders
    [["--new", "--model=savant-1.4", "--redeem", "FREEPI-1234", "--device-login"], { kind: "run" }],
    [["-c", "--ref=Abcd1234", "--src", "campus"], { kind: "run" }],
    [["-c", "--session", "s-123"], { kind: "run" }],
    [["-c", "--new"], { kind: "run" }],
    [["--continue", "--ref=Abcd1234", "--src", "campus"], { kind: "run" }],
    [["--import", "opencode", "--model", "flash"], { kind: "run" }],
    // Unknown / rejected inputs
    [["loguot"], { kind: "unknown", arg: "loguot" }],
    [["--unknown-flag"], { kind: "unknown", arg: "--unknown-flag" }],
    [["--session", ""], { kind: "unknown", arg: "" }],
    [["--new", "--help"], { kind: "unknown", arg: "--help" }],
    [["--import", "cursor"], { kind: "unknown", arg: "cursor" }],
    [["--import=cursor"], { kind: "unknown", arg: "--import=cursor" }],
    [["logout", "extra"], { kind: "unknown", arg: "extra" }],
    [["--version", "extra"], { kind: "unknown", arg: "extra" }],
    [["--help", "extra"], { kind: "unknown", arg: "extra" }],
    [["-p", "fix tests"], { kind: "run" }],
    [["--print", "fix tests"], { kind: "run" }],
    [["--print=fix tests"], { kind: "run" }],
    [["-p=fix tests"], { kind: "run" }],
    [["-p", "-"], { kind: "run" }],
    [["-p", "fix tests", "--json"], { kind: "run" }],
    [["--json"], { kind: "run" }],
    [["-p"], { kind: "run" }],
    [["explain this repo"], { kind: "unknown", arg: "explain this repo" }],
  ])("parseCliArgs(%j) -> %j", (argv, expected) => {
    expect(parseCliArgs(argv)).toEqual(expected);
  });
});

describe("parseCliArgs <-> parseResumeFlags parity", () => {
  // Every valid run-flag combination accepted by parseCliArgs must NEVER be misclassified
  // as a positional prompt by parseResumeFlags (both with node/script prefix and bare).
  test.each<[string[]]>([
    [["-c"]],
    [["--continue"]],
    [["--resume"]],
    [["--new"]],
    [["--device-login"]],
    [["--session", "abc"]],
    [["--session=abc"]],
    [["--import"]],
    [["--import", "claude"]],
    [["--import", "codex"]],
    [["--import", "opencode"]],
    [["--import=claude"]],
    [["--import=codex"]],
    [["--import=opencode"]],
    [["--model", "savant-1.4"]],
    [["--model=savant-1.4"]],
    [["--redeem", "FREEPI-1234"]],
    [["--redeem=FREEPI-1234"]],
    [["--ref", "Abcd1234"]],
    [["--ref=Abcd1234"]],
    [["--src", "twitter"]],
    [["--src=twitter"]],
    [["--new", "--model", "savant-1.4", "--redeem", "CODE", "--ref", "Abcd1234", "--src", "x", "--device-login"]],
  ])("run flags %j have hasPrompt === false (prefixed and bare)", (flags) => {
    expect(parseCliArgs(flags)).toEqual({ kind: "run" });
    expect(parseResumeFlags(["node", "free-pi-cli", ...flags]).hasPrompt).toBe(false);
    expect(parseResumeFlags(flags).hasPrompt).toBe(false);
  });
});

describe("launcher prefix parity for normal startup and update recovery", () => {
  const cases: {
    label: string;
    original: string[];
    flags: ReturnType<typeof parseResumeFlags>;
    rewritten: string[];
  }[] = [
    {
      label: "bare argv with --continue",
      original: ["--session", "old", "--model", "flash", "--import", "claude", "--continue", "prompt"],
      flags: { session: "old", sessionError: undefined, continueLast: true, startNew: false, hasPrompt: true },
      rewritten: ["--model", "flash", "--import", "claude", "prompt", "--session", "resume-42"],
    },
    {
      label: "Unix Node with --resume and inline values",
      original: ["/usr/local/bin/node", "/opt/freepi/cli.js", "--session=old", "--model=flash", "--import=claude", "--resume", "prompt"],
      flags: { session: "old", sessionError: undefined, continueLast: true, startNew: false, hasPrompt: true },
      rewritten: ["--model=flash", "--import=claude", "prompt", "--session", "resume-42"],
    },
    {
      label: "Unix Bun with --new and space values",
      original: ["/opt/homebrew/bin/bun", "/opt/freepi/cli.js", "--session", "old", "--model", "flash", "--import", "codex", "--new", "prompt"],
      flags: { session: "old", sessionError: undefined, continueLast: false, startNew: true, hasPrompt: true },
      rewritten: ["--model", "flash", "--import", "codex", "prompt", "--session", "resume-42"],
    },
    {
      label: "mixed-case Windows Node with inline session and --continue",
      original: ["C:\\Tools\\NoDe.ExE", "C:\\Freepi\\cli.js", "--session=old", "--model=flash", "--import=opencode", "--continue", "prompt"],
      flags: { session: "old", sessionError: undefined, continueLast: true, startNew: false, hasPrompt: true },
      rewritten: ["--model=flash", "--import=opencode", "prompt", "--session", "resume-42"],
    },
    {
      label: "mixed-case Windows Bun with -c and no prompt",
      original: ["D:\\Tools\\BuN.eXe", "D:\\Freepi\\cli.js", "-c", "--model", "flash", "--import", "codex", "--session=old"],
      flags: { session: "old", sessionError: undefined, continueLast: true, startNew: false, hasPrompt: false },
      rewritten: ["--model", "flash", "--import", "codex", "--session", "resume-42"],
    },
  ];
  test.each(cases)("parses and rewrites $label arguments consistently", ({ original, flags, rewritten }) => {
    const originalSnapshot = original.slice();
    expect(parseResumeFlags(original)).toEqual(flags);
    expect(argvWithSession(original, "resume-42")).toEqual(rewritten);
    expect(original).toEqual(originalSnapshot);
  });

  test("missing old session value leaves the following option available and replaces once", () => {
    const original = ["node", "cli.js", "--session", "--new", "--model", "flash", "--import", "opencode"];
    const originalSnapshot = original.slice();
    expect(parseResumeFlags(original)).toEqual({
      session: undefined,
      sessionError: "Missing value for --session",
      continueLast: false,
      startNew: true,
      hasPrompt: false,
    });
    expect(argvWithSession(original, "resume-42")).toEqual([
      "--model", "flash", "--import", "opencode", "--session", "resume-42",
    ]);
    expect(original).toEqual(originalSnapshot);
  });
});

describe("individual flag parsers — edge cases & duplicate precedence", () => {
  test("parseResumeFlags reports missing --session value in both forms", () => {
    expect(parseResumeFlags(["node", "cli", "--session"]).sessionError).toBe("Missing value for --session");
    expect(parseResumeFlags(["node", "cli", "--session", "--new"]).sessionError).toBe("Missing value for --session");
    expect(parseResumeFlags(["node", "cli", "--session="]).sessionError).toBe("Missing value for --session");
  });

  test("parseRedeemFlag handles space, =, missing value, and first-wins on duplicates", () => {
    expect(parseRedeemFlag(["--redeem", "CODE-1"])).toEqual({ requested: true, code: "CODE-1" });
    expect(parseRedeemFlag(["--redeem=CODE-1"])).toEqual({ requested: true, code: "CODE-1" });
    expect(parseRedeemFlag(["--redeem"])).toEqual({ requested: true, code: undefined });
    expect(parseRedeemFlag(["--redeem", "--new"])).toEqual({ requested: true, code: undefined });
    expect(parseRedeemFlag(["--redeem="])).toEqual({ requested: true, code: undefined });
    expect(parseRedeemFlag(["--new"])).toEqual({ requested: false, code: undefined });
    expect(parseRedeemFlag(["--redeem", "FIRST", "--redeem", "SECOND"])).toEqual({ requested: true, code: "FIRST" });
  });

  test("parseImportFlag handles bare, space, =, and first-wins on duplicates", () => {
    expect(parseImportFlag(["--import"])).toEqual({ requested: true, source: undefined });
    expect(parseImportFlag(["--import", "claude"])).toEqual({ requested: true, source: "claude" });
    expect(parseImportFlag(["--import", "codex"])).toEqual({ requested: true, source: "codex" });
    expect(parseImportFlag(["--import", "opencode"])).toEqual({ requested: true, source: "opencode" });
    expect(parseImportFlag(["--import=opencode"])).toEqual({ requested: true, source: "opencode" });
    expect(parseImportFlag(["--import", "--new"])).toEqual({ requested: true, source: undefined });
    expect(parseImportFlag([])).toEqual({ requested: false, source: undefined });
    expect(parseImportFlag(["--import=claude", "--import=codex"])).toEqual({ requested: true, source: "claude" });
  });

  test("parseModelFlag handles space, =, missing value, and first-wins on duplicates", () => {
    expect(parseModelFlag(["--model", "flash"])).toEqual({ requested: true, id: "flash" });
    expect(parseModelFlag(["--model=flash"])).toEqual({ requested: true, id: "flash" });
    expect(parseModelFlag(["--model="])).toEqual({ requested: true, id: undefined });
    expect(parseModelFlag(["--model", "first", "--model", "second"])).toEqual({ requested: true, id: "first" });
  });

  test("parseAttributionFlags validates explicit flags, ignores junk env, and last-wins on duplicates", () => {
    expect(parseAttributionFlags(["--ref=Abcd1234", "--src=blog"])).toEqual({
      referralCode: "abcd1234",
      signupSrc: "blog",
    });
    expect(parseAttributionFlags(["--ref=Abcd1234", "--ref=Wxyz5678", "--src=a", "--src=b"])).toEqual({
      referralCode: "wxyz5678",
      signupSrc: "b",
    });
    expect(parseAttributionFlags(["--src"])).toEqual({ error: "Missing value for --src" });
    expect(parseAttributionFlags([], { FREEPI_REF: "!!", FREEPI_SRC: "   " })).toEqual({
      referralCode: undefined,
      signupSrc: undefined,
    });
  });
});
