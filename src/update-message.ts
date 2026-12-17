// The manual-update text shown when the minimum-version gate blocks a run and
// neither the in-place self-update nor the npx relaunch could fix it (see
// self-update.ts / relaunch.ts for those paths). It names the running and the
// required version and gives the one update command that matches how this copy
// of the CLI was installed, so a stale global install or a stale npx cache does
// not keep launching the old version.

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
  if (env.npm_command === "exec" || env.npm_lifecycle_event === "npx") return "npx";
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

/** The exit-1 text when a required update could not update the CLI itself. */
export function blockUpdateMessage(info: BlockedUpdate): string {
  const required = info.required ?? info.latest;
  const cdHint = (info.platform ?? process.platform) === "win32" ? "cd %USERPROFILE%" : "cd ~";
  const head =
    `free-pi-cli ${info.running} is below the required minimum${required ? ` (${required})` : ""}.` +
    (info.autoUpdatedTo ? ` The automatic update to ${info.autoUpdatedTo} did not take.` : "") +
    ` From a trusted folder (for example: ${cdHint}), run:`;
  if (info.method === "global") return `${head}\n  npm i -g free-pi-cli@latest`;
  if (info.method === "npx") {
    return (
      `${head}\n  npx --yes free-pi-cli@latest` +
      "\nIf it still starts an old version, run `npm cache clean --force` and run it again."
    );
  }
  return `${head}\n  npx --yes free-pi-cli@latest\nor, for a global install: npm i -g free-pi-cli@latest`;
}
