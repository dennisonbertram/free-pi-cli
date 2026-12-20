import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSecondTaskHintExtension,
  SECOND_TASK_HINT_TEXT,
  secondTaskHintPath,
} from "../src/second-task-hint";

function setup(agentDir: string, env?: NodeJS.ProcessEnv) {
  let handler: ((event: unknown, ctx: unknown) => Promise<void>) | null = null;
  const ext = createSecondTaskHintExtension({ agentDir, env });
  ext.factory({
    on(event: string, fn: (event: any, ctx: any) => unknown) {
      if (event === "agent_end") handler = fn as (event: unknown, ctx: unknown) => Promise<void>;
    },
  });
  return {
    fire: async (stopReason: string | undefined, notify: (msg: string, level?: string) => void) => {
      await handler?.(
        { messages: stopReason ? [{ role: "assistant", stopReason }] : [] },
        { ui: { notify } },
      );
    },
  };
}

describe("createSecondTaskHintExtension", () => {
  test("notifies once on the first completed turn and writes the marker file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "freepi-2nd-task-"));
    try {
      const seen: Array<[string, string | undefined]> = [];
      const { fire } = setup(dir, {});

      // Non-stop turns do not trigger the hint.
      await fire("error", (m, l) => seen.push([m, l]));
      expect(seen).toHaveLength(0);
      expect(existsSync(secondTaskHintPath(dir))).toBe(false);

      // First completed turn triggers once and persists marker.
      await fire("stop", (m, l) => seen.push([m, l]));
      expect(seen).toEqual([[SECOND_TASK_HINT_TEXT, "info"]]);
      expect(existsSync(secondTaskHintPath(dir))).toBe(true);

      // Subsequent completed turns do not repeat.
      await fire("stop", (m, l) => seen.push([m, l]));
      expect(seen).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stays silent when marker already exists or FREEPI_NO_INTRO=1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "freepi-2nd-task-skip-"));
    try {
      const seen: string[] = [];
      const { fire: fireNoIntro } = setup(dir, { FREEPI_NO_INTRO: "1" });
      await fireNoIntro("stop", (m) => seen.push(m));
      expect(seen).toHaveLength(0);

      writeFileSync(secondTaskHintPath(dir), "1");
      const { fire: fireMarked } = setup(dir, {});
      await fireMarked("stop", (m) => seen.push(m));
      expect(seen).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
