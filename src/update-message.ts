// The manual-update text shown when the minimum-version gate blocks a run and
// neither the in-place self-update nor the npx relaunch could fix it (see
// self-update.ts / relaunch.ts for those paths). It names the running and the
// required version and gives the one update command that matches how this copy
// of the CLI was installed, so a stale global install or a stale npx cache does
// not keep launching the old version.

import { isNpxCachePath } from "./self-update";

/** How this copy of the CLI was launched. */
export type InstallMethod = "npx" | "global" | "unknown";

// A resolved script path inside a package dir — `<prefix>/lib/node_modules/free-pi-cli/…`
// for npm -g, or another package manager's global root — is a real install.
// A project-local node_modules/free-pi-cli is ambiguous (npm-script or local-bin
// launch), so only known global roots count.
const PACKAGE_DIR_PATH =
  /([\\/]lib[\\/]node_modules|[\\/]npm[\\/]node_modules|[\\/]nodejs[\\/]node_modules|[\\/]nvm[\\/]v[^\\/]+[\\/]node_modules|[\\/]\.bun[\\/]install[\\/]global[\\/]node_modules)[\\/]free-pi-cli([\\/]|$)/i;

/**
 * The launch path, from npm's environment markers and the resolved script path.
 * The markers are the same ones self-update.ts's ephemeral-run gate trusts (npm
 * sets them for `npx`/`npm exec` runs); a project-local install is normally
 * launched through npx too, so the env check lands before the path check.
 */
export function detectInstallMethod(env: Record<string, string | undefined>, cliRealpath: string): InstallMethod {
  // npm_config_user_agent alone is set for `npm run` scripts and local bins too, so it is not proof of npx.
  if (env.npm_command === "exec" || env.npm_lifecycle_event === "npx" || isNpxCachePath(cliRealpath)) return "npx";
  if (PACKAGE_DIR_PATH.test(cliRealpath)) return "global";
  return "unknown";
}

export interface BlockedUpdate {
  /** The running version (CLI_VERSION). */
  running: string;
  /** The server's required minimum; `latest` fills in when it is absent. */
  required?: string;
  latest?: string;
  method: InstallMethod;
  /** FREEPI_AUTO_UPDATED's value when an automatic relaunch already ran and still landed below the minimum. */
  autoUpdatedTo?: string;
  /** Injected in tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
}

/**
 * Copy-pasteable cache-clearing recovery commands when `npx` serves a stale
 * or partially extracted cache (especially on Windows) or a global npm install
 * fails to overwrite in place.
 */
export function cacheClearUpdateLines(
  method: InstallMethod,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (method === "global") {
    return [
      "If it still fails, clear the npm cache and reinstall:",
      "  npm cache clean --force && npm i -g free-pi-cli@latest",
    ];
  }
  if (platform === "win32") {
    return [
      "If it still starts an old version, clear the npx cache and run it again:",
      "  cmd:        npm cache clean --force && rmdir /s /q \"%LocalAppData%\\npm-cache\\_npx\" 2>nul && npx --yes free-pi-cli@latest",
      "  PowerShell: npm cache clean --force; Remove-Item -Recurse -Force \"$env:LOCALAPPDATA\\npm-cache\\_npx\" -ErrorAction SilentlyContinue; npx --yes free-pi-cli@latest",
    ];
  }
  return [
    "If it still starts an old version, clear the npx cache and run it again:",
    "  rm -rf ~/.npm/_npx && npm cache clean --force && npx --yes free-pi-cli@latest",
  ];
}

/** Actionable recovery text when an externalized SDK or openai module is missing/corrupted. */
export function brokenInstallMessage(
  detail: string,
  method: InstallMethod,
  platform: NodeJS.Platform = process.platform,
): string {
  const cdHint = platform === "win32" ? "cd %USERPROFILE%" : "cd ~";
  const head =
    `Freepi's installation looks incomplete (${detail}). ` +
    `This usually happens when an npx or npm install was interrupted or partially cached.`;
  if (method === "global") {
    return [
      head,
      `From a trusted folder (for example: ${cdHint}), reinstall:`,
      "  npm i -g free-pi-cli@latest",
      ...cacheClearUpdateLines("global", platform),
    ].join("\n");
  }
  const lines = [
    head,
    `From a trusted folder (for example: ${cdHint}), clear the cache and re-run:`,
    ...cacheClearUpdateLines("npx", platform).slice(1),
  ];
  if (method === "unknown") {
    lines.push("or, for a global install: npm cache clean --force && npm i -g free-pi-cli@latest");
  }
  return lines.join("\n");
}

/** The exit-1 text when a required update could not update the CLI itself. */
export function blockUpdateMessage(info: BlockedUpdate): string {
  const required = info.required ?? info.latest;
  const platform = info.platform ?? process.platform;
  const cdHint = platform === "win32" ? "cd %USERPROFILE%" : "cd ~";
  const head =
    `free-pi-cli ${info.running} is below the required minimum${required ? ` (${required})` : ""}.` +
    (info.autoUpdatedTo ? ` The automatic update to ${info.autoUpdatedTo} did not take.` : "") +
    ` From a trusted folder (for example: ${cdHint}), run:`;
  if (info.method === "global") {
    if (info.autoUpdatedTo) {
      return `${head}\n  npm i -g free-pi-cli@latest\n${cacheClearUpdateLines("global", platform).join("\n")}`;
    }
    return `${head}\n  npm i -g free-pi-cli@latest`;
  }
  if (info.method === "npx") {
    return `${head}\n  npx --yes free-pi-cli@latest\n${cacheClearUpdateLines("npx", platform).join("\n")}`;
  }
  return `${head}\n  npx --yes free-pi-cli@latest\nor, for a global install: npm i -g free-pi-cli@latest\n${cacheClearUpdateLines("npx", platform).join("\n")}`;
}
