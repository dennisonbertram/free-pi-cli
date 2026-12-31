import { describe, expect, test } from "bun:test";
import { CONSENT_TEXT, CONSENT_VERSION, NON_INTERACTIVE_CONSENT_TEXT, parseConsentAnswer } from "../src/consent";
import { promptConsent, type ConsentPromptDeps } from "../src/prompt";

function recorder(overrides: Partial<ConsentPromptDeps> = {}) {
  const logs: string[] = [];
  let asked = 0;
  const deps: ConsentPromptDeps = {
    stdinIsTTY: true,
    log: (m) => logs.push(m),
    askLine: async () => {
      asked++;
      return "y";
    },
    ...overrides,
  };
  return { deps, logs, asked: () => asked };
}

describe("promptConsent — non-TTY stdin declines instead of hanging", () => {
  test("stdin not a TTY -> false, readline never touched (its question promise never settles on piped EOF)", async () => {
    const { deps, logs, asked } = recorder({ stdinIsTTY: false });
    expect(await promptConsent(deps)).toBe(false);
    expect(asked()).toBe(0);
    // The one message explains what to do; the full consent screen is not
    // dumped into a log nobody can answer.
    expect(logs).toEqual([NON_INTERACTIVE_CONSENT_TEXT]);
  });

  test("the non-TTY message tells the user the interactive way forward", () => {
    expect(NON_INTERACTIVE_CONSENT_TEXT).toContain("npx -y free-pi-cli@latest");
    expect(NON_INTERACTIVE_CONSENT_TEXT).toContain("terminal");
  });
});

describe("promptConsent — interactive path unchanged", () => {
  test("shows the consent screen, then the answer decides: y -> true", async () => {
    const { deps, logs } = recorder({ askLine: async () => "y" });
    expect(await promptConsent(deps)).toBe(true);
    expect(logs).toEqual([CONSENT_TEXT]);
  });

  test("n -> false; empty (just Enter) -> false — decline stays the default", async () => {
    expect(await promptConsent(recorder({ askLine: async () => "n" }).deps)).toBe(false);
    expect(await promptConsent(recorder({ askLine: async () => "" }).deps)).toBe(false);
  });
});

describe("CONSENT_VERSION and CONSENT_TEXT (short screen; version stays 4)", () => {
  test("version is 4", () => {
    expect(CONSENT_VERSION).toBe("4");
  });

  test("is the plain four-line screen: free in exchange for ads and training, consenting to Terms and Privacy Policy", () => {
    expect(CONSENT_TEXT).toBe(
      [
        "Freepi is free. In exchange, we show you ads and may train on your data.",
        "By using Freepi, you consent to our Terms of Service and Privacy Policy. If you don't, don't use it.",
        "You must be at least 13 in the US, 16 in the EEA/UK, or 18 elsewhere.",
        "Terms: https://freepi.ai/terms   Privacy: https://freepi.ai/privacy",
      ].join("\n"),
    );
    // No promise about what a decline sends: the version check runs before consent.
    expect(CONSENT_TEXT).not.toContain("nothing else is sent");
  });
});

describe("parseConsentAnswer — decline is the default (previously untested)", () => {
  test.each([["y"], ["Y"], ["yes"], ["YES"], ["  y  "], ["Yes"]])("%p -> accept", (answer) => {
    expect(parseConsentAnswer(answer)).toBe(true);
  });

  test.each([[""], ["n"], ["no"], ["yep"], ["y u asking"], ["true"], ["1"]])("%p -> decline", (answer) => {
    expect(parseConsentAnswer(answer)).toBe(false);
  });
});
