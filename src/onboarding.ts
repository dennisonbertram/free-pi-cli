// First-run onboarding intro. Printed once — on a user's first run (the
// no-JWT path in run.ts), right after consent and ABOVE the device-login
// instructions they must read, so it is guaranteed seen even though the pi TUI
// takes over the screen afterwards. A returning user (JWT on disk) never sees
// it again. Skippable with FREEPI_NO_INTRO. Deliberately free-pi-specific: it
// does NOT duplicate the pi TUI's own key-hint line (pi prints that itself).
//
// Kept OUT of consent.ts and the pi-ads sandbox surface on purpose — it's a
// plain pre-TUI console message via the caller's `log`, nothing more.

import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { styleIntro } from "./prelaunch-style";

export const INTRO_ENV_SKIP = "FREEPI_NO_INTRO";

export const INTRO_TEXT =
  "Tell Freepi what to build, fix, or explain. Resume later with: npx -y free-pi-cli@latest --continue";

/** True when the user opted out of the first-run intro via env. */
export function introSkipped(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[INTRO_ENV_SKIP];
  return v === "1" || v === "true";
}

/**
 * Print the first-run intro unless the user opted out. Pure I/O via `log` so
 * run.ts stays testable; call it only on the first-run (no-JWT) path.
 */
export function showIntro(log: (message: string) => void, env: NodeJS.ProcessEnv = process.env): void {
  if (introSkipped(env)) return;
  log(`\n${styleIntro(INTRO_TEXT)}\n`);
}

// retain.first_task experiment: a one-time, terminal-only hint on a new user's
// first launch (treatment only). Printed via the caller's `log`, never sent to
// the model. Evidence: first sessions in an existing project return next day
// far more often than ones in a brand-new folder.
export const FIRST_TASK_EXPERIMENT = "retain.first_task";

const PROJECT_MARKERS = [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml", "Gemfile", "composer.json"];

export type FolderKind = "project" | "empty" | "general";

function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** True when `cwd` looks like an existing project (git repo or common manifest). The home directory never counts. */
export function looksLikeProject(cwd: string, home: string = homedir()): boolean {
  try {
    if (realpathSync(cwd) === realpathSync(home)) return false;
    if (PROJECT_MARKERS.some((m) => existsSync(join(cwd, m)))) return true;
    return readdirSync(cwd).some((f) => /\.(sln|csproj)$/.test(f));
  } catch {
    return false;
  }
}

/** Classify `cwd` by directory name and manifest presence only (never reads file contents). */
export function classifyFolder(cwd: string = process.cwd(), home: string = homedir()): FolderKind {
  if (looksLikeProject(cwd, home)) return "project";
  if (samePath(cwd, home) || samePath(cwd, join(home, "Desktop")) || samePath(cwd, join(home, "Downloads"))) {
    return "general";
  }
  try {
    if (readdirSync(cwd).every((f) => f === ".DS_Store")) return "empty";
  } catch {}
  return "general";
}

export const FIRST_TASK_PROJECT_TEXT = `
Try one of these on this project — just type it:
  • Explain how this project is organized
  • Find and fix one bug
  • Add a test for the most important function
`.trim();

export const FIRST_TASK_EMPTY_TEXT = `
This folder doesn't look like a project. Freepi works best on code you
already have: quit, "cd" into a project, and run "npx -y free-pi-cli@latest" there.
Or just type: Create a small runnable hello-world app here and run it
`.trim();

/** Print the first-task hint for `cwd`. Returns the text shown (for tests). */
export function showFirstTaskHint(
  log: (message: string) => void,
  cwd: string = process.cwd(),
  home: string = homedir(),
): string {
  const text = looksLikeProject(cwd, home) ? FIRST_TASK_PROJECT_TEXT : FIRST_TASK_EMPTY_TEXT;
  log(`\n${text}\n`);
  return text;
}
