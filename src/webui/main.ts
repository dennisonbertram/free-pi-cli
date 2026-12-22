// `free-cli-pi-webui` entry point: start the local web UI for the Freepi agent.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { openBrowser } from "../browser";
import { resolveBaseUrl } from "../env";
import { getCredentialsPath, getFreePiAgentDir } from "../paths";
import { CLI_VERSION } from "../version";
import type { HostCommand } from "./agent-process";
import { createWebUiServer } from "./server";
import { DEFAULT_PORT } from "./protocol";

const HELP = `
free-cli-pi-webui — the Freepi coding agent in your browser.

Usage:
  free-cli-pi-webui [options]

Options:
  --port <n>     port to listen on (default ${DEFAULT_PORT}; 0 picks any free port)
  --host <addr>  address to bind (default 127.0.0.1; the UI is local-only by design)
  --cwd <dir>    project folder to open first (default: the current directory)
  --no-open      do not open a browser window
  --version      print the version
  --help         show this help

Sign in once with the terminal CLI (free-pi-cli) before using the web UI.
`.trim();

export interface WebUiArgs {
  port: number;
  host: string;
  cwd: string;
  open: boolean;
  help: boolean;
  version: boolean;
  error?: string;
}

export function parseWebUiArgs(argv: string[], cwd = process.cwd()): WebUiArgs {
  const args: WebUiArgs = { port: DEFAULT_PORT, host: "127.0.0.1", cwd, open: true, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const next = () => argv[++i];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--version" || arg === "-v") args.version = true;
    else if (arg === "--no-open") args.open = false;
    else if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = arg.includes("=") ? arg.slice("--port=".length) : next();
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 0 || port > 65535) return { ...args, error: `Invalid --port value: ${raw ?? ""}` };
      args.port = port;
    } else if (arg === "--host" || arg.startsWith("--host=")) {
      const raw = arg.includes("=") ? arg.slice("--host=".length) : next();
      if (!raw) return { ...args, error: "Missing value for --host" };
      args.host = raw;
    } else if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const raw = arg.includes("=") ? arg.slice("--cwd=".length) : next();
      if (!raw) return { ...args, error: "Missing value for --cwd" };
      args.cwd = resolve(raw);
    } else {
      return { ...args, error: `Unknown argument: ${arg}` };
    }
  }
  return args;
}

/** Where the prebuilt browser bundle lives (dist/webui next to the bin). */
export function resolveAssetsDir(here: string): string {
  const override = process.env.FREEPI_WEBUI_ASSETS;
  if (override) return resolve(override);
  const bundled = fileURLToPath(new URL("./webui/", here)).replace(/[\\/]+$/, "");
  if (existsSync(bundled)) return bundled;
  return resolve(fileURLToPath(new URL("../../dist/webui/", here)));
}

/** The headless agent host: a sibling bundle in dist, or the TS source in a dev checkout. */
export function resolveHostCommand(here: string, env: NodeJS.ProcessEnv = process.env): HostCommand {
  const override = env.FREEPI_WEBUI_AGENT;
  if (override) return { command: process.execPath, args: [resolve(override)] };
  const bundled = fileURLToPath(new URL("./webui-agent.js", here));
  if (existsSync(bundled)) return { command: process.execPath, args: [bundled] };
  const source = fileURLToPath(new URL("./agent-host.ts", here));
  if (existsSync(source)) return { command: "bun", args: [source] };
  throw new Error("Cannot find the agent host bundle (webui-agent.js). Reinstall free-pi-cli.");
}

async function listenWithFallback(
  start: (port: number, host: string) => Promise<number>,
  port: number,
  host: string,
): Promise<number> {
  let attempt = port;
  for (let tries = 0; tries < 12; tries++) {
    try {
      return await start(attempt, host);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      attempt += 1;
    }
  }
  throw new Error(`No free port between ${port} and ${port + 11}.`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseWebUiArgs(argv);
  if (args.error) {
    console.error(`free-cli-pi-webui: ${args.error}\n\n${HELP}`);
    return 2;
  }
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (args.version) {
    console.log(`free-cli-pi-webui ${CLI_VERSION}`);
    return 0;
  }

  const here = import.meta.url;
  const agentDir = getFreePiAgentDir();
  const app = createWebUiServer({
    cwd: args.cwd,
    agentDir,
    baseUrl: resolveBaseUrl(),
    credentialsPath: getCredentialsPath(agentDir),
    assetsDir: resolveAssetsDir(here),
    host: resolveHostCommand(here),
    version: CLI_VERSION,
    log: (line) => process.stderr.write(`${line}\n`),
  });

  let port: number;
  try {
    port = await listenWithFallback((p, h) => app.listen(p, h), args.port, args.host);
  } catch (error) {
    console.error(`free-cli-pi-webui: ${error instanceof Error ? error.message : String(error)}`);
    await app.close();
    return 1;
  }

  const shownHost = args.host === "0.0.0.0" || args.host === "::" ? "localhost" : args.host;
  const url = `http://${shownHost.includes(":") ? `[${shownHost}]` : shownHost}:${port}`;
  console.log(`\n  Freepi web UI  ${url}`);
  console.log(`  project        ${args.cwd}`);
  console.log("  stop           Ctrl+C\n");
  if (args.open) void openBrowser(url).catch(() => false);

  await new Promise<void>((resolveStop) => {
    const stop = () => resolveStop();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await app.close();
  return 0;
}
