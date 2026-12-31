// Android Emulator & device driver built on native `adb` and `emulator` binaries.
// Auto-discovers Android SDK paths across macOS, Linux, and Windows. Zero shell interpolation.
import { execFile as execFileCb, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExecFileLike, MobileDeviceInfo } from "./ios-driver";
import { parseAndroidUiTree, type UiElement } from "./ui-tree";

const execFileAsync = promisify(execFileCb);
const ADB_TIMEOUT_MS = 20_000;

export function findAndroidBinary(
  name: "adb" | "emulator",
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const ext = platform === "win32" ? ".exe" : "";
  const sub = name === "adb" ? "platform-tools" : "emulator";
  const sdkRoots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    platform === "darwin" ? join(homedir(), "Library", "Android", "sdk") : undefined,
    platform === "linux" ? join(homedir(), "Android", "Sdk") : undefined,
    platform === "win32" && env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Android", "Sdk") : undefined,
  ].filter((p): p is string => Boolean(p));

  for (const root of sdkRoots) {
    const candidate = join(root, sub, `${name}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return `${name}${ext}`;
}

export async function isAdbAvailable(
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<boolean> {
  try {
    await exec(adbBin, ["version"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function listAndroidDevices(
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
  emulatorBin: string = findAndroidBinary("emulator"),
): Promise<MobileDeviceInfo[]> {
  const out: MobileDeviceInfo[] = [];
  const bootedNames = new Set<string>();

  try {
    const { stdout } = await exec(adbBin, ["devices", "-l"], { timeout: 8_000 });
    for (const line of String(stdout).split("\n")) {
      const m = /^(\S+)\s+device\b(.*)$/.exec(line.trim());
      if (!m) continue;
      const serial = m[1]!;
      const modelMatch = /\bmodel:(\S+)/.exec(m[2] ?? "");
      const name = modelMatch ? modelMatch[1]!.replace(/_/g, " ") : serial;
      bootedNames.add(name);
      let avd: string | undefined;
      if (serial.startsWith("emulator-")) {
        // The model name is not the AVD name; ask the emulator which AVD it is running.
        try {
          const res = await exec(adbBin, ["-s", serial, "emu", "avd", "name"], { timeout: 3_000 });
          avd = String(res.stdout).split("\n")[0]!.trim() || undefined;
          if (avd) bootedNames.add(avd);
        } catch {
          // keep the model name only
        }
      }
      out.push({ platform: "android", id: serial, name, state: "booted", ...(avd ? { avd } : {}) });
    }
  } catch {
    // adb unavailable or not started
  }

  try {
    const { stdout } = await exec(emulatorBin, ["-list-avds"], { timeout: 8_000 });
    for (const raw of String(stdout).split("\n")) {
      const avd = raw.trim();
      if (!avd || bootedNames.has(avd)) continue;
      out.push({ platform: "android", id: avd, name: avd, state: "shutdown", runtime: "AVD" });
    }
  } catch {
    // emulator binary not installed
  }

  return out;
}

export async function bootAndroidAvd(
  avdName: string,
  opts: {
    exec?: ExecFileLike;
    adbBin?: string;
    emulatorBin?: string;
    spawnImpl?: typeof spawn;
  } = {},
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const exec = opts.exec ?? (execFileAsync as unknown as ExecFileLike);
  const adbBin = opts.adbBin ?? findAndroidBinary("adb");
  const emulatorBin = opts.emulatorBin ?? findAndroidBinary("emulator");
  const spawnFn = opts.spawnImpl ?? spawn;

  const spawnRes = await new Promise<{ ok: true } | { ok: false; error: string }>((resolvePromise) => {
    try {
      const child = spawnFn(emulatorBin, ["-avd", avdName, "-no-snapshot-load"], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", (err) => {
        resolvePromise({ ok: false, error: `Failed to launch Android AVD ${avdName}: ${err.message}` });
      });
      child.once("spawn", () => {
        child.unref();
        resolvePromise({ ok: true });
      });
    } catch (err) {
      resolvePromise({ ok: false, error: `Failed to launch Android AVD ${avdName}: ${err instanceof Error ? err.message : String(err)}` });
    }
  });
  if (!spawnRes.ok) return spawnRes;

  try {
    await exec(adbBin, ["-e", "wait-for-device"], { timeout: 45_000 });
    return { ok: true, message: `Android emulator ${avdName} booted and connected to adb.` };
  } catch (err) {
    return { ok: false, error: `Android emulator ${avdName} did not connect in time: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function screenshotAndroid(
  serial: string,
  outPath: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { stdout } = await exec(adbBin, ["-s", serial, "exec-out", "screencap", "-p"], {
      timeout: ADB_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "buffer",
    });
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, "binary");
    if (buf.length < 8) return { ok: false, error: "adb screencap returned empty output." };
    await writeFile(outPath, buf);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Android screenshot failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function uiTreeAndroid(
  serial: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true; elements: UiElement[] } | { ok: false; error: string }> {
  try {
    const { stdout } = await exec(adbBin, ["-s", serial, "exec-out", "uiautomator", "dump", "/dev/stdout"], {
      timeout: ADB_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, elements: parseAndroidUiTree(String(stdout)) };
  } catch (err) {
    return { ok: false, error: `uiautomator dump failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function tapAndroid(
  serial: string,
  x: number,
  y: number,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await exec(adbBin, ["-s", serial, "shell", "input", "tap", String(Math.round(x)), String(Math.round(y))], {
      timeout: ADB_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `adb tap failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function swipeAndroid(
  serial: string,
  coords: { x1: number; y1: number; x2: number; y2: number; durationMs?: number },
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await exec(
      adbBin,
      [
        "-s",
        serial,
        "shell",
        "input",
        "swipe",
        String(Math.round(coords.x1)),
        String(Math.round(coords.y1)),
        String(Math.round(coords.x2)),
        String(Math.round(coords.y2)),
        String(Math.max(50, Math.round(coords.durationMs ?? 300))),
      ],
      { timeout: ADB_TIMEOUT_MS },
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `adb swipe failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function quoteSh(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export async function screenSizeAndroid(
  serial: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ width: number; height: number }> {
  try {
    const { stdout } = await exec(adbBin, ["-s", serial, "shell", "wm", "size"], { timeout: ADB_TIMEOUT_MS });
    const m = /Physical size:\s*(\d+)x(\d+)/i.exec(String(stdout)) ?? /Override size:\s*(\d+)x(\d+)/i.exec(String(stdout));
    if (m) {
      const width = Number(m[1]);
      const height = Number(m[2]);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width, height };
      }
    }
  } catch {
    // Fall back to typical 1080x2400 phone dimensions.
  }
  return { width: 1080, height: 2400 };
}

export async function typeAndroid(
  serial: string,
  text: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (/[\x00\r\n]/.test(text)) {
    return { ok: false, error: "Android type text cannot contain newlines or NUL bytes; use button 'enter' between lines." };
  }
  try {
    const encoded = text.replace(/ /g, "%s");
    await exec(adbBin, ["-s", serial, "shell", "input", "text", quoteSh(encoded)], {
      timeout: ADB_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `adb type failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const ANDROID_KEYCODES: Record<"home" | "back" | "lock" | "enter", string> = {
  home: "KEYCODE_HOME",
  back: "KEYCODE_BACK",
  lock: "KEYCODE_POWER",
  enter: "KEYCODE_ENTER",
};

export async function buttonAndroid(
  serial: string,
  button: "home" | "back" | "lock" | "enter",
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await exec(adbBin, ["-s", serial, "shell", "input", "keyevent", ANDROID_KEYCODES[button]], {
      timeout: ADB_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `adb keyevent failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function openUrlAndroid(
  serial: string,
  url: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (/[\x00-\x1f\x7f\s]/.test(url) || url.startsWith("-") || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) {
    return { ok: false, error: "Invalid URL: must start with a valid scheme (e.g. https:// or myapp://) and contain no whitespace or control characters." };
  }
  try {
    await exec(adbBin, ["-s", serial, "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", quoteSh(url)], {
      timeout: ADB_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `adb open_url failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function installAndroid(
  serial: string,
  apkPath: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await exec(adbBin, ["-s", serial, "install", "-r", apkPath], { timeout: 60_000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `adb install failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function launchAndroid(
  serial: string,
  pkg: string,
  exec: ExecFileLike = execFileAsync as unknown as ExecFileLike,
  adbBin: string = findAndroidBinary("adb"),
): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/.test(pkg)) {
    return { ok: false, error: "Invalid Android package name." };
  }
  try {
    const { stdout } = await exec(
      adbBin,
      ["-s", serial, "shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"],
      { timeout: ADB_TIMEOUT_MS },
    );
    return { ok: true, output: String(stdout).trim() };
  } catch (err) {
    return { ok: false, error: `adb launch failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function logsAndroid(
  serial: string,
  opts: { filter?: string; lines?: number; exec?: ExecFileLike; adbBin?: string } = {},
): Promise<{ ok: true; logs: string } | { ok: false; error: string }> {
  const exec = opts.exec ?? (execFileAsync as unknown as ExecFileLike);
  const adbBin = opts.adbBin ?? findAndroidBinary("adb");
  const limit = Math.max(10, Math.min(200, opts.lines ?? 60));
  const args = ["-s", serial, "logcat", "-d", "-t", String(limit)];
  if (opts.filter && /^[A-Za-z0-9_.*][A-Za-z0-9_.:*-]{0,63}$/.test(opts.filter)) {
    args.push(`${opts.filter}:V`, "*:S");
  }
  try {
    const { stdout } = await exec(adbBin, args, { timeout: ADB_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, logs: String(stdout).trim() || "(no recent logcat output)" };
  } catch (err) {
    return { ok: false, error: `adb logcat failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
