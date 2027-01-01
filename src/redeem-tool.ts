// /redeem and `--redeem`: claim a single-use credit code (for example the outage apology code) through
// POST /me/redeem with the CLI's own JWT. Shared by the slash command and the startup flag. Never throws.
// Refusals (wrong account, expired, already used, bad code, rate limit) are information for the user,
// so they come back as warnings, not red errors. The server writes their wording.

export interface RedeemOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** True while this process is on a guest token. */
  isGuest?: () => boolean;
}

export interface RedeemResult {
  text: string;
  type: "info" | "warning" | "error";
}

export const REDEEM_USAGE = "Usage: /redeem FREEPI-XXXX-XXXX (the code from your email)";
export const REDEEM_GUEST_LINE = "Sign in with GitHub to redeem a code. Run /login.";

/** Refusal codes the server answers with; their message is shown as written. */
const REFUSALS = new Set(["not_found", "not_yours", "expired", "already_redeemed", "rate_limited", "guest_login_required", "not_redeemable"]);

export async function redeemCode(opts: RedeemOptions, rawCode: string): Promise<RedeemResult> {
  const code = rawCode.trim();
  if (!code) return { text: REDEEM_USAGE, type: "info" };
  if (opts.isGuest?.()) return { text: REDEEM_GUEST_LINE, type: "warning" };
  try {
    const res = await (opts.fetchImpl ?? fetch)(new URL("/me/redeem", opts.baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${await opts.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    const body = (await res.json().catch(() => undefined)) as
      | { ok?: unknown; credits_added?: unknown; balance?: unknown; code?: unknown; message?: unknown }
      | undefined;
    if (res.ok && body?.ok === true && typeof body.credits_added === "number" && typeof body.balance === "number") {
      if (typeof body.message === "string" && body.message) return { text: body.message, type: "info" };
      const n = (v: number) => v.toLocaleString("en-US");
      return { text: `Added ${n(body.credits_added)} credits. You now have ${n(body.balance)} credits.`, type: "info" };
    }
    if (typeof body?.code === "string" && REFUSALS.has(body.code) && typeof body.message === "string") {
      return { text: body.message, type: "warning" };
    }
    return { text: "Couldn't redeem your code (the server said no). Try again in a moment.", type: "error" };
  } catch {
    return { text: "Couldn't reach Freepi to redeem your code. Check your connection.", type: "error" };
  }
}
