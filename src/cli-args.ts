// Pure argv parsing for the local commands (help / version / logout / mcp) and the
// `--session <id>` resume flag (and the `--device-login` run flag), extracted from index.ts (untestable: main() runs on import) as a test seam.
//
// Privacy note, same invariant as run()'s decline path: the commands parsed
// here print or touch local files and exit, never reading the session for a
// turn. The one server call is `logout` POSTing /auth/logout-all with the
// stored token to revoke the sign-in before deleting it — and `mcp` reads
// and writes mcp.json and connects only to the MCP servers the user names.
// --session is not one of them: it maps to { kind: "run" } (the id is validated
// in run.ts). Only { kind: "run" } proceeds into the consent-gated flow.
import { parseReferralCode, parseSignupSrc } from "@freepi/shared";
import { HELP_TEXT, versionLine } from "./cli-text";

export { HELP_TEXT, versionLine };

export type CliCommand =
  | { kind: "run" }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "logout" }
  | { kind: "mcp"; args: string[] }
  | { kind: "timp"; args: string[] }
  | { kind: "unknown"; arg: string };

/**
 * argv is process.argv.slice(2). Anything unrecognized — including trailing
 * args after a valid command — is { kind: "unknown" } so index.ts can show
 * help and exit nonzero, rather than silently ignoring input the way the
 * arg-less CLI used to (a typo'd `free-pi-cli loguot` must not quietly start
 * a full agent session and burn ad-funded tokens).
 */
export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [first, ...rest] = argv;
  if (first === undefined) return { kind: "run" };

  // Everything after `mcp` belongs to pi's mcp command, so pass it through untouched.
  if (first === "mcp") return { kind: "mcp", args: rest };
  // Everything after `timp` belongs to the direct TIMP wallet/verifier CLI (no Freepi login required).
  if (first === "timp") return { kind: "timp", args: rest };

  let kind: "help" | "version" | "logout";
  if (first === "--help" || first === "-h" || first === "help") kind = "help";
  else if (first === "--version" || first === "-v") kind = "version";
  else if (first === "logout") kind = "logout";
  else {
    // --session / -c / --continue / --resume / --new / --ref / --src / --model are run flags.
    // Anything else is unknown so a typo cannot start a token-burning session.
    let i = 0;
    while (i < argv.length) {
      const arg = argv[i] as string;
      if (arg === "-c" || arg === "--continue" || arg === "--resume" || arg === "--new" || arg === "--device-login" || arg === "--timp") {
        i += 1;
        continue;
      }
      if (arg === "--import") {
        i += 1;
        if (argv[i] === "claude" || argv[i] === "codex" || argv[i] === "opencode") i += 1;
        continue;
      }
      if (arg === "--import=claude" || arg === "--import=codex" || arg === "--import=opencode") {
        i += 1;
        continue;
      }
      if (arg === "--session" || arg === "--ref" || arg === "--src" || arg === "--redeem" || arg === "--model") {
        i += 1;
        if (argv[i] && !String(argv[i]).startsWith("--")) i += 1;
        continue;
      }
      if (arg.startsWith("--session=") || arg.startsWith("--ref=") || arg.startsWith("--src=") || arg.startsWith("--redeem=") || arg.startsWith("--model=")) {
        i += 1;
        continue;
      }
      if (arg === "-p" || arg === "--print") {
        const value = argv[i + 1];
        if (value !== undefined && !value.startsWith("--")) i += 1;
        i += 1;
        continue;
      }
      if (arg.startsWith("-p=") || arg.startsWith("--print=")) {
        i += 1;
        continue;
      }
      if (arg === "--json") {
        i += 1;
        continue;
      }
      return { kind: "unknown", arg };
    }
    return { kind: "run" };
  }

  if (rest.length > 0) return { kind: "unknown", arg: rest[0] as string };
  return { kind };
}

export interface AttributionFlags {
  referralCode?: string;
  signupSrc?: string;
  error?: string;
}

/**
 * Reads `--ref` / `--src` (space or `=`) plus FREEPI_REF / FREEPI_SRC.
 * An explicit invalid flag is an error (like --session). Junk env is ignored.
 */
export function parseAttributionFlags(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): AttributionFlags {
  let referralRaw: string | undefined;
  let signupRaw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--ref" || arg === "--src") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) return { error: `Missing value for ${arg}` };
      if (arg === "--ref") referralRaw = value;
      else signupRaw = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--ref=")) referralRaw = arg.slice("--ref=".length);
    else if (arg.startsWith("--src=")) signupRaw = arg.slice("--src=".length);
  }

  if (referralRaw !== undefined) {
    const parsed = parseReferralCode(referralRaw);
    if (!parsed) return { error: "Invalid --ref value" };
    referralRaw = parsed;
  } else {
    referralRaw = parseReferralCode(env.FREEPI_REF);
  }
  if (signupRaw !== undefined) {
    const parsed = parseSignupSrc(signupRaw);
    if (!parsed) return { error: "Invalid --src value" };
    signupRaw = parsed;
  } else {
    signupRaw = parseSignupSrc(env.FREEPI_SRC);
  }
  return { referralCode: referralRaw, signupSrc: signupRaw };
}

/** `--redeem <code>` or `--redeem=<code>`. A flag with no code is still "requested" (run() then shows the usage line). */
export function parseRedeemFlag(argv: readonly string[]): { requested: boolean; code: string | undefined } {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--redeem") {
      const next = argv[i + 1];
      return { requested: true, code: next && !next.startsWith("--") ? next : undefined };
    }
    if (arg.startsWith("--redeem=")) return { requested: true, code: arg.slice("--redeem=".length) || undefined };
  }
  return { requested: false, code: undefined };
}

/** `--model <id>` or `--model=<id>`: start on this model (run.ts checks it against the served catalog). A flag with no id is still "requested". */
export function parseModelFlag(argv: readonly string[]): { requested: boolean; id: string | undefined } {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--model") {
      const next = argv[i + 1];
      return { requested: true, id: next && !next.startsWith("--") ? next : undefined };
    }
    if (arg.startsWith("--model=")) return { requested: true, id: arg.slice("--model=".length) || undefined };
  }
  return { requested: false, id: undefined };
}

/**
 * `--import` (any agent) or `--import claude|codex|opencode` / `--import=claude|codex|opencode`.
 * argv may include the node and script paths; they never look like the flag.
 */
export function parseImportFlag(argv: readonly string[]): { requested: boolean; source: "claude" | "codex" | "opencode" | undefined } {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--import") {
      const next = argv[i + 1];
      return { requested: true, source: next === "claude" || next === "codex" || next === "opencode" ? next : undefined };
    }
    if (arg === "--import=claude" || arg === "--import=codex" || arg === "--import=opencode") {
      return { requested: true, source: arg.slice("--import=".length) as "claude" | "codex" | "opencode" };
    }
  }
  return { requested: false, source: undefined };
}
