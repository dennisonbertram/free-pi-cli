// Inference cost A/B experiment, CLI side. The server assigns one arm per user
// and returns it from /client-version. Without an arm (experiment off, old server, signed out) the CLI runs control,
// which changes nothing and sends no header.
//   compact100 : pi auto-compacts at 100k tokens instead of ~183.6k
//   efficiency : bash/read output is trimmed, one prompt rule, and a nudge after 3 identical failures
import { isFreePiRequest } from "@freepi/pi-ads";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { COST_ARMS, type CostArm } from "@freepi/shared";
import { DEFENSE_PROVIDER_NAME, LONG_CONTEXT_MODEL_ID, PRIVATE_PROVIDER_NAME, PROVIDER_NAME, contextWindowFor } from "./provider";

/** The experiment touches runs on free-pi's own models only, never a model from any other provider. */
const onFreePiModel = (model: { provider?: string } | undefined) =>
  model?.provider === PROVIDER_NAME || model?.provider === DEFENSE_PROVIDER_NAME || model?.provider === PRIVATE_PROVIDER_NAME;

export type { CostArm };
export const COST_EXP_HEADER = "x-freepi-cost-exp";

export function parseCostArm(value: unknown): CostArm | undefined {
  return COST_ARMS.find((a) => a === value);
}

/** Tokens at which compact100 compacts. pi compacts above contextWindow - reserveTokens. */
export const COMPACT100_TRIGGER_TOKENS = 100_000;
/**
 * pi settings fragment for the arm; undefined keeps pi's defaults (control and every other arm). The reserve is set per free-pi model
 * ("provider/id" keys), never globally: a model on the user's own key has another context window and keeps pi's defaults.
 */
export function compactionSettingsFor(arm: CostArm | undefined, modelKeys: readonly string[]): { modelOverrides: Record<string, { reserveTokens: number }> } | undefined {
  // Savant 1.4 is picked for its 4M-token window: it keeps pi's default reserve.
  const keys = modelKeys.filter((k) => k.slice(k.indexOf("/") + 1) !== LONG_CONTEXT_MODEL_ID);
  return arm === "compact100" ? { modelOverrides: Object.fromEntries(keys.map((k) => [k, { reserveTokens: contextWindowFor(k.slice(k.indexOf("/") + 1)) - COMPACT100_TRIGGER_TOKENS }])) } : undefined;
}

export const EFFICIENCY_RULE = "- When several independent reads or searches are needed, issue them in the same turn.";
export const REPEAT_NUDGE = "Stop retrying this; change approach.";

type Part = { type?: string; text?: string };

// ---- efficiency ----

export const TRIM_MAX_LINES = 500;
export const TRIM_MAX_BYTES = 16 * 1024;
export const REPEAT_LIMIT = 3;
const PI_FOOTER = /\n\n\[(?:Showing[^\]]*|\d+ more lines[^\]]*)\]\s*$/;
// pi's bash tool appends its exit status after the truncation footer; it must survive the trim.
const EXIT_SUFFIX = /\n\n(Command [^\n]*)\s*$/;

/** The first or last `max` bytes of `text`, without splitting a UTF-8 character. */
function cutBytes(text: string, max: number, fromEnd: boolean): string {
  const buf = Buffer.from(text);
  if (fromEnd) {
    let start = buf.length - max;
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
    return buf.subarray(start).toString();
  }
  let end = max;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString();
}

/** Trimmed text for a bash or read result over the limits, or undefined to leave it as is. */
export function trimToolOutput(
  toolName: string,
  text: string,
  input: { offset?: unknown },
  fullOutputPath?: string,
): string | undefined {
  const exit = EXIT_SUFFIX.exec(text);
  const withoutExit = exit ? text.slice(0, exit.index) : text;
  const footer = PI_FOOTER.exec(withoutExit);
  const body = footer ? withoutExit.slice(0, footer.index) : withoutExit;
  const lines = body.split("\n");
  if (lines.length <= TRIM_MAX_LINES && Buffer.byteLength(body) <= TRIM_MAX_BYTES) return undefined;
  const reported = footer && /of (\d+)/.exec(footer[0]);
  const total = reported ? Number(reported[1]) : lines.length;
  const tail = exit ? `\n\n${exit[1]}` : "";
  const isBash = toolName === "bash";
  let kept = isBash ? lines.slice(-TRIM_MAX_LINES) : lines.slice(0, TRIM_MAX_LINES);
  while (kept.length > 1 && Buffer.byteLength(kept.join("\n")) > TRIM_MAX_BYTES) kept = isBash ? kept.slice(1) : kept.slice(0, -1);
  let shown = kept.join("\n");
  // One line can exceed the byte cap by itself: cut inside it and say so.
  const partial = Buffer.byteLength(shown) > TRIM_MAX_BYTES;
  if (partial) shown = cutBytes(shown, TRIM_MAX_BYTES, isBash);
  if (isBash) {
    const where = fullOutputPath
      ? `The full output is saved in ${fullOutputPath}; read it with offset/limit or search it with grep.`
      : "Rerun the command with head, tail, sed -n or grep to see other parts.";
    const cut = partial ? " The first line shown is cut partway because the line is very long." : "";
    return `${shown}\n\n[Freepi trimmed this output to its last ${shown.split("\n").length} of ${total} lines.${cut} ${where}]${tail}`;
  }
  const offset = Number(input.offset) > 0 ? Number(input.offset) : 1;
  const last = offset + shown.split("\n").length - 1;
  const cut = partial ? ` Line ${last} is cut partway because the line is very long; use grep to find what you need in it.` : "";
  return `${shown}\n\n[Freepi trimmed this output to lines ${offset}-${last}.${cut} Use read with offset=${partial ? last : last + 1} and a limit, or grep, to see more.]${tail}`;
}

/** Counts consecutive identical failing tool calls; true on every REPEAT_LIMIT-th. */
export class RepeatTracker {
  private last = "";
  private count = 0;
  note(toolName: string, input: unknown, text: string, isError: boolean): boolean {
    if (!isError) {
      this.last = "";
      this.count = 0;
      return false;
    }
    const key = `${toolName}\0${JSON.stringify(input)}\0${text.slice(0, 300)}`;
    this.count = key === this.last ? this.count + 1 : 1;
    this.last = key;
    return this.count % REPEAT_LIMIT === 0;
  }
}

// ---- extension ----

export function createCostExperimentExtension(arm: CostArm | undefined): InlineExtension {
  return {
    name: "free-pi-cost-experiment",
    factory(pi: ExtensionAPI) {
      if (!arm) return;
      pi.on("before_provider_headers", (event) => {
        if (!isFreePiRequest()) return;
        event.headers[COST_EXP_HEADER] = arm;
      });
      if (arm === "efficiency") {
        // The one prompt rule, added per run and only on free-pi's models: a run on the user's own key gets pi's prompt unchanged.
        pi.on("before_agent_start", (event, ctx) => {
          if (!onFreePiModel(ctx?.model)) return undefined;
          // Appended to pi's live prompt sections, not returned as a full systemPrompt: a returned prompt is a frozen snapshot, which
          // would keep advertising tools another extension turns off later in the run (subagent/send_message).
          const options = (event as { systemPromptOptions?: { appendSystemPrompt?: string } }).systemPromptOptions;
          if (options) options.appendSystemPrompt = options.appendSystemPrompt ? `${options.appendSystemPrompt}\n${EFFICIENCY_RULE}` : EFFICIENCY_RULE;
          return undefined;
        });
        const repeats = new RepeatTracker();
        pi.on("tool_result", (event, ctx) => {
          if (!onFreePiModel(ctx?.model)) return; // the experiment never touches a run on another provider's model
          const e = event as { toolName: string; input: Record<string, unknown>; content: Part[]; isError: boolean; details?: { fullOutputPath?: string } };
          if (e.content.length !== 1 || e.content[0]!.type !== "text") return;
          let text = e.content[0]!.text ?? "";
          const nudge = repeats.note(e.toolName, e.input, text, e.isError);
          const trimmed = e.toolName === "bash" || e.toolName === "read" ? trimToolOutput(e.toolName, text, e.input, e.details?.fullOutputPath) : undefined;
          if (trimmed === undefined && !nudge) return;
          text = trimmed ?? text;
          if (nudge) text += `\n\n${REPEAT_NUDGE}`;
          return { content: [{ type: "text", text }] };
        });
      }
    },
  };
}
