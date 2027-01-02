import { describe, expect, test } from "bun:test";
import { CONNECTION_NOTICE } from "../src/error-notice";
import { collapseRepeatedErrors, installRetryErrorCollapse, installRetryFailedLine, withCount } from "../src/retry-failed-line";

function fake() {
  const calls: string[] = [];
  const mode = {
    showError: (m: string) => calls.push(`error:${m}`),
    showWarning: (m: string) => calls.push(`warning:${m}`),
  };
  installRetryFailedLine(mode);
  return { mode, calls };
}

test("the final retry line always keeps the cause", () => {
  const { mode, calls } = fake();
  mode.showError("Retry failed after 3 attempts: one request at a time");
  expect(calls).toEqual(["warning:Gave up after 3 tries: one request at a time"]);
  const long = "x".repeat(101);
  mode.showError(`Retry failed after 3 attempts: ${long}`);
  expect(calls[1]).toBe(`warning:Gave up after 3 tries: ${long}`);
});

test("giving up on a lost connection says how to continue", () => {
  const { mode, calls } = fake();
  mode.showError(`Retry failed after 3 attempts: ${CONNECTION_NOTICE}`);
  expect(calls).toEqual([`warning:Gave up after 3 tries: ${CONNECTION_NOTICE} This chat is saved: once you are back online, send "continue" to go on.`]);
});

test("a multi-line cause is kept", () => {
  const { mode, calls } = fake();
  mode.showError("Retry failed after 3 attempts: first\nsecond");
  expect(calls).toEqual(["warning:Gave up after 3 tries: first\nsecond"]);
});

test("a cancelled retry is not reported as giving up", () => {
  const { mode, calls } = fake();
  mode.showError("Retry failed after 1 attempts: Retry cancelled");
  expect(calls).toEqual(["warning:Retry cancelled."]);
});

test("one attempt reads 'try'", () => {
  const { mode, calls } = fake();
  mode.showError("Retry failed after 1 attempts: boom");
  expect(calls).toEqual(["warning:Gave up after 1 try: boom"]);
});

test("other errors pass through unchanged", () => {
  const { mode, calls } = fake();
  mode.showError("Something else");
  mode.showError("Retry failed later");
  expect(calls).toEqual(["error:Something else", "error:Retry failed later"]);
});

test("trust warning says restart Freepi", () => {
  const children: { build?: () => string }[] = [{ build: () => "old" }];
  const mode = {
    showError() {},
    showWarning() {},
    chatContainer: { children },
    renderProjectTrustWarningIfNeeded() {
      children.push({ build: () => "not trusted. Use /trust, then restart pi." });
    },
  };
  installRetryFailedLine(mode);
  mode.renderProjectTrustWarningIfNeeded();
  expect(children[0].build!()).toBe("old");
  expect(children[1].build!()).toBe("not trusted. Use /trust, then restart Freepi.");
});

test("bug hint says Freepi", () => {
  const children: { build?: () => string }[] = [];
  const mode = {
    showError() {},
    showWarning() {},
    chatContainer: { children },
    suggestBugReport() {
      children.push({ build: () => "If this looks like a pi bug, /bug sends a report." });
    },
  };
  installRetryFailedLine(mode);
  mode.suggestBugReport();
  expect(children[0].build!()).toBe("If this looks like a Freepi bug, /bug sends a report.");
});

describe("repeated retry errors", () => {

  const err = (e: string) => ({ lastMessage: { stopReason: "error", errorMessage: e, content: [] }, render: () => ["", ` Error: ${e}`] });
  const spacer = { spacer: true, render: () => [""] };
  const user = { render: () => [" hi"] };
  const isSpacer = (c: unknown) => (c as { spacer?: boolean }).spacer === true;

  test("a run of the same error draws once with a count; a different error or other content breaks the run", () => {
    const a1 = err("boom"), a2 = err("boom"), a3 = err("boom"), b = err("other");
    const plan = collapseRepeatedErrors([user, a1, spacer, a2, a3, b, user, a1], isSpacer);
    expect(plan.map((p: { child: unknown; count: number }) => [p.child, p.count])).toEqual([[user, 1], [a3, 3], [b, 1], [user, 1], [a1, 1]]);
  });

  test("a failed message that also has text is never hidden", () => {
    const withText = { lastMessage: { stopReason: "error", errorMessage: "boom", content: [{ type: "text", text: "partial answer" }] }, render: () => ["x"] };
    expect(collapseRepeatedErrors([err("boom"), withText], isSpacer)).toHaveLength(2);
  });

  test("the chat draws the collapsed run with ×N and keeps every child", () => {
    const children = [user, err("boom"), err("boom"), err("boom"), err("boom")];
    const chat = { children, render(w: number) { return this.children.flatMap((c: { render(w: number): string[] }) => c.render(w)); } };
    installRetryErrorCollapse({ chatContainer: chat }, isSpacer, (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").length);
    const out = chat.render(80).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(out).toEqual([" hi", "", " Error: boom ×4"]);
    expect(chat.children).toBe(children);
    expect(chat.children).toHaveLength(5);
  });

  test("an empty thinking block does not stop a run, like pi which draws nothing for it", () => {
    const thinkErr = () => ({ lastMessage: { stopReason: "error", errorMessage: "boom", content: [{ type: "thinking", thinking: " " }] }, render: () => [" Error: boom"] });
    expect(collapseRepeatedErrors([thinkErr(), thinkErr()], isSpacer)).toHaveLength(1);
  });

  test("a child added to the chat while it draws is kept (the live list is never swapped)", () => {
    const children: unknown[] = [err("boom"), err("boom")];
    const late = { render: () => ["late"] };
    const adder = { render: () => { if (!children.includes(late)) children.push(late); return ["adder"]; } };
    children.unshift(adder);
    const chat = { children, render(w: number) { return this.children.flatMap((c: unknown) => (c as { render(w: number): string[] }).render(w)); } };
    installRetryErrorCollapse({ chatContainer: chat }, isSpacer, (l: string) => l.length);
    chat.render(80);
    expect(chat.children).toContain(late);
    expect(chat.render(80).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, ""))).toEqual(["adder", "", " Error: boom ×2", "late"]);
  });

  test("the count goes on its own line when it would not fit", () => {
    const len = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").length;
    expect(withCount(["xxxxxxxxxx"], 4, 11, len).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, ""))).toEqual(["xxxxxxxxxx", " ×4"]);
  });
});
