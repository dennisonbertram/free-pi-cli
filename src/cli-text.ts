// Help and version text, kept free of heavy imports so the bin shim (index.ts) can print them
// without loading the main chunk.
import { CLI_VERSION } from "./version";

export const HELP_TEXT = `
Freepi — free AI coding in your terminal; ads pay for the inference.

Usage:
  free-pi-cli                 start the coding agent (first run: a short guest trial, then sign in on freepi.ai)
  free-pi-cli --session <id>  resume a previous session
  free-pi-cli -c, --continue  resume the last session in this folder
  free-pi-cli --new           start a new session
  free-pi-cli --import [claude|codex|opencode]
                              continue a Claude Code, Codex or OpenCode session from this folder
                              (inside Freepi, /import does the same)
  free-pi-cli --model <id>    start on this model and keep it as your default (an id from /model, e.g. savant-1.4)
  free-pi-cli -p "<prompt>"   one-shot non-interactive run: print the answer on stdout and exit
  free-pi-cli --print "<prompt>" --json
                              same, with one JSON object on stdout
                              (use -p - to read the prompt from stdin)
  free-pi-cli --timp          start on the direct trustless TIMP private TEE model (Base USDC wallet)
  free-pi-cli timp <command>  set up and manage your local TIMP wallet, verifier, proof, and USDC withdrawals
                              (free-pi-cli timp --help for details)
  free-pi-cli --device-login  sign in with a GitHub device code instead of the browser page
  free-pi-cli --redeem <code> redeem a credit code from an email, then start
                              (inside Freepi, /redeem does the same)
  free-pi-cli --ref <code>    first-run referral code (from freepi.ai/?ref=)
  free-pi-cli --src <channel> first-run campaign attribution (from freepi.ai/?src=)
  free-pi-cli logout          sign out everywhere: revokes the sign-in server-side,
                              then removes the stored token; the next run signs in again
  free-pi-cli mcp <command>   add, remove, list, or sign in to your own MCP servers
                              (free-pi-cli mcp --help for details)
  free-pi-cli --version       print the CLI version
  free-pi-cli --help          show this help

Environment:
  FREEPI_BASE_URL        override the backend base URL (default https://api.freepi.ai)
  FREEPI_DEVICE_LOGIN=1  same as --device-login
  FREEPI_HERDR=0         disable Herdr pane status reports (also {"herdr":false} in ~/.free-pi/config.json)
  FREEPI_NO_AUTO_UPDATE  disable in-place self-update for this run
  FREEPI_NO_GRAVITY_PIXEL=1  do not run Gravity's ad-measurement pixel
  FREEPI_REF             same as --ref when the flag is omitted
  FREEPI_SRC             same as --src when the flag is omitted
`.trim();

export function versionLine(): string {
  return `free-pi-cli ${CLI_VERSION}`;
}
