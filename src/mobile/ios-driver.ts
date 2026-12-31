// iOS Simulator driver built on native `xcrun simctl` + optional `axe` (cameroncooke/AXe) on PATH.
// Zero shell interpolation (execFile only). Graceful fallback when AXe is not installed.
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { parseAxeUiTree, type UiElement } from "./ui-tree";

const execFileAsync = promisify(execFileCb);

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  opts?: { timeout?: number; maxBuffer?: number; encoding?: BufferEncoding | "buffer" },
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

export interface MobileDeviceInfo {
  platform: "ios" | "android";
  id: string;
  name: string;
  state: "booted" | "shutdown";
  runtime?: string;
  /** Android only: the AVD a running emulator was started from. */
  avd?: string;
}

export const AXE_INSTALL_HINT =
  "Install AXe for iOS UI inspection & touch control: brew install cameroncooke/axe/axe";

const SIMCTL_TIMEOUT_MS = 20_000;

export async function isSimctlAvailable(
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== "darwin") return false;
  try {
    await exec("xcrun", ["simctl", "help"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function isAxeAvailable(
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== "darwin") return false;
  try {
    await exec("axe", ["--version"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function listIosDevices(
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<MobileDeviceInfo[]> {
  if (platform !== "darwin") return [];
  try {
    const { stdout } = await exec("xcrun", ["simctl", "list", "devices", "available", "-j"], {
      timeout: SIMCTL_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = JSON.parse(String(stdout)) as {
      devices?: Record<string, Array<{ udid?: string; name?: string; state?: string; isAvailable?: boolean }>>;
    };
    const out: MobileDeviceInfo[] = [];
    for (const [runtimeKey, list] of Object.entries(parsed.devices ?? {})) {
      if (!runtimeKey.includes("iOS")) continue;
      const runtime = runtimeKey.split("SimRuntime.").pop()?.replace(/-/g, " ") ?? runtimeKey;
      for (const dev of list) {
        if (!dev.udid || !dev.name || dev.isAvailable === false) continue;
        out.push({
          platform: "ios",
          id: dev.udid,
          name: dev.name,
          state: dev.state === "Booted" ? "booted" : "shutdown",
          runtime,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function bootIosDevice(
  udid: string,
  opts: { openSimulatorApp?: boolean; exec?: ExecFileLike } = {},
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const exec = opts.exec ?? (execFileAsync as unknown as ExecFileLike);
  try {
    await exec("xcrun", ["simctl", "boot", udid], { timeout: SIMCTL_TIMEOUT_MS });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: number | string } | null)?.code;
    // Exit 149 ("Unable to boot device in current state: Booted") is a no-op success.
    if (code !== 149 && !/current state:\s*Booted/i.test(msg)) {
      return { ok: false, error: `Failed to boot iOS simulator ${udid}: ${msg}` };
    }
  }
  try {
    await exec("xcrun", ["simctl", "bootstatus", udid, "-b"], { timeout: 60_000 });
  } catch {
    // Best-effort wait; device may already be ready.
  }
  if (opts.openSimulatorApp) {
    try {
      await exec("open", ["-a", "Simulator"], { timeout: 5_000 });
    } catch {
      // Headless hosts (SSH / Mac Studio) have no GUI session; simulator still works headless.
    }
  }
  return { ok: true, message: `iOS simulator ${udid} is booted and ready.` };
}

export async function screenshotIos(
  udid: string,
  outPath: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await exec("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", outPath], {
      timeout: SIMCTL_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `iOS screenshot failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function uiTreeIos(
  udid: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true; elements: UiElement[] } | { ok: false; error: string }> {
  if (!(await isAxeAvailable(exec, platform))) {
    return { ok: false, error: AXE_INSTALL_HINT };
  }
  try {
    const { stdout } = await exec("axe", ["describe-ui", "--udid", udid], {
      timeout: SIMCTL_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, elements: parseAxeUiTree(String(stdout)) };
  } catch (err) {
    return { ok: false, error: `axe describe-ui failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function tapIos(
  udid: string,
  x: number,
  y: number,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!(await isAxeAvailable(exec, platform))) return { ok: false, error: AXE_INSTALL_HINT };
  try {
    await exec("axe", ["tap", "-x", String(Math.round(x)), "-y", String(Math.round(y)), "--udid", udid], {
      timeout: SIMCTL_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `axe tap failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function swipeIos(
  udid: string,
  coords: { x1: number; y1: number; x2: number; y2: number; durationMs?: number },
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!(await isAxeAvailable(exec, platform))) return { ok: false, error: AXE_INSTALL_HINT };
  const secs = Math.max(0.1, (coords.durationMs ?? 300) / 1000).toFixed(2);
  try {
    await exec(
      "axe",
      [
        "swipe",
        "--start-x",
        String(Math.round(coords.x1)),
        "--start-y",
        String(Math.round(coords.y1)),
        "--end-x",
        String(Math.round(coords.x2)),
        "--end-y",
        String(Math.round(coords.y2)),
        "--duration",
        secs,
        "--udid",
        udid,
      ],
      { timeout: SIMCTL_TIMEOUT_MS },
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `axe swipe failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function typeIos(
  udid: string,
  text: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!(await isAxeAvailable(exec, platform))) return { ok: false, error: AXE_INSTALL_HINT };
  try {
    await exec("axe", ["type", text, "--udid", udid], { timeout: SIMCTL_TIMEOUT_MS });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `axe type failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function buttonIos(
  udid: string,
  button: "home" | "back" | "lock" | "enter",
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!(await isAxeAvailable(exec, platform))) return { ok: false, error: AXE_INSTALL_HINT };
  if (button === "back") {
    return { ok: false, error: "iOS has no hardware back button; tap the Back button via ui_tree or swipe right from the left edge." };
  }
  try {
    if (button === "enter") {
      // HID usage 40 = Return/Enter key.
      await exec("axe", ["key", "40", "--udid", udid], { timeout: SIMCTL_TIMEOUT_MS });
    } else {
      await exec("axe", ["button", button, "--udid", udid], { timeout: SIMCTL_TIMEOUT_MS });
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `axe button failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function openUrlIos(
  udid: string,
  url: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (url.startsWith("-") || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) {
    return { ok: false, error: "Invalid URL: must start with a valid scheme (e.g. https:// or myapp://)." };
  }
  try {
    await exec("xcrun", ["simctl", "openurl", udid, url], { timeout: SIMCTL_TIMEOUT_MS });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `simctl openurl failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function installIos(
  udid: string,
  appPath: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await exec("xcrun", ["simctl", "install", udid, appPath], { timeout: 60_000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `simctl install failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function launchIos(
  udid: string,
  bundleId: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
  if (!bundleId || bundleId.startsWith("-")) {
    return { ok: false, error: "Invalid iOS bundle identifier." };
  }
  try {
    const { stdout } = await exec("xcrun", ["simctl", "launch", udid, bundleId], { timeout: SIMCTL_TIMEOUT_MS });
    return { ok: true, output: String(stdout).trim() };
  } catch (err) {
    return { ok: false, error: `simctl launch failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function logsIos(
  udid: string,
  opts: { processName?: string; lines?: number; exec?: ExecFileLike } = {},
): Promise<{ ok: true; logs: string } | { ok: false; error: string }> {
  const exec = opts.exec ?? (execFileAsync as unknown as ExecFileLike);
  const limit = Math.max(10, Math.min(200, opts.lines ?? 60));
  const args = ["simctl", "spawn", udid, "log", "show", "--last", "30s", "--style", "compact"];
  if (opts.processName && /^[A-Za-z0-9._ -]{1,64}$/.test(opts.processName)) {
    args.push("--predicate", `process == "${opts.processName}"`);
  }
  try {
    const { stdout } = await exec("xcrun", args, { timeout: SIMCTL_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    const all = String(stdout).split("\n").filter(Boolean);
    return { ok: true, logs: all.slice(-limit).join("\n") || "(no recent simulator logs)" };
  } catch (err) {
    return { ok: false, error: `simctl log show failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
