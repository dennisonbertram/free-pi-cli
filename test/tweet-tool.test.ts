import { describe, expect, test } from "bun:test";
import { createTweetToolExtension, TWEET_TOOL_NAME } from "../src/tweet-tool";
import { EXPECTED_FORMATTED, FORMAT_DRAFTS, FORMATTED_OPTIONS } from "./tweet-draft-cases";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TWEET_JOBS_URL = "https://api.freepi.ai/tools/tweet/jobs?wait=20";

function registerTweetTool(fetchImpl: typeof fetch) {
  let registered: any;
  const ext = createTweetToolExtension({
    baseUrl: "https://api.freepi.ai",
    getToken: () => "jwt-token",
    fetchImpl,
  });
  (typeof ext === "function" ? ext : ext.factory)({
    registerTool(def: any) {
      registered = def;
    },
  } as any);
  return registered;
}

describe("createTweetToolExtension", () => {
  test("registers draft_tweet as a deferred tool and formats ranked drafts", async () => {
    let registered: any;
    const ext = createTweetToolExtension({
      baseUrl: "https://api.freepi.ai",
      getToken: () => "jwt-token",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        expect(url).toBe("https://api.freepi.ai/tools/tweet/jobs?wait=20");
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer jwt-token");
        const body = JSON.parse(String(init?.body ?? "{}"));
        expect(body.spark).toBe("built a 50-question eval from prod bugs in 10 min");
        expect(body.top_k).toBe(2);
        return new Response(
          JSON.stringify({
            drafts: [
              {
                text: "built a 50-question eval from our own prod bugs in 10 min. way more useful than any leaderboard",
                human_score: 0.81,
                gate_score: 1.0,
                violations: [],
                spark_faithful: true,
                logic_ok: true,
                logic_faithful: true,
              },
            ],
            candidates_generated: 8,
            model: "tweet-v5",
            elapsed_ms: 2100,
            cost_usd: "0.006400",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const factory = typeof ext === "function" ? ext : ext.factory;
    factory({
      registerTool(def: any) {
        registered = def;
      },
    } as any);

    expect(registered.name).toBe(TWEET_TOOL_NAME);
    expect(registered.exposure).toBe("deferred");
    expect(registered.defaultActive).toBe(false);

    const out = await registered.execute("call-1", {
      spark: "built a 50-question eval from prod bugs in 10 min",
      top_k: 2,
    });
    expect(out.details.ok).toBe(true);
    expect(out.content[0].text).toContain("Option 1 (human: 81%, gate: clean, logic: ok):");
    expect(out.details.cost_usd).toBe("0.006400");
  });

  test("returns friendly error when server reports not_configured", async () => {
    let registered: any;
    const ext = createTweetToolExtension({
      baseUrl: "https://api.freepi.ai",
      getToken: () => "jwt-token",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ code: "not_configured", message: "off" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });

    const factory = typeof ext === "function" ? ext : ext.factory;
    factory({
      registerTool(def: any) {
        registered = def;
      },
    } as any);

    const out = await registered.execute("call-2", { spark: "shipping fast on friday" });
    expect(out.details.ok).toBe(false);
    expect(out.content[0].text).toContain("not enabled on this server");
  });

  test("formats ranked drafts byte-for-byte (score rounding, gate, logic, separators, Unicode)", async () => {
    let submissions = 0;
    const registered = registerTweetTool((async () => {
      submissions++;
      return json(200, {
        drafts: FORMAT_DRAFTS,
        candidates_generated: 8,
        model: "tweet-v5",
        elapsed_ms: 2100,
        cost_usd: "0.006400",
      });
    }) as unknown as typeof fetch);

    const out = await registered.execute("call-fmt", { spark: "evals from prod bugs beat leaderboards" });
    expect(submissions).toBe(1);
    expect(out.details.ok).toBe(true);
    expect(out.details.drafts).toEqual(FORMAT_DRAFTS);
    expect(out.content[0].text).toBe(EXPECTED_FORMATTED);
  });

  test("rejects an empty draft list and an unreadable success body", async () => {
    const replies = [
      json(200, { drafts: [], candidates_generated: 0, model: "tweet-v5", elapsed_ms: 900 }),
      new Response("<not json>", { status: 200 }),
    ];
    const calls: string[] = [];
    const registered = registerTweetTool((async (url: string) => {
      calls.push(String(url));
      return replies.shift()!;
    }) as unknown as typeof fetch);

    for (const id of ["call-empty", "call-unreadable"]) {
      const out = await registered.execute(id, { spark: "a perfectly valid spark" });
      expect(out.details).toEqual({ ok: false });
      expect(out.content[0].text).toBe("The server returned no tweet drafts.");
    }
    expect(calls).toEqual([TWEET_JOBS_URL, TWEET_JOBS_URL]);
  });

  test("maps every failure shape to pinned friendly text and one submission, then still parses a success", async () => {
    const success = () =>
      json(200, {
        drafts: [FORMAT_DRAFTS[0]],
        candidates_generated: 4,
        model: "tweet-v5",
        elapsed_ms: 1200,
        cost_usd: "0.005000",
      });
    const cases: Array<{ name: string; respond: () => Response; text: string }> = [
      {
        name: "thrown request",
        respond: () => {
          throw new TypeError("fetch failed");
        },
        text: "Couldn't reach Freepi — check your connection.",
      },
      {
        name: "nested error.code wins over top-level code",
        respond: () => json(429, { code: "daily_cap", error: { code: "rate_limited", message: "slow down" } }),
        text: "Another tweet draft request is running or requests are too frequent. Wait a moment before retrying.",
      },
      {
        name: "top-level code only",
        respond: () => json(402, { code: "daily_cap", message: "allowance used" }),
        text: "The user's free allowance for today is used up. Do not retry. Tell the user they can get credits at freepi.ai/extra-credits.",
      },
      {
        name: "unknown code falls back to the server message",
        respond: () => json(503, { code: "surprise", message: "GPU pool drained; try again soon." }),
        text: "GPU pool drained; try again soon.",
      },
      {
        name: "non-JSON failure body",
        respond: () => new Response("<html>Bad Gateway</html>", { status: 502 }),
        text: "Freepi is having trouble right now (HTTP 502). Try again in a minute.",
      },
    ];

    for (const c of cases) {
      const calls: string[] = [];
      const queue = [c.respond, success];
      const registered = registerTweetTool((async (url: string) => {
        calls.push(String(url));
        return queue.shift()!();
      }) as unknown as typeof fetch);

      const failed = await registered.execute(`err-${c.name}`, { spark: "a perfectly valid spark" });
      expect(failed.details).toEqual({ ok: false });
      expect(failed.content[0].text).toBe(c.text);
      expect(calls).toEqual([TWEET_JOBS_URL]);

      const ok = await registered.execute(`ok-${c.name}`, { spark: "a perfectly valid spark" });
      expect(ok.details.ok).toBe(true);
      expect(ok.content[0].text).toBe(FORMATTED_OPTIONS[0]);
      expect(calls).toEqual([TWEET_JOBS_URL, TWEET_JOBS_URL]);
    }
  });
});
