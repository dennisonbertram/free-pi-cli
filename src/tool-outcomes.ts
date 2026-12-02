// pi's OpenAI-completions provider drops ToolResultMessage.isError when it builds the
// wire `tool` message, so a failed tool call looks the same as a successful one in the request.
// This sends the failed tool-call ids in a request header: "v1:id,id" lists them, "v1:" means
// none failed, and "v1x:" means older failures were dropped from the list.
import { isFreePiRequest } from "@freepi/pi-ads";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

const MAX_IDS = 50;
// Per-tool telemetry rides a second header, "v1:id~ms~exit~trunc,..." (exit "-" = not a shell tool or unknown).
// It must stay far below the 16 KB total-header limit (Bun answers 431), so oldest entries are dropped past the budget.
export const TOOL_META_HEADER = "x-freepi-tool-meta";
export const COMPACTED_HEADER = "x-freepi-compacted";
const META_BUDGET = 1500;

export function createToolOutcomesExtension(): InlineExtension {
  const failed: string[] = [];
  let evicted = false;
  const meta: string[] = [];
  let metaBytes = 3; // the "v1:" prefix
  let droppedMessages = 0; // set by a compaction, sent on the next request only
  let pendingDropped = 0;
  return {
    name: "free-pi-tool-outcomes",
    factory(pi: ExtensionAPI) {
      pi.on("message_end", (event) => {
        const m = event.message as { role?: string; toolCallId?: string; isError?: boolean };
        if (m.role !== "toolResult" || !m.isError || !m.toolCallId || !/^[\w.:-]{1,100}$/.test(m.toolCallId)) return;
        failed.push(m.toolCallId);
        if (failed.length > MAX_IDS) { failed.shift(); evicted = true; }
      });
      pi.on("tool_execution_end", (event) => {
        const e = event as { toolCallId?: string; toolName?: string; isError?: boolean; durationMs?: number; result?: { content?: Array<{ text?: string }>; details?: { truncation?: { truncated?: boolean } } } };
        if (!e.toolCallId || !/^[\w.:-]{1,100}$/.test(e.toolCallId) || typeof e.durationMs !== "number") return;
        let exit = "-";
        if (e.toolName === "bash" || e.toolName === "powershell") {
          // Only the status line pi appends at the very end counts; output printed earlier can say anything.
          const m = e.isError ? /Command exited with code (\d{1,3})\s*$/.exec(e.result?.content?.map((b) => b.text ?? "").join("") ?? "") : null;
          exit = m ? m[1]! : e.isError ? "-" : "0";
        }
        const entry = `${e.toolCallId}~${Math.max(0, Math.round(e.durationMs))}~${exit}~${e.result?.details?.truncation?.truncated ? 1 : 0}`;
        if (entry.length > 150) return;
        meta.push(entry);
        metaBytes += entry.length + 1;
        while (metaBytes > META_BUDGET && meta.length > 1) metaBytes -= meta.shift()!.length + 1;
      });
      pi.on("session_before_compact", (event) => {
        const p = (event as { preparation?: { messagesToSummarize?: unknown[]; turnPrefixMessages?: unknown[] } }).preparation;
        pendingDropped = (p?.messagesToSummarize?.length ?? 0) + (p?.turnPrefixMessages?.length ?? 0);
      });
      pi.on("session_compact", () => { droppedMessages = pendingDropped; });
      pi.on("before_provider_headers", (event) => {
        if (!isFreePiRequest()) return; // free-pi metadata goes only to free-pi, decided per request
        if (meta.length) event.headers[TOOL_META_HEADER] = `v1:${meta.join(",")}`;
        if (droppedMessages) { event.headers[COMPACTED_HEADER] = `v1:${droppedMessages}`; droppedMessages = 0; }
        event.headers["x-freepi-tool-errors"] = `${evicted ? "v1x" : "v1"}:${failed.join(",")}`;
      });
    },
  };
}
