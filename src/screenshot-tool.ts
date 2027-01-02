// capture_screenshot: local visual verification tool.
// Captures a loopback dev URL (via installed Chromium/Chrome headless), desktop
// screen (macOS screencapture / Linux grim|scrot / Windows PowerShell), or a
// vetted project image into <cwd>/.freepi/screenshots/ and renders it inline
// with ImageCard. Never sends anything over the network or accesses non-loopback URLs.
import { execFile as execFileCb } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Text, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { capturePage, type CaptureRequest, type CaptureResult } from "./chrome-capture";
import { createImageCard, validateLocalImage } from "./image-card";
import { credentialAccessReason } from "./tool-guard";

const execFile = promisify(execFileCb);

export const SCREENSHOT_TOOL_NAME = "capture_screenshot";

const CAPTURE_TIMEOUT_MS = 20_000;
const SCREENSHOTS_REL_DIR = ".freepi/screenshots";

export const SCREENSHOT_GUIDELINES = [
  "Use capture_screenshot to take a local screenshot of a running localhost dev server or an HTML file opened from disk (mode: 'url'), desktop window/screen (mode: 'screen'), or to display an existing project image (mode: 'file').",
  "If your model natively supports image input, capture_screenshot attaches the image directly for you to inspect — do not call look_at_image. On a text-only model, call look_at_image on the returned path directly without asking permission whenever knowing what is in the screenshot helps answer or verify the user's task. Never narrate that you cannot see images.",
];

export type ViewportPreset = "desktop" | "mobile";
const VIEWPORTS: Record<ViewportPreset, { w: number; h: number }> = {
  desktop: { w: 1440, h: 900 },
  mobile: { w: 390, h: 844 },
};

function slugify(raw?: string): string {
  const s = (raw ?? "shot")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || "shot";
}

/**
 * The path a file:// URL names on this computer. Never a network path: on Windows, looking at one (//host/share, also written as
 * file:////host/share) already connects to that host and can send it the user's login.
 */
export function localFilePath(raw: string, windows = process.platform === "win32"): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol !== "file:" || url.host || url.pathname.startsWith("//") ? undefined : fileURLToPath(url, { windows });
  } catch {
    return undefined;
  }
}

/** The real path behind a file:// URL, when it is a file inside the project (symlinks resolved). */
function projectFile(cwd: string, raw: string): string | undefined {
  try {
    const path = localFilePath(raw);
    if (!path) return undefined;
    const real = realpathSync(path);
    const rel = relative(realpathSync(cwd), real);
    return !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !lstatSync(real).isFile() ? undefined : real;
  } catch {
    return undefined;
  }
}

/** A page opened from disk, the way the user opens it: only an HTML file inside the project. */
export function validateProjectPage(cwd: string, raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  const real = projectFile(cwd, raw);
  if (!real || !/\.html?$/i.test(real)) return { ok: false, reason: "file:// URLs must name an existing .html file inside the project." };
  const url = new URL(raw);
  return { ok: true, url: pathToFileURL(real).href + url.search + url.hash };
}

/** Whether a page opened from disk may load this file:// URL: a file inside the project that the read tool may open too. */
export function mayLoadFile(cwd: string, agentDir: string | undefined, raw: string): boolean {
  const real = projectFile(cwd, raw);
  // Chrome on Windows follows a .lnk shortcut to its target.
  if (!real || /\.lnk$/i.test(real)) return false;
  // As a URL: the guard changes some characters of a plain path, as the read tool does with what the model typed.
  return !agentDir || !credentialAccessReason(agentDir, "read", { path: pathToFileURL(real).href }, { cwd });
}

/**
 * What the page wrote to its console, from Chrome's --enable-logging=stderr output, errors first. Chrome logs every level as INFO, so
 * the level is not known. The text comes from the page: no control characters reach the terminal.
 */
export function consoleMessages(stderr: string): string[] {
  const lines = [...stderr.matchAll(/:CONSOLE(?::\d+|\(\d+\))\] "([^\n]*)", source: /g)].map((m) => m[1]!.replace(/\p{C}/gu, "").slice(0, 300));
  const isError = (l: string) => /error|uncaught|failed|blocked/i.test(l);
  const unique = [...new Set(lines)].filter((l) => !/GL Driver Message/.test(l));
  return [...unique.filter(isError), ...unique.filter((l) => !isError(l))].slice(0, 8);
}

/** Strictly allows only loopback HTTP/HTTPS URLs so capture_screenshot can never act as an SSRF proxy. */
export function validateLoopbackUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "Invalid URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Only http:// or https:// localhost URLs are allowed." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URL credentials are not allowed." };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  if (!isLoopback) {
    return { ok: false, reason: "capture_screenshot only captures localhost / 127.0.0.1 / ::1 URLs." };
  }
  return { ok: true, url: parsed.toString() };
}

function findChromeBinary(platform: NodeJS.Platform = process.platform): string | undefined {
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ]
      : platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          ]
        : [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
          ];
  return candidates.find((p) => existsSync(p));
}

/**
 * Creates `<cwd>/.freepi/screenshots` only if neither `.freepi` nor
 * `.freepi/screenshots` is a symlink, and verifies `realpathSync` stays inside `cwd`.
 */
async function ensureSafeScreenshotsDir(cwd: string): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
  const root = resolve(cwd);
  const freepiDir = join(root, ".freepi");
  const outDir = join(freepiDir, "screenshots");
  try {
    for (const d of [freepiDir, outDir]) {
      try {
        if (lstatSync(d).isSymbolicLink()) return { ok: false, reason: "symlink_not_allowed" };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, reason: "unreadable" };
      }
    }
    await mkdir(outDir, { recursive: true });
    if (lstatSync(freepiDir).isSymbolicLink() || lstatSync(outDir).isSymbolicLink()) {
      return { ok: false, reason: "symlink_not_allowed" };
    }
    const realRoot = realpathSync(root);
    const realOut = realpathSync(outDir);
    if (realOut !== join(realRoot, ".freepi", "screenshots")) {
      return { ok: false, reason: "outside_allowed_roots" };
    }
    return { ok: true, dir: realOut };
  } catch {
    return { ok: false, reason: "mkdir_failed" };
  }
}

export interface CreateScreenshotToolOptions {
  cwd?: string;
  /** Freepi's agent folder: a page opened from disk may not load the credential files the read tool refuses. */
  agentDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  captureImpl?: (req: CaptureRequest) => Promise<CaptureResult>;
  execFileImpl?: (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string; stderr: string }>;
  chromeBinary?: string | null;
}

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });

export function createScreenshotToolExtension(opts: CreateScreenshotToolOptions = {}): InlineExtension {
  const exec = opts.execFileImpl ?? ((file: string, args: string[], o: { timeout: number }) => execFile(file, args, o));

  return {
    name: "free-pi-screenshot-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: SCREENSHOT_TOOL_NAME,
        label: "Capture Screenshot",
        description:
          "Capture a local screenshot (a localhost URL, desktop screen, or an existing project image) into .freepi/screenshots/ and show it inline to the user. Returns the saved file path.",
        promptSnippet: "Capture a local localhost URL, screen, or project image to .freepi/screenshots/ and show it inline",
        promptGuidelines: SCREENSHOT_GUIDELINES,
        parameters: Type.Object({
          mode: Type.Union([Type.Literal("url"), Type.Literal("screen"), Type.Literal("file")], {
            description: "Capture source: 'url' (localhost, or an HTML file in the project), 'screen' (local OS desktop), or 'file' (existing project image)",
          }),
          url: Type.Optional(Type.String({ description: "Required for mode 'url': http://localhost:..., http://127.0.0.1:..., or file:///full/path/to/page.html inside the project" })),
          path: Type.Optional(Type.String({ description: "Required for mode 'file': image path inside the project" })),
          viewport: Type.Optional(Type.Union([Type.Literal("desktop"), Type.Literal("mobile")], { description: "Viewport for mode 'url': desktop 1440x900 (default) or mobile 390x844" })),
          scroll: Type.Optional(Type.Integer({ minimum: 0, maximum: 200_000, description: "For mode 'url': pixels to scroll down before the picture, to see lower parts of a page. The result says how long the page is." })),
          name: Type.Optional(Type.String({ maxLength: 48, description: "Optional filename label (e.g. login-page)" })),
        }),
        async execute(_id, params, signal, _onUpdate, ctx) {
          const cwd = resolve(opts.cwd ?? (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd());
          const platform = opts.platform ?? process.platform;
          const env = opts.env ?? process.env;
          const modelInput = (ctx as { model?: { input?: readonly string[] } } | undefined)?.model?.input;
          const nativeVision = Array.isArray(modelInput) && modelInput.includes("image");
          const doneWithImage = (
            text: string,
            details: { ok: true; path: string },
            check: { data: Buffer; mime: string },
          ) =>
            nativeVision
              ? {
                  content: [
                    { type: "text" as const, text },
                    { type: "image" as const, data: check.data.toString("base64"), mimeType: check.mime },
                  ],
                  details,
                }
              : done(text, details);

          if (params.mode === "file") {
            if (!params.path) return fail("mode 'file' requires a path inside the project.");
            const check = validateLocalImage(cwd, params.path);
            if (!check.ok) return fail(`Could not load image at ${params.path} (${check.reason}).`);
            return doneWithImage(
              nativeVision
                ? `Displayed project image ${params.path} (${check.mime}, ${check.data.length} bytes) and attached it directly for native vision.`
                : `Displayed project image ${params.path} (${check.mime}, ${check.data.length} bytes). Use look_at_image on this path if you need to inspect its contents.`,
              { ok: true, path: params.path },
              check,
            );
          }

          const fileName = `${slugify(params.name ?? params.mode)}-${randomBytes(3).toString("hex")}.png`;
          const rel = `${SCREENSHOTS_REL_DIR}/${fileName}`;

          if (params.mode === "url") {
            if (!params.url) return fail("mode 'url' requires a localhost or file:// URL.");
            const fromDisk = /^file:/i.test(params.url);
            const urlCheck = fromDisk ? validateProjectPage(cwd, params.url) : validateLoopbackUrl(params.url);
            if (!urlCheck.ok) return fail(urlCheck.reason);
            const chrome = opts.chromeBinary === undefined ? findChromeBinary(platform) : opts.chromeBinary;
            if (!chrome) {
              return fail("No local Chrome/Chromium binary found for headless capture. Save a screenshot manually and use mode 'file' or look_at_image.");
            }
            const safeDir = await ensureSafeScreenshotsDir(cwd);
            if (!safeDir.ok) return fail(`Refused to write screenshot (${safeDir.reason}).`);
            const absOut = join(safeDir.dir, fileName);
            const vp = VIEWPORTS[params.viewport ?? "desktop"];
            try {
              const { stderr, top, shownHeight, pageHeight, blocked = [] } = await (opts.captureImpl ?? capturePage)({
                chrome,
                args: [
                  "--headless=new",
                  // Without a GPU, WebGL pages are blank unless software rendering is allowed.
                  "--enable-unsafe-swiftshader",
                  "--enable-logging=stderr",
                  "--hide-scrollbars",
                  "--no-first-run",
                ],
                url: urlCheck.url,
                width: vp.w,
                height: vp.h,
                mobile: params.viewport === "mobile",
                scroll: params.scroll,
                out: absOut,
                allowFile: (url) => mayLoadFile(cwd, opts.agentDir, url),
                timeout: CAPTURE_TIMEOUT_MS,
                signal,
              });
              const shown = `${vp.w}x${vp.h}, showing ${top} to ${Math.min(top + shownHeight, pageHeight)} px of a ${pageHeight} px long page`;
              const logged = [
                ...blocked.slice(0, 5).map((u) => `Not loaded (missing, or not a file of this project that may be shown): ${u.slice(0, 300)}`),
                ...consoleMessages(stderr),
              ];
              const consoleText = logged.length ? `\nBrowser console:\n${logged.map((l) => `- ${l}`).join("\n")}` : "\nThe browser console is empty.";
              const check = validateLocalImage(cwd, rel);
              if (!check.ok) return fail(`Headless browser did not produce a valid PNG (${check.reason}).`);
              return doneWithImage(
                nativeVision
                  ? `Captured ${urlCheck.url} (${shown}) to ${rel} and attached it directly for native vision.${consoleText}`
                  : `Captured ${urlCheck.url} (${shown}) to ${rel}. Use look_at_image on ${rel} if you need to inspect its contents.${consoleText}`,
                { ok: true, path: rel },
                check,
              );
            } catch {
              return fail(`Failed to capture ${urlCheck.url}.${fromDisk ? "" : " Confirm the local server is running and reachable."}`);
            }
          }

          // mode === "screen"
          if (env.SSH_CONNECTION || env.SSH_TTY) {
            return fail("Screen capture is disabled over SSH sessions.");
          }
          const safeDir = await ensureSafeScreenshotsDir(cwd);
          if (!safeDir.ok) return fail(`Refused to write screenshot (${safeDir.reason}).`);
          const absOut = join(safeDir.dir, fileName);
          try {
            if (platform === "darwin") {
              await exec("screencapture", ["-x", absOut], { timeout: CAPTURE_TIMEOUT_MS });
            } else if (platform === "linux") {
              try {
                await exec("grim", [absOut], { timeout: CAPTURE_TIMEOUT_MS });
              } catch {
                await exec("scrot", [absOut], { timeout: CAPTURE_TIMEOUT_MS });
              }
            } else if (platform === "win32") {
              const outB64 = Buffer.from(absOut, "utf8").toString("base64");
              const ps = [
                "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;",
                "$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;",
                "$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;",
                "$g=[System.Drawing.Graphics]::FromImage($bmp);",
                "$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);",
                `$p=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${outB64}'));`,
                "$bmp.Save($p,[System.Drawing.Imaging.ImageFormat]::Png)",
              ].join(" ");
              await exec("powershell", ["-NoProfile", "-Command", ps], { timeout: CAPTURE_TIMEOUT_MS });
            } else {
              return fail(`Screen capture is not supported on ${platform}.`);
            }
            const check = validateLocalImage(cwd, rel);
            if (!check.ok) return fail(`Screen capture did not produce a valid PNG (${check.reason}).`);
            return doneWithImage(
              nativeVision
                ? `Captured screen to ${rel} and attached it directly for native vision.`
                : `Captured screen to ${rel}. Use look_at_image on ${rel} if you need to inspect its contents.`,
              { ok: true, path: rel },
              check,
            );
          } catch {
            return fail("Screen capture failed (check OS screen-recording permissions or installed capture tool).");
          }
        },
        renderResult(res, _options, theme, ctx) {
          const d = res.details as { ok?: boolean; path?: string } | undefined;
          const text = res.content.find((c) => c.type === "text")?.text ?? "";
          const textBlock = new Text(theme.fg("toolOutput", text), 0, 0);
          let card: Component | undefined;
          if (d?.ok && d.path && ctx.showImages && getCapabilities().images) {
            const st = ctx.state as { path?: string; card?: Component };
            if (st.path !== d.path) {
              st.path = d.path;
              st.card = createImageCard({
                cwd: opts.cwd ?? ctx.cwd,
                path: d.path,
                showImages: ctx.showImages,
                theme,
              });
            }
            card = st.card;
          }
          return {
            card,
            render: (w: number) => (card ? [...textBlock.render(w), "", ...card.render(w)] : textBlock.render(w)),
            handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => card?.handleMouse?.(event),
            invalidate: () => { textBlock.invalidate(); card?.invalidate(); },
          };
        },
      });
    },
  };
}
