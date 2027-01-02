// A model turn cut off by the output token limit (finish_reason "length") can
// hold a tool call with half-written arguments, typically a large write or bash
// command. pi already refuses to run those calls and returns an error result
// (pi-agent-core failToolCallsFromTruncatedMessage), but its text only says to
// re-issue the call, so the model resends the same oversized call. That path
// bypasses pi's tool_result hook, so this rewrites the result at message_end
// (pi mutates the stored message in place) to tell the model to split the work.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { isFreePiProvider } from "./error-notice";
import { type CatalogModel, MAX_OUTPUT_TOKENS, outputLimitFor } from "./provider";

export const OUTPUT_LIMIT_MESSAGE =
  "This tool call was cut off by the output limit before it finished. It either did not run or ran with incomplete content, " +
  "so a file may be partly written. Check what was written, then redo the work in smaller parts " +
  "(for example write the first part, then add the rest with edit).";

export function createOutputLimitExtension(models: readonly CatalogModel[] = []): InlineExtension {
  // Ids of tool calls in the latest assistant message when it stopped at the limit.
  let truncated = new Set<string>();
  return {
    name: "free-pi-output-limit",
    factory(pi: ExtensionAPI) {
      // Runs for chat turns only, not for summaries. A limit pi already lowered (a nearly full context window) is kept; the server
      // lowers the one sent here to what the route, the context and the credits allow.
      pi.on("before_provider_request", (event, ctx) => {
        const payload = event.payload as { model?: string; max_tokens?: number; max_completion_tokens?: number } | undefined;
        if (!payload || !isFreePiProvider(ctx.model?.provider)) return;
        const key = payload.max_tokens === undefined ? "max_completion_tokens" : "max_tokens";
        const limit = outputLimitFor(models, payload.model);
        if (payload[key] === MAX_OUTPUT_TOKENS && limit !== MAX_OUTPUT_TOKENS) return { ...payload, [key]: limit };
      });
      pi.on("message_end", (event, ctx) => {
        const msg = event.message as {
          role?: string;
          provider?: string;
          model?: string;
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
          const output = msg.usage?.output ?? 0;
          const ours = isFreePiProvider(msg.provider);
          const limit = ours
            ? outputLimitFor(models, msg.model)
            : (ctx.modelRegistry.find(msg.provider ?? "", msg.model ?? "")?.maxTokens ?? MAX_OUTPUT_TOKENS);
          // Exactly MAX_OUTPUT_TOKENS: a fallback route whose limit the server does not know stopped there.
          const atCap = (output >= limit || (ours && output === MAX_OUTPUT_TOKENS)) && last?.type === "toolCall" && last.id;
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
