// Shadow-ref git auto-checkpoints and /undo command.
// Before each agent turn inside a git repo, snapshots tracked edits and
// non-ignored untracked files using a temporary GIT_INDEX_FILE into
// refs/freepi/checkpoints/<sessionId>/<n>. Never mutates HEAD, .git/index,
// or git stash list, and never deletes gitignored files (e.g. node_modules, .env).
import { execFile as execFileCb } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

const execFile = promisify(execFileCb);

const GIT_TIMEOUT_MS = 2000;
const RESTORE_TIMEOUT_MS = 15_000;
const MAX_CHECKPOINTS_PER_SESSION = 30;
const REF_PREFIX = "refs/freepi/checkpoints";

export interface CheckpointEntry {
  seq: number;
  sha: string;
  treeSha: string;
  ref: string;
  createdAt: number;
}

export type CheckpointResult =
  | { ok: true; entry: CheckpointEntry }
  | { ok: false; reason: string };

export type RestoreResult =
  | { ok: true; restoredRef: string; preUndoRef?: string; removedFiles: number }
  | { ok: false; reason: string };

function sanitizeId(sessionId: string): string {
  const clean = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
  return clean || "session";
}

function isValidCheckpointRef(ref: string): boolean {
  return ref.startsWith(`${REF_PREFIX}/`) && !ref.includes("..") && !ref.startsWith("-");
}

async function runGit(
  cwd: string,
  args: string[],
  envExtra?: Record<string, string>,
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string }> {
  try {
    const { stdout } = await execFile("git", args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: envExtra ? { ...process.env, ...envExtra } : process.env,
    });
    return { ok: true, stdout };
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? String(err);
    return { ok: false, stderr: stderr.trim() };
  }
}

/** Returns the git repo root for `cwd`, or undefined if not inside a git worktree. */
export async function findGitRoot(cwd: string): Promise<string | undefined> {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.ok ? res.stdout.trim() || undefined : undefined;
}

async function createShadowCommit(
  repoRoot: string,
  message: string,
): Promise<{ sha: string; treeSha: string } | undefined> {
  const tmpIndex = join(tmpdir(), `freepi-idx-${process.pid}-${randomBytes(6).toString("hex")}`);
  const env = {
    GIT_INDEX_FILE: tmpIndex,
    GIT_AUTHOR_NAME: "Freepi",
    GIT_AUTHOR_EMAIL: "checkpoints@freepi.local",
    GIT_COMMITTER_NAME: "Freepi",
    GIT_COMMITTER_EMAIL: "checkpoints@freepi.local",
  };
  try {
    const head = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    if (head.ok) {
      const rt = await runGit(repoRoot, ["read-tree", head.stdout.trim()], env);
      if (!rt.ok) return undefined;
    }
    const add = await runGit(repoRoot, ["add", "-A"], env);
    if (!add.ok) return undefined;
    const tree = await runGit(repoRoot, ["write-tree"], env);
    if (!tree.ok) return undefined;
    const treeSha = tree.stdout.trim();
    const commitArgs = ["-c", "commit.gpgsign=false", "commit-tree", treeSha, "-m", message];
    if (head.ok) commitArgs.push("-p", head.stdout.trim());
    const commit = await runGit(repoRoot, commitArgs, env);
    return commit.ok ? { sha: commit.stdout.trim(), treeSha } : undefined;
  } finally {
    try { rmSync(tmpIndex, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Unlinks a file or symlink at `relPath` under `root` without ever traversing a
 * symlinked parent directory. Returns true if an entry was actually removed.
 */
function safeUnlinkInsideRoot(root: string, relPath: string): boolean {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) return false;
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  const target = join(cur, parts[parts.length - 1]!);
  try {
    const st = lstatSync(target);
    if (st.isDirectory()) return false;
    unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears non-directory/symlink ancestors blocking a target file path before
 * `checkout-index` so file<->dir<->symlink swaps restore cleanly.
 */
function clearBlockingAncestors(root: string, relPath: string): void {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length < 2 || parts.some((p) => p === "." || p === "..")) return;
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        unlinkSync(cur);
        return;
      }
    } catch {
      return;
    }
  }
}

/**
 * Captures a shadow-ref checkpoint of the working tree + non-ignored untracked files.
 * Never mutates HEAD, .git/index, or git stash list.
 */
export async function createShadowCheckpoint(
  cwd: string,
  sessionId: string,
  seq: number,
  prevTreeSha?: string,
): Promise<CheckpointResult> {
  const root = await findGitRoot(cwd);
  if (!root) return { ok: false, reason: "not_a_git_repo" };

  const snap = await createShadowCommit(root, `freepi checkpoint #${seq}`);
  if (!snap) return { ok: false, reason: "snapshot_failed" };
  if (prevTreeSha && snap.treeSha === prevTreeSha) {
    return { ok: false, reason: "unchanged" };
  }

  const safeSession = sanitizeId(sessionId);
  const ref = `${REF_PREFIX}/${safeSession}/${String(seq).padStart(4, "0")}`;
  const upd = await runGit(root, ["update-ref", ref, snap.sha]);
  if (!upd.ok) return { ok: false, reason: "update_ref_failed" };

  // Prune old refs beyond MAX_CHECKPOINTS_PER_SESSION
  const list = await runGit(root, [
    "for-each-ref",
    "--sort=refname",
    "--format=%(refname)",
    `${REF_PREFIX}/${safeSession}/`,
  ]);
  if (list.ok) {
    const numbered = list.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((r) => /\/\d{4}$/.test(r));
    if (numbered.length > MAX_CHECKPOINTS_PER_SESSION) {
      for (const oldRef of numbered.slice(0, numbered.length - MAX_CHECKPOINTS_PER_SESSION)) {
        await runGit(root, ["update-ref", "-d", oldRef]);
      }
    }
  }

  return { ok: true, entry: { seq, sha: snap.sha, treeSha: snap.treeSha, ref, createdAt: Date.now() } };
}

/**
 * Summarizes what restoring `ref` would change relative to the current working tree.
 * Returns `null` when the working tree already matches `ref` (no-op).
 */
export async function describeRestoreDiff(cwd: string, ref: string): Promise<string | null> {
  if (!isValidCheckpointRef(ref)) return null;
  const root = await findGitRoot(cwd);
  if (!root) return null;
  const stat = await runGit(root, ["diff", "--shortstat", ref]);
  const treeRes = await runGit(root, ["ls-tree", "-r", "-z", "--name-only", ref]);
  const curRes = await runGit(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  let extraUntracked = 0;
  if (treeRes.ok && curRes.ok) {
    const inRef = new Set(treeRes.stdout.split("\0").filter(Boolean));
    extraUntracked = curRes.stdout.split("\0").filter((f) => f && !inRef.has(f)).length;
  }
  const parts: string[] = [];
  if (stat.ok && stat.stdout.trim()) parts.push(stat.stdout.trim());
  if (extraUntracked > 0) parts.push(`${extraUntracked} new untracked file${extraUntracked === 1 ? "" : "s"} will be removed`);
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * Restores tracked & non-ignored working-tree files from `ref` without mutating
 * HEAD or .git/index. Saves a pre-undo safety ref first, restores checkpoint files
 * (including `.gitignore`) BEFORE computing non-ignored files to delete, and never
 * traverses symlinks or touches gitignored files.
 */
export async function restoreShadowCheckpoint(
  cwd: string,
  sessionId: string,
  ref: string,
): Promise<RestoreResult> {
  if (!isValidCheckpointRef(ref)) return { ok: false, reason: "invalid_ref" };
  const root = await findGitRoot(cwd);
  if (!root) return { ok: false, reason: "not_a_git_repo" };

  const verify = await runGit(root, ["rev-parse", "--verify", ref]);
  if (!verify.ok) return { ok: false, reason: "checkpoint_not_found" };

  // Save a reversible pre-undo snapshot first
  const safeSession = sanitizeId(sessionId);
  let preUndoRef: string | undefined;
  const preSnap = await createShadowCommit(root, `freepi pre-undo before ${ref}`);
  if (preSnap) {
    const candidateRef = `${REF_PREFIX}/${safeSession}/pre-undo-${Date.now()}`;
    const upd = await runGit(root, ["update-ref", candidateRef, preSnap.sha]);
    if (upd.ok) preUndoRef = candidateRef;
  }

  const treeRes = await runGit(root, ["ls-tree", "-r", "-z", "--name-only", ref]);
  if (!treeRes.ok) return { ok: false, reason: "list_files_failed" };
  const refFiles = new Set(treeRes.stdout.split("\0").filter(Boolean));

  // Clear blocking non-directory/symlink ancestors before checkout-index
  for (const rel of refFiles) {
    clearBlockingAncestors(root, rel);
  }

  // Restore files from `ref` (including .gitignore!) via a temp index so .git/index is untouched
  const tmpIndex = join(tmpdir(), `freepi-restore-${process.pid}-${randomBytes(6).toString("hex")}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    const rt = await runGit(root, ["read-tree", ref], env, RESTORE_TIMEOUT_MS);
    if (!rt.ok) return { ok: false, reason: "read_tree_failed" };
    if (refFiles.size > 0) {
      const co = await runGit(root, ["checkout-index", "-a", "-f"], env, RESTORE_TIMEOUT_MS);
      if (!co.ok) return { ok: false, reason: "checkout_failed" };
    }
  } finally {
    try { rmSync(tmpIndex, { force: true }); } catch { /* ignore */ }
  }

  // AFTER restoring .gitignore, enumerate current non-ignored files and safely unlink only files not in `ref`
  const curRes = await runGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], undefined, RESTORE_TIMEOUT_MS);
  if (!curRes.ok) return { ok: false, reason: "list_files_failed" };
  const curFiles = curRes.stdout.split("\0").filter(Boolean);

  let removedFiles = 0;
  for (const rel of curFiles) {
    if (!refFiles.has(rel)) {
      if (safeUnlinkInsideRoot(root, rel)) removedFiles++;
    }
  }

  return { ok: true, restoredRef: ref, preUndoRef, removedFiles };
}

export interface CheckpointsController {
  captureNow: (cwd: string, sessionId: string) => Promise<CheckpointResult>;
  list: () => readonly CheckpointEntry[];
}

export interface CreateCheckpointsExtensionOptions {
  sessionId: string;
  cwd?: string;
  /** Optional callback receiving the live checkpoints controller for coordinated captures (e.g. /goal). */
  onController?: (controller: CheckpointsController) => void;
}

function fmtAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

export function createCheckpointsExtension(opts: CreateCheckpointsExtensionOptions): InlineExtension {
  return {
    name: "free-pi-checkpoints",
    factory(pi: ExtensionAPI) {
      const history: CheckpointEntry[] = [];
      let nextSeq = 1;
      let turnRunning = false;
      let pending: Promise<void> = Promise.resolve();

      const sessionIdFor = (ctx: unknown): string => {
        const sm = (ctx as { sessionManager?: { getSessionId?: () => string } })?.sessionManager;
        return sm?.getSessionId?.() || opts.sessionId;
      };

      const captureNow = (cwd: string, sid: string): Promise<CheckpointResult> => {
        const run = pending.then(async (): Promise<CheckpointResult> => {
          const prevTree = history[history.length - 1]?.treeSha;
          const seq = nextSeq;
          const res = await createShadowCheckpoint(cwd, sid, seq, prevTree);
          if (res.ok) {
            nextSeq = seq + 1;
            history.push(res.entry);
          }
          return res;
        });
        pending = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      };

      opts.onController?.({
        captureNow,
        list: () => [...history],
      });

      pi.on("agent_start", (_e, ctx) => {
        turnRunning = true;
        const cwd = opts.cwd ?? (ctx as { cwd?: string }).cwd ?? process.cwd();
        const sid = sessionIdFor(ctx);
        return captureNow(cwd, sid).then(() => undefined);
      });

      pi.on("agent_end", () => {
        turnRunning = false;
      });
      pi.on("session_shutdown", () => {
        turnRunning = false;
      });

      pi.registerCommand("undo", {
        description: "Restore files to a previous turn checkpoint: /undo [list | n]",
        handler: async (args, ctx) => {
          if (turnRunning) {
            ctx.ui.notify("Wait for the current turn to finish before running /undo.", "warning");
            return;
          }
          await pending;
          const arg = args.trim().toLowerCase();
          if (history.length === 0) {
            ctx.ui.notify("No checkpoints recorded yet in this session (checkpoints require a git repository).", "info");
            return;
          }
          if (arg === "list") {
            const now = Date.now();
            const lines = history
              .slice(-10)
              .reverse()
              .map((h) => `  #${h.seq} · ${fmtAge(now - h.createdAt)} (${h.sha.slice(0, 7)})`);
            ctx.ui.notify(`Checkpoints:\n${lines.join("\n")}\nRun /undo <n> to restore.`, "info");
            return;
          }

          const target = arg
            ? history.find((h) => String(h.seq) === arg.replace(/^#/, ""))
            : history[history.length - 1];
          if (!target) {
            ctx.ui.notify(`Checkpoint "${args.trim()}" not found. Run /undo list to see available checkpoints.`, "warning");
            return;
          }

          const cwd = opts.cwd ?? (ctx as { cwd?: string }).cwd ?? process.cwd();
          const summary = await describeRestoreDiff(cwd, target.ref);
          if (summary === null) {
            ctx.ui.notify(`Nothing to undo — files already match checkpoint #${target.seq}.`, "info");
            return;
          }
          const ui = ctx.ui as {
            notify(m: string, level?: "info" | "warning" | "error"): void;
            confirm?(title: string, message: string): Promise<boolean>;
          };
          if (ui.confirm) {
            const ok = await ui.confirm(`Undo to checkpoint #${target.seq}?`, summary);
            if (!ok) {
              ui.notify("Undo cancelled.", "info");
              return;
            }
          }
          const res = await restoreShadowCheckpoint(cwd, sessionIdFor(ctx), target.ref);
          if (!res.ok) {
            ui.notify(`Could not restore checkpoint #${target.seq} (${res.reason}).`, "error");
            return;
          }
          ui.notify(
            `Restored checkpoint #${target.seq}${res.removedFiles > 0 ? ` (removed ${res.removedFiles} newer file${res.removedFiles === 1 ? "" : "s"})` : ""}.`,
            "info",
          );
        },
      });
    },
  };
}
