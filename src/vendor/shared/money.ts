// Money conversion helpers: integer micro-dollars, never a JS float. Shared by the
// client display code (credits.ts) and the server's cap and lane logic.

/** Parses a decimal string (or a config number) into integer micro-dollars. */
export function usdToMicros(value: string | number): bigint {
  const s = typeof value === "number" ? value.toFixed(6) : String(value).trim();
  const negative = s.startsWith("-");
  const [whole = "0", frac = ""] = (negative ? s.slice(1) : s).split(".");
  const micros = BigInt(whole || "0") * 1_000_000n + BigInt(`${frac}000000`.slice(0, 6));
  return negative ? -micros : micros;
}

/** Display-only: integer micros → JS number at the API boundary (never fed back into a cap). */
export function microsToUsdNumber(micros: bigint): number {
  const negative = micros < 0n;
  const abs = negative ? -micros : micros;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0");
  return Number(`${negative ? "-" : ""}${whole}.${frac}`);
}
