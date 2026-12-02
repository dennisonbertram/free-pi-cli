// Client-only ad display config. The server has its own, larger config, which is not part of the client.
// Defaults and env var names match the server's values for these two fields.
export interface Config {
  /** Show the inline ad card once every Nth assistant turn. */
  adInlineTurnFrequency: number;
  /** Minimum terminal width (columns) for the framed ad card; below it a plain line is shown. */
  adMinColumns: number;
}

// Unset, blank, non-numeric or non-integer values fall back to the default.
function envInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isInteger(n) ? n : fallback;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return {
    adInlineTurnFrequency: envInt(env.AD_INLINE_TURN_FREQUENCY, 5),
    adMinColumns: envInt(env.AD_MIN_COLUMNS, 60),
  };
}
