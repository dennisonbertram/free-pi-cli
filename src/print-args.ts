// Flags for the non-interactive one-shot mode (`-p` / `--print`).
export interface PrintRequest {
  requested: boolean;
  json: boolean;
  /** The prompt text, or "-" to read it from stdin. */
  prompt?: string;
  error?: string;
}

export function parsePrintRequest(argv: readonly string[]): PrintRequest {
  let requested = false;
  let json = false;
  let prompt: string | undefined;
  let error: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "-p" || arg === "--print") {
      requested = true;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        error ??= `Missing value for ${arg}`;
      } else {
        prompt = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("-p=") || arg.startsWith("--print=")) {
      requested = true;
      const value = arg.slice(arg.indexOf("=") + 1);
      if (!value) error ??= `Missing value for ${arg.split("=")[0]}`;
      else prompt = value;
    }
  }
  if (json && !requested) error ??= "--json requires -p or --print";
  return { requested, json, prompt, error };
}
