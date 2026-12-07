// draft_tweet: thin client for the server's POST /tools/tweet (Inkling-2-Mini-tweet-v5 +
// 3-model SuperEnsembleV5 + voice_gate_v5 + base-model logic gate).
// Registered with `exposure: "deferred"` so it stays behind pi's `tool_search` tool
// and does not pollute the default tool schema. Draft & rank only — never posts to X.

import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { friendlyStatus, friendlyThrown } from "./friendly-error";

export const TWEET_TOOL_NAME = "draft_tweet";

export interface CreateTweetToolOptions {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 130_000;

export const TWEET_GUIDELINES = [
  "Use draft_tweet to turn a short rough spark (8-30 words works best) into ranked, human-sounding X (Twitter) post drafts.",
  "Pass only the core idea, facts, or angle in `spark` — do NOT add copywriter instructions like 'write a viral hook' or 'make it bookmark-worthy'.",
  "This tool only drafts and ranks candidates (with human-detector score, voice_gate_v5 status, and logic check); it never posts to X.",
  "Cold starts on the GPU worker can take 1-3 minutes on the first call; if it times out, retry once after warmup.",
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

interface TweetDraft {
  text: string;
  human_score: number;
  gate_score: number;
  violations: string[];
  spark_faithful: boolean;
  logic_ok: boolean | null;
  logic_faithful: boolean | null;
}

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });

function formatDrafts(drafts: TweetDraft[]): string {
  return drafts
    .map((d, i) => {
      const pct = Math.round(d.human_score * 100);
      const gate = d.gate_score >= 1.0 ? "clean" : `warn(${d.violations.join(", ") || "soft"})`;
      const logic =
        d.logic_ok === null
          ? "unchecked"
          : d.logic_ok && d.logic_faithful
            ? "ok"
            : "flagged";
      return `Option ${i + 1} (human: ${pct}%, gate: ${gate}, logic: ${logic}):\n${d.text}`;
    })
    .join("\n\n---\n\n");
}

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
        async execute(_id, params, signal) {
          const timeout = AbortSignal.timeout(TIMEOUT_MS);
          let res: Response;
          try {
            res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/tools/tweet`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${await opts.getToken()}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                spark: params.spark,
                ...(params.top_k !== undefined ? { top_k: params.top_k } : {}),
                ...(params.num_candidates !== undefined ? { num_candidates: params.num_candidates } : {}),
                ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
              }),
              signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
          } catch (e) {
            return fail(friendlyThrown(e));
          }

          if (!res.ok) {
            const j = (await res.json().catch(() => ({}))) as {
              code?: string;
              message?: string;
              error?: { code?: string; message?: string };
            };
            const code = j.error?.code ?? j.code ?? "";
            return fail(ERROR_TEXT[code] ?? friendlyStatus(res.status, "model", j.error?.message ?? j.message));
          }

          const data = (await res.json().catch(() => null)) as {
            drafts?: TweetDraft[];
            candidates_generated?: number;
            model?: string;
            elapsed_ms?: number;
            cost_usd?: string;
          } | null;

          if (!data?.drafts?.length) return fail("The server returned no tweet drafts.");

          return done(formatDrafts(data.drafts), {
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
