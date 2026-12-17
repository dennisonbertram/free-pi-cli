// Fast top-level project stack detection for auto-loaded gated builder skills.
// Never walks subdirectories recursively; adds zero tokens to non-matching repos.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type StackSkillName =
  | "flutter-mobile"
  | "windows-desktop-erp"
  | "godot-game-ui"
  | "browser-extension";

const MAX_SNIFF_BYTES = 32 * 1024;

function readSnippet(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_SNIFF_BYTES) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function hasWindowsDesktopMarker(cwd: string): boolean {
  try {
    const entries = readdirSync(cwd);
    if (entries.some((e) => /\.(?:csproj|sln)$/i.test(e))) return true;
  } catch {
    return false;
  }
  if (existsSync(join(cwd, "src-tauri", "tauri.conf.json"))) return true;
  const pkg = readSnippet(join(cwd, "package.json"));
  if (pkg && /"electron"\s*:/.test(pkg)) return true;
  return false;
}

function hasBrowserExtensionMarker(cwd: string): boolean {
  for (const rel of ["manifest.json", join("public", "manifest.json"), join("src", "manifest.json")]) {
    const raw = readSnippet(join(cwd, rel));
    if (raw && /"manifest_version"\s*:\s*[23]\b/.test(raw)) return true;
  }
  return false;
}

/**
 * Detects which bundled builder stack skills apply to `cwd`.
 * Fast, synchronous, and strictly top-level (no recursive directory traversal).
 */
export function detectStackSkills(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): StackSkillName[] {
  const found: StackSkillName[] = [];

  const pubspec = readSnippet(join(cwd, "pubspec.yaml"));
  if (pubspec && /^\s*flutter\s*:/m.test(pubspec)) {
    found.push("flutter-mobile");
  }

  if (existsSync(join(cwd, "project.godot"))) {
    found.push("godot-game-ui");
  }

  if (hasBrowserExtensionMarker(cwd)) {
    found.push("browser-extension");
  }

  if (platform === "win32" && hasWindowsDesktopMarker(cwd)) {
    found.push("windows-desktop-erp");
  }

  return found;
}

/** Resolves detected stack skills to existing directories under `gatedDir`. */
export function stackSkillPaths(
  cwd: string,
  gatedDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return detectStackSkills(cwd, platform)
    .map((name) => join(gatedDir, name))
    .filter((dir) => existsSync(dir));
}
