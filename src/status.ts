// /status: the same record as freepi.ai/status (GET /stats/status on the server), as text. No sign-in, no model turn.
const PAGE = "freepi.ai/status";
const TIMEOUT_MS = 8_000;
const NAMES: Record<string, string> = { api: "CLI and API", models: "Models", sign_in: "Sign-in", inference: "Developer API", bots: "Bots", website: "Website" };
const STATES: Record<string, string> = { up: "● Operational", down: "✗ Outage" };
const UNKNOWN = "○ No recent check";

interface Feed {
  checked_at: string | null;
  services: { id: string; state: string; uptime: string | null; days: (number | null)[] }[];
  incidents: { service: string; started_at: string; ended_at: string | null }[];
}

const utc = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

export function formatStatus(feed: Feed): string {
  // Services this version does not know are left out: it has no name for them.
  const services = feed.services.filter((s) => NAMES[s.id]);
  const down = services.filter((s) => s.state === "down");
  const head = down.length
    ? `Outage: ${down.map((s) => NAMES[s.id]).join(", ")}`
    : services.every((s) => s.state === "up") ? "All systems operational" : "Some services have no recent check";
  const rows = services.map((s) => {
    const known = s.days.filter((d) => d !== null).length;
    const uptime = s.uptime && known ? `${s.uptime}% uptime over ${known} day${known === 1 ? "" : "s"}` : "";
    return `  ${NAMES[s.id]!.padEnd(15)}${(STATES[s.state] ?? UNKNOWN).padEnd(19)}${uptime}`.trimEnd();
  });
  const lines = [`${head}${feed.checked_at ? ` (checked ${utc(feed.checked_at)})` : ""}`, "", ...rows];
  const last = feed.incidents.find((i) => NAMES[i.service]);
  if (last) {
    const names = feed.incidents.filter((i) => i.started_at === last.started_at && NAMES[i.service]).map((i) => NAMES[i.service]);
    lines.push("", `${last.ended_at ? "Last outage" : "Since"}: ${names.join(", ")}, ${utc(last.started_at)}${last.ended_at ? ` to ${utc(last.ended_at)}` : ""}`);
  }
  return [...lines, "", `History and past incidents: ${PAGE}`].join("\n");
}

/** Never throws. ok = the record was read, whatever it says. */
export async function fetchStatusText(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; text: string }> {
  try {
    const res = await fetchImpl(new URL("/stats/status", baseUrl), { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { ok: false, text: `Freepi answered, but its status record is not available right now. See ${PAGE}.` };
    const feed = (await res.json()) as Feed;
    if (!Array.isArray(feed?.services) || !Array.isArray(feed.incidents)) throw new Error("unexpected answer");
    return { ok: true, text: formatStatus(feed) };
  } catch {
    return { ok: false, text: `Couldn't reach Freepi. Check your internet connection, then see ${PAGE} for outages.` };
  }
}
