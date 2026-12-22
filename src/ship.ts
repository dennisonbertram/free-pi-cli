// `/ship` — one-command PR autopilot for Freepi CLI.
// Inspects local git + GitHub PR preflight state deterministically, refuses cleanly when
// there is nothing to ship (or prints a plan on `--dry-run` / `status`), and otherwise
// dispatches a structured autopilot turn to commit, push, open/update the PR, monitor CI
// & review feedback, fix issues, and merge.
import { spawnSync } from "node:child_process";
export interface ShipPiLike { sendUserMessage: (msg: string) => unknown; }
export interface ShipCtxLike { cwd: string; ui: { notify: (msg: string, level?: "info" | "warning" | "error") => void }; }

export const SHIP_DESCRIPTION =
  "Ship your changes end-to-end: test, commit, push, open PR, fix CI/review, and merge (--draft, --no-merge, --dry-run).";

export interface ShipOptions {
  draft: boolean;
  noMerge: boolean;
  dryRun: boolean;
  base?: string;
  note: string;
}

export interface ShipPrInfo {
  number: number;
  url: string;
  state: string;
  isDraft: boolean;
}

export interface ShipPreflight {
  inGitRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  detached: boolean;
  baseBranch: string;
  onBaseBranch: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changedFiles: string[];
  commitsAhead: number;
  hasRemoteOrigin: boolean;
  ghAvailable: boolean;
  existingPr: ShipPrInfo | null;
}

export type ExecResult = { status: number; stdout: string; stderr: string };
export type ExecFn = (cmd: string, args: string[], cwd: string) => ExecResult;

const defaultExec: ExecFn = (cmd, args, cwd) => {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 8_000 });
  return {
    status: res.status ?? (res.error ? 1 : 0),
    // Preserve leading spaces on stdout (e.g. `git status --porcelain` lines like " M README.md").
    stdout: (res.stdout ?? "").trimEnd(),
    stderr: (res.stderr ?? "").trim(),
  };
};

/** Parse `/ship` arguments into flags plus any free-text note. */
export function parseShipArgs(raw: string): ShipOptions {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let draft = false;
  let noMerge = false;
  let dryRun = false;
  let base: string | undefined;
  const noteParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--draft" || t === "-d") {
      draft = true;
    } else if (t === "--no-merge") {
      noMerge = true;
    } else if (t === "--dry-run" || t === "status" || t === "--status") {
      dryRun = true;
    } else if (t === "--base" && i + 1 < tokens.length) {
      base = tokens[++i]!;
    } else if (t.startsWith("--base=")) {
      const val = t.slice("--base=".length).trim();
      if (val) base = val;
    } else {
      noteParts.push(t);
    }
  }

  return { draft, noMerge, dryRun, ...(base ? { base } : {}), note: noteParts.join(" ") };
}

function detectBaseBranch(cwd: string, exec: ExecFn, explicitBase?: string): string {
  if (explicitBase) return explicitBase;
  const sym = exec("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], cwd);
  if (sym.status === 0 && sym.stdout) {
    const stripped = sym.stdout.replace(/^origin\//, "");
    if (stripped) return stripped;
  }
  for (const candidate of ["main", "master"]) {
    const check = exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`], cwd);
    if (check.status === 0) return candidate;
  }
  return "main";
}

/** Deterministic, read-only git + gh preflight for `/ship`. */
export function inspectShipPreflight(cwd: string, exec: ExecFn = defaultExec, explicitBase?: string): ShipPreflight {
  const inside = exec("git", ["rev-parse", "--is-inside-work-tree"], cwd);
  if (inside.status !== 0 || inside.stdout !== "true") {
    return {
      inGitRepo: false,
      repoRoot: null,
      branch: null,
      detached: false,
      baseBranch: explicitBase ?? "main",
      onBaseBranch: false,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      changedFiles: [],
      commitsAhead: 0,
      hasRemoteOrigin: false,
      ghAvailable: false,
      existingPr: null,
    };
  }

  const rootRes = exec("git", ["rev-parse", "--show-toplevel"], cwd);
  const repoRoot = rootRes.status === 0 && rootRes.stdout ? rootRes.stdout : cwd;

  const branchRes = exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd);
  const detached = branchRes.status !== 0 || !branchRes.stdout;
  const branch = detached ? null : branchRes.stdout;

  const baseBranch = detectBaseBranch(cwd, exec, explicitBase);
  const onBaseBranch = Boolean(branch && branch === baseBranch);

  const statusRes = exec("git", ["status", "--porcelain"], cwd);
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  const changedFiles: string[] = [];
  if (statusRes.status === 0 && statusRes.stdout) {
    for (const line of statusRes.stdout.split("\n")) {
      if (line.length < 3) continue;
      const x = line[0]!;
      const y = line[1]!;
      const file = line.slice(3).trim();
      if (file) changedFiles.push(file);
      if (x === "?" && y === "?") {
        untrackedCount++;
      } else {
        if (x !== " " && x !== "?") stagedCount++;
        if (y !== " " && y !== "?") unstagedCount++;
      }
    }
  }

  const originRes = exec("git", ["remote", "get-url", "origin"], cwd);
  const hasRemoteOrigin = originRes.status === 0 && Boolean(originRes.stdout);

  let commitsAhead = 0;
  const baseRef = hasRemoteOrigin ? `origin/${baseBranch}` : baseBranch;
  const aheadRes = exec("git", ["rev-list", "--count", `${baseRef}..HEAD`], cwd);
  if (aheadRes.status === 0 && /^\d+$/.test(aheadRes.stdout)) {
    commitsAhead = Number(aheadRes.stdout);
  } else if (hasRemoteOrigin) {
    const localAhead = exec("git", ["rev-list", "--count", `${baseBranch}..HEAD`], cwd);
    if (localAhead.status === 0 && /^\d+$/.test(localAhead.stdout)) commitsAhead = Number(localAhead.stdout);
  }

  const ghVer = exec("gh", ["--version"], cwd);
  const ghAvailable = ghVer.status === 0;

  let existingPr: ShipPrInfo | null = null;
  if (ghAvailable && hasRemoteOrigin && branch && !onBaseBranch) {
    const prRes = exec("gh", ["pr", "view", "--json", "number,url,state,isDraft"], cwd);
    if (prRes.status === 0 && prRes.stdout) {
      try {
        const parsed = JSON.parse(prRes.stdout) as Partial<ShipPrInfo>;
        if (typeof parsed.number === "number" && typeof parsed.url === "string" && parsed.state === "OPEN") {
          existingPr = {
            number: parsed.number,
            url: parsed.url,
            state: parsed.state,
            isDraft: Boolean(parsed.isDraft),
          };
        }
      } catch {
        // Ignore malformed gh output; the agent can check PR state directly.
      }
    }
  }

  return {
    inGitRepo: true,
    repoRoot,
    branch,
    detached,
    baseBranch,
    onBaseBranch,
    stagedCount,
    unstagedCount,
    untrackedCount,
    changedFiles,
    commitsAhead,
    hasRemoteOrigin,
    ghAvailable,
    existingPr,
  };
}

export function hasWorkToShip(p: ShipPreflight): boolean {
  return p.changedFiles.length > 0 || p.commitsAhead > 0 || p.existingPr !== null;
}

/** Human-readable summary for `/ship --dry-run` (and TUI status). */
export function formatShipPreflight(p: ShipPreflight, opts: ShipOptions): string {
  const mode = opts.draft ? "draft PR (no merge)" : opts.noMerge ? "PR ready (no merge)" : "full autopilot (squash-merge when green)";
  const lines = [
    `Ship preflight (${mode}):`,
    `  Branch: ${p.detached ? "(detached HEAD)" : p.branch} -> base ${p.baseBranch}${p.onBaseBranch ? " (will create feature branch)" : ""}`,
    `  Changes: ${p.stagedCount} staged, ${p.unstagedCount} unstaged, ${p.untrackedCount} untracked | ${p.commitsAhead} commit(s) ahead`,
    `  Remote origin: ${p.hasRemoteOrigin ? "yes" : "no"} | gh CLI: ${p.ghAvailable ? "available" : "not found"}`,
  ];
  if (p.existingPr) {
    lines.push(`  Open PR: #${p.existingPr.number}${p.existingPr.isDraft ? " (draft)" : ""} — ${p.existingPr.url}`);
  }
  if (p.changedFiles.length > 0) {
    const preview = p.changedFiles.slice(0, 8).join(", ");
    const more = p.changedFiles.length > 8 ? ` (+${p.changedFiles.length - 8} more)` : "";
    lines.push(`  Files: ${preview}${more}`);
  }
  if (opts.note) {
    lines.push(`  Note: ${opts.note}`);
  }
  return lines.join("\n");
}

/** Build the structured autopilot prompt sent to the coding agent when `/ship` runs. */
export function buildShipPrompt(p: ShipPreflight, opts: ShipOptions): string {
  const steps: string[] = [];
  if (p.onBaseBranch || p.detached) {
    steps.push(
      `1. Create a clean, descriptive feature branch from HEAD before committing (never push directly to \`${p.baseBranch}\`).`,
    );
  } else {
    steps.push(`1. Stay on branch \`${p.branch}\` targeting base \`${p.baseBranch}\`.`);
  }

  steps.push(
    "2. Inspect `git status` and `git diff`. Run the repository's focused typecheck/tests for the changed files and fix any failures before committing. Never commit secrets, credentials, or `.env` files.",
  );

  if (p.changedFiles.length > 0) {
    steps.push("3. Stage the intended changes and create a clear, concise conventional commit.");
  } else {
    steps.push("3. Working tree is already clean; verify the existing commits ahead of base are tidy.");
  }

  if (!p.hasRemoteOrigin) {
    steps.push(
      "4. No `origin` remote is configured: stop after local verification and commit, and tell the user how to add a remote and push.",
    );
  } else if (!p.ghAvailable) {
    steps.push(
      "4. Push the branch to `origin` (`git push -u origin <branch>`). Since `gh` CLI is not installed, print the compare/PR URL and stop cleanly.",
    );
  } else {
    const prAction = p.existingPr
      ? `Push your branch to update existing PR #${p.existingPr.number} (${p.existingPr.url}).`
      : `Push the branch (\`git push -u origin <branch>\`) and open a ${opts.draft ? "draft " : ""}PR against \`${p.baseBranch}\` via \`gh pr create\` with a clear title and concise summary of what changed and how it was tested.`;
    steps.push(`4. ${prAction}`);
    steps.push(
      "5. Check PR CI status and review comments (avoid tight polling loops; use reasonable intervals or repo status helpers). If any CI check fails or a reviewer flags a real bug/security issue, fix it, re-test, commit, and push until CI is green.",
    );
    if (opts.draft || opts.noMerge) {
      steps.push(
        `6. Do NOT merge (${opts.draft ? "`--draft`" : "`--no-merge`"} was requested). Report the PR URL, CI status, and any open notes.`,
      );
    } else {
      steps.push(
        "6. Once CI is green and review findings are resolved, merge the PR (`gh pr merge --squash --auto` or `gh pr merge --squash --delete-branch`) and report the PR URL, checks summary, and final merge SHA.",
      );
    }
  }

  const lines = [
    "Run `/ship` end-to-end for the current repository.",
    "",
    "Preflight snapshot:",
    `- Branch: ${p.detached ? "detached HEAD" : p.branch} (base: ${p.baseBranch})`,
    `- Working tree: ${p.stagedCount} staged, ${p.unstagedCount} unstaged, ${p.untrackedCount} untracked`,
    `- Commits ahead of ${p.baseBranch}: ${p.commitsAhead}`,
    `- Remote origin: ${p.hasRemoteOrigin ? "present" : "missing"} | gh CLI: ${p.ghAvailable ? "available" : "missing"}`,
    ...(p.existingPr ? [`- Open PR: #${p.existingPr.number} (${p.existingPr.url})`] : []),
    ...(opts.note ? ["", `User note: ${opts.note}`] : []),
    "",
    "Protocol:",
    ...steps,
  ];
  return lines.join("\n");
}

export async function runShipCommand(
  pi: ShipPiLike,
  args: string,
  ctx: ShipCtxLike,
  exec: ExecFn = defaultExec,
): Promise<boolean> {
  const opts = parseShipArgs(args);
  const preflight = inspectShipPreflight(ctx.cwd, exec, opts.base);

  if (!preflight.inGitRepo) {
    ctx.ui.notify("/ship needs a git repository.", "warning");
    return false;
  }

  if (!hasWorkToShip(preflight)) {
    ctx.ui.notify(
      `Nothing to ship — working tree is clean and branch is up to date with ${preflight.baseBranch}.`,
      "info",
    );
    return false;
  }

  if (opts.dryRun) {
    ctx.ui.notify(formatShipPreflight(preflight, opts), "info");
    return false;
  }

  const summary = preflight.existingPr
    ? `Shipping to PR #${preflight.existingPr.number}…`
    : `Shipping ${preflight.changedFiles.length > 0 ? `${preflight.changedFiles.length} changed file(s)` : `${preflight.commitsAhead} commit(s)`} toward ${preflight.baseBranch}…`;
  ctx.ui.notify(summary, "info");
  await Promise.resolve(pi.sendUserMessage(buildShipPrompt(preflight, opts)));
  return true;
}
