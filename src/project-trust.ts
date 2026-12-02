// Decide, before the TUI starts, whether free-pi may load the current folder's
// project resources (.pi/mcp.json MCP servers, .pi/extensions, .pi/settings.json,
// .agents/skills ...). They can run code, so a cloned repo must not get that
// by default. pi's own CLI does the same check; the SDK path does not, and
// SettingsManager defaults to "trusted" unless told otherwise.
//
// The rule: a folder is trusted only by an explicit yes — the launch prompt's
// answer or a saved yes in the trust store. A folder with nothing to protect
// is untrusted, not trusted: nothing loads from it anyway, and resources
// written later (a model can create .pi/ mid-session) stay ignored on /new,
// /resume, /fork, /reload and in subagents. The SDK's own warning then tells
// the user to use /trust and restart.
//
// The answer is saved in pi's ProjectTrustStore under free-pi's agent dir,
// the same store `free-pi-cli mcp` reads, so "start free-pi-cli in the project
// to trust it" is true.
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "@earendil-works/pi-coding-agent";

import { styleYesNo } from "./prelaunch-style";

export const PROJECT_TRUST_PROMPT =
  "This folder has project settings for free-pi (.pi/ or .agents/skills), which can run code such as MCP servers and extensions. Trust this folder? [y/N] ";

export interface ProjectTrustDeps {
  hasTrustRequiringResources?: (cwd: string) => boolean;
  stdinIsTTY: boolean;
  log: (message: string) => void;
  askLine: (prompt: string) => Promise<string>;
}

export async function decideProjectTrust(cwd: string, agentDir: string, deps: ProjectTrustDeps): Promise<boolean> {
  const store = new ProjectTrustStore(agentDir);
  // A malformed trust file or a lock failure must not crash launch: read as no saved answer.
  let saved: boolean | null = null;
  try {
    saved = store.get(cwd);
  } catch {}
  // A saved answer (e.g. /trust in a still-empty folder, then restart) stands; otherwise nothing to protect = untrusted.
  if (typeof saved === "boolean") return saved;
  if (!(deps.hasTrustRequiringResources ?? hasTrustRequiringProjectResources)(cwd)) return false;
  if (!deps.stdinIsTTY) {
    deps.log("This folder has project settings (.pi/ or .agents/skills); they are ignored because it is not trusted.");
    return false;
  }
  const decision = /^y(es)?$/i.test((await deps.askLine(styleYesNo(PROJECT_TRUST_PROMPT))).trim());
  // Same reason: the answer stands even when it cannot be written back.
  try {
    store.set(cwd, decision);
  } catch {}
  return decision;
}

export function decideProjectTrustInteractive(cwd: string, agentDir: string): Promise<boolean> {
  return decideProjectTrust(cwd, agentDir, {
    stdinIsTTY: process.stdin.isTTY === true,
    log: (message) => console.log(message),
    askLine: async (prompt) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(prompt);
      } finally {
        rl.close();
      }
    },
  });
}

/** The saved answer in pi's trust store; a malformed file or lock failure means untrusted. */
function savedYes(agentDir: string, cwd: string): boolean {
  try {
    return new ProjectTrustStore(agentDir).get(cwd) === true;
  } catch {
    return false;
  }
}

/**
 * Trust for a runtime's folder. pi rebuilds the runtime with the target
 * session's cwd on /resume, /new, /fork, /import and /tree, so trust is decided
 * per folder, not once per launch — and it is decided the same way at every
 * rebuild, so settings written mid-session never become trusted on their own.
 * The rule: only an explicit yes counts — the launch answer (and only it) for the launch
 * folder, or a saved yes for any folder. Nothing is re-prompted here: the TUI
 * owns the terminal. An untrusted folder's resources stay ignored and the
 * SDK's warning tells the user to use /trust and restart.
 */
export function projectTrustForCwd(cwd: string, launch: { cwd: string; trusted: boolean }, agentDir: string): boolean {
  if (resolve(cwd) === resolve(launch.cwd)) return launch.trusted;
  return savedYes(agentDir, cwd);
}
