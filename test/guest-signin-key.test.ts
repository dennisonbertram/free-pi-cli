import { describe, expect, test } from "bun:test";
import { GUEST_SIGNIN_PROMPT, parseGuestSigninKey } from "../src/run";

describe("parseGuestSigninKey", () => {
  test("Enter signs in, a bare Esc keeps the guest, Ctrl-C aborts, other keys are ignored", () => {
    expect(parseGuestSigninKey("\r")).toBe("signin");
    expect(parseGuestSigninKey("\n")).toBe("signin");
    expect(parseGuestSigninKey("\x1b")).toBe("guest");
    expect(parseGuestSigninKey("\x03")).toBe("aborted");
    expect(parseGuestSigninKey("x")).toBeUndefined();
    expect(parseGuestSigninKey("\x1b[A")).toBeUndefined();
  });

  test("the prompt text offers Enter for GitHub and Esc for guest", () => {
    expect(GUEST_SIGNIN_PROMPT).toBe(
      "You're using free-pi as a guest. Sign in on freepi.ai. GitHub recommended: accounts with GitHub history get the larger daily allowance. Google or email work too.\nPress Enter to sign in, or Esc to keep going as a guest.",
    );
  });
});
