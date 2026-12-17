import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCheckpointsExtension,
  createShadowCheckpoint,
  describeRestoreDiff,
  findGitRoot,
  restoreShadowCheckpoint,
} from "../src/checkpoints";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

describe("shadow-ref checkpoints & /undo", () => {
  let repo: string;
  let nonRepo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "freepi-ckpt-repo-"));
    nonRepo = mkdtempSync(join(tmpdir(), "freepi-ckpt-norepo-"));
    git(repo, ["init"]);
    writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
    git(repo, ["add", ".gitignore", "app.ts"]);
    git(repo, ["commit", "-m", "initial"]);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonRepo, { recursive: true, force: true });
  });

  test("returns not_a_git_repo outside git", async () => {
    expect(await findGitRoot(nonRepo)).toBeUndefined();
    expect(await createShadowCheckpoint(nonRepo, "sess-1", 1)).toEqual({ ok: false, reason: "not_a_git_repo" });
  });

  test("snapshots tracked edits and untracked files without mutating HEAD, .git/index, or git stash", async () => {
    const headBefore = git(repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 2;\n");
    writeFileSync(join(repo, "notes.txt"), "before turn\n");
    writeFileSync(join(repo, "ignored.log"), "keep me\n");

    const snap = await createShadowCheckpoint(repo, "sess-abc", 1);
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;

    // HEAD, staged index, and stash list remain untouched
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(git(repo, ["diff", "--cached"])).toBe("");
    expect(git(repo, ["stash", "list"])).toBe("");

    // Simulate an agent turn deleting .gitignore (exposing ignored.log), editing app.ts, and creating a new file
    writeFileSync(join(repo, ".gitignore"), "");
    writeFileSync(join(repo, "app.ts"), "export const v = 999;\n");
    writeFileSync(join(repo, "generated.ts"), "bad file\n");

    const diffSummary = await describeRestoreDiff(repo, snap.entry.ref);
    expect(diffSummary).toContain("changed");
    expect(diffSummary).toContain("new untracked file");

    const restored = await restoreShadowCheckpoint(repo, "sess-abc", snap.entry.ref);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;

    expect(restored.preUndoRef).toBeTruthy();
    expect(restored.removedFiles).toBe(1);
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("before turn\n");
    expect(existsSync(join(repo, "generated.ts"))).toBe(false);
    // Gitignored files survive even when .gitignore was cleared during the turn!
    expect(readFileSync(join(repo, "ignored.log"), "utf8")).toBe("keep me\n");
    // Duplicate unchanged tree is deduplicated
    expect(await createShadowCheckpoint(repo, "sess-abc", 2, snap.entry.treeSha)).toEqual({ ok: false, reason: "unchanged" });
    // HEAD and .git/index are still untouched
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(git(repo, ["diff", "--cached"])).toBe("");
  });

  test("createCheckpointsExtension handles /undo list, confirm, and idle guard", async () => {
    const handlers = new Map<string, (e: unknown, c: unknown) => void>();
    let undoCmd: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
    const pi = {
      on: (name: string, fn: (e: unknown, c: unknown) => void) => handlers.set(name, fn),
      registerCommand: (_name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        undoCmd = cmd;
      },
    };
    const ext = createCheckpointsExtension({ sessionId: "sess-ext", cwd: repo });
    (typeof ext === "function" ? ext : ext.factory)(pi as never);

    const notes: string[] = [];
    const confirms: string[] = [];
    const ctx = {
      cwd: repo,
      ui: {
        notify: (m: string) => notes.push(m),
        confirm: async (t: string, m: string) => {
          confirms.push(`${t} ${m}`);
          return true;
        },
      },
    };

    const p = handlers.get("agent_start")!({}, ctx);
    // Refuses /undo while turn is still running
    await undoCmd!.handler("", ctx);
    expect(notes.at(-1)).toContain("Wait for the current turn");

    // Fast agent_end without sleep: /undo awaits pending checkpoint cleanly
    handlers.get("agent_end")!({}, ctx);
    await p;

    // Duplicate retry with identical tree does not add a second checkpoint
    await handlers.get("agent_start")!({}, ctx);
    handlers.get("agent_end")!({}, ctx);

    await undoCmd!.handler("list", ctx);
    expect(notes.at(-1)).toContain("#1");
    expect(notes.at(-1)).not.toContain("#2");

    // No-op undo skips confirmation
    await undoCmd!.handler("1", ctx);
    expect(confirms.length).toBe(0);
    expect(notes.at(-1)).toContain("Nothing to undo");

    writeFileSync(join(repo, "app.ts"), "broken\n");
    await undoCmd!.handler("1", ctx);
    expect(confirms.length).toBe(1);
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("export const v = 1;\n");
    expect(notes.at(-1)).toContain("Restored checkpoint #1");
  });
});
