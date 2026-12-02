// A model turn cut off by the output token limit (finish_reason "length") can
// hold a tool call with half-written arguments, typically a large write or bash
// command. pi already refuses to run those calls and returns an error result
// (pi-agent-core failToolCallsFromTruncatedMessage), but its text only says to
// re-issue the call, so the model resends the same oversized call. That path
// bypasses pi's tool_result hook, so this rewrites the result at message_end
// (pi mutates the stored message in place) to tell the model to split the work.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

// Max output tokens per model turn; provider.ts passes this to pi as the model's maxTokens.
// Reasoning tokens count against it, so 8192 cut off long answers from reasoning models (pi then
// prints "Response was truncated before completion."). 32,768 equals the server's own ceiling
// (MAX_OUTPUT_TOKENS in packages/shared/src/config.ts), which clamps whatever the CLI sends.
export const MAX_OUTPUT_TOKENS = 32_768;

export const OUTPUT_LIMIT_MESSAGE =
  "This tool call was cut off by the output limit before it finished. It either did not run or ran with incomplete content, " +
  "so a file may be partly written. Check what was written, then redo the work in smaller parts " +
  "(for example write the first part, then add the rest with edit).";

export function createOutputLimitExtension(): InlineExtension {
  // Ids of tool calls in the latest assistant message when it stopped at the limit.
  let truncated = new Set<string>();
  return {
    name: "free-pi-output-limit",
    factory(pi: ExtensionAPI) {
      pi.on("message_end", (event) => {
        const msg = event.message as {
          role?: string;
          stopReason?: string;
          usage?: { output?: number };
          toolCallId?: string;
          content?: Array<{ type?: string; id?: string }>;
        };
        if (msg.role === "assistant") {
          // Some providers report finish_reason "tool_calls" for a turn that hit the cap; pi then
          // parses the cut-off arguments leniently and runs the call. Only the final call can be cut off.
          const calls = (msg.content ?? []).filter((c) => c.type === "toolCall" && c.id);
          const last = msg.content?.[msg.content.length - 1];
          const atCap = (msg.usage?.output ?? 0) >= MAX_OUTPUT_TOKENS && last?.type === "toolCall" && last.id;
          truncated = new Set(msg.stopReason === "length" ? calls.map((c) => c.id!) : atCap ? [last!.id!] : []);
          return;
        }
        if (msg.role !== "toolResult" || !msg.toolCallId || !truncated.has(msg.toolCallId)) return;
        truncated.delete(msg.toolCallId);
        return {
          message: { ...(event.message as object), content: [{ type: "text", text: OUTPUT_LIMIT_MESSAGE }], isError: true } as typeof event.message,
        };
      });
    },
  };
}
