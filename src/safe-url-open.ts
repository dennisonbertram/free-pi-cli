// Fullscreen pi opens an ad's OSC 8 link on a plain click through pi's own openBrowser, which
// opens any scheme and cannot be configured. Route it through our http/https gate (browser.ts)
// instead. pi gives no option for this, so we replace `openUrl` on each renderer that
// InteractiveMode creates (it makes a new one when the TUI mode changes at runtime).
import { spawn } from "node:child_process";
import { openBrowser, safeBrowserUrl } from "./browser";

// Link clicks carry arbitrary (model/ad-supplied) URLs. On Windows use the shell-free
// rundll32 handler with windowsHide so no console window flashes and no shell runs.
export function openLink(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
): void {
  if (platform !== "win32") return void openBrowser(url, platform, spawnImpl);
  spawnImpl("rundll32", ["url.dll,FileProtocolHandler", url], {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  })
    .on("error", () => {})
    .unref();
}

export function safeOpenUrl(url: string, open: (url: string) => unknown = openLink): void {
  const safe = safeBrowserUrl(url);
  if (safe) open(safe);
}

interface Renderer {
  openUrl?: (url: string) => void;
}

export function installSafeUrlOpen(mode: object, open: (url: string) => unknown = openLink): void {
  const m = mode as { renderer?: Renderer };
  const patch = (r: Renderer | undefined) => {
    // Only fullscreen renderers have an openUrl; the main-screen renderer never opens links.
    if (r && "openUrl" in r) r.openUrl = (url) => safeOpenUrl(url, open);
  };
  let current = m.renderer;
  patch(current);
  Object.defineProperty(m, "renderer", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (next: Renderer | undefined) => {
      current = next;
      patch(next);
    },
  });
}
