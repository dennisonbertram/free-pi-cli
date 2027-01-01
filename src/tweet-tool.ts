// draft_tweet: thin client for the server's POST /tools/tweet (Inkling-2-Mini-tweet-v5 +
// 3-model SuperEnsembleV5 + voice_gate_v5 + base-model logic gate).
// Registered with `exposure: "deferred"` so it stays behind pi's `tool_search` tool
// and does not pollute the default tool schema. Draft & rank only — never posts to X.

import { formatTweetDraftsText, type ToolTweetDraft } from "@freepi/shared";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { callMediaJob, mediaJobResult } from "./media-job";
import { creditCostLine } from "./tool-cost";
import type { SpendCheck } from "./tool-spend";

export const TWEET_TOOL_NAME = "draft_tweet";

export interface CreateTweetToolOptions {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** Asks on screen before a call would spend saved credits (daily allowance used up). */
  spendCheck?: SpendCheck;
}

export const TWEET_GUIDELINES = [
  "Use draft_tweet to turn a short rough spark (8-30 words works best) into ranked, human-sounding X (Twitter) post drafts.",
  "Pass only the core idea, facts, or angle in `spark` — do NOT add copywriter instructions like 'write a viral hook' or 'make it bookmark-worthy'.",
  "This tool only drafts and ranks candidates (with human-detector score, voice_gate_v5 status, and logic check); it never posts to X.",
  "The first call after a quiet period can take 2-4 minutes while the GPU worker starts; the tool waits for it, so do not retry a call that is still running.",
];

const ERROR_TEXT: Record<string, string> = {
  guest_login_required: "This tool needs a sign-in; the guest trial cannot use it. Do not retry; tell the user to run /login and continue without this tool.",
  guest_unavailable: "The guest trial is not available right now. Do not retry; tell the user to run /login.",
  daily_cap: "The user's free allowance for today is used up. Do not retry. Tell the user they can get credits at freepi.ai/extra-credits.",
  rolling_cap: "The user's short-term usage limit is reached. Do not retry; continue without this tool.",
  rate_limited: "Another tweet draft request is running or requests are too frequent. Wait a moment before retrying.",
  not_configured: "Human-voice tweet drafting is not enabled on this server. Do not call draft_tweet again in this session.",
  upstream_error: "The tweet drafting service failed. You may retry once.",
  account_review: "This account is under review, so tweet drafting is disabled. Do not retry; tell the user.",
  invalid_request: "The server rejected this request. Provide a spark between 4 and 600 characters.",
};

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });

export function createTweetToolExtension(opts: CreateTweetToolOptions): InlineExtension {
  return {
    name: "free-pi-tweet-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: TWEET_TOOL_NAME,
        label: "Draft Human Tweet",
        description:
          "Draft and rank authentic, human-sounding X (Twitter) posts from a short rough spark using Inkling-2-Mini-tweet-v5 + 3-model human-vs-AI detector + voice_gate_v5. Draft & rank only (never posts).",
        promptSnippet: "Draft and rank human-sounding X (Twitter) posts from a short spark",
        promptGuidelines: TWEET_GUIDELINES,
        exposure: "deferred",
        defaultActive: false,
        parameters: Type.Object({
          spark: Type.String({
            minLength: 4,
            maxLength: 600,
            description: "Short rough idea, fact, or angle to turn into a tweet (8-30 words works best).",
          }),
          top_k: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 5,
              description: "Number of top-ranked drafts to return (default 3).",
            }),
          ),
          num_candidates: Type.Optional(
            Type.Integer({
              minimum: 4,
              maximum: 12,
              description: "Number of candidates to generate and score before ranking (default 8).",
            }),
          ),
          temperature: Type.Optional(
            Type.Number({
              minimum: 0.3,
              maximum: 1.2,
              description: "Sampling temperature (default 0.76).",
            }),
          ),
        }),
        renderResult(res, options, theme) {
          const all = (res.content.find((c) => c.type === "text")?.text ?? "").split("\n");
          const cap = options.expanded ? all.length : 12;
          const more = all.length - cap;
          const lines = [
            ...all.slice(0, cap).map((l) => theme.fg("toolOutput", l)),
            ...(more > 0 ? [theme.fg("muted", `... (${more} more lines, ctrl+o to expand)`)] : []),
          ];
          const cost = creditCostLine(res.details);
          if (cost) lines.push(theme.fg("dim", cost));
          return new Text(lines.join("\n"), 0, 0);
        },
        async execute(_id, params, signal, _onUpdate, ctx) {
          const spend = await opts.spendCheck?.(ctx, "tweet drafting", signal);
          if (spend && !spend.ok) return fail(spend.text);
          const result = await mediaJobResult(async () =>
            callMediaJob({
              fetchImpl: opts.fetchImpl ?? fetch,
              baseUrl: opts.baseUrl,
              path: "/tools/tweet",
              token: await opts.getToken(),
              body: {
                spark: params.spark,
                ...(params.top_k !== undefined ? { top_k: params.top_k } : {}),
                ...(params.num_candidates !== undefined ? { num_candidates: params.num_candidates } : {}),
                ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
              },
              signal,
            }), ERROR_TEXT);
          if (!result.ok) return fail(result.text);
          const { res } = result;

          const data = (await res.json().catch(() => null)) as {
            drafts?: ToolTweetDraft[];
            candidates_generated?: number;
            model?: string;
            elapsed_ms?: number;
            cost_usd?: string;
          } | null;

          if (!data?.drafts?.length) return fail("The server returned no tweet drafts.");

          return done(formatTweetDraftsText(data.drafts), {
            ok: true,
            drafts: data.drafts,
            candidates_generated: data.candidates_generated,
            model: data.model,
            elapsed_ms: data.elapsed_ms,
            cost_usd: data.cost_usd,
          });
        },
      });
    },
  };
}
