import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { introSkipped } from "./onboarding";

export const SECOND_TASK_HINT_TEXT =
  "Nice start — try a multi-step follow-up next (e.g. fix a bug, add a test, or refactor a file).";

/** Marker file written once the first-session second-task hint has been shown. */
export const secondTaskHintPath = (agentDir: string) => `${agentDir}/second-task-hint-shown`;

interface NotifyContext {
  ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
}

/**
 * Shows a single, non-blocking follow-up hint after a new user's first completed
 * assistant turn (`stopReason === "stop"`) to encourage a deeper multi-step session.
 * Persists a marker under `agentDir` so it runs at most once per machine, respects
 * `FREEPI_NO_INTRO`, and never throws or blocks input.
 */
export function createSecondTaskHintExtension(opts: {
  agentDir: string;
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
}) {
  let shown = false;
  return {
    name: "free-pi-second-task-hint",
    factory(pi: { on: (event: string, handler: (event: any, ctx: any) => unknown) => void }) {
      pi.on("agent_end", async (event, ctx: NotifyContext) => {
        if (shown) return;
        if (opts.enabled === false) return;
        if (introSkipped(opts.env)) return;
        const last = [...((event?.messages ?? []) as Array<{ role?: string; stopReason?: string }>)]
          .reverse()
          .find((m) => m.role === "assistant");
        if (last?.stopReason !== "stop") return;
        const marker = secondTaskHintPath(opts.agentDir);
        if (existsSync(marker)) {
          shown = true;
          return;
        }
        shown = true;
        await mkdir(opts.agentDir, { recursive: true })
          .then(() => writeFile(marker, "1"))
          .catch(() => {});
        try {
          ctx?.ui?.notify?.(SECOND_TASK_HINT_TEXT, "info");
        } catch {
          // Best-effort hint must never interrupt a session.
        }
      });
    },
  };
}
