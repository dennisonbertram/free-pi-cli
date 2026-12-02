// first_session_starter experiment (treatment only): on a brand-new user's first launch,
// offer three starter prompts for this folder, picked with one key and sent as the first
// message exactly as if typed. Printed before the TUI; nothing here is sent to the model
// except the prompt the user picks. The folder is classified by names only (empty vs a
// project manifest), never by reading file contents.
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { looksLikeProject } from "./onboarding";
import { getFreePiAgentDir } from "./paths";

export const STARTER_EXPERIMENT = "first_session_starter";

export interface StarterChoice {
  label: string;
  prompt: string;
}

export const STARTER_PROJECT: StarterChoice[] = [
  {
    label: "Explain this project",
    prompt: "Explain this project: what it does, how it is organized, and where to start reading.",
  },
  {
    label: "Find a small bug and fix it",
    prompt: "Look through this project for one small bug and fix it. Tell me what you changed.",
  },
  {
    label: "Write tests for the most important code",
    prompt: "Write tests for the most important function in this project, then run them.",
  },
];

export const STARTER_EMPTY: StarterChoice[] = [
  {
    label: "Build a small web page",
    prompt: "Build a small web page in this folder with HTML and CSS, then tell me how to open it.",
  },
  {
    label: "Make a tiny command-line tool",
    prompt: "Build a tiny command-line tool in this folder and run it to show that it works.",
  },
  {
    label: "Write a script that lists files by size",
    prompt: "Write a short script in this folder that lists the files in a directory by size, then run it.",
  },
];

export const STARTER_HEADER_PROJECT = "Not sure where to start? Press 1, 2 or 3 to send one of these, or any other key to skip:";
export const STARTER_HEADER_EMPTY = "This folder is empty. Press 1, 2 or 3 to start with one of these, or any other key to skip:";

/** Once-only marker in the agent dir: written the moment the picker is shown. */
export function getStarterMarkerPath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "starter-shown");
}

export function starterShownBefore(agentDir?: string): boolean {
  return existsSync(getStarterMarkerPath(agentDir));
}

/** Choices for `cwd`, or undefined when the picker should not show (a non-empty folder with no project manifest, or home). */
export function starterChoices(cwd: string = process.cwd(), home: string = homedir()): StarterChoice[] | undefined {
  if (looksLikeProject(cwd, home)) return STARTER_PROJECT;
  try {
    if (realpathSync(cwd) === realpathSync(home)) return undefined;
    if (readdirSync(cwd).every((f) => f === ".DS_Store")) return STARTER_EMPTY;
  } catch {}
  return undefined;
}

export function formatStarterMenu(choices: StarterChoice[]): string {
  const header = choices === STARTER_EMPTY ? STARTER_HEADER_EMPTY : STARTER_HEADER_PROJECT;
  return `\n${header}\n${choices.map((c, i) => `  ${i + 1}  ${c.label}`).join("\n")}\n`;
}

/** Index picked by a key, "dismiss" for any other key, "abort" for Ctrl-C. */
export function parseStarterKey(raw: string, count: number): number | "dismiss" | "abort" {
  if (raw.includes("\x03")) return "abort";
  // Only a lone key press picks; pasted text or a longer chunk that starts with a digit just skips.
  const n = Number(raw);
  return raw.length === 1 && Number.isInteger(n) && n >= 1 && n <= count ? n - 1 : "dismiss";
}
