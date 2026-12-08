import { describe, expect, test } from "bun:test";
import { createTweetToolExtension, TWEET_TOOL_NAME } from "../src/tweet-tool";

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
});
