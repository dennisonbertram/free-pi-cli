import { spawn } from "node:child_process";

export interface OpenCommand {
  command: string;
  args: string[];
  /** Set on win32 so rundll32 does not flash a console window. */
  windowsHide?: boolean;
}

/**
 * Normalizes a URL for handing to a platform opener, or returns null if it is
 * not one we are willing to open.
 *
 * The URL reaches us from the server (`verification_uri` in the device-flow
 * response), and the wire schema types it as a bare string — so this is the
 * only place its shape is checked. Two gates:
 *   - it must parse, and its scheme must be http/https. A `file:` or custom
 *     scheme handed to `open`/`start` is a launch primitive, not a link.
 *   - the returned `href` is WHATWG-normalized, which percent-encodes spaces,
 *     quotes, `>` and `^`. On win32 we spawn `rundll32` directly with no shell,
 *     so shell metacharacters and `%VAR%` sequences are never interpreted.
 */
export function safeBrowserUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Pure builder for the platform open command — extracted from openBrowser()
 * as a test seam, mirroring the buildRuntimeOptions/launchPi split.
 *
 * On win32 we use shell-free `rundll32 url.dll,FileProtocolHandler <url>` with
 * `windowsHide: true` instead of `cmd /c start "" <url>`. That avoids cmd.exe
 * altogether (no `%VAR%` expansion, no metacharacter parsing, no console flash).
 */
export function buildOpenCommand(url: string, platform: NodeJS.Platform): OpenCommand {
  if (platform === "win32") {
    return {
      command: "rundll32",
      args: ["url.dll,FileProtocolHandler", url],
      windowsHide: true,
    };
  }
  // Termux (Node reports "android") has no xdg-open; its opener is termux-open-url (termux-tools).
  if (platform === "android") return { command: "termux-open-url", args: [url] };
  return { command: platform === "darwin" ? "open" : "xdg-open", args: [url] };
}

/**
 * Best-effort browser open. Printing the URL/code is the primary path (SSH
 * sessions and containers have no browser), so failures here are swallowed.
 * Resolves true when the opener started and exited 0, or is still running
 * after `exitWaitMs` (some openers stay alive while the browser does); false
 * when it could not start, exited non-zero (xdg-open exit 7 = no browser), or
 * the URL was refused. Callers can tell an attempt from a success. Never rejects.
 */
export function openBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
  exitWaitMs = 2_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const safeUrl = safeBrowserUrl(url);
      // Nothing to open, and nothing to say: the URL was printed for the user
      // before we got here, which is the primary path anyway.
      if (safeUrl === null) return resolve(false);
      const { command, args, windowsHide } = buildOpenCommand(safeUrl, platform);
      const child = spawnImpl(command, args, {
        stdio: "ignore",
        detached: true,
        ...(windowsHide ? { windowsHide: true } : {}),
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean) => {
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      child.on("spawn", () => {
        // Not unref'd: on Windows an unref'd timer never fired while the caller
        // awaited this promise, hanging the CLI test suite. It lasts ≤ exitWaitMs.
        timer = setTimeout(() => finish(true), exitWaitMs);
      });
      child.on("exit", (code: number | null) => finish(code === 0));
      child.on("error", () => finish(false));
      child.unref();
    } catch {
      // ignore — the printed URL/code is sufficient
      resolve(false);
    }
  });
}
