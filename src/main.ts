import { spawn } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openBrowser } from "./browser";
import { reportExperiment } from "./experiment-telemetry";
import { prepareStartupImport, startupImportHint } from "./import-handoff";
import { listFolderSessions } from "./import-sessions";
import { readOneKeypress } from "./resume-on-launch";
import { prepareSwitchInOffer, SWITCH_IN_EXPERIMENT } from "./switch-in";
import { maybeTip } from "./tips";
import { HELP_TEXT, parseCliArgs, versionLine } from "./cli-args";
import { parsePrintRequest } from "./print-args";
import { readAutoUpdate } from "./cli-config";
import { clearJwt, loadCredentials } from "./credentials";
import { resolveBaseUrl } from "./env";
import { runLogout } from "./logout";
import { runFreePiMcp } from "./mcp-command";
import { runTimpCli } from "./timp-command";
import { getConfigPath, getCredentialsPath, getFreePiAgentDir } from "./paths";
import { startGravityPixel } from "./gravity-pixel";
import { getSessionDir, launchPi } from "./pi-launch";
import { countUnreviewedSessions } from "./dream-extract";
import { getRepoDreamState, markDreamNudged, shouldNudgeDream } from "./dream-state";
import { fetchVideoCatalog } from "./video-tool";
import { promptConsentInteractive } from "./prompt";
import { promptSecretShieldInteractive } from "./secret-shield-prompt";
import { createRealSpawn } from "./real-spawn";
import { applyRelaunchCwd, relaunchViaNpx } from "./relaunch";
import { run } from "./run";
import { maybeSelfUpdate, startBackgroundSelfUpdate } from "./self-update";
import { checkClientVersion } from "./update-check";
import { detectInstallMethod } from "./update-message";

/** Resolves symlinks (npm's global bin shim) so the path-boundary check in self-update.ts is meaningful. */
function resolveCliRealpath(): string {
  try {
    return realpathSync(process.argv[1] ?? "");
  } catch {
    // Fail safe: an empty string never matches (or prefixes) a real `npm root -g` path.
    return "";
  }
}

async function main(): Promise<void> {
  // After a required-update relaunch we were started in the home folder; go
  // back to the user's project folder before anything reads cwd (relaunch.ts).
  const cwdError = applyRelaunchCwd(process.env);
  if (cwdError) {
    console.error(cwdError);
    process.exit(1);
  }

  // Handshake for a parent that relaunched us after a required update: proves
  // the CLI actually started (see relaunch.ts). Best-effort, never fatal.
  if (process.env.FREEPI_RELAUNCH_READY) {
    try {
      writeFileSync(process.env.FREEPI_RELAUNCH_READY, "");
    } catch {}
  }

  // Commands dispatch before run(), without starting interactive onboarding.
  const command = parseCliArgs(process.argv.slice(2));
  if (command.kind === "version") {
    console.log(versionLine());
    process.exit(0);
  }
  if (command.kind === "help") {
    console.log(HELP_TEXT);
    process.exit(0);
  }
  if (command.kind === "unknown") {
    console.error(`free-pi-cli: unknown argument "${command.arg}"\n\n${HELP_TEXT}`);
    process.exit(2);
  }
  const agentDir = getFreePiAgentDir();
  if (command.kind === "logout") {
    const { code: logoutCode } = await runLogout({
      credentialsPath: getCredentialsPath(agentDir),
      baseUrl: resolveBaseUrl(),
      loadCredentials,
      clearJwt,
      log: (message) => console.log(message),
    });
    process.exit(logoutCode);
  }

  if (command.kind === "mcp") {
    const mcpCode = await runFreePiMcp(command.args, {
      cwd: process.cwd(),
      agentDir,
      log: (line) => console.log(line),
      error: (line) => console.error(line),
    });
    process.exit(mcpCode);
  }

  if (command.kind === "timp") {
    const timpCode = await runTimpCli(command.args, {
      log: (line) => console.log(line),
      error: (line) => console.error(line),
    });
    process.exit(timpCode);
  }

  const baseUrl = resolveBaseUrl();
  const printRequested = parsePrintRequest(process.argv.slice(2)).requested;
  const log = printRequested ? (message: string) => console.error(message) : (message: string) => console.log(message);
  const code = await run({
    baseUrl,
    prepareImport: ({ source, jwt, model }) =>
      prepareStartupImport({
        cwd: process.cwd(),
        home: homedir(),
        baseUrl,
        jwt,
        model,
        source,
        log: (message) => console.log(message),
        askKey: (prompt) => readOneKeypress(prompt),
      }),
    startupTip: ({ importAvailable }) => {
      if (process.env.FREEPI_NO_TIPS && process.env.FREEPI_NO_TIPS !== "0") return undefined;
      const cwd = process.cwd();
      let dreamSessionsDue = 0;
      try {
        const state = getRepoDreamState(agentDir, cwd);
        const unreviewed = countUnreviewedSessions(getSessionDir(cwd, agentDir), state.lastDreamAt);
        if (shouldNudgeDream({ unreviewedSessions: unreviewed, state })) {
          dreamSessionsDue = unreviewed;
        }
      } catch {
        // Best-effort tip check; never block launch.
      }
      return maybeTip({
        agentDir,
        importAvailable,
        dreamSessionsDue,
        onDreamNudgeShown: () => markDreamNudged(agentDir, cwd),
      });
    },
    hasImportableSession: async () => (await listFolderSessions({ cwd: process.cwd(), home: homedir(), limit: 1 })).length > 0,
    importHint: (latestFreePi) => startupImportHint({ cwd: process.cwd(), home: homedir(), now: new Date(), latestFreePi }),
    prepareSwitchIn: ({ jwt, model }) =>
      prepareSwitchInOffer({
        cwd: process.cwd(),
        home: homedir(),
        agentDir,
        baseUrl,
        jwt,
        model,
        now: new Date(),
        askKey: (prompt) => readOneKeypress(prompt),
        report: (event) =>
          reportExperiment({ baseUrl, jwt, experiment: SWITCH_IN_EXPERIMENT, event }),
      }),
    agentDir,
    credentialsPath: getCredentialsPath(agentDir),
    promptConsent: promptConsentInteractive,
    promptSecretShield:
      !printRequested && process.stdin.isTTY && process.stdout.isTTY && !process.env.CI
        ? promptSecretShieldInteractive
        : undefined,
    openBrowser,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    launchPi,
    fetchVideoCatalog: (baseUrl, jwt) => fetchVideoCatalog({ baseUrl, getToken: () => jwt }),
    log,
    checkClientVersion: (baseUrl, cliVersion, jwt) => checkClientVersion(baseUrl, cliVersion, fetch, jwt),
    startGravityPixel: (jwt) => startGravityPixel(jwt, join(dirname(agentDir), "gravity")),
    relaunchLatest: (latest, onSkip, opts) =>
      relaunchViaNpx(latest, {
        env: process.env,
        argv: opts?.argv ?? process.argv.slice(2),
        platform: process.platform,
        cwd: process.cwd(),
        homedir: homedir(),
        execPath: process.execPath,
        autoUpdateEnabled: () => readAutoUpdate(getConfigPath()),
        spawn: (cmd, args, opts) => spawn(cmd, args, opts),
        proc: process,
        log: (message) => console.log(message),
        onSkip,
        extraEnv: opts?.extraEnv,
      }),
    maybeSelfUpdate: (action, latest) =>
      maybeSelfUpdate(action, latest, {
        env: process.env,
        autoUpdateEnabled: () => readAutoUpdate(getConfigPath()),
        spawn: createRealSpawn(),
        cliRealpath: resolveCliRealpath(),
        log: (message) => console.log(message),
        stateDir: agentDir,
      }),
    startBackgroundSelfUpdate: (latest) =>
      startBackgroundSelfUpdate(latest, {
        env: process.env,
        autoUpdateEnabled: () => readAutoUpdate(getConfigPath()),
        cliRealpath: resolveCliRealpath(),
        stateDir: agentDir,
      }),
    installMethod: () => detectInstallMethod(process.env, resolveCliRealpath()),
  });
  process.exit(code);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
