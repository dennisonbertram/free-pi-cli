// create_video / resume_video: thin clients for the server's /tools/video routes. The
// server renders a short clip through Fal and charges the user's premium credits at
// submit; this file quotes first and makes the USER (never the model) confirm the
// price through ctx.ui.confirm, then submits, polls, and saves the mp4 under
// <cwd>/videos/. resume_video polls and downloads an already-paid job by id (an
// interrupted wait, a failed download) — it never charges, so it needs no UI.
// Input images are read from the project folder with the same rules as
// look_at_image (inside cwd, PNG/JPEG/WebP magic bytes, size cap). Errors come
// back as text, never thrown. Prices stay in `details`, out of model context —
// and everywhere the user looks they are whole premium credits, never dollars.
// The tools register only when launchPi's startup probes answer
// {enabled:true} and a usable model catalog.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Text, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { ToolVideoModelsResponseSchema, type ToolVideoModel } from "@freepi/shared";
import { Type } from "typebox";
import { friendlyStatus, friendlyThrown } from "./friendly-error";
import { createVideoCard } from "./video-card";
import {
  checkLinkUrl,
  cleanLinkTmp,
  fetchLinkClip,
  formatClock,
  linkInstallHint,
  linkTmpDir,
  linkToolsMissing,
  msOf,
  segmentProblem,
  type ClipBounds,
  type ReferenceVideoLink,
  type VideoLinkDeps,
} from "./video-link";

export const VIDEO_TOOL_NAME = "create_video";
export const RESUME_VIDEO_TOOL_NAME = "resume_video";
export const VIDEO_READY_MESSAGE_TYPE = "free-pi-video-ready";

export interface CreateVideoToolOptions {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** The catalog launchPi fetched from GET /tools/video/models; builds the schema and the model list. */
  models: ToolVideoModel[];
  /** Project directory videos/ is created in and image paths resolve from. The session's ctx.cwd wins over this. */
  cwd?: string;
  /** Test seam: status poll interval. Defaults to 5 s. */
  pollMs?: number;
  /** Test seam: subprocess/env knobs for reference_video_links downloads (video-link.ts). */
  linkDeps?: VideoLinkDeps;
  /** Run confirmed interactive renders in the background and callback via pi.sendMessage when finished. */
  background?: boolean;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // contract: each image <= 10 MiB decoded
const MAX_CLIP_BYTES = 20 * 1024 * 1024; // contract: each reference clip <= 20 MiB decoded
const MAX_CLIPS_BYTES = 40 * 1024 * 1024; // contract: all reference clips together <= 40 MiB decoded
const ENABLED_TIMEOUT_MS = 3_000;
const QUOTE_TIMEOUT_MS = 15_000;
const SUBMIT_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 15_000;
const FILE_TIMEOUT_MS = 180_000;
const POLL_MS = 5_000;
// Phase 0 measured 70 s (Wan) to 9 min (Seedance) per clip; past half an hour, hand the job id back.
const MAX_WAIT_MS = 30 * 60_000;
const MAX_POLL_FAILURES = 12; // ~1 minute of consecutive status errors still keeps the paid job
const OUTSIDE = "create_video only reads images inside the project folder.";
const NO_PRICE = "Could not get a price, so nothing was charged.";
// The footer status slot prefix for the render progress line (same mechanism as
// hive.ts's "hive" and remote.ts's "remote" statuses). Each call gets its own key, so one
// call clearing its line never wipes another call's progress.
const STATUS_KEY = "freepi-video";
// The submit POST is deliberately NOT on the user's abort signal: an Esc while it is in
// flight must not strand a render the server may already have charged for. If it never
// answers, the honest answer is "maybe submitted".
const SUBMIT_MAYBE_SENT =
  "The render may have been submitted and charged. Do not submit again; check /usage, and if a job is running the server will refuse a second one.";

export const VIDEO_GUIDELINES = [
  "Use create_video only when the user asks for a video, clip or animation, or to turn an image into video. Every call spends the user's premium credits.",
  "Follow the create-video skill before calling: it collects the eight sections the schema requires. A cheap model at its lowest resolution first is the normal order.",
  "The tool saves an mp4 under videos/ and renders a 2×2 storyboard preview card inline for the user; refer to the saved path in your answer.",
  "If waiting is interrupted, the render keeps going and stays paid; call resume_video with the returned job_id to pick it up instead of submitting a new one.",
  "A camera move can also come from a video page the user links to (YouTube etc.): reference_video_links downloads just the given seconds with yt-dlp + ffmpeg and attaches them like a local clip.",
];

const ERROR_TEXT: Record<string, string> = {
  guest_login_required: "This tool needs a GitHub sign-in; the guest trial cannot use it. Do not retry or work around it; tell the user to run /login, and continue without this tool.",
  guest_unavailable: "The guest trial is not available right now. Do not retry; tell the user to run /login to sign in with GitHub, and continue without this tool.",
  video_disabled: "Video creation is not enabled on this account. Do not call create_video again in this session.",
  video_unavailable_for_account: "Video is not available for this account right now. Do not call create_video again in this session, and do not suggest buying credits — this account cannot spend them on video.",
  not_configured: "Video creation is not available on this server. Do not call create_video again in this session.",
  invalid_request: "The server rejected the request. Do not retry the same call; check the fields and that every image is a PNG, JPEG or WebP under 10 MB and every clip an MP4/MOV under 20 MB inside the project folder.",
  premium_required: "Video uses premium credits only. Get some with /buy-credits.",
  video_busy: "Another video is already rendering on this account. Wait for it to finish, or check on it with resume_video and its job_id.",
  rate_limited: "Too many video requests right now. Do not call create_video again in this turn unless the user asks.",
  account_review: "This account is under review, so video creation is disabled. Do not retry; tell the user and continue without it.",
  content_rejected: "The video provider rejected this prompt. Do not retry the same prompt; tell the user and offer to reword it.",
  upstream_error: "The video provider failed. You may retry once.",
  price_changed: "The price changed since the quote was confirmed, so nothing was charged. Run create_video again for a fresh quote.",
  not_found: "No such video job.",
  daily_cap: "The user's free allowance for today is used up. Do not retry. Tell the user they can get credits at freepi.ai/extra-credits, and continue without this tool.",
  rolling_cap: "The user's short-term usage limit is reached. Do not retry; continue without this tool.",
  global_cap: "Video creation is paused for today. Do not retry; continue without this tool.",
};

/** Where a video refund landed: the bonus wallet as premium (gifted) credit. Under the
 *  server's purchased-only mode (paid_with "purchased") that credit cannot pay for
 *  another video — the sentence says so. */
const refundNote = (paidWith: unknown): string =>
  paidWith === "purchased"
    ? "The charge was refunded as premium credit (usable for premium chat models; video needs purchased credit while purchased-only is on)."
    : "The charge was refunded as premium credit.";

// `status` is set only for a real HTTP answer; a thrown fetch (timeout, network) leaves it out.
type Result = { ok: true; data: any } | { ok: false; text: string; status?: number };

// Contract errors are {error: "<code>", message}; accept the nested {error:{code}}
// and flat {code} shapes other routes use too.
function errorCode(j: { code?: string; error?: string | { code?: string } }): string {
  return typeof j.error === "string" ? j.error : (j.error?.code ?? j.code ?? "");
}

async function request(
  opts: CreateVideoToolOptions,
  method: "GET" | "POST",
  path: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  body?: unknown,
  thrownText?: string,
): Promise<Result> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await opts.getToken()}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        // Only the submit following the interactive price dialog, never a quote, poll or resume.
        ...(method === "POST" && path === "/tools/video" ? { "x-freepi-video-confirmation": randomBytes(16).toString("hex") } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.ok) return { ok: true, data: await res.json() };
    const j = (await res.json().catch(() => ({}))) as { code?: string; message?: string; error?: string | { code?: string; message?: string } };
    const code = errorCode(j);
    const mapped = ERROR_TEXT[code];
    // A validation 400 names what is allowed (durations, resolutions, endpoint support):
    // the model needs the server's message to fix the call, not just the generic line.
    if (code === "invalid_request") {
      const detail = typeof j.error === "object" ? j.error?.message : j.message;
      if (detail) return { ok: false, text: `The server rejected the request: ${detail}`, status: res.status };
    }
    if (code === "content_rejected") {
      // `refunded` on the 422 distinguishes a settled submit-time refusal (true: the queue
      // never accepted the request, so the charge was refunded) from an older server, which
      // always kept the charge and sends no flag. false is the rare settle-write miss — the
      // orphan rule refunds the job shortly — so it claims nothing about the charge.
      const r = (j as { refunded?: unknown }).refunded;
      const note = r === true ? ` ${refundNote((j as { paid_with?: unknown }).paid_with)}` : r === undefined ? " The charge is not refunded." : "";
      return { ok: false, text: `The video provider rejected this prompt.${note} Do not retry the same prompt; tell the user and offer to reword it.`, status: res.status };
    }
    if (code === "upstream_error") {
      // A submit failure refunds the charge as premium credit. `refunded === false` means the
      // settle write missed (the orphan rule refunds the job shortly), or the refusal came
      // before any charge (image upload) — claim nothing then; any other answer, including an
      // older server with no flag, gets the destination sentence.
      const r = (j as { refunded?: unknown }).refunded;
      const note = r === false ? "" : ` ${refundNote((j as { paid_with?: unknown }).paid_with)}`;
      return { ok: false, text: `The video provider failed.${note} You may retry once.`, status: res.status };
    }
    if (code === "premium_required" && (j as { paid_with?: unknown }).paid_with === "purchased") {
      return { ok: false, text: "Video uses purchased credits only. Get some with /buy-credits.", status: res.status };
    }
    if (mapped) return { ok: false, text: mapped, status: res.status };
    return { ok: false, text: friendlyStatus(res.status, "model", typeof j.error === "object" ? j.error?.message : j.message), status: res.status };
  } catch (e) {
    return { ok: false, text: thrownText ?? friendlyThrown(e) };
  }
}

/**
 * Single startup probe: GET /tools/video/models for the signed-in user. The server
 * enforces the same account-eligibility, guest, sanctions, and FAL_KEY gates on
 * /models as on /enabled, so calling /models directly saves a sequential RTT at
 * launch. Any failure, non-200, or empty/malformed catalog keeps the tool
 * unregistered — it cannot price or validate a render without the catalog.
 */
export async function fetchVideoCatalog(opts: Pick<CreateVideoToolOptions, "baseUrl" | "getToken" | "fetchImpl">): Promise<ToolVideoModel[]> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/tools/video/models`, {
      headers: { Authorization: `Bearer ${await opts.getToken()}` },
      signal: AbortSignal.timeout(ENABLED_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return [];
    const json = (await res.json().catch(() => ({}))) as { models?: { accepts?: { text?: boolean } }[] };
    // A server from before accepts.text omits the flag; the tool must still register, so
    // fill the default the flag means when absent (the warning shows only for an explicit
    // false). The current server always sends it.
    for (const m of json?.models ?? []) {
      if (m && typeof m === "object" && m.accepts && typeof m.accepts === "object" && m.accepts.text === undefined) m.accepts.text = true;
    }
    const parsed = ToolVideoModelsResponseSchema.safeParse(json);
    return parsed.success ? parsed.data.models : [];
  } catch {
    return [];
  }
}

function mediaType(b: Buffer): string | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
}

type Loaded = { ok: true; data: Buffer; type: string } | { ok: false; text: string };

const realFs = { openSync, fstatSync, realpathSync };
export type VideoImageFs = typeof realFs;

function outside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

// Resolve the real path first, check it stays inside the project, then open the
// REAL path with O_NOFOLLOW (a swapped-in symlink is refused) and O_NONBLOCK (a
// FIFO can neither block the open nor stall the read). Everything after —
// the regular-file and size checks and the read itself — runs on the open
// descriptor, never again on the path.
export function loadImage(cwd: string, path: string, fs: VideoImageFs = realFs): Loaded {
  let fd: number | undefined;
  try {
    const root = fs.realpathSync(cwd);
    const target = resolve(root, path);
    // Refuse an obvious escape before touching the file, so the reply never reveals whether an outside file exists.
    // (cwd may itself sit behind a symlink, e.g. /var -> /private/var, so accept either spelling.)
    if (outside(root, target) && outside(resolve(cwd), resolve(cwd, path))) return { ok: false, text: OUTSIDE };
    const real = fs.realpathSync(target);
    if (outside(root, real)) return { ok: false, text: OUTSIDE };
    fd = fs.openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, text: `${path} is not a file.` };
    if (st.size > MAX_IMAGE_BYTES) return { ok: false, text: `${path} is larger than 10 MB, so it cannot be sent. Resize or crop it first.` };
    const data = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) {
      const r = readSync(fd, data, n, st.size - n, n);
      if (r === 0) break;
      n += r;
    }
    const type = mediaType(data.subarray(0, n));
    if (!type) return { ok: false, text: `${path} is not a PNG, JPEG or WebP image.` };
    return { ok: true, data: data.subarray(0, n), type };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, text: `No file at ${path}.` };
    return { ok: false, text: `Could not read ${path}.` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** mp4/mov clips: the container marker is the "ftyp" box type at bytes 4..8 (any brand). */
function clipType(b: Buffer, path: string): string | undefined {
  if (b.length < 12 || b.subarray(4, 8).toString("latin1") !== "ftyp") return undefined;
  const ext = path.toLowerCase().match(/\.(mp4|m4v|mov)$/)?.[1];
  if (ext === "mov") return "video/quicktime";
  if (ext === "mp4" || ext === "m4v") return "video/mp4";
  return undefined;
}

/**
 * The fd read shared by loadVideo (a user path inside the project) and
 * loadTempClip (a download we made ourselves): O_NOFOLLOW open, regular-file and
 * size checks on the descriptor, ftyp magic bytes, extension from `extPath`.
 * `real` must already be realpath-resolved; `label` is what errors name.
 */
function readClipFile(real: string, label: string, fs: VideoImageFs, extPath: string): Loaded {
  let fd: number | undefined;
  try {
    fd = fs.openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, text: `${label} is not a file.` };
    if (st.size > MAX_CLIP_BYTES) return { ok: false, text: `${label} is larger than 20 MB, so it cannot be sent. Trim or compress it first.` };
    const data = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) {
      const r = readSync(fd, data, n, st.size - n, n);
      if (r === 0) break;
      n += r;
    }
    const type = clipType(data.subarray(0, n), extPath);
    if (!type) return { ok: false, text: `${label} is not an MP4 or MOV clip.` };
    return { ok: true, data: data.subarray(0, n), type };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, text: `No file at ${label}.` };
    return { ok: false, text: `Could not read ${label}.` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Same inside-the-project fd read as loadImage, for mp4/mov reference clips. */
export function loadVideo(cwd: string, path: string, fs: VideoImageFs = realFs): Loaded {
  try {
    const root = fs.realpathSync(cwd);
    const target = resolve(root, path);
    if (outside(root, target) && outside(resolve(cwd), resolve(cwd, path))) return { ok: false, text: OUTSIDE };
    const real = fs.realpathSync(target);
    if (outside(root, real)) return { ok: false, text: OUTSIDE };
    return readClipFile(real, path, fs, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, text: `No file at ${path}.` };
    return { ok: false, text: `Could not read ${path}.` };
  }
}

/**
 * A clip we just downloaded into our own temp dir. It gets the exact checks a
 * user path gets — same descriptor read, size cap and ftyp magic — but not the
 * inside-project rule, which cannot apply to a file we created ourselves. The
 * path is the recorded one inside our mkdtemp dir (a per-user temp root, not the
 * project), opened O_NOFOLLOW like every clip — no realpath step in between.
 */
function loadTempClip(path: string, label: string): Loaded {
  return readClipFile(path, label, realFs, path);
}

/**
 * Per-model clip bounds for linked sections, exactly as the catalog serves them:
 * a bound the model does not declare is not invented — e.g. Wan has no per-clip
 * minimum, only its 15 s combined total, so a sub-2 s link is fine there while a
 * local clip of the same length already was. The per-clip max falls back to the
 * total (one clip can never outlast what all clips may sum to).
 */
function linkBounds(model: ToolVideoModel | undefined): ClipBounds {
  const r = model?.reference_videos;
  return { min: r?.each_min_seconds, max: r?.each_max_seconds ?? r?.total_seconds, total: r?.total_seconds };
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "") || "video";
}

/** Whole credits with a thousands separator — "5,000". Locale-independent on purpose. */
function credits(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function elapsed(started: number): string {
  const s = Math.floor((Date.now() - started) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** Resolves true when the wait ended because the signal fired, false when the time passed. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => done(false), ms);
    const onAbort = () => done(true);
    function done(v: boolean) {
      clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
      resolve(v);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });
type ToolOut = ReturnType<typeof done>;
type OnUpdate = ((r: ToolOut) => void) | undefined;
type SetStatus = ((text: string | undefined) => void) | undefined;

/**
 * A footer status setter bound to the tool call's ctx, or undefined when the
 * run has no live UI (headless/RPC or a stub ctx in tests). This is the line the
 * user watches during a render: onUpdate partial results are never painted in
 * the compact tool view (its renderResult returns empty for isPartial), while
 * setStatus writes the footer directly, in every tool mode.
 */
function statusSetter(ctx: { ui?: { setStatus?: (key: string, text: string | undefined) => void } } | undefined): SetStatus {
  const ui = ctx?.ui;
  if (typeof ui?.setStatus !== "function") return undefined;
  const key = `${STATUS_KEY}-${randomBytes(3).toString("hex")}`;
  return (text) => {
    try {
      ui.setStatus!(key, text);
    } catch {
      // The UI may already be gone; progress display is best-effort only.
    }
  };
}

/** Downloads the finished mp4 into a buffer (Bun.write(file, Response) hung in the phase-0 run) and saves videos/<slug>-<6hex>.mp4 with wx. */
async function download(
  opts: CreateVideoToolOptions,
  cwd: string,
  jobId: string,
  name: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; path: string; bytes: number } | { ok: false; text: string }> {
  try {
    const timeout = AbortSignal.timeout(FILE_TIMEOUT_MS);
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/tools/video/${encodeURIComponent(jobId)}/file`, {
      method: "GET",
      headers: { Authorization: `Bearer ${await opts.getToken()}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { code?: string; message?: string; error?: string | { code?: string; message?: string } };
      if (errorCode(j) === "not_ready") return { ok: false, text: "The server says the file is not ready yet." };
      const mapped = ERROR_TEXT[errorCode(j)];
      return { ok: false, text: mapped ?? friendlyStatus(res.status, "model", typeof j.error === "object" ? j.error?.message : j.message) };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return { ok: false, text: "The server returned an empty video file. Nothing was saved." };
    const dir = join(cwd, "videos");
    const rel = `videos/${slug(name ?? "video")}-${randomBytes(3).toString("hex")}.mp4`;
    try {
      // A symlinked videos/ would write wherever it points; refuse by lstat (not stat).
      let isLink = false;
      try {
        isLink = lstatSync(dir).isSymbolicLink();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      if (isLink) return { ok: false, text: "Couldn't save the video to videos: that folder is a symlink." };
      await mkdir(dir, { recursive: true });
      const fh = await open(join(cwd, rel), "wx");
      try {
        await fh.writeFile(buf);
      } finally {
        await fh.close();
      }
    } catch (e) {
      const why = ({ EACCES: "permission denied", EPERM: "permission denied", ENOSPC: "the disk is full", ENOENT: "the folder does not exist" } as Record<string, string>)[
        (e as NodeJS.ErrnoException).code ?? ""
      ] ?? "it could not be written";
      return { ok: false, text: `Couldn't save the video to videos: ${why}.` };
    }
    return { ok: true, path: rel, bytes: buf.length };
  } catch (e) {
    if (signal?.aborted) return { ok: false, text: "Stopped during the download." };
    return { ok: false, text: friendlyThrown(e) };
  }
}

/** The paid part of every call: poll the job, download on completion. Shared by a fresh submit and a resume_video re-attach. */
async function pollAndSave(
  opts: CreateVideoToolOptions,
  cwd: string,
  jobId: string,
  name: string | undefined,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdate,
  seed: { model?: string; price_usd?: string; price_credits?: number; duration_seconds?: number },
  label: string,
  setStatus?: SetStatus,
): Promise<ToolOut> {
  const resumeLine = `The render (job ${jobId}) keeps going on the server and stays paid. Call resume_video with job_id ${jobId} to pick it up and download the file.`;
  const stopped = () => done(`Stopped waiting. ${resumeLine}`, { ok: false, job_id: jobId });
  const started = Date.now();
  const show = (state: string, _model?: string) => setStatus?.(`Video ${state} · ${elapsed(started)}`); // short: the footer truncates from the right
  show("submitted");
  try {
    let failures = 0;
    for (;;) {
      if (signal?.aborted) return stopped();
      if (Date.now() - started > MAX_WAIT_MS) return stopped();
      const st = await request(opts, "GET", `/tools/video/${encodeURIComponent(jobId)}`, STATUS_TIMEOUT_MS, signal);
      if (!st.ok) {
        if (signal?.aborted) return stopped();
        // A permanent refusal (404 or another 4xx other than 429) will never heal by
        // polling: stop at once with the server's own answer. Only transient failures
        // — network, timeout, 429, 5xx — earn a retry, and only for a while.
        if (st.status !== undefined && st.status >= 400 && st.status < 500 && st.status !== 429) {
          const text = st.status === 404 ? "No such video job." : st.text;
          return done(`${text} (job ${jobId})`, { ok: false, job_id: jobId });
        }
        if (++failures >= MAX_POLL_FAILURES) {
          return done(`The status check kept failing (${st.text}). ${resumeLine}`, { ok: false, job_id: jobId });
        }
        show("status check failed");
      } else {
        failures = 0;
        const d = st.data as { status?: string; error?: string; refunded?: boolean; paid_with?: string; model?: string; actual_prompt?: string; price_usd?: string; price_credits?: number };
        if (d.status === "completed") {
          show("downloading", d.model);
          const saved = await download(opts, cwd, jobId, name, signal);
          if (!saved.ok) return done(`${saved.text} The job ${jobId} is paid; call resume_video with job_id ${jobId} later.`, { ok: false, job_id: jobId });
          const model = d.model ?? seed.model;
          const lines = [
            `Saved video to ${saved.path} (${saved.bytes} bytes${seed.duration_seconds ? `, ${seed.duration_seconds}s` : ""}${model ? `, ${model}` : ""}). A 2×2 storyboard preview is displayed inline for the user.`,
            d.actual_prompt ? `Prompt sent to the video model: ${d.actual_prompt}` : undefined,
          ];
          return done(lines.filter(Boolean).join("\n"), {
            ok: true,
            path: saved.path,
            job_id: jobId,
            price_usd: d.price_usd ?? seed.price_usd,
            price_credits: d.price_credits ?? seed.price_credits,
            model,
            ...(seed.duration_seconds ? { duration_seconds: seed.duration_seconds } : {}),
            ...(d.actual_prompt ? { actual_prompt: d.actual_prompt } : {}),
          });
        }
        if (d.status === "failed") {
          let text: string;
          if (d.error === "content_rejected") {
            // `refunded` tells the two rejections apart: a refusal the queue issued at submit
            // (no job ran; refunded like any nonbillable failure) vs one Fal reported after the
            // job ran (charge kept — a runner may have billed GPU time).
            text = d.refunded === true
              ? `The video provider rejected this prompt. ${refundNote(d.paid_with)} Do not retry the same prompt; tell the user and offer to reword it.`
              : "The video provider rejected this prompt, and the charge is not refunded. Do not retry the same prompt; tell the user and offer to reword it.";
          } else {
            const base = (d.error && ERROR_TEXT[d.error]) ?? "The video render failed.";
            text = `${base}${d.refunded === true ? ` ${refundNote(d.paid_with)}` : ""}`;
          }
          return done(`${text} (job ${jobId})`, { ok: false, job_id: jobId });
        }
        show(d.status ?? "waiting", d.model);
        onUpdate?.(done(`${label}: ${d.status ?? "waiting"} · ${elapsed(started)}`, { job_id: jobId }));
      }
      if (await sleep(opts.pollMs ?? POLL_MS, signal)) return stopped();
    }
  } finally {
    // Whatever happened — saved, failed, stopped — the render line must not
    // outlive the tool call it described.
    setStatus?.(undefined);
  }
}

const nameParam = Type.Optional(Type.String({ maxLength: 60, description: "Short file name hint, e.g. cafe-hero; used only for the saved file's name" }));

/** One catalog line for the tool guidelines: "wan-3.0 — Wan 3.0: summary · 480p@667c/s, 720p@1,334c/s · takes reference videos". */
function modelLine(m: ToolVideoModel): string {
  const res = m.resolutions
    .map((r) => `${r.id}@${credits(r.credits_per_second)}c/s${r.credits_per_second_no_audio !== undefined ? ` (${credits(r.credits_per_second_no_audio)} no audio)` : ""}`)
    .join(", ");
  const vids = m.accepts.reference_videos > 0 ? ` · takes up to ${m.accepts.reference_videos} reference videos` : "";
  // No text endpoint: a text-only call 400s. Say what the model DOES take — from its
  // accepts (mischief-1: a start image only; vidu-q4: a start image or reference images).
  const inputs = [m.accepts.start_image ? "a start image" : "", m.accepts.reference_images > 0 ? "reference images" : ""].filter(Boolean);
  const needs = m.accepts.text === false ? ` · needs ${inputs.join(" or ") || "an image input"}` : "";
  return `${m.id} — ${m.name}: ${m.summary} · ${res}${vids}${needs}`;
}

const SAFE_VIDEO_PATH = /^videos\/[a-z0-9-]+-[0-9a-f]{6}\.mp4$/;

/**
 * UI-only rendering of a saved video result: shows a short saved line plus a framed 2x2
 * storyboard card (Kitty / half-block / metadata) that opens the video in the OS player on click.
 */
export function renderVideoResult(
  res: { content: Array<{ type: string; text?: string }>; details?: unknown },
  ctx: { cwd: string; showImages: boolean; state: any },
  theme: { fg: (c: any, s: string) => string },
) {
  const d = res.details as { ok?: boolean; path?: string } | undefined;
  const text = d?.ok && d.path ? `Saved video to ${d.path}` : (res.content.find((c) => c.type === "text")?.text ?? "");
  const textBlock = new Text(theme.fg("toolOutput", text), 0, 0);
  let card: Component | undefined;
  if (d?.ok && d.path && SAFE_VIDEO_PATH.test(d.path) && (ctx.showImages || getCapabilities().trueColor)) {
    try {
      const st = ctx.state as { path?: string; card?: Component };
      if (st.path !== d.path) {
        st.path = d.path;
        st.card = createVideoCard({
          cwd: ctx.cwd,
          path: d.path,
          showImages: ctx.showImages,
          theme,
        });
      }
      card = st.card;
    } catch { /* unreadable video: text line only */ }
  }
  return {
    card,
    render: (width: number) => (card ? [...textBlock.render(width), "", ...card.render(width)] : textBlock.render(width)),
    handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => card?.handleMouse?.(event),
    invalidate: () => {
      textBlock.invalidate();
      card?.invalidate();
    },
  };
}

export function createVideoToolExtension(opts: CreateVideoToolOptions): InlineExtension {
  return {
    name: "free-pi-video-tool",
    factory(pi: ExtensionAPI) {
      const activeBgJobs = new Set<AbortController>();
      const readyCards = new WeakMap<object, { path?: string; card?: Component }>();
      if (typeof pi.on === "function") {
        pi.on("session_shutdown", () => {
          for (const ac of activeBgJobs) ac.abort();
          activeBgJobs.clear();
        });
      }
      if (typeof pi.registerMessageRenderer === "function") {
        pi.registerMessageRenderer(VIDEO_READY_MESSAGE_TYPE, (message, _options, theme) => {
          const msgObj = message as unknown as { content?: string; details?: { ok?: boolean; path?: string; cwd?: string } };
          let state = readyCards.get(msgObj);
          if (!state) {
            state = {};
            readyCards.set(msgObj, state);
          }
          const cwd = typeof msgObj.details?.cwd === "string" ? msgObj.details.cwd : (opts.cwd ?? process.cwd());
          const text = typeof msgObj.content === "string" ? msgObj.content : "";
          return renderVideoResult(
            { content: [{ type: "text", text }], details: msgObj.details },
            { cwd, showImages: true, state },
            theme,
          );
        });
      }

      pi.registerTool({
        name: VIDEO_TOOL_NAME,
        label: "Create Video",
        // One dialog at a time: a parallel create_video call's confirm would replace the first, like ask_user.
        executionMode: "sequential",
        description:
          "Render one short video clip from a structured spec — model, resolution, subject, beats, camera, setting, lighting, style, audio, avoid — and save it as an mp4 under videos/ in the project. Pick the model by capability and price from the model list; every call spends the user's premium credits and the user confirms the exact price on screen before anything is charged. To pick up an earlier render after an interrupted wait, call resume_video with its job id instead.",
        promptSnippet: "Render a short video clip to videos/ when the user asks for one (premium credits; the user confirms the price first)",
        promptGuidelines: [...VIDEO_GUIDELINES, "Video models (id — name: summary · resolution@credits/s):", ...opts.models.map(modelLine)],
        parameters: Type.Object({
          model: Type.Union(opts.models.map((m) => Type.Literal(m.id)) as [ReturnType<typeof Type.Literal<string>>, ...ReturnType<typeof Type.Literal<string>>[]], {
            description: "Video model id — one of the ids in the model list. Pick by capability and price (credits/s).",
          }),
          resolution: Type.Optional(
            Type.String({ minLength: 1, maxLength: 20, description: "One of the resolutions the chosen model lists (e.g. 720p). Omit it for the model's cheapest." }),
          ),
          duration_seconds: Type.Integer({ minimum: 1, maximum: 30, description: "Clip length in seconds. Each model allows its own set or range — the model list says which; the server rejects anything else." }),
          aspect_ratio: Type.Union([Type.Literal("16:9"), Type.Literal("9:16"), Type.Literal("1:1")], { description: "16:9 web/desktop, 9:16 phones, 1:1 feeds" }),
          subject: Type.String({ minLength: 1, maxLength: 300, description: "One main subject: looks, clothing, color" }),
          beats: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
            minItems: 1,
            maxItems: 6,
            description:
              "What happens, in order; at most 6. To keep your own timings, start each beat with its \"A-Bs:\" range covering 0 to the clip's duration; otherwise the beats are timed evenly",
          }),
          cuts: Type.Optional(Type.Boolean({ description: "cuts: true for a multi-shot clip with a camera cut between beats" })),
          camera: Type.String({ minLength: 1, maxLength: 150, description: "Shot size and one move (or static)" }),
          setting: Type.String({ minLength: 1, maxLength: 150, description: "Where and when; one place" }),
          lighting: Type.String({ minLength: 1, maxLength: 150, description: "One main light and its direction or time of day" }),
          style: Type.String({ minLength: 1, maxLength: 150, description: "One look, e.g. realistic, shallow depth of field" }),
          audio: Type.String({ minLength: 1, maxLength: 200, description: 'Sounds or music, or "none" for no audio. Spoken lines in straight double quotes with the speaker named' }),
          avoid: Type.String({ minLength: 1, maxLength: 200, description: "Things that could plausibly appear and must not, e.g. text, logos, extra people" }),
          start_image: Type.Optional(Type.String({ minLength: 1, description: "Path to a PNG/JPEG/WebP inside the project; the video starts on this exact frame" })),
          end_image: Type.Optional(Type.String({ minLength: 1, description: "Path to a PNG/JPEG/WebP inside the project; the last frame. Only together with start_image" })),
          reference_images: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), { maxItems: 4, description: "Paths to reference images inside the project (up to 4): a character, product or look to keep. Not together with start_image" }),
          ),
          reference_videos: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              maxItems: 3,
              description:
                "Paths to mp4/mov clips inside the project (up to 3 counting files and links, each under 20 MB, 40 MB together): camera and motion references — the model copies the clip's camera move and timing onto new content. Only models the list marks 'takes reference videos' accept them; not together with start_image. Billed per clip second.",
            }),
          ),
          reference_video_links: Type.Optional(
            Type.Array(
              Type.Object({
                url: Type.String({ minLength: 1, maxLength: 2048, description: "Full http(s) URL of the video page, e.g. a YouTube watch link" }),
                start_seconds: Type.Number({ minimum: 0, description: "Section start, in seconds from the video's beginning" }),
                end_seconds: Type.Number({ exclusiveMinimum: 0, description: "Section end; end minus start must fit the model's clip bounds (usually 2–15 s)" }),
              }),
              {
                maxItems: 3,
                description:
                  "Video page links (e.g. YouTube) to cut camera/motion reference clips from: the CLI downloads only the given seconds at up to 720p with yt-dlp and ffmpeg, which the user must have installed, and attaches them exactly like reference_videos — up to 3 references counting both, billed per clip second. Only models the list marks 'takes reference videos' accept them; not together with start_image. Use only links the user provides.",
              },
            ),
          ),
          name: nameParam,
          wait: Type.Optional(Type.Boolean({ description: "Set true to block until the render finishes; omit (default) to run in the background and notify when ready" })),
        }),
        async execute(_id, params, signal, onUpdate, ctx) {
          const cwd = ctx?.cwd ?? opts.cwd ?? process.cwd();
          // The price check is a real yes/no dialog the user answers, not model output.
          // With no interactive UI nothing may charge, so refuse before touching anything else.
          if (ctx?.hasUI !== true) {
            return fail("create_video spends the user's premium credits and the price must be confirmed by the user on screen. This run has no terminal UI to ask on, so nothing was done. Tell the user video needs an interactive session.");
          }
          if (params.end_image !== undefined && params.start_image === undefined) {
            return fail("end_image only works together with start_image. Add start_image or drop end_image.");
          }
          if (params.start_image !== undefined && params.reference_images?.length) {
            return fail("start_image and reference_images cannot be used together. Pick one.");
          }
          if (params.start_image !== undefined && params.reference_videos?.length) {
            return fail("start_image and reference_videos cannot be used together. Pick one.");
          }
          const links = params.reference_video_links ?? [];
          if (params.start_image !== undefined && links.length > 0) {
            return fail("start_image and reference_video_links cannot be used together. Pick one.");
          }
          // Reference caps: the model's own accepts count first, then the hard 3 —
          // files and links share one pool because the server only sees clip bytes.
          const picked = opts.models.find((m) => m.id === params.model);
          const refTotal = (params.reference_videos?.length ?? 0) + links.length;
          if (picked !== undefined && refTotal > picked.accepts.reference_videos) {
            return fail(
              picked.accepts.reference_videos === 0
                ? `${picked.name} does not take reference videos — pick a model whose list line says "takes reference videos", or drop them.`
                : `${picked.name} takes up to ${picked.accepts.reference_videos} reference videos counting files and links; this call has ${refTotal}.`,
            );
          }
          if (refTotal > 3) return fail("create_video takes at most 3 reference videos counting files and links.");
          // Every link is checked before anything downloads: shape, http(s) URL,
          // and a section inside the model's clip bounds. A bad one fails the
          // whole call, the same as a bad file path.
          const bounds = linkBounds(picked);
          const checkedLinks: { link: ReferenceVideoLink; display: string }[] = [];
          for (const l of links) {
            if (l == null || typeof l !== "object" || typeof l.url !== "string" || typeof l.start_seconds !== "number" || typeof l.end_seconds !== "number") {
              return fail("Each reference_video_links entry needs url, start_seconds and end_seconds.");
            }
            const u = checkLinkUrl(l.url);
            if (!u.ok) return fail(u.text);
            const seg = segmentProblem(l.start_seconds, l.end_seconds, bounds);
            if (seg !== undefined) return fail(seg);
            checkedLinks.push({ link: l, display: u.display });
          }
          // With a per-model total (Wan: 15 s), links alone can already bust it —
          // files' durations are only measured server-side, so this is the part
          // the CLI can check before spending a download. Millisecond precision,
          // the same rounding the download itself is validated and trimmed with.
          if (bounds.total !== undefined && checkedLinks.length > 0) {
            const linkMs = checkedLinks.reduce((a, c) => a + (msOf(c.link.end_seconds) - msOf(c.link.start_seconds)), 0);
            if (linkMs > msOf(bounds.total)) {
              return fail(`${picked?.name ?? "The model"} allows ${bounds.total} s of reference video in total; the linked sections alone are ${linkMs / 1000} s. Cut a shorter section.`);
            }
          }
          // The toolchain check comes last of the cheap checks and does nothing
          // else: no install, no download, just a message the user can act on.
          if (checkedLinks.length > 0) {
            const missing = linkToolsMissing(opts.linkDeps);
            if (missing.length > 0) {
              return fail(`Downloading a clip from a link needs yt-dlp and ffmpeg, and ${missing.join(" and ")} is not on PATH. Tell the user to ${linkInstallHint(opts.linkDeps?.platform)}. Nothing was charged.`);
            }
          }
          const setStatus = statusSetter(ctx);
          const linkLines: string[] = [];
          const spec: Record<string, unknown> = {
            model: params.model,
            ...(params.resolution !== undefined ? { resolution: params.resolution } : {}),
            duration_seconds: params.duration_seconds,
            aspect_ratio: params.aspect_ratio,
            subject: params.subject,
            beats: params.beats,
            ...(params.cuts !== undefined ? { cuts: params.cuts } : {}),
            camera: params.camera,
            setting: params.setting,
            lighting: params.lighting,
            style: params.style,
            audio: params.audio,
            avoid: params.avoid,
            // Image input hints (no bytes): the quote must land on the same endpoint
            // kind — and price row — as the submit that carries the real images.
            planned_inputs: {
              start_image: params.start_image !== undefined,
              end_image: params.end_image !== undefined,
              reference_images: params.reference_images?.length ?? 0,
            },
          };
          const images: Record<string, unknown> = {};
          for (const key of ["start_image", "end_image"] as const) {
            const path = params[key];
            if (path === undefined) continue;
            const img = loadImage(cwd, path);
            if (!img.ok) return fail(img.text);
            images[key] = { data_b64: img.data.toString("base64"), media_type: img.type };
          }
          if (params.reference_images?.length) {
            const refs: { data_b64: string; media_type: string }[] = [];
            for (const path of params.reference_images) {
              const img = loadImage(cwd, path);
              if (!img.ok) return fail(img.text);
              refs.push({ data_b64: img.data.toString("base64"), media_type: img.type });
            }
            images.reference_images = refs;
          }
          // Reference clips ride the QUOTE as well as the submit: the server parses each
          // clip's duration itself and bills its seconds, so a clip-free quote could name a
          // lower price than the submit charges. The CLI caches nothing. A link's clip lands
          // in the same array right after the files — to the server it is just clip bytes.
          if (params.reference_videos?.length || checkedLinks.length > 0) {
            const clips: { data_b64: string; media_type: string }[] = [];
            let total = 0;
            for (const path of params.reference_videos ?? []) {
              const v = loadVideo(cwd, path);
              if (!v.ok) return fail(v.text);
              total += v.data.length;
              if (total > MAX_CLIPS_BYTES) return fail("The reference videos together are over 40 MB — send fewer or shorter clips.");
              clips.push({ data_b64: v.data.toString("base64"), media_type: v.type });
            }
            if (checkedLinks.length > 0) {
              let workDir: string;
              try {
                workDir = linkTmpDir();
              } catch {
                return fail("Could not create a temp folder for the link downloads. Nothing was charged.");
              }
              try {
                for (const [i, c] of checkedLinks.entries()) {
                  setStatus?.(`Fetching camera reference ${i + 1}/${checkedLinks.length}`);
                  const got = await fetchLinkClip(c.link, workDir, `link-${i + 1}`, signal, opts.linkDeps);
                  if (!got.ok) return fail(got.text);
                  const v = loadTempClip(got.path, `the clip from ${c.display}`);
                  // The clip is bytes in memory now; its file goes before the
                  // next link starts so the work dir — and its byte budget —
                  // only ever holds one link's intermediates.
                  try {
                    rmSync(got.path, { force: true });
                  } catch {}
                  if (!v.ok) return fail(v.text);
                  total += v.data.length;
                  if (total > MAX_CLIPS_BYTES) return fail("The reference videos together are over 40 MB — send fewer or shorter clips.");
                  clips.push({ data_b64: v.data.toString("base64"), media_type: v.type });
                  linkLines.push(`Camera reference: ${c.display} ${formatClock(c.link.start_seconds)}–${formatClock(c.link.end_seconds)}`);
                }
              } finally {
                // The work dir is deleted whichever way the call leaves — a kept
                // clip is bytes in memory, never a file left behind.
                cleanLinkTmp(workDir);
                setStatus?.(undefined);
              }
            }
            spec.reference_videos = clips;
          }

          // The confirmed price is a cap: the submit carries it as
          // confirmed_price_credits and the server refuses with 409 price_changed when
          // its own figure has risen — nothing is charged, so we re-quote and ask the
          // user again, bounded so a moving price cannot loop the dialog forever.
          for (let round = 0; ; round++) {
            const quote = await request(opts, "POST", "/tools/video/quote", QUOTE_TIMEOUT_MS, signal, spec);
            if (!quote.ok) return fail(quote.text);
            const q = quote.data as {
              price_usd?: string;
              price_credits?: number;
              model?: string;
              resolution?: string;
              duration_seconds?: number;
              paid_with?: string;
              premium_balance_usd?: string;
              premium_balance_credits?: number;
            };
            // No valid price, no dialog: the user must only ever confirm a real number.
            if (typeof q.price_credits !== "number" || !Number.isInteger(q.price_credits) || q.price_credits <= 0 || typeof q.model !== "string" || q.model === "") {
              return fail(NO_PRICE);
            }
            // paid_with names the wallet the server will charge: "purchased" when it runs
            // VIDEO_PURCHASED_ONLY (credit_usd only), absent/"premium" for the usual rule.
            const paidWith = q.paid_with === "purchased" ? "purchased" : "premium";
            // A balance the quote already says is short can never cover this render:
            // skip the dialog and the submit and say so. Whole-credit integers only.
            if (typeof q.premium_balance_credits === "number" && Number.isInteger(q.premium_balance_credits) && q.premium_balance_credits < q.price_credits) {
              return fail(
                `Video uses ${paidWith} credits only. This render costs ${credits(q.price_credits)} credits and you have ${credits(q.premium_balance_credits)}. Get more with /buy-credits.`,
              );
            }

            const modelName = opts.models.find((m) => m.id === q.model)?.name ?? q.model;
            let confirmed = false;
            try {
              confirmed =
                (await ctx.ui.confirm(
                  `Render this video for ${credits(q.price_credits)} credits?`,
                  `Model: ${modelName} · ${q.resolution ?? params.resolution ?? "?"} · ${q.duration_seconds ?? params.duration_seconds} s\n${paidWith === "purchased" ? "Purchased" : "Premium"} credits: ${typeof q.premium_balance_credits === "number" ? credits(q.premium_balance_credits) : "?"}${linkLines.length > 0 ? `\n${linkLines.join("\n")}` : ""}\n\nCharged when the render starts.`,
                  { signal },
                )) === true;
            } catch {
              confirmed = false;
            }
            if (!confirmed) return fail("The user declined; nothing was charged.");
            if (signal?.aborted) return fail("Cancelled before the render was submitted; nothing was charged.");

            // Not on `signal`: an Esc during this POST must not lose a charge that may
            // already have happened — the request gets its own timeout and its outcome
            // (the job id, or the may-have-been-charged message) is always captured.
            const sub = await request(opts, "POST", "/tools/video", SUBMIT_TIMEOUT_MS, undefined, { ...spec, ...images, confirmed_price_credits: q.price_credits }, SUBMIT_MAYBE_SENT);
            if (!sub.ok) {
              if (sub.status === 409 && round < 2) continue; // price moved since the confirm — fresh quote, fresh dialog
              return fail(sub.text);
            }
            const s = sub.data as { job_id?: string; price_usd?: string; price_credits?: number; model?: string };
            if (typeof s.job_id !== "string" || s.job_id === "") {
              return fail("The server accepted the request but returned no job id. Tell the user; the charge may need to be checked before retrying.");
            }
            const seed = {
              model: s.model ?? q.model,
              price_usd: s.price_usd ?? q.price_usd,
              price_credits: s.price_credits ?? q.price_credits,
              duration_seconds: params.duration_seconds,
            };
            const runInBackground = Boolean(opts.background && ctx.hasUI && !params.wait && typeof pi.sendMessage === "function");
            if (runInBackground) {
              const bgAc = new AbortController();
              activeBgJobs.add(bgAc);
              void pollAndSave(opts, cwd, s.job_id, params.name ?? params.subject, bgAc.signal, undefined, seed, VIDEO_TOOL_NAME, setStatus)
                .then((res) => {
                  if (bgAc.signal.aborted) return;
                  const resultText = res.content.find((c) => c.type === "text")?.text ?? `Video job ${s.job_id} finished.`;
                  const details = (res.details && typeof res.details === "object" ? { ...(res.details as Record<string, unknown>), cwd } : { cwd });
                  pi.sendMessage(
                    {
                      customType: VIDEO_READY_MESSAGE_TYPE,
                      content: resultText,
                      display: true,
                      details,
                    },
                    { triggerTurn: true, deliverAs: "followUp" },
                  );
                })
                .catch(() => {
                  if (bgAc.signal.aborted) return;
                  pi.sendMessage(
                    {
                      customType: VIDEO_READY_MESSAGE_TYPE,
                      content: `Background video poll failed unexpectedly (job ${s.job_id}). Call resume_video with this job_id to check its status.`,
                      display: true,
                      details: { ok: false, job_id: s.job_id, cwd },
                    },
                    { triggerTurn: true, deliverAs: "followUp" },
                  );
                })
                .finally(() => {
                  activeBgJobs.delete(bgAc);
                });
              return done(
                `Started video render in the background (job ${s.job_id}, ${seed.model ?? modelName}, ${params.duration_seconds}s). You can keep chatting — I'll save it to videos/ and show the preview card here as soon as it finishes.`,
                { ok: true, background: true, job_id: s.job_id, ...seed },
              );
            }
            return pollAndSave(opts, cwd, s.job_id, params.name ?? params.subject, signal, onUpdate, seed, VIDEO_TOOL_NAME, setStatus);
          }
        },
        renderResult(result, _options, theme, context) {
          return renderVideoResult(
            result as { content: Array<{ type: string; text?: string }>; details?: unknown },
            { cwd: context.cwd, showImages: context.showImages, state: context.state },
            theme,
          );
        },
      });

      pi.registerTool({
        name: RESUME_VIDEO_TOOL_NAME,
        label: "Resume Video",
        description:
          "Poll and download an existing video render by its job id — the id create_video returns when waiting is interrupted, when a download fails, or when the server says a render is already running (video_busy). The job was already paid for when it was submitted, so this never charges and needs no new confirmation.",
        promptSnippet: "Poll and download an earlier video render by job id (already paid; no new charge)",
        parameters: Type.Object({
          job_id: Type.String({ minLength: 1, description: "The job id create_video returned for this render" }),
          name: nameParam,
        }),
        async execute(_id, params, signal, onUpdate, ctx) {
          const cwd = ctx?.cwd ?? opts.cwd ?? process.cwd();
          return pollAndSave(opts, cwd, params.job_id, params.name, signal, onUpdate, {}, RESUME_VIDEO_TOOL_NAME, statusSetter(ctx));
        },
        renderResult(result, _options, theme, context) {
          return renderVideoResult(
            result as { content: Array<{ type: string; text?: string }>; details?: unknown },
            { cwd: context.cwd, showImages: context.showImages, state: context.state },
            theme,
          );
        },
      });
    },
  };
}
