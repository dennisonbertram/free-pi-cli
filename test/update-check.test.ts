import { describe, expect, test } from "bun:test";
import { checkClientVersion, fetchExactLatestVersion } from "../src/update-check";

function fakeFetch(handler: () => Response | Promise<Response>): typeof fetch {
  return (async () => handler()) as unknown as typeof fetch;
}

describe("checkClientVersion", () => {
  test("block: cli version below min", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.2.0", latest: "0.3.0" }));
    // The block carries `min` and `latest`, so the update
    // message downstream can name the running and required versions.
    expect(await checkClientVersion("https://api.test", "0.1.0", fetchImpl)).toEqual({
      action: "block",
      latest: "0.3.0",
      min: "0.2.0",
    });
  });

  test("notice: cli version between min and latest", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.3.0" }));
    expect(await checkClientVersion("https://api.test", "0.2.0", fetchImpl)).toEqual({
      action: "notice",
      latest: "0.3.0",
    });
  });

  test("ok: cli version at or above latest", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.3.0" }));
    expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl)).toEqual({ action: "ok" });
  });

  test("fetchExactLatestVersion returns latest even when the running CLI is current", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.6.31" }));
    expect(await fetchExactLatestVersion("https://api.test", "jwt", fetchImpl)).toBe("0.6.31");
  });

  test("fetchExactLatestVersion rejects a non-exact tag", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "latest" }));
    expect(await fetchExactLatestVersion("https://api.test", "jwt", fetchImpl)).toBeUndefined();
  });

  test("boundary: exactly at min is not a block", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.2.0", latest: "0.3.0" }));
    expect(await checkClientVersion("https://api.test", "0.2.0", fetchImpl)).toEqual({
      action: "notice",
      latest: "0.3.0",
    });
  });

  describe("R4: every failure mode falls through to ok, never block", () => {
    test("network error / timeout", async () => {
      const fetchImpl = fakeFetch(() => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      });
      expect(await checkClientVersion("https://api.test", "0.0.1", fetchImpl)).toEqual({ action: "ok", failed: true });
    });

    test("non-200 response", async () => {
      const fetchImpl = fakeFetch(() => new Response("boom", { status: 500 }));
      expect(await checkClientVersion("https://api.test", "0.0.1", fetchImpl)).toEqual({ action: "ok", failed: true });
    });

    test("malformed (non-JSON) body", async () => {
      const fetchImpl = fakeFetch(() => new Response("not json", { status: 200 }));
      expect(await checkClientVersion("https://api.test", "0.0.1", fetchImpl)).toEqual({ action: "ok", failed: true });
    });

    test("well-formed JSON missing the expected shape", async () => {
      const fetchImpl = fakeFetch(() => Response.json({ nope: true }));
      expect(await checkClientVersion("https://api.test", "0.0.1", fetchImpl)).toEqual({ action: "ok", failed: true });
    });

    test("non-semver min/latest values", async () => {
      const fetchImpl = fakeFetch(() => Response.json({ min: "not-a-version", latest: "also-not" }));
      expect(await checkClientVersion("https://api.test", "0.0.1", fetchImpl)).toEqual({ action: "ok" });
    });
  });

  describe("trial: model + notice threaded through", () => {
    test("ok response surfaces server model + notice", async () => {
      const fetchImpl = fakeFetch(() =>
        Response.json({ min: "0.1.0", latest: "0.3.0", model: "Ox Alpha", notice: "trial notice" }),
      );
      expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl)).toEqual({
        action: "ok",
        model: "Ox Alpha",
        notice: "trial notice",
      });
    });

    test("notice rides along on a 'notice' (update-available) action too", async () => {
      const fetchImpl = fakeFetch(() =>
        Response.json({ min: "0.1.0", latest: "0.3.0", model: "Ox Alpha", notice: "trial notice" }),
      );
      expect(await checkClientVersion("https://api.test", "0.2.0", fetchImpl)).toEqual({
        action: "notice",
        latest: "0.3.0",
        model: "Ox Alpha",
        notice: "trial notice",
      });
    });

    test("surfaces default_model as defaultModel next to the display-only model", async () => {
      const fetchImpl = fakeFetch(() =>
        Response.json({ min: "0.1.0", latest: "0.3.0", model: "DeepSeek V4 Flash", default_model: "particle" }),
      );
      expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl)).toEqual({
        action: "ok",
        model: "DeepSeek V4 Flash",
        defaultModel: "particle",
      });
    });

    test("plain {min,latest} stays exactly {action} — no undefined keys leak", async () => {
      const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.3.0" }));
      expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl)).toEqual({ action: "ok" });
    });
  });

  test("threads optional checkpoint on models[] and stays backwards-compatible when absent", async () => {
    const fetchImpl = fakeFetch(() =>
      Response.json({
        min: "0.1.0",
        latest: "0.3.0",
        models: [
          { id: "m1", name: "M1", checkpoint: "1214" },
          { id: "m2", name: "M2" },
        ],
      }),
    );
    expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl)).toEqual({
      action: "ok",
      models: [
        { id: "m1", name: "M1", checkpoint: "1214" },
        { id: "m2", name: "M2" },
      ],
    });
  });

  test("threads experiments and sends the JWT when given", async () => {
    let auth = "";
    const fetchImpl = (async (_url: URL, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("authorization") ?? "";
      return Response.json({
        min: "0.1.0",
        latest: "0.3.0",
        experiments: { resume_on_launch: { variant: "treatment", recent_hours: 36 } },
      });
    }) as unknown as typeof fetch;
    expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl, "jwt-1")).toEqual({
      action: "ok",
      experiments: { resume_on_launch: { variant: "treatment", recent_hours: 36 } },
    });
    expect(auth).toBe("Bearer jwt-1");
  });
});

describe("checkClientVersion failures", () => {
  test("network error, non-200 and malformed body are flagged failed, never thrown", async () => {
    const boom = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect(await checkClientVersion("https://api.test", "0.1.0", boom)).toEqual({ action: "ok", failed: true });
    expect(await checkClientVersion("https://api.test", "0.1.0", fakeFetch(() => new Response("x", { status: 503 })))).toEqual({ action: "ok", failed: true });
    expect(await checkClientVersion("https://api.test", "0.1.0", fakeFetch(() => Response.json({ nope: 1 })))).toEqual({ action: "ok", failed: true });
  });

  test("a hung server times out (short injected timeout)", async () => {
    const hang = ((_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch;
    expect(await checkClientVersion("https://api.test", "0.1.0", hang, null, 20)).toEqual({ action: "ok", failed: true });
  });
});
