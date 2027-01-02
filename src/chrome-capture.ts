// Takes one picture of a page with the installed Chrome, driven over --remote-debugging-pipe (no open port).
// Chrome's own --screenshot flag cannot do this: a headless window is at least 500 px wide, so a 390 px phone page was laid out at
// 500 px and cut, and the flag only ever shows the top of a page.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { killProcessGroup } from "./bg-shell";

export interface CaptureRequest {
  chrome: string;
  args: string[];
  url: string;
  width: number;
  height: number;
  /** Phone layout: the page's viewport meta tag counts, as on a real phone. */
  mobile: boolean;
  /** Pixels from the top of the page. Left out: wherever the page opens, so a #section link works. */
  scroll?: number;
  out: string;
  /** For a file:// page: whether it may load this file:// URL. Left out: none, so the page itself does not open either. */
  allowFile?: (url: string) => boolean;
  timeout: number;
  signal?: AbortSignal;
}
export interface CaptureResult {
  stderr: string;
  /** Where the picture was taken and how long the page is, in CSS pixels. */
  top: number;
  /** How much of the page the picture shows: more than the viewport when a phone zooms out on a page made for desktop. */
  shownHeight: number;
  pageHeight: number;
  /** file:// URLs the page asked for and did not get. */
  blocked?: string[];
}

/** Time for a page to load its data and draw after the load event, and to show what appears on scroll. */
const SETTLE_MS = 2_500;
const SCROLL_SETTLE_MS = 1_000;
const LOAD_WAIT_MS = 10_000;

// unref: a wait that lost its race must not keep the CLI open.
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());

export async function capturePage(req: CaptureRequest): Promise<CaptureResult> {
  // Chrome refuses remote debugging on the user's own profile, and an empty one keeps their logins out of the picture.
  const profile = await mkdtemp(join(tmpdir(), "freepi-shot-"));
  try {
    const { png, ...result } = await drive(req, profile);
    await writeFile(req.out, png);
    return result;
  } finally {
    // ponytail: best effort. A helper that outlives Chrome can hold a file for a moment; the folder is then left in the temp folder.
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

async function drive(req: CaptureRequest, profile: string): Promise<CaptureResult & { png: Buffer }> {
  req.signal?.throwIfAborted();
  const child = spawn(
    req.chrome,
    [
      ...req.args,
      `--user-data-dir=${profile}`,
      "--remote-debugging-pipe",
      // A new profile must not ask for the macOS keychain or a Linux wallet: Chrome waits for that answer forever.
      "--use-mock-keychain",
      "--password-store=basic",
      "about:blank",
    ],
    // detached: its own process group, so that a forced stop also ends Chrome's helpers.
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true },
  );
  const exited = new Promise<void>((r) => child.once("close", () => r()).once("error", () => r()));
  const toChrome = child.stdio[3] as Writable;
  const fromChrome = child.stdio[4] as Readable;
  let stderr = "";
  child.stderr!.on("data", (d) => { if (stderr.length < 1_000_000) stderr += d; });

  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let failed: (e: Error) => void = () => {};
  const failure = new Promise<never>((_, reject) => { failed = reject; });
  failure.catch(() => {});
  let loaded: () => void = () => {};
  const load = new Promise<void>((r) => { loaded = r; });
  let chunks: Buffer[] = [];
  fromChrome.on("data", (d: Buffer) => {
    for (let end = d.indexOf(0); end >= 0; d = d.subarray(end + 1), end = d.indexOf(0)) {
      let msg: any;
      try {
        msg = JSON.parse(Buffer.concat([...chunks, d.subarray(0, end)]).toString("utf8"));
      } catch (e) {
        return failed(e as Error);
      }
      chunks = [];
      if (msg.method === "Page.loadEventFired") loaded();
      if (msg.method === "Fetch.requestPaused") decide(msg.params);
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) w?.reject(new Error(msg.error.message));
      else w?.resolve(msg.result);
    }
    if (d.length) chunks.push(d);
  });
  for (const s of [toChrome, fromChrome, child.stderr!]) s.on("error", failed);
  child.once("error", failed).once("exit", () => failed(new Error("Chrome closed before the picture was taken")));
  const timer = setTimeout(() => failed(new Error("timeout")), req.timeout);
  const onAbort = () => failed(new Error("aborted"));
  req.signal?.addEventListener("abort", onAbort, { once: true });

  let id = 0;
  let sessionId: string | undefined;
  const send = (method: string, params: object = {}, session: string | null = sessionId ?? null) =>
    new Promise<any>((resolve, reject) => {
      waiting.set(++id, { resolve, reject });
      toChrome.write(`${JSON.stringify({ id, method, params, sessionId: session ?? undefined })}\0`);
    });
  const blocked = new Set<string>();
  // Chrome holds the request until this answers, so nothing loads before the check.
  const decide = ({ requestId, request }: { requestId: string; request: { url: string } }) => {
    let ok = false;
    try { ok = req.allowFile?.(request.url) === true; } catch { /* not allowed */ }
    if (!ok) blocked.add(request.url);
    // An answer to a request the page has given up on fails. That is harmless.
    send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", { requestId, ...(ok ? {} : { errorReason: "AccessDenied" }) }, null).catch(() => {});
  };
  const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;

  const run = async () => {
    // A page from disk could show any file of this computer in a frame or image. On the browser, not on the page: this covers frames,
    // workers and windows in other processes too. If Chrome refuses, there is no picture.
    if (/^file:/i.test(req.url)) await send("Fetch.enable", { patterns: [{ urlPattern: "file:*" }] }, null);
    const { targetInfos } = await send("Target.getTargets");
    const targetId = targetInfos.find((t: { type: string }) => t.type === "page")?.targetId ?? (await send("Target.createTarget", { url: "about:blank" })).targetId;
    sessionId = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: req.width, height: req.height, deviceScaleFactor: 1, mobile: req.mobile });
    const nav = await send("Page.navigate", { url: req.url });
    if (nav.errorText) throw new Error(nav.errorText);
    await Promise.race([load, wait(LOAD_WAIT_MS)]); // A page that never finishes loading is still worth a picture.
    await wait(SETTLE_MS);
    if (req.scroll !== undefined) {
      await evaluate(`window.scrollTo({ top: ${Math.round(req.scroll)}, behavior: "instant" })`);
      await wait(SCROLL_SETTLE_MS);
    }
    const [top, shownHeight, pageHeight] = await evaluate("[Math.round(visualViewport.pageTop), Math.round(visualViewport.height), (document.scrollingElement ?? document.documentElement).scrollHeight]");
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    return { png: Buffer.from(data, "base64"), stderr, top, shownHeight, pageHeight, blocked: [...blocked] };
  };
  try {
    return await Promise.race([run(), failure]);
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener("abort", onAbort);
    // Ask first, so that Chrome ends its own helpers. Stop the whole tree if it does not close.
    if (!toChrome.destroyed) toChrome.write(`${JSON.stringify({ id: ++id, method: "Browser.close" })}\0`, () => {});
    await Promise.race([exited, wait(2_000)]);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      killProcessGroup(child.pid);
      await Promise.race([exited, wait(3_000)]);
    }
  }
}
