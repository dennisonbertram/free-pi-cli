import { expect, test } from "bun:test";
import { fetchStatusText } from "../src/status";

const service = (id: string, state = "up") => ({ id, state, uptime: "99.98", days: [null, 0, 4] });
const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
const read = (body: unknown, status?: number) => fetchStatusText("https://api.example.test", answer(body, status));
const base = { checked_at: "2026-12-22T17:51:30.000Z", incidents: [] };

test("/status: all up, with uptime and how many days it covers", async () => {
  const r = await read({ ...base, services: [service("api"), service("models"), service("new_thing", "down")] });
  expect(r.ok).toBe(true);
  expect(r.text).toBe(`All systems operational (checked 2026-12-22 17:51 UTC)

  CLI and API    ● Operational      99.98% uptime over 2 days
  Models         ● Operational      99.98% uptime over 2 days

History and past incidents: freepi.ai/status`);
});

test("/status: an outage names the services and says since when; an unknown service is not called up", async () => {
  const started_at = "2026-12-22T17:30:00.000Z";
  const { text } = await read({ ...base, services: [service("api", "down"), service("models", "down"), service("bots", "unknown")], incidents: [{ service: "api", started_at, ended_at: null }, { service: "models", started_at, ended_at: null }] });
  expect(text).toStartWith("Outage: CLI and API, Models");
  expect(text).toContain("Bots           ○ No recent check");
  expect(text).toContain("Since: CLI and API, Models, 2026-12-22 17:30 UTC");
});

test("/status: an old server, a broken answer and no network each say so without throwing", async () => {
  expect((await read({}, 404)).text).toContain("not available right now");
  expect((await read({ nope: 1 })).ok).toBe(false);
  const offline = await fetchStatusText("https://api.example.test", (async () => { throw new Error("offline"); }) as unknown as typeof fetch);
  expect(offline).toEqual({ ok: false, text: "Couldn't reach Freepi. Check your internet connection, then see freepi.ai/status for outages." });
});
