import { afterEach, describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createTasksBrowser, type SubagentTask } from "../src/subagent-tasks";

const theme = { fg: (_c: string, t: string) => t };
let open: { dispose(): void } | undefined;
afterEach(() => open?.dispose());

function browser(rows = 24) {
  const cancelled: string[] = [];
  const task = (name: string, status: SubagentTask["status"], out: string[] = []): SubagentTask => ({
    name, agent: "scout", status, task: `task of ${name}`, elapsedMs: 1000, transcript: () => out, cancel: () => (cancelled.push(name), true),
  });
  const tasks = [
    task("scout-1", "completed", Array.from({ length: 60 }, (_, i) => `line ${i + 1}`)),
    task("scout-2", "running", ["↳ ✓ read src/cart.js"]),
    task("scout-3", "queued"),
  ];
  let closed = false;
  const b = createTasksBrowser(() => tasks.map((t) => ({ ...t })), { requestRender() {}, terminal: { rows } }, theme, () => (closed = true));
  open = b;
  return { b, cancelled, tasks, closed: () => closed, text: (w = 100) => b.render(w).join("\n") };
}

describe("/tasks browser", () => {
  test("opens on the running agent with its task and output, and always fits the screen", () => {
    const { b, text } = browser();
    expect(text()).toContain("1 running · 1 done · 1 queued");
    expect(text()).toMatch(/› . scout-2/);
    expect(text()).toContain("task of scout-2");
    expect(text()).toContain("↳ ✓ read src/cart.js");
    for (const w of [20, 40, 79, 80, 200]) {
      const lines = b.render(w);
      expect(lines.length).toBeLessThanOrEqual(24);
      for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
    }
  });

  test("a long checklist keeps the current step and the task in view", () => {
    for (const rows of [24, 30, 40]) {
      const { b, tasks, text } = browser(rows);
      Object.assign(tasks[1]!, { steps: Array.from({ length: 8 }, (_, i) => `step ${i + 1}`), stepsDone: 5 });
      for (const _ of ["list", "full"]) {
        expect(text()).toContain("▸ step 6");
        expect(text()).toContain("task of scout-2");
        b.handleInput("\r");
      }
      b.dispose();
    }
  });

  test("x asks once, and cancels only the selected agent", () => {
    const { b, cancelled, text } = browser();
    b.handleInput("x");
    expect(cancelled).toEqual([]);
    expect(text()).toContain("Press x again to cancel scout-2");
    b.handleInput("\x1b[B"); // moving away drops the question
    b.handleInput("x");
    expect(cancelled).toEqual([]);
    b.handleInput("x");
    expect(cancelled).toEqual(["scout-3"]);
  });

  test("the selection follows the agent when a filter shifts the list", () => {
    const { b, tasks, text } = browser();
    b.handleInput("\x1b[B"); // scout-3
    expect(text()).toMatch(/› . scout-3/);
    b.handleInput("\t"); // running
    expect(text()).not.toContain("scout-1");
    tasks[1]!.status = "completed";
    expect(text()).toContain("task of scout-3");
  });

  test("the full view stays on its agent when it finishes under the running filter", () => {
    const { b, tasks, text } = browser();
    b.handleInput("\t");
    b.handleInput("\r");
    tasks[1]!.status = "completed";
    expect(text()).toContain("task of scout-2");
  });

  test("enter opens the full output, arrows scroll it, esc goes back and then closes", () => {
    const { b, text, closed } = browser();
    b.handleInput("\x1b[A"); // scout-1
    b.handleInput("\r");
    expect(text()).toContain("line 60");
    b.handleInput("\x1b[5~");
    expect(text()).not.toContain("line 60");
    expect(text()).toContain("10 lines up");
    b.handleInput("\x1b");
    expect(closed()).toBe(false);
    b.handleInput("\x1b");
    expect(closed()).toBe(true);
  });
});
