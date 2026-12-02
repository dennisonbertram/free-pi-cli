import { describe, expect, test } from "bun:test";
import { CONSENT_TEXT, CONSENT_PROMPT } from "../src/consent";
import { INTRO_TEXT } from "../src/onboarding";
import { PROJECT_TRUST_PROMPT } from "../src/project-trust";
import { styleConsent, styleIntro, styleYesNo } from "../src/prelaunch-style";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("prelaunch styling", () => {
  test("color off: terms and prompts are the exact original text", () => {
    expect(styleConsent(CONSENT_TEXT, false)).toBe(CONSENT_TEXT);
    expect(styleYesNo(CONSENT_PROMPT, false)).toBe(CONSENT_PROMPT);
    expect(styleYesNo(PROJECT_TRUST_PROMPT, false)).toBe(PROJECT_TRUST_PROMPT);
    expect(styleIntro(INTRO_TEXT, false).replace(/\s+/g, " ")).toBe(INTRO_TEXT);
  });

  test("color on: ANSI codes appear and stripping them leaves the original words", () => {
    const c = styleConsent(CONSENT_TEXT, true);
    expect(c).toContain("\x1b[");
    expect(strip(c)).toBe(`›π free-pi\n${CONSENT_TEXT}`);
    expect(strip(styleYesNo(CONSENT_PROMPT, true))).toBe(CONSENT_PROMPT);
    expect(strip(styleYesNo(PROJECT_TRUST_PROMPT, true))).toBe(PROJECT_TRUST_PROMPT);
    const i = styleIntro(INTRO_TEXT, true);
    expect(i).toContain("\x1b[");
    expect(strip(i).replace(/\s+/g, " ")).toBe(INTRO_TEXT);
    expect(i.split("\n")).toHaveLength(2);
  });
});
