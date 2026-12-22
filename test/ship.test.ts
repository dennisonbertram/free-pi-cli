import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildShipPrompt,
  formatShipPreflight,
  hasWorkToShip,
  inspectShipPreflight,
  parseShipArgs,
  runShipCommand,
  type ExecFn,
  type ExecResult,
} from "../src/ship";

function stubExec(map: Record<string, ExecResult>): ExecFn {
  return (cmd, args) => {
    const key = `${cmd} ${args.join(" ")}`;
    return map[key] ?? { status: 1, stdout: "", stderr: "not mocked" };
  };
}

describe("parseShipArgs", () => {
  test("parses defaults and flags with free-text note", () => {
    expect(parseShipArgs("")).toEqual({ draft: false, noMerge: false, dryRun: false, note: "" });
    expect(parseShipArgs("--draft --no-merge --base release/1 fix flaky test")).toEqual({
      draft: true,
      noMerge: true,
      dryRun: false,
      base: "release/1",
      note: "fix flaky test",
    });
    expect(parseShipArgs("status --base=develop")).toEqual({
      draft: false,
      noMerge: false,
      dryRun: true,
      base: "develop",
      note: "",
    });
  });
});

describe("inspectShipPreflight & runShipCommand", () => {
  test("refuses cleanly outside a git repository without sending a turn", async () => {
    const notices: Array<{ msg: string; level?: string }> = [];
    const sent: string[] = [];
    const exec = stubExec({
      "git rev-parse --is-inside-work-tree": { status: 128, stdout: "", stderr: "not a git repo" },
    });
    const ran = await runShipCommand(
      { sendUserMessage: (m: string) => { sent.push(m); } },
      "",
      { cwd: "/tmp/not-a-repo", ui: { notify: (msg: string, level?: string) => notices.push({ msg, level }) } },
      exec,
    );
    expect(ran).toBe(false);
    expect(sent).toEqual([]);
    expect(notices[0]?.msg).toContain("needs a git repository");
  });

  test("refuses cleanly when working tree is clean and branch has 0 commits ahead", async () => {
    const notices: Array<{ msg: string; level?: string }> = [];
    const sent: string[] = [];
    const exec = stubExec({
      "git rev-parse --is-inside-work-tree": { status: 0, stdout: "true", stderr: "" },
      "git rev-parse --show-toplevel": { status: 0, stdout: "/repo", stderr: "" },
      "git symbolic-ref --quiet --short HEAD": { status: 0, stdout: "main", stderr: "" },
      "git symbolic-ref --quiet --short refs/remotes/origin/HEAD": { status: 0, stdout: "origin/main", stderr: "" },
      "git status --porcelain": { status: 0, stdout: "", stderr: "" },
      "git remote get-url origin": { status: 0, stdout: "https://github.com/org/repo.git", stderr: "" },
      "git rev-list --count origin/main..HEAD": { status: 0, stdout: "0", stderr: "" },
      "gh --version": { status: 0, stdout: "gh version 2.60.0", stderr: "" },
    });
    const preflight = inspectShipPreflight("/repo", exec);
    expect(hasWorkToShip(preflight)).toBe(false);
    const ran = await runShipCommand(
      { sendUserMessage: (m: string) => { sent.push(m); } },
      "",
      { cwd: "/repo", ui: { notify: (msg: string, level?: string) => notices.push({ msg, level }) } },
      exec,
    );
    expect(ran).toBe(false);
    expect(sent).toEqual([]);
    expect(notices[0]?.msg).toContain("Nothing to ship");
  });

  test("--dry-run prints preflight plan without sending a user turn", async () => {
    const notices: Array<{ msg: string; level?: string }> = [];
    const sent: string[] = [];
    const exec = stubExec({
      "git rev-parse --is-inside-work-tree": { status: 0, stdout: "true", stderr: "" },
      "git rev-parse --show-toplevel": { status: 0, stdout: "/repo", stderr: "" },
      "git symbolic-ref --quiet --short HEAD": { status: 0, stdout: "main", stderr: "" },
      "git symbolic-ref --quiet --short refs/remotes/origin/HEAD": { status: 0, stdout: "origin/main", stderr: "" },
      "git status --porcelain": { status: 0, stdout: " M src/app.ts\n?? src/new.ts", stderr: "" },
      "git remote get-url origin": { status: 0, stdout: "https://github.com/org/repo.git", stderr: "" },
      "git rev-list --count origin/main..HEAD": { status: 0, stdout: "0", stderr: "" },
      "gh --version": { status: 0, stdout: "gh version 2.60.0", stderr: "" },
    });
    const ran = await runShipCommand(
      { sendUserMessage: (m: string) => { sent.push(m); } },
      "--dry-run --draft",
      { cwd: "/repo", ui: { notify: (msg: string, level?: string) => notices.push({ msg, level }) } },
      exec,
    );
    expect(ran).toBe(false);
    expect(sent).toEqual([]);
    expect(notices[0]?.msg).toContain("Ship preflight (draft PR (no merge))");
    expect(notices[0]?.msg).toContain("will create feature branch");
    expect(notices[0]?.msg).toContain("src/app.ts");
  });

  test("dispatches full autopilot prompt and detects existing open PR", async () => {
    const sent: string[] = [];
    const exec = stubExec({
      "git rev-parse --is-inside-work-tree": { status: 0, stdout: "true", stderr: "" },
      "git rev-parse --show-toplevel": { status: 0, stdout: "/repo", stderr: "" },
      "git symbolic-ref --quiet --short HEAD": { status: 0, stdout: "feat/my-fix", stderr: "" },
      "git symbolic-ref --quiet --short refs/remotes/origin/HEAD": { status: 0, stdout: "origin/main", stderr: "" },
      "git status --porcelain": { status: 0, stdout: "M  src/index.ts", stderr: "" },
      "git remote get-url origin": { status: 0, stdout: "https://github.com/org/repo.git", stderr: "" },
      "git rev-list --count origin/main..HEAD": { status: 0, stdout: "2", stderr: "" },
      "gh --version": { status: 0, stdout: "gh version 2.60.0", stderr: "" },
      "gh pr view --json number,url,state,isDraft": {
        status: 0,
        stdout: JSON.stringify({ number: 42, url: "https://github.com/org/repo/pull/42", state: "OPEN", isDraft: false }),
        stderr: "",
      },
    });
    const preflight = inspectShipPreflight("/repo", exec);
    expect(preflight.existingPr?.number).toBe(42);
    expect(formatShipPreflight(preflight, parseShipArgs(""))).toContain("Open PR: #42");

    const prompt = buildShipPrompt(preflight, parseShipArgs("squash merge when green"));
    expect(prompt).toContain("existing PR #42");
    expect(prompt).toContain("User note: squash merge when green");
    expect(prompt).toContain("gh pr merge --squash");

    const ran = await runShipCommand(
      { sendUserMessage: (m: string) => { sent.push(m); } },
      "--no-merge",
      { cwd: "/repo", ui: { notify: () => {} } },
      exec,
    );
    expect(ran).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Do NOT merge (`--no-merge` was requested)");
  });

  test("real git: preserves leading space on first unstaged porcelain line (README.md, 0 staged, 1 unstaged)", () => {
    const dir = mkdtempSync(join(tmpdir(), "freepi-ship-real-"));
    try {
      const git = (...args: string[]) => {
        const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      };
      git("init", "-b", "main");
      git("config", "user.email", "test@freepi.ai");
      git("config", "user.name", "Freepi Test");
      writeFileSync(join(dir, "README.md"), "initial\n");
      git("add", "README.md");
      git("commit", "-m", "initial");
      // Make an unstaged modification to README.md — porcelain line starts with " M README.md".
      writeFileSync(join(dir, "README.md"), "initial\nhello\n");

      const preflight = inspectShipPreflight(dir);
      expect(preflight.inGitRepo).toBe(true);
      expect(preflight.branch).toBe("main");
      expect(preflight.stagedCount).toBe(0);
      expect(preflight.unstagedCount).toBe(1);
      expect(preflight.untrackedCount).toBe(0);
      expect(preflight.changedFiles).toEqual(["README.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
