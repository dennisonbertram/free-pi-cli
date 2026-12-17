import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { extname, isAbsolute } from "node:path";
import { MouseRegion, Text, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

const ALLOWED_LOCAL_OPEN_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".html", ".htm"]);
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;

export interface LocalOpenContext {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hasUI?: boolean;
}

/**
 * True when this session can reasonably hand a local file to the OS opener.
 * Returns false in SSH/remote sessions, CI, explicit headless (`hasUI === false`),
 * or Linux without an X11/Wayland display server.
 */
export function isLocalOpenSupported(ctx: LocalOpenContext = {}): boolean {
  if (ctx.hasUI === false) return false;
  const env = ctx.env ?? process.env;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (env.CI) return false;
  const platform = ctx.platform ?? process.platform;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return platform === "darwin" || platform === "win32" || platform === "linux";
}

/** Human-readable shell command hint for opening a saved file locally. */
export function platformOpenHint(absPath: string, platform: NodeJS.Platform = process.platform): string {
  const quoted = JSON.stringify(absPath);
  if (platform === "darwin") return `open ${quoted}`;
  if (platform === "win32") return `start "" ${quoted}`;
  return `xdg-open ${quoted}`;
}

export function maybeOpenGeneratedFile(
  absPath: string,
  requested: boolean | undefined,
  opts: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    hasUI?: boolean;
    openFile?: (absPath: string) => boolean;
    openedText?: string;
    offerTarget?: string;
  } = {},
): { opened?: boolean; note: string } {
  const canOpen = isLocalOpenSupported({ env: opts.env, platform: opts.platform, hasUI: opts.hasUI });
  if (requested === true) {
    const opened = canOpen
      ? (opts.openFile ? opts.openFile(absPath) : openLocalFile(absPath, { env: opts.env, platform: opts.platform, hasUI: opts.hasUI }))
      : false;
    return {
      opened,
      note: opened ? (opts.openedText ?? "Opened in the default viewer.") : "Skipped opening (headless or remote session).",
    };
  }
  if (canOpen) {
    const how = opts.offerTarget ?? "they can click the output";
    return {
      note: `Offer to open it for the user (${how} or run: ${platformOpenHint(absPath, opts.platform)}).`,
    };
  }
  return { note: "" };
}

export interface OpenLocalFileOptions extends LocalOpenContext {
  spawnImpl?: typeof spawn;
  allowedExts?: ReadonlySet<string>;
}

/**
 * Opens an existing local generated file (image, SVG, or HTML) in the OS default
 * viewer/browser using a shell-free spawn. Returns false in headless/remote sessions
 * or if the path is missing/disallowed. Never throws.
 */
export function openLocalFile(absPath: string, opts: OpenLocalFileOptions = {}): boolean {
  if (!isLocalOpenSupported(opts)) return false;
  if (!absPath || !isAbsolute(absPath)) return false;
  const ext = extname(absPath).toLowerCase();
  const allowed = opts.allowedExts ?? ALLOWED_LOCAL_OPEN_EXTS;
  if (!allowed.has(ext)) return false;
  let realPath: string;
  try {
    if (!statSync(absPath).isFile()) return false;
    realPath = realpathSync(absPath);
    if (!allowed.has(extname(realPath).toLowerCase())) return false;
  } catch {
    return false;
  }
  const platform = opts.platform ?? process.platform;
  const spawnFn = opts.spawnImpl ?? spawn;
  try {
    if (platform === "darwin") {
      spawnFn("open", [realPath], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      return true;
    }
    if (platform === "win32") {
      spawnFn("rundll32", ["url.dll,FileProtocolHandler", realPath], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      })
        .on("error", () => {})
        .unref();
      return true;
    }
    if (platform === "linux") {
      spawnFn("xdg-open", [realPath], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Renders a saved-file line (sanitized of control characters) and wraps it in a
 * clickable `MouseRegion` when local opening is available. Falls back to plain text
 * in headless/remote sessions.
 */
export function createClickableFileResult(opts: {
  text: string;
  absPath?: string;
  hint?: string;
  theme: { fg: (color: any, text: string) => string };
  onOpen?: (absPath: string) => boolean | void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hasUI?: boolean;
}): Component {
  const cleaned = opts.text.replace(CONTROL_CHARS, "");
  const canOpen = Boolean(opts.absPath && isLocalOpenSupported({ env: opts.env, platform: opts.platform, hasUI: opts.hasUI }));
  const rendered = canOpen && opts.hint
    ? `${opts.theme.fg("toolOutput", cleaned)}  ${opts.theme.fg("muted", opts.hint)}`
    : opts.theme.fg("toolOutput", cleaned);
  const textBlock = new Text(rendered, 0, 0);
  if (!canOpen || !opts.absPath) return textBlock;
  const targetPath = opts.absPath;
  const inner: Component = {
    render: (width: number) => textBlock.render(width),
    invalidate: () => textBlock.invalidate(),
  };
  return new MouseRegion(inner, (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (opts.onOpen) opts.onOpen(targetPath);
    else openLocalFile(targetPath, { env: opts.env, platform: opts.platform, hasUI: opts.hasUI });
    return { handled: true, render: false };
  });
}
