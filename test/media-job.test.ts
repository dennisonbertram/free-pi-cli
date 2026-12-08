import { describe, expect, test } from "bun:test";
import { callMediaJob } from "../src/media-job";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const BASE = { baseUrl: "https://api.test", path: "/tools/svg", token: "tok", body: { image_b64: "AA==" } } as const;

describe("callMediaJob", () => {
  test("a 200 from the jobs POST is returned as is and only one call is made", async () => {
    const calls: string[] = [];
    const res = await callMediaJob({
      ...BASE,
      fetchImpl: (async (url) => {
        calls.push(String(url));
        return json(200, { svg: "<svg/>" });
      }) as typeof fetch,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ svg: "<svg/>" });
    expect(calls).toEqual(["https://api.test/tools/svg/jobs?wait=20"]);
  });

  test("202s are polled on poll_url until the final reply arrives", async () => {
    const calls: string[] = [];
    const replies = [
      json(202, { job_id: "j1", status: "running", tool: "svg", poll_url: "/tools/svg/jobs/j1", poll_after_ms: 2000 }),
      json(202, { job_id: "j1", status: "running", tool: "svg", poll_url: "/tools/svg/jobs/j1", poll_after_ms: 2000 }),
      json(200, { svg: "<svg>done</svg>" }),
    ];
    const res = await callMediaJob({
      ...BASE,
      fetchImpl: (async (url, init) => {
        calls.push(String(url));
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
        return replies.shift()!;
      }) as typeof fetch,
    });
    expect(res.status).toBe(200);
    expect((await res.json() as { svg: string }).svg).toBe("<svg>done</svg>");
    expect(calls).toEqual([
      "https://api.test/tools/svg/jobs?wait=20",
      "https://api.test/tools/svg/jobs/j1?wait=25",
      "https://api.test/tools/svg/jobs/j1?wait=25",
    ]);
  });

  test("a plain 404 from the jobs POST falls back to one synchronous POST", async () => {
    const calls: string[] = [];
    const res = await callMediaJob({
      ...BASE,
      fetchImpl: (async (url) => {
        calls.push(String(url));
        return calls.length === 1 ? new Response("Not Found", { status: 404 }) : json(200, { svg: "<svg/>" });
      }) as typeof fetch,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ svg: "<svg/>" });
    expect(calls).toEqual(["https://api.test/tools/svg/jobs?wait=20", "https://api.test/tools/svg"]);
  });

  test("a 404 job_not_found from a poll is returned as is (no fallback)", async () => {
    const calls: string[] = [];
    const replies = [
      json(202, { job_id: "j1", status: "running", tool: "svg", poll_url: "/tools/svg/jobs/j1", poll_after_ms: 2000 }),
      json(404, {
        code: "job_not_found",
        message: "no such job: it expired or the server restarted; start a new one",
        error: { code: "job_not_found", message: "no such job: it expired or the server restarted; start a new one" },
      }),
    ];
    const res = await callMediaJob({
      ...BASE,
      fetchImpl: (async (url) => {
        calls.push(String(url));
        return replies.shift()!;
      }) as typeof fetch,
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("job_not_found");
    expect(calls).toEqual(["https://api.test/tools/svg/jobs?wait=20", "https://api.test/tools/svg/jobs/j1?wait=25"]);
  });
});

test("a poll that fails on the network is retried instead of abandoning the job", async () => {
  const { callMediaJob } = await import("../src/media-job");
  const calls: string[] = [];
  let failedOnce = false;
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (url.includes("/jobs?wait=20")) return Response.json({ job_id: "j1", status: "running", poll_url: "/tools/svg/jobs/j1" }, { status: 202 });
    if (!failedOnce) { failedOnce = true; throw new TypeError("fetch failed"); }
    return Response.json({ svg: "<svg/>" });
  }) as unknown as typeof fetch;
  const res = await callMediaJob({ fetchImpl, baseUrl: "https://api.test", path: "/tools/svg", token: "t", body: {} });
  expect(res.status).toBe(200);
  expect(calls.filter((u) => u.includes("/jobs/j1")).length).toBe(2);
});
