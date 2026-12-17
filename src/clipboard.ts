import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter as hostDelimiter, win32 } from "node:path";

/**
 * Best-effort copy. SSH / headless / missing clipboard tools must not throw
 * or block — the printed device code is the primary path.
 */
export function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
    if (platform === "darwin" && !clipboardAvailable(platform, env)) return false;
    const cmd = clipboardCommand(platform, env, text);
    if (!cmd) return false;
    const child = spawnImpl(cmd.command, cmd.args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.on("error", () => {});
    child.stdin?.on?.("error", () => {});
    child.stdin?.write(text);
    child.stdin?.end();
    return true;
  } catch {
    return false;
  }
}

/** Linux needs a display and a clipboard binary; otherwise treat as headless. */
export function clipboardAvailable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === "darwin") return commandOnPath(clipboardCommand(platform, env)?.command, env, platform);
  if (platform === "win32") return clipboardCommand(platform, env) !== null;
  if (platform !== "linux") return false;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return clipboardCommand(platform, env) !== null;
}

/** A clipboard helper a shell-free spawn can launch on Windows: .exe or .com only — never .bat/.cmd (issue #1211). */
const WINDOWS_SPAWNABLE_EXT = /^\.(exe|com)$/i;

/**
 * The absolute path of `command` resolved on env.PATH, or undefined. Windows
 * order: the bare name first, then each spawnable PATHEXT extension (the path
 * is built with "/" — valid on Windows, and it keeps the win32 lookup
 * testable on a posix filesystem).
 */
function resolveOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (command.includes("/") || command.includes("\\")) return existsSync(command) ? command : undefined;
  const win = platform === "win32";
  // PATH is ";" separated on Windows, ":" elsewhere — a hardcoded ":" turns
  // the whole win32 PATH into a single bogus entry (issue #1211).
  // Non-win32 uses the host delimiter: identical on a real linux/mac host, and a
  // simulated linux lookup on a Windows host still splits "C:\\dir;D:\\dir" correctly.
  const dirs = (env.PATH ?? "").split(win ? win32.delimiter : hostDelimiter);
  // A bare name on Windows also matches name + each PATHEXT extension
  // (clip.exe); the exact name itself is tried first.
  const names = win && !command.includes(".")
    ? [command, ...(env.PATHEXT ?? ".COM;.EXE").split(";").filter((ext) => WINDOWS_SPAWNABLE_EXT.test(ext)).map((ext) => `${command}${ext}`)]
    : [command];
  for (const rawDir of dirs) {
    const dir = win ? rawDir.trim().replace(/^"+|"+$/g, "") : rawDir;
    if (!dir) continue;
    for (const name of names) {
      const candidate = `${dir}/${name}`;
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function commandOnPath(command: string | undefined, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  return command !== undefined && resolveOnPath(command, env, platform) !== undefined;
}

const POWERSHELL_CLIPBOARD_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
];

export function clipboardCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  text?: string,
): { command: string; args: string[] } | null {
  if (platform === "darwin") return { command: "pbcopy", args: [] };
  if (platform === "win32") {
    // clip.exe reads stdin using the OEM/ANSI codepage and mangles non-ASCII
    // UTF-8 characters. Prefer PowerShell Set-Clipboard for non-ASCII text
    // (still shell-free via absolute PATH lookup), falling back to clip.exe.
    if (text !== undefined && /[^\x00-\x7f]/.test(text)) {
      const ps = resolveOnPath("pwsh", env, platform) ?? resolveOnPath("powershell", env, platform);
      if (ps) return { command: ps, args: [...POWERSHELL_CLIPBOARD_ARGS] };
    }
    // Never a bare "clip": Windows searches the launch folder first, so a
    // project-local clip.exe would run instead of the system one. Spawn the
    // absolute path the lookup resolved (issue #1211).
    const clip = resolveOnPath("clip", env, platform);
    return clip ? { command: clip, args: [] } : null;
  }
  // Linux: wl-copy only on a real Wayland session (WAYLAND_DISPLAY set); an
  // X11-only desktop goes straight to xclip, then xsel (issue #1211).
  if (platform === "linux") {
    const candidates: { command: string; args: string[] }[] = [
      ...(env.WAYLAND_DISPLAY ? [{ command: "wl-copy", args: [] }] : []),
      { command: "xclip", args: ["-selection", "clipboard"] },
      { command: "xsel", args: ["--clipboard", "--input"] },
    ];
    for (const cand of candidates) {
      if (commandOnPath(cand.command, env, platform)) return cand;
    }
    return null;
  }
  return null;
}
