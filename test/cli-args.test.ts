import { describe, expect, test } from "bun:test";
import { HELP_TEXT, parseAttributionFlags, parseCliArgs, parseModelFlag, versionLine } from "../src/cli-args";
import { CLI_VERSION } from "../src/version";
import { parseResumeFlags } from "../src/resume-on-launch";

describe("parseCliArgs — local command dispatch", () => {
  test("no args -> run (the agent flow, unchanged default)", () => {
    expect(parseCliArgs([])).toEqual({ kind: "run" });
  });

  test.each([["--help"], ["-h"], ["help"]])("%s -> help", (arg) => {
    expect(parseCliArgs([arg])).toEqual({ kind: "help" });
  });

  test.each([["--version"], ["-v"]])("%s -> version", (arg) => {
    expect(parseCliArgs([arg])).toEqual({ kind: "version" });
  });

  test("mcp passes every following argument through untouched", () => {
    expect(parseCliArgs(["mcp"])).toEqual({ kind: "mcp", args: [] });
    expect(parseCliArgs(["mcp", "add", "x", "--", "cmd", "a", "b"])).toEqual({
      kind: "mcp",
      args: ["add", "x", "--", "cmd", "a", "b"],
    });
    expect(parseCliArgs(["mcp", "list", "--json"])).toEqual({ kind: "mcp", args: ["list", "--json"] });
    expect(parseCliArgs(["mcp", "--help"])).toEqual({ kind: "mcp", args: ["--help"] });
  });

  test("HELP_TEXT lists the mcp command", () => {
    expect(HELP_TEXT).toContain("free-pi-cli mcp");
  });

  test("logout -> logout", () => {
    expect(parseCliArgs(["logout"])).toEqual({ kind: "logout" });
  });

  test("unrecognized first arg -> unknown (a typo must not silently start a token-burning agent session)", () => {
    expect(parseCliArgs(["loguot"])).toEqual({ kind: "unknown", arg: "loguot" });
  });

  test("trailing args after a valid command -> unknown, reporting the extra arg", () => {
    expect(parseCliArgs(["logout", "--force"])).toEqual({ kind: "unknown", arg: "--force" });
  });

  test("--session <id> -> run (value validation stays in run.ts)", () => {
    expect(parseCliArgs(["--session", "abc"])).toEqual({ kind: "run" });
  });

  test("bare --session -> run so run.ts prints its own missing-value message", () => {
    expect(parseCliArgs(["--session"])).toEqual({ kind: "run" });
  });

  test("--session <id> with extra trailing args -> unknown", () => {
    expect(parseCliArgs(["--session", "a", "b"])).toEqual({ kind: "unknown", arg: "b" });
  });

  test("--ref / --src are run flags", () => {
    expect(parseCliArgs(["--ref", "Abcd1234"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--src", "campus"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--session", "s1", "--ref", "Abcd1234"])).toEqual({ kind: "run" });
  });
});

describe("--model", () => {
  test("is a run flag (space or =), alone or with other run flags", () => {
    expect(parseCliArgs(["--model", "savant-1.4"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--model=savant-1.4", "--new"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--src", "x", "--model", "savant-1.4"])).toEqual({ kind: "run" });
  });
  test("parseModelFlag reads the id; a missing value is requested with no id", () => {
    expect(parseModelFlag(["--model", "savant-1.4"])).toEqual({ requested: true, id: "savant-1.4" });
    expect(parseModelFlag(["--new", "--model=savant-1.4"])).toEqual({ requested: true, id: "savant-1.4" });
    expect(parseModelFlag(["--model"])).toEqual({ requested: true, id: undefined });
    expect(parseModelFlag(["--model", "--new"])).toEqual({ requested: true, id: undefined });
    expect(parseModelFlag(["--new"])).toEqual({ requested: false, id: undefined });
  });
  test("HELP_TEXT lists it", () => expect(HELP_TEXT).toContain("--model <id>"));
  test("its value is not a positional prompt (a prompt would skip the interactive sign-in)", () => {
    expect(parseResumeFlags(["node", "cli", "--model", "savant-1.4"]).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "cli", "--model=savant-1.4"]).hasPrompt).toBe(false);
  });
});

describe("parseAttributionFlags", () => {
  test("reads --ref / --src and env fallbacks", () => {
    expect(parseAttributionFlags(["--ref", "Abcd1234", "--src", "campus"])).toEqual({
      referralCode: "abcd1234",
      signupSrc: "campus",
    });
    expect(parseAttributionFlags([], { FREEPI_REF: "Abcd1234", FREEPI_SRC: "twitter" })).toEqual({
      referralCode: "abcd1234",
      signupSrc: "twitter",
    });
    expect(parseAttributionFlags(["--ref"])).toEqual({ error: "Missing value for --ref" });
    expect(parseAttributionFlags(["--ref", "ab"])).toEqual({ error: "Invalid --ref value" });
  });
});

describe("help/version text", () => {
  test("help documents every command and the env overrides", () => {
    for (const needle of ["logout", "--session", "-c, --continue", "--new", "--version", "--help", "FREEPI_BASE_URL", "FREEPI_NO_AUTO_UPDATE", "FREEPI_HERDR=0"]) {
      expect(HELP_TEXT).toContain(needle);
    }
  });

  test("version line carries the real CLI_VERSION", () => {
    expect(versionLine()).toBe(`free-pi-cli ${CLI_VERSION}`);
  });
});
