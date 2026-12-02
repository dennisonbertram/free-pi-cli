import { describe, expect, test } from "bun:test";
import { parseResumeFlags } from "../src/resume-on-launch";
import { redeemCode } from "../src/redeem-tool";

describe("redeem regression", () => {
  test("`--redeem CODE` does not make the code look like a typed prompt (that would skip the resume offer and first-task hint)", () => {
    const argv = ["node", "free-pi-cli", "--redeem", "FREEPI-ABCD-2345"];
    expect(parseResumeFlags(argv).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "free-pi-cli", "--redeem=FREEPI-ABCD-2345"]).hasPrompt).toBe(false);
    expect(parseResumeFlags(["node", "free-pi-cli", "FREEPI-ABCD-2345"]).hasPrompt).toBe(true);
  });

  test("a success body missing the numbers is not reported as success", async () => {
    const fetchImpl = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
    const r = await redeemCode({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl }, "FREEPI-ABCD-2345");
    expect(r.text).not.toContain("Added");
    expect(r.type).toBe("error");
  });

  test("an unknown error code from the server is not shown as a friendly refusal", async () => {
    const fetchImpl = (async () => Response.json({ code: "internal_error", message: "stack trace here" }, { status: 500 })) as unknown as typeof fetch;
    const r = await redeemCode({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl }, "FREEPI-ABCD-2345");
    expect(r.text).not.toContain("stack trace");
    expect(r.type).toBe("error");
  });

  test("a not_redeemable refusal (blocked account) is shown as a calm warning with the server's words", async () => {
    const fetchImpl = (async () =>
      Response.json({ code: "not_redeemable", message: "This code can't be redeemed on this account." }, { status: 403 })) as unknown as typeof fetch;
    const r = await redeemCode({ baseUrl: "https://api.test", getToken: () => "t", fetchImpl }, "FREEPI-ABCD-2345");
    expect(r).toEqual({ text: "This code can't be redeemed on this account.", type: "warning" });
  });
});
