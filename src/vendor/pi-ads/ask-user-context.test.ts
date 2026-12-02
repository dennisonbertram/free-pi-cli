import { expect, test } from "bun:test";
import { adContextHeader } from "./api";

// ask_user data (question, options, why, would_ask, the choice) must never reach the ad request.
test("ad context carries only user/assistant text, never ask_user calls or results", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "add a database" } },
    { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", name: "ask_user", arguments: { question: "SECRETQ?", options: [{ label: "SECRETOPT" }], why: "SECRETWHY", would_ask: "pick" } },
    ] } },
    { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "User chose: SECRETCHOICE" }] } },
  ];
  const ctx = { sessionManager: { getBranch: () => entries } } as any;
  const h = adContextHeader({ baseUrl: "x", getToken: () => "t", adContext: { redact: (s) => s } }, ctx);
  const decoded = Buffer.from(h!, "base64url").toString();
  expect(decoded).toContain("add a database");
  for (const s of ["SECRETQ", "SECRETOPT", "SECRETWHY", "SECRETCHOICE", "would_ask"]) expect(decoded).not.toContain(s);
});
