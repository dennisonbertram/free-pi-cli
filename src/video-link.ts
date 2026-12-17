// reference_video_links: cut a few seconds out of a video page the user links to
// (YouTube and the other sites yt-dlp supports) so it can ride create_video's
// reference_videos exactly like a local clip — the server only ever sees mp4 bytes.
//
// The link is untrusted model input, so there is no shell anywhere in this file:
// every subprocess is spawned with an argv array by absolute path, and the URL is
// the last argv element after it has parsed as http/https. yt-dlp and ffmpeg are
// user-installed binaries found on PATH — we never install or run anything else.
// A link costs real download + encode time, so both spawns run on a timeout, the
// tool's abort signal and a hard work-dir byte budget, and the temp dir — a fresh
// mkdtemp under the OS per-user temp root, never inside the project — is deleted
// on the way out either way.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { mp4DurationSeconds } from "./video-mp4";

export interface ReferenceVideoLink {
  url: string;
  start_seconds: number;
  end_seconds: number;
}

/** Per-model clip bounds, read from the catalog's reference_videos block; each can be absent. */
export interface ClipBounds {
  min?: number;
  max?: number;
  total?: number;
}

/** Test seams; every field defaults to the real thing. */
export interface VideoLinkDeps {
  /** The child_process.spawn implementation. */
  spawnImpl?: typeof spawn;
  /** Environment for PATH resolution and the spawned children. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** fs.existsSync seam for the PATH lookup. */
  exists?: (path: string) => boolean;
  downloadTimeoutMs?: number;
  encodeTimeoutMs?: number;
  /** Work-dir byte budget; defaults to LINK_WORK_MAX_BYTES. */
  workBudgetBytes?: number;
  /** Work-dir size poll interval; defaults to 500 ms. */
  watchIntervalMs?: number;
  /** How long Windows kill() waits for taskkill before the direct child.kill() fallback. */
  taskkillWaitMs?: number;
}

export const LINK_DOWNLOAD_TIMEOUT_MS = 120_000;
export const LINK_ENCODE_TIMEOUT_MS = 120_000;
/** A link's whole work-dir footprint may never exceed this: the raw download and
 *  the in-flight encode together. 3 links at most bound a call to 3x this. */
export const LINK_WORK_MAX_BYTES = 80 * 1024 * 1024;
/** yt-dlp's own per-file cap — it only trips on formats with a known size, so the
 *  work-dir watcher (which also covers unknown-size streams) is the hard bound. */
const LINK_MAX_FILESIZE = "60M";
/** The encoded clip may fall this far short of the requested seconds — keyframe
 *  and container rounding only; a video that ended early misses by far more. */
const SHORT_CLIP_TOLERANCE_MS = 250n;
const STDERR_CAP = 8192;
const URL_DISPLAY_MAX = 80;
const DIR_WATCH_MS = 500;
const TASKKILL_WAIT_MS = 3000;

/** .bat/.cmd cannot be spawned without a shell (CVE-2024-27980) — same rule as clipboard.ts. */
const WIN_SPAWNABLE_EXT = /^\.(exe|com)$/i;

/**
 * The absolute path of `command` resolved on env.PATH, or undefined. Bare names
 * only (a name containing a separator is already a path). Windows order: the
 * bare name, then each spawnable PATHEXT extension — copied from clipboard.ts's
 * resolveOnPath so spawn gets a real executable, never a shim that needs a shell.
 */
export function resolveOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exists: (p: string) => boolean): string | undefined {
  if (command.includes("/") || command.includes("\\")) return exists(command) ? command : undefined;
  const win = platform === "win32";
  // PATH is ";" separated on Windows, ":" elsewhere — a hardcoded ":" turns the
  // whole win32 PATH into a single bogus entry.
  const dirs = (env.PATH ?? "").split(win ? win32.delimiter : delimiter);
  const names =
    win && !command.includes(".")
      ? [command, ...(env.PATHEXT ?? ".COM;.EXE").split(";").filter((ext) => WIN_SPAWNABLE_EXT.test(ext)).map((ext) => `${command}${ext}`)]
      : [command];
  for (const rawDir of dirs) {
    const dir = win ? rawDir.trim().replace(/^"+|"+$/g, "") : rawDir;
    if (!dir) continue;
    for (const name of names) {
      const candidate = `${dir}/${name}`;
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Which of the link toolchain's binaries are not on PATH ("yt-dlp", "ffmpeg"). */
export function linkToolsMissing(deps: VideoLinkDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  return ["yt-dlp", "ffmpeg"].filter((b) => resolveOnPath(b, env, platform, exists) === undefined);
}

/** The install suggestion matched to the user's OS. The CLI never installs anything itself. */
export function linkInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "install them with: brew install yt-dlp ffmpeg";
  if (platform === "win32") return "install them with: winget install yt-dlp.yt-dlp Gyan.FFmpeg";
  return "install yt-dlp with: pipx install yt-dlp — and ffmpeg with your OS package manager (e.g. sudo apt install ffmpeg)";
}

/**
 * The only URL gate: it must parse, and it must be http/https. Everything else —
 * semicolons, spaces, credentials — is safe because the URL is only ever one argv
 * element of a shell-free spawn; file:// and bare local paths fail here.
 * `display` is the host + path + query shown in the confirm line.
 */
export function checkLinkUrl(raw: string): { ok: true; url: URL; display: string } | { ok: false; text: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, text: "That does not look like a link — pass the full http(s) URL of the video page, or attach a local clip with reference_videos." };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, text: `Only http(s) video links work, not "${u.protocol}//". Attach a local clip with reference_videos instead.` };
  }
  if (u.hostname === "") {
    return { ok: false, text: "That link has no host — pass the full http(s) URL of the video page." };
  }
  const display = (u.hostname + u.pathname + u.search).replace(/^www\./, "");
  return { ok: true, url: u, display: display.length > URL_DISPLAY_MAX ? `${display.slice(0, URL_DISPLAY_MAX - 1)}…` : display };
}

/**
 * Milliseconds are the ONE timestamp representation in this file: validation,
 * --download-sections and ffmpeg -t all see the same rounded value, so a request
 * exactly on a model boundary (2.1–4.1 s) cannot float-fail, and the encode
 * trims exactly what was validated — no extra rounding step anywhere.
 */
export const msOf = (seconds: number): number => Math.round(seconds * 1000);
const tsec = (ms: number): string => String(ms / 1000);

/** Why a requested section is unusable, or undefined when it is within bounds. */
export function segmentProblem(start: number, end: number, bounds: ClipBounds): string | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "Each link's start_seconds and end_seconds must be plain numbers.";
  if (start < 0) return "start_seconds must be 0 or more.";
  const durMs = msOf(end) - msOf(start);
  if (!(durMs > 0)) return "end_seconds must be later than start_seconds.";
  // A bound the model does not declare is a bound the server does not enforce —
  // e.g. Wan has only a 15 s combined total, so it takes sub-2 s clips.
  if (bounds.min !== undefined && durMs < msOf(bounds.min))
    return `That section is ${tsec(durMs)} s — the model needs at least ${bounds.min} s of reference clip. Give the link a longer section.`;
  if (bounds.max !== undefined && durMs > msOf(bounds.max))
    return `That section is ${tsec(durMs)} s — the model takes at most ${bounds.max} s per reference clip. Give the link a shorter section.`;
  return undefined;
}

/** "12.5" → "0:12.5", "12.25" → "0:12.25", "72" → "1:12" — for the confirm line's 0:12–0:18 span. */
export function formatClock(t: number): string {
  const totalMs = msOf(t);
  const m = Math.floor(totalMs / 60000);
  const sMs = totalMs - m * 60000;
  const int = Math.floor(sMs / 1000);
  const frac = sMs - int * 1000;
  const dec = frac === 0 ? "" : `.${String(frac).padStart(3, "0").replace(/0+$/, "")}`;
  return `${m}:${String(int).padStart(2, "0")}${dec}`;
}

/**
 * Where a call's link downloads live until they are read and deleted: a fresh
 * mkdtemp under the OS per-user temp root — never inside the project, so nothing
 * project-controlled (a symlinked .free-pi, a renamed parent) can redirect a
 * write, a read or the cleanup. The returned path is what cleanLinkTmp removes.
 */
export function linkTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "freepi-vref-"));
}

/**
 * Delete the one work dir this call created — the recorded path itself, nothing
 * else. No parent chain is touched: the call created no directories but this.
 */
export function cleanLinkTmp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/** Recursive size of the work dir — the byte budget's live measure. */
function dirSizeBytes(dir: string): number {
  let total = 0;
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else {
        try {
          total += lstatSync(p).size;
        } catch {}
      }
    }
  };
  walk(dir);
  return total;
}

type ProcDone =
  | { kind: "exit"; status: number | null; stderr: string }
  | { kind: "timeout"; stderr: string }
  | { kind: "aborted"; stderr: string }
  | { kind: "budget"; stderr: string }
  | { kind: "spawn_error"; stderr: string };

/**
 * One bounded, shell-free subprocess. Stdin and stdout are ignored; stderr is
 * captured (capped) for the error classifier. The kill path is the whole tree:
 * a process-group SIGKILL on posix (the child runs detached), taskkill /T on
 * Windows — either way a yt-dlp → ffmpeg chain cannot outlive the call. Timeout,
 * abort and the work-dir byte budget all take it, and a process 'exit' listener
 * takes it too, so a CLI quit mid-download leaves nothing running. Resolves,
 * never rejects.
 */
function runProcess(
  cmd: string,
  args: string[],
  o: { timeoutMs: number; signal?: AbortSignal; cwd: string; deps: VideoLinkDeps; budgetBytes?: number },
): Promise<ProcDone> {
  const spawnImpl = o.deps.spawnImpl ?? spawn;
  const platform = o.deps.platform ?? process.platform;
  return new Promise<ProcDone>((resolve) => {
    if (o.signal?.aborted) {
      resolve({ kind: "aborted", stderr: "" });
      return;
    }
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let overBudget = false;
    let child: ReturnType<typeof spawn>;
    const done = (r: ProcDone) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(taskkillWait);
      if (watcher !== undefined) clearInterval(watcher);
      process.removeListener("exit", onExit);
      o.signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    try {
      child = spawnImpl(cmd, args, {
        stdio: ["ignore", "ignore", "pipe"],
        cwd: o.cwd,
        env: o.deps.env ?? process.env,
        windowsHide: true,
        // A new process group on posix lets kill() take the child's own
        // subprocesses (yt-dlp shells out to ffmpeg for section cuts) with it.
        detached: platform !== "win32",
      });
    } catch {
      resolve({ kind: "spawn_error", stderr: "" });
      return;
    }
    // `sync` is the process-'exit' path: no event can fire after it returns, so
    // the direct kill cannot wait for taskkill's verdict there.
    // The Windows kill state is per spawn, not per kill() call: an abort, a
    // timeout and a budget breach on one download share ONE taskkill and ONE
    // fallback timer — a second attempt's child.kill() racing the first
    // attempt's taskkill is the race this removes. The fallback runs at most
    // once either way.
    let taskkillStarted = false;
    let fellBack = false;
    let taskkillWait: ReturnType<typeof setTimeout> | undefined;
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      try {
        child.kill();
      } catch {}
    };
    const kill = (sync = false) => {
      if (platform === "win32") {
        // There is no process-group signal on Windows; taskkill /T walks the
        // tree. It is spawned shell-free like everything else, by name — the
        // system32 taskkill.exe needs no PATH search. child.kill() must not race
        // it: killing yt-dlp first leaves taskkill no parent to walk from, and an
        // ffmpeg grandchild survives. So it runs only as the shared fallback,
        // when taskkill fails to spawn, errors, exits non-zero or never answers.
        if (!taskkillStarted) {
          taskkillStarted = true;
          try {
            const t = spawnImpl("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
            t.unref?.();
            taskkillWait = setTimeout(fallback, o.deps.taskkillWaitMs ?? TASKKILL_WAIT_MS);
            taskkillWait.unref?.();
            t.on("error", () => {
              clearTimeout(taskkillWait);
              fallback();
            });
            t.on("exit", (code: number | null) => {
              clearTimeout(taskkillWait);
              if (code !== 0) fallback();
            });
          } catch {
            fallback();
          }
        }
        if (sync) fallback();
      } else {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
          else child.kill();
        } catch {
          try {
            child.kill();
          } catch {}
        }
      }
    };
    // A CLI exit mid-download must not leave a detached group running: 'exit'
    // fires synchronously and both kill paths (process.kill, spawn) are too.
    const onExit = () => kill(true);
    process.on("exit", onExit);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs);
    // The hard byte budget: a source lying about its size slips past
    // --max-filesize, so the work dir itself is measured on a poll.
    const watcher =
      o.budgetBytes === undefined
        ? undefined
        : setInterval(() => {
            if (overBudget) return;
            if (dirSizeBytes(o.cwd) > o.budgetBytes!) {
              overBudget = true;
              kill();
            }
          }, o.deps.watchIntervalMs ?? DIR_WATCH_MS);
    watcher?.unref();
    const onAbort = () => {
      aborted = true;
      kill();
    };
    o.signal?.addEventListener("abort", onAbort, { once: true });
    // The abort can land between the early check and the listener registering.
    if (o.signal?.aborted) onAbort();
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < STDERR_CAP) stderr = (stderr + d.toString("utf8")).slice(0, STDERR_CAP);
    });
    child.on("error", () => done({ kind: "spawn_error", stderr: stderr.trim() }));
    child.on("close", (code: number | null) => {
      const s = stderr.trim();
      if (aborted) done({ kind: "aborted", stderr: s });
      else if (overBudget) done({ kind: "budget", stderr: s });
      else if (timedOut) done({ kind: "timeout", stderr: s });
      else done({ kind: "exit", status: code, stderr: s });
    });
  });
}

/** The last stderr line worth quoting — progress and [tagged] lines skipped. */
function stderrTail(stderr: string): string {
  return stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^\[[\w@.-]+\]/.test(l))
    .at(-1)
    ?.slice(0, 160) ?? "";
}

/** A friendly one-liner for a failed yt-dlp run, mapped from its stderr. */
function downloadError(r: ProcDone, host: string): string {
  const low = r.stderr.toLowerCase();
  const why =
    /private|members.only|sign in|login required|age.restrict|confirm your age|cookies/.test(low)
      ? "the video is private, members-only or age-restricted — a link that needs a sign-in cannot be downloaded"
      : /country|region|geo.?block|not available in/.test(low)
        ? "the video is blocked in this region"
        : /copyright|taken down|terminated|removed|deleted|unavailable|404|does not exist/.test(low)
          ? "the video is unavailable (removed or deleted)"
          : /unsupported url|unsupported site|no video formats/.test(low)
            ? "yt-dlp does not support that site, or found no video there"
            : "";
  const detail = why !== "" ? ` — ${why}` : stderrTail(r.stderr) !== "" ? ` (${stderrTail(r.stderr)})` : "";
  return `Could not download the section from ${host}${detail}. Try another link or another set of seconds, or attach a local clip. Nothing was charged.`;
}

export type LinkFetch = { ok: true; path: string } | { ok: false; text: string };

/**
 * Download only the link's requested section at ≤720p into workDir, re-encode it
 * to an H.264 mp4 ≤720p with +faststart trimmed to exactly end−start, and return
 * the mp4's path. workDir and everything in it is the caller's to delete.
 * yt-dlp's --download-sections already cuts at the requested times;
 * --force-keyframes-at-cuts makes that cut frame-exact (without it the file can
 * start a few seconds early at a keyframe and the −t trim would keep the wrong
 * window). The URL is one argv element — nothing here ever reaches a shell.
 * --ignore-config/--no-plugin-dirs keep the user's yt-dlp config and plugins from
 * adding postprocessors, cookies or extra outputs; --playlist-items 1 keeps a
 * playlist URL to a single entry, and the one-file check refuses anything that
 * still produced more than the requested clip.
 */
export async function fetchLinkClip(
  link: ReferenceVideoLink,
  workDir: string,
  name: string,
  signal: AbortSignal | undefined,
  deps: VideoLinkDeps = {},
): Promise<LinkFetch> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  const ytdlp = resolveOnPath("yt-dlp", env, platform, exists);
  const ffmpeg = resolveOnPath("ffmpeg", env, platform, exists);
  if (ytdlp === undefined || ffmpeg === undefined) {
    const missing = [ytdlp === undefined ? "yt-dlp" : "", ffmpeg === undefined ? "ffmpeg" : ""].filter(Boolean).join(" and ");
    return { ok: false, text: `Downloading a clip from a link needs yt-dlp and ffmpeg, and ${missing} is not on PATH. Tell the user to ${linkInstallHint(platform)}. Nothing was charged.` };
  }
  const checked = checkLinkUrl(link.url);
  if (!checked.ok) return checked;
  const url = checked.url;
  const durMs = msOf(link.end_seconds) - msOf(link.start_seconds);
  const dlTimeout = deps.downloadTimeoutMs ?? LINK_DOWNLOAD_TIMEOUT_MS;
  const encTimeout = deps.encodeTimeoutMs ?? LINK_ENCODE_TIMEOUT_MS;
  const budgetBytes = deps.workBudgetBytes ?? LINK_WORK_MAX_BYTES;
  const budgetMB = Math.round(budgetBytes / 1024 / 1024);

  const dl = await runProcess(
    ytdlp,
    [
      "--ignore-config",
      "--no-plugin-dirs",
      "--no-cache-dir",
      "--no-cookies-from-browser",
      "--no-progress",
      "--download-sections",
      `*${tsec(msOf(link.start_seconds))}-${tsec(msOf(link.end_seconds))}`,
      "--force-keyframes-at-cuts",
      "--max-filesize",
      LINK_MAX_FILESIZE,
      "-f",
      "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b",
      "--no-playlist",
      "--playlist-items",
      "1",
      "-o",
      join(workDir, `${name}.dl.%(ext)s`),
      url.href,
    ],
    { timeoutMs: dlTimeout, signal, cwd: workDir, deps, budgetBytes },
  );
  if (dl.kind === "aborted") return { ok: false, text: "Stopped while downloading the reference clip. Nothing was charged." };
  if (dl.kind === "timeout")
    return { ok: false, text: `Downloading the section took over ${Math.round(dlTimeout / 1000)} s, so it was stopped. Try a shorter section or another link. Nothing was charged.` };
  if (dl.kind === "budget")
    return { ok: false, text: `The download grew past the ${budgetMB} MB limit, so it was stopped. Try a shorter section or another link. Nothing was charged.` };
  if (dl.kind === "spawn_error") return { ok: false, text: "yt-dlp would not start. Check that it runs in a terminal, then try again. Nothing was charged." };
  if (dl.status !== 0) return { ok: false, text: downloadError(dl, url.hostname) };

  let produced: string[];
  try {
    produced = readdirSync(workDir)
      .filter((f) => f.startsWith(`${name}.dl.`) && !f.endsWith(".part") && !f.endsWith(".ytdl"))
      .sort();
  } catch {
    produced = [];
  }
  if (produced.length === 0) {
    return { ok: false, text: "The download produced no video file. Try another link or attach a local clip. Nothing was charged." };
  }
  // The template is one clip, but yt-dlp can still leave a pair when the video
  // and audio it picked never merged — or playlist entries when selection let
  // them through. Exactly one file or it is not our clip.
  if (produced.length > 1) {
    return { ok: false, text: "The link produced more than one file — pass a single video's page, not a playlist or channel link. Nothing was charged." };
  }
  const rawPath = join(workDir, produced[0]!);
  const outPath = join(workDir, `${name}.mp4`);
  const enc = await runProcess(
    ffmpeg,
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      rawPath,
      "-t",
      tsec(durMs),
      "-vf",
      "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      outPath,
    ],
    { timeoutMs: encTimeout, signal, cwd: workDir, deps, budgetBytes },
  );
  // The raw download has done its job whichever way the encode ends — the next
  // link's files start from an empty dir, keeping the byte budget per-link.
  try {
    rmSync(rawPath, { force: true });
  } catch {}
  if (enc.kind === "aborted") return { ok: false, text: "Stopped while preparing the reference clip. Nothing was charged." };
  if (enc.kind === "timeout") return { ok: false, text: "Re-encoding the section took too long, so it was stopped. Nothing was charged." };
  if (enc.kind === "budget") return { ok: false, text: `Preparing the clip grew past the ${budgetMB} MB limit, so it was stopped. Nothing was charged.` };
  if (enc.kind === "spawn_error") return { ok: false, text: "ffmpeg would not start. Check that it runs in a terminal, then try again. Nothing was charged." };
  let outSize = 0;
  try {
    outSize = statSync(outPath).size;
  } catch {}
  if (enc.status !== 0 || outSize === 0) {
    const tail = stderrTail(enc.stderr);
    return { ok: false, text: `ffmpeg could not re-encode the section${tail !== "" ? ` (${tail})` : ""}. Try another section or another link. Nothing was charged.` };
  }
  // A requested end past the source's real length downloads and encodes cleanly —
  // yt-dlp stops at EOF, ffmpeg exits 0 — but the clip is not the section asked
  // for. Measure the result's own duration (mvhd/mdhd, like the server's billing
  // parser) and refuse when it falls well short of the request.
  let measured: ReturnType<typeof mp4DurationSeconds> = null;
  try {
    measured = mp4DurationSeconds(readFileSync(outPath));
  } catch {
    measured = null;
  }
  if (measured === null) {
    return { ok: false, text: "The encoded clip's duration could not be read, so it cannot be sent. Try another section or another link. Nothing was charged." };
  }
  // shortMs = durMs − measured, compared rationally: > 250 ms is a wrong clip.
  if (BigInt(durMs) * measured.den - measured.num * 1000n > SHORT_CLIP_TOLERANCE_MS * measured.den) {
    return {
      ok: false,
      text: `The video is shorter than the requested segment — it ended before the full ${tsec(durMs)} s could be cut from it. Pick an earlier or shorter section. Nothing was charged.`,
    };
  }
  return { ok: true, path: outPath };
}
