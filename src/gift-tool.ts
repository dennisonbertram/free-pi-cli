// /gift <credits> and /gift list: an owner account (ABUSE_EXEMPT_GITHUB_IDS) mints a single-use premium credit code through
// POST /me/gift-codes and lists its codes through GET /me/gift-codes. The server decides who may; any other account gets a 403.
// Never throws.
import type { RedeemOptions, RedeemResult } from "./redeem-tool";

export const GIFT_USAGE = "Usage: /gift <credits> (for example /gift 50000), or /gift list";

type Json = Record<string, unknown> | undefined;

async function call(opts: RedeemOptions, method: "GET" | "POST", body?: object): Promise<{ ok: boolean; status: number; json: Json }> {
  const res = await (opts.fetchImpl ?? fetch)(new URL("/me/gift-codes", opts.baseUrl), {
    method,
    headers: { authorization: `Bearer ${await opts.getToken()}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  return { ok: res.ok, status: res.status, json: (await res.json().catch(() => undefined)) as Json };
}

export async function giftCommand(opts: RedeemOptions, rawArgs: string): Promise<RedeemResult> {
  const args = rawArgs.trim();
  const list = args.toLowerCase() === "list";
  const credits = Number(args.replace(/[,_]/g, ""));
  if (!list && !(Number.isInteger(credits) && credits > 0)) return { text: GIFT_USAGE, type: "info" };
  try {
    const r = list ? await call(opts, "GET") : await call(opts, "POST", { credits });
    if (r.ok && list && Array.isArray(r.json?.codes)) {
      const rows = r.json.codes as Array<{ code: string; credits: number; created_at: string; redeemed_by: string | null; redemptions: number }>;
      if (rows.length === 0) return { text: "No gift codes yet. Make one with /gift <credits>.", type: "info" };
      const lines = rows.map((c) => `${c.code}  ${Number(c.credits).toLocaleString("en-US")} credits  ${String(c.created_at).slice(0, 10)}  ${c.redeemed_by ? `used by ${c.redeemed_by}` : c.redemptions > 0 ? "used" : "unused"}`);
      return { text: lines.join("\n"), type: "info" };
    }
    if (r.ok && typeof r.json?.code === "string" && typeof r.json.share === "string") {
      return { text: `Gift code: ${r.json.code}\n${r.json.share}`, type: "info" };
    }
    if (typeof r.json?.message === "string") return { text: r.json.message, type: "warning" };
    return { text: "Couldn't make a gift code (the server said no). Try again in a moment.", type: "error" };
  } catch {
    return { text: "Couldn't reach free-pi to make a gift code. Check your connection.", type: "error" };
  }
}
