import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearAttribution,
  loadAttribution,
  mergeAttribution,
  saveAttribution,
} from "../src/attribution";
import { parseReferralCode, parseSignupSrc } from "@freepi/shared";

describe("parseSignupSrc / parseReferralCode", () => {
  test("accepts the same contract as the sign-up tracking and referral work", () => {
    expect(parseSignupSrc("campus-cs")).toBe("campus-cs");
    expect(parseSignupSrc("not valid")).toBeUndefined();
    expect(parseReferralCode("Abcd1234")).toBe("abcd1234");
    expect(parseReferralCode("ab")).toBeUndefined();
  });
});

describe("attribution store", () => {
  test("first-touch merge and load/save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-attr-"));
    const path = join(dir, "attribution.json");
    await saveAttribution(path, { signup_src: "twitter", referral_code: "Friend99" });
    await saveAttribution(path, { signup_src: "later", referral_code: "other99" });
    expect(await loadAttribution(path)).toEqual({
      signup_src: "twitter",
      referral_code: "friend99",
    });
    expect(mergeAttribution({ signup_src: "cli" }, { referral_code: "abcd12" })).toEqual({
      signup_src: "cli",
      referral_code: "abcd12",
    });
    await clearAttribution(path);
    expect(await loadAttribution(path)).toEqual({});
  });
});
