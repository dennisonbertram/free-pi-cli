// Direct TIMP local verifying proxy manager + loopback OpenAI bridge for free-pi-cli.
//
// Starts `timp up --host 127.0.0.1 --port 0 --bearer-token-file <file> --private-key-file <key>`
// lazily on first direct TIMP completion request (zero startup cost when unused), enforces
// settings-fingerprinted restarts (e.g. after `/timp limit`), deduplicates retries via
// PaidRequest Idempotency-Key so failed requests never double-pay, translates proxy errors
// with RPC URL redaction, and polls `/healthz` in the background for live USDC footer balances.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { readTimpBudgetUsd, readTimpRpcUrl } from "./cli-config";
import { getConfigPath } from "./paths";
import {
  BASE_NETWORK,
  ensureDefaultMainnetPolicy,
  explainTimpError,
  managesProxy,
  PaidRequestTracker,
  proxyContractEnv,
  redactNodeUrls,
  resolveRpcUrl,
  setting,
  TIMP_DEFAULT_API_KEY,
  TIMP_DEFAULT_MARKET_ADDRESS,
  TIMP_DEFAULT_PROXY_URL,
  TIMP_FINAL_PREFIX,
  timpBaseUrl,
} from "./timp";
import {
  loadExistingWalletKey,
  maybeMigrateLegacyWallet,
  resolveActiveNetwork,
  sha256Hex,
  timpWalletDir,
} from "./timp-wallet";

const NEEDS_VERSION = "timp-protocol 0.1.0 or later";
const START_TIMEOUT_MS = 90_000;
const MAX_LOCAL_BODY_BYTES = 16 * 1024 * 1024;
export const TIMP_INSTALL_SCRIPT_URL =
  "https://raw.githubusercontent.com/TheFreeIntelligenceCompany/tee-inference-marketplace-protocol/master/install.sh";

export interface TimpProxyEndpoint {
  /** Ends with `/v1`. */
  url: string;
  token: string;
}

export interface TimpWalletBalanceSnapshot {
  /** Free USDC in wallet, micro-USDC (6 decimals). */
  freeMicro: bigint;
  /** Remaining USDC locked in open DeliveryChannels, micro-USDC. */
  lockedMicro: bigint;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Locate the `timp` executable (TIMP_PYTHON sibling, verifier venvs, PATH, ~/.timp-demo). */
export function findTimpBinary(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  const binName = process.platform === "win32" ? "timp.exe" : "timp";
  const candidates: string[] = [];
  const envPy = setting("TIMP_PYTHON", env);
  if (envPy) candidates.push(join(dirname(envPy), binName));
  candidates.push(join(home, ".free-pi", "timp", "verifier", "bin", binName));
  candidates.push(join(home, ".bloodtype", "timp", "verifier", "bin", binName));
  const pathVal = env.PATH ?? "";
  for (const dir of pathVal.split(delimiter)) {
    if (dir) candidates.push(join(dir, binName));
  }
  const venvBin = process.platform === "win32" ? join(".venv", "Scripts") : join(".venv", "bin");
  candidates.push(join(home, ".timp-demo", "protocol", venvBin, binName));

  return candidates.find((p) => isAbsolute(p) && isFile(p));
}

/** True when NVIDIA's `nvattest` verifier binary is available beside `timp`, in verifier dirs, ~/.local/bin, or PATH. */
export function hasNvattestBinary(timpPath: string, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): boolean {
  const binName = process.platform === "win32" ? "nvattest.exe" : "nvattest";
  if (isFile(join(dirname(timpPath), binName))) return true;
  if (isFile(join(home, ".free-pi", "timp", "verifier", "bin", binName))) return true;
  if (isFile(join(home, ".bloodtype", "timp", "verifier", "bin", binName))) return true;
  if (isFile(join(home, ".local", "bin", binName))) return true;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && isFile(join(dir, binName))) return true;
  }
  return false;
}

/**
 * Ensure the local `timp` verifier (and `nvattest`) is installed, running the official
 * one-line installer automatically on macOS/Linux when missing.
 */
export async function ensureTimpVerifierInstalled(
  opts: { home?: string; env?: NodeJS.ProcessEnv; onProgress?: (line: string) => void } = {},
): Promise<string> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const existing = findTimpBinary(home, env);
  if (existing && hasNvattestBinary(existing, home, env)) return existing;

  if (setting("TIMP_NO_AUTO_INSTALL", env) === "1") {
    throw new Error("TIMP verifier is not installed (auto-install disabled via TIMP_NO_AUTO_INSTALL=1).");
  }
  if (process.platform === "win32") {
    throw new Error(
      "Automatic TIMP verifier install is currently supported on macOS and Linux. Install `timp-protocol` manually or set TIMP_PYTHON.",
    );
  }

  const script = `set -euo pipefail; tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT; curl -fsSL ${TIMP_INSTALL_SCRIPT_URL} -o "$tmp" && bash "$tmp"`;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn("bash", ["-c", script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    child.stdout?.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      outChunks.push(text);
      if (opts.onProgress) {
        const last = text.trim().split("\n").pop();
        if (last) opts.onProgress(last);
      }
    });
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d.toString("utf8")));
    child.on("error", (err) => rejectPromise(new Error(`Failed to launch TIMP installer: ${err.message}`)));
    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        const detail = (errChunks.join("") || outChunks.join("")).trim();
        const tail = detail.split("\n").slice(-6).join(" | ");
        rejectPromise(new Error(`TIMP verifier install failed (exit ${code}): ${tail}`));
      }
    });
  });

  const installed = findTimpBinary(home, env);
  if (!installed) {
    throw new Error("TIMP installer finished, but `timp` was not found on PATH or in ~/.timp-demo/protocol/.venv/bin");
  }
  if (!hasNvattestBinary(installed, home, env)) {
    throw new Error("TIMP installer finished, but `nvattest` was not found beside `timp` or on PATH.");
  }
  return installed;
}

/** Resolve the bearer token to send to a user-managed TIMP proxy. */
export function timpApiKey(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = setting("TIMP_API_KEY", env);
  if (fromEnv) return fromEnv;
  const tokenPath = join(timpWalletDir(home), "proxy.token");
  if (isFile(tokenPath)) {
    try {
      const raw = readFileSync(tokenPath, "utf8").trim();
      if (raw) return raw;
    } catch {}
  }
  return TIMP_DEFAULT_API_KEY;
}

/** Fingerprint of wallet.key + all TIMP_* env vars + saved budget/rpc so setting changes restart the proxy. */
export function computeTimpSettingsFingerprint(
  dir: string,
  configPath: string = getConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("TIMP_") || value === undefined) continue;
    if (name === "TIMP_API_KEY" || name === "TIMP_PROXY_TOKEN" || name === "TIMP_PROXY_ALLOW_ORIGIN" || name === "TIMP_PYTHON") {
      continue;
    }
    const resolved = value && existsSync(resolve(value)) ? resolve(value) : value;
    entries.push([name, resolved]);
  }
  const savedBudget = readTimpBudgetUsd(configPath);
  if (savedBudget) {
    if (!setting("TIMP_BUDGET_USD", env)) entries.push(["SAVED_TIMP_BUDGET_USD", savedBudget]);
    if (!setting("TIMP_DAILY_USD", env)) entries.push(["SAVED_TIMP_DAILY_USD", savedBudget]);
  }
  const savedRpc = readTimpRpcUrl(configPath);
  if (savedRpc && !setting("TIMP_RPC_URL", env)) {
    entries.push(["SAVED_TIMP_RPC_URL", savedRpc]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  let keyBytes = Buffer.alloc(0);
  try {
    keyBytes = readFileSync(join(dir, "wallet.key"));
  } catch {}
  return sha256Hex(Buffer.concat([Buffer.from(JSON.stringify(entries), "utf8"), keyBytes]));
}

interface RecordedProxy {
  pid: number;
  port: number;
  token: string;
  settings: string;
}

export function readRecordedProxy(dir: string, expectedSettings: string): TimpProxyEndpoint | undefined {
  const path = join(dir, "timp-proxy.json");
  if (!isFile(path)) return undefined;
  try {
    const rec = JSON.parse(readFileSync(path, "utf8")) as Partial<RecordedProxy>;
    if (
      typeof rec.pid === "number" &&
      isPidAlive(rec.pid) &&
      rec.settings === expectedSettings &&
      typeof rec.port === "number" &&
      rec.port > 0 &&
      rec.port <= 65535 &&
      typeof rec.token === "string" &&
      rec.token.length > 0
    ) {
      return { url: `http://127.0.0.1:${rec.port}/v1`, token: rec.token };
    }
  } catch {}
  return undefined;
}

function writePrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try { chmodSync(path, 0o600); } catch {}
  }
}

async function checkProxyAccepts(
  url: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const statusOf = async (tok: string): Promise<number | undefined> => {
    try {
      const res = await fetchImpl(`${url.replace(/\/+$/, "")}/token-check`, {
        headers: { Authorization: `Bearer ${tok}` },
        signal: AbortSignal.timeout(3_000),
      });
      return res.status;
    } catch {
      return undefined;
    }
  };
  const wrong = randomBytes(16).toString("hex");
  const [wrongStatus, rightStatus] = await Promise.all([statusOf(wrong), statusOf(token)]);
  return wrongStatus === 401 && rightStatus === 404;
}

export function parseTimpHealthBalance(health: unknown): TimpWalletBalanceSnapshot | undefined {
  if (!health || typeof health !== "object") return undefined;
  const wallet = (health as { wallet?: unknown }).wallet;
  if (!wallet || typeof wallet !== "object") return undefined;
  const freeRaw = (wallet as { usdc_balance_micro?: unknown }).usdc_balance_micro;
  if (typeof freeRaw !== "number" && typeof freeRaw !== "bigint" && typeof freeRaw !== "string") return undefined;
  try {
    const freeMicro = BigInt(freeRaw);
    const lockedRaw = (wallet as { total_remaining_micro_usdc?: unknown }).total_remaining_micro_usdc;
    const lockedMicro =
      typeof lockedRaw === "number" || typeof lockedRaw === "bigint" || typeof lockedRaw === "string"
        ? BigInt(lockedRaw)
        : 0n;
    return { freeMicro, lockedMicro };
  } catch {
    return undefined;
  }
}

export function parseTimpStartError(stderr: string, exitCode: number | null): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = redactNodeUrls(lines[lines.length - 1] ?? "it gave no reason");
  if (exitCode === 2) {
    return `the installed \`timp\` is too old. Freepi needs ${NEEDS_VERSION}. (${last})`;
  }
  return `\`timp up\` did not start: ${last.replace(/^error:\s*/i, "")}`;
}

function buildChildPath(program: string, home: string, env: NodeJS.ProcessEnv): string {
  const dirs: string[] = [];
  const push = (d: string) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  push(dirname(program));
  for (const extra of [
    join(home, ".free-pi", "timp", "verifier", "bin"),
    join(home, ".bloodtype", "timp", "verifier", "bin"),
    join(home, ".local", "bin"),
  ]) {
    if (isDir(extra)) push(extra);
  }
  for (const d of (env.PATH ?? "").split(delimiter)) push(d);
  return dirs.join(delimiter);
}

/**
 * Resolve the currently active TIMP proxy endpoint (without starting a new one),
 * for `/timp status` and `/proof`.
 */
export function currentTimpProxyEndpoint(
  opts: { manager?: TimpProxyManager; home?: string; configPath?: string; env?: NodeJS.ProcessEnv } = {},
): TimpProxyEndpoint {
  const active = opts.manager?.getActiveEndpoint();
  if (active) return active;
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const configPath = opts.configPath ?? getConfigPath();
  const url = timpBaseUrl(env);
  if (managesProxy(url, env)) {
    const dir = timpWalletDir(home);
    const fp = computeTimpSettingsFingerprint(dir, configPath, env);
    const rec = readRecordedProxy(dir, fp);
    if (rec) return rec;
  }
  return { url, token: timpApiKey(home, env) };
}

export class TimpProxyManager {
  private child: ChildProcess | undefined;
  private endpoint: TimpProxyEndpoint | undefined;
  private settingsFp: string | undefined;
  private inflightStart: Promise<TimpProxyEndpoint> | undefined;
  private lastProblem: string | undefined;
  private latestBalance: TimpWalletBalanceSnapshot | undefined;
  private balanceSeq = 0;

  private readonly home: string;
  private readonly configPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly onBalanceChange?: (balance: TimpWalletBalanceSnapshot | undefined) => void;
  private exitHookRegistered = false;

  constructor(
    opts: {
      home?: string;
      configPath?: string;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
      onBalanceChange?: (balance: TimpWalletBalanceSnapshot | undefined) => void;
    } = {},
  ) {
    this.home = opts.home ?? homedir();
    this.configPath = opts.configPath ?? getConfigPath();
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.onBalanceChange = opts.onBalanceChange;
  }

  getActiveEndpoint(): TimpProxyEndpoint | undefined {
    if (this.child && this.child.exitCode === null && this.endpoint) return this.endpoint;
    if (!this.child && this.endpoint) return this.endpoint;
    return undefined;
  }

  getProblem(): string | undefined {
    return this.lastProblem;
  }

  getBalance(): TimpWalletBalanceSnapshot | undefined {
    return this.latestBalance;
  }

  async ensureRunning(): Promise<TimpProxyEndpoint> {
    if (this.inflightStart) return this.inflightStart;
    const promise = this.ensureRunningInner().then(
      (ep) => {
        this.lastProblem = undefined;
        return ep;
      },
      (err) => {
        this.lastProblem = err instanceof Error ? err.message : String(err);
        throw err;
      },
    );
    this.inflightStart = promise;
    try {
      return await promise;
    } finally {
      if (this.inflightStart === promise) this.inflightStart = undefined;
    }
  }

  private async ensureRunningInner(): Promise<TimpProxyEndpoint> {
    const url = timpBaseUrl(this.env);
    const token = timpApiKey(this.home, this.env);

    // 1. User-managed proxy URL (TIMP_PROXY_URL explicitly set)
    if (!managesProxy(url, this.env)) {
      this.endpoint = { url, token };
      return this.endpoint;
    }

    const dir = timpWalletDir(this.home);
    const wantedFp = computeTimpSettingsFingerprint(dir, this.configPath, this.env);

    // 2. Reuse our own running child if settings haven't changed
    if (this.child && this.child.exitCode === null && this.endpoint && this.settingsFp === wantedFp) {
      return this.endpoint;
    }

    // Settings changed (e.g. `/timp limit 5`) — stop old child before starting new one
    if (this.child && this.child.exitCode === null && this.settingsFp !== wantedFp) {
      await this.stop();
    }

    // 3. Check if user manually started a proxy on default port with custom token
    if (token !== TIMP_DEFAULT_API_KEY && (await checkProxyAccepts(TIMP_DEFAULT_PROXY_URL, token, this.fetchImpl))) {
      this.endpoint = { url: TIMP_DEFAULT_PROXY_URL, token };
      this.settingsFp = wantedFp;
      return this.endpoint;
    }

    // 4. Reuse a recorded proxy from another Freepi session with identical settings
    const recorded = readRecordedProxy(dir, wantedFp);
    if (recorded && (await checkProxyAccepts(recorded.url, recorded.token, this.fetchImpl))) {
      this.endpoint = recorded;
      this.settingsFp = wantedFp;
      return recorded;
    }

    // 5. Start a managed `timp up` child
    maybeMigrateLegacyWallet(this.home);
    const wallet = loadExistingWalletKey(this.home);
    if (!wallet && !setting("TIMP_BUYER_PRIVATE_KEY", this.env)) {
      throw new Error(
        `${TIMP_FINAL_PREFIX}there is no TIMP wallet yet. Run \`/private-setup\` (or \`free-pi-cli timp setup\`), then add Base USDC and a little ETH.`,
      );
    }

    const program = findTimpBinary(this.home, this.env);
    if (!program) {
      throw new Error(
        `${TIMP_FINAL_PREFIX}the \`timp\` verifier is not installed. Run \`/private-setup\` (or \`free-pi-cli timp setup\`), or set TIMP_PYTHON.`,
      );
    }

    const hasExplicitProvider = Boolean(
      setting("TIMP_PROVIDERS", this.env) ||
        setting("TIMP_REGISTRY_PATH", this.env) ||
        setting("TIMP_REGISTRY_URL", this.env) ||
        setting("TIMP_MARKET_ADDRESS", this.env),
    );
    let defaultMainnetPolicyPath: string | undefined;
    if (!hasExplicitProvider) {
      if (setting("TIMP_EXPECTED_CHAIN_ID", this.env) === "84532") {
        throw new Error(
          `${TIMP_FINAL_PREFIX}no provider is set for Base Sepolia. Set TIMP_MARKET_ADDRESS and TIMP_MARKET_POLICY, or TIMP_REGISTRY_URL or TIMP_PROVIDERS.`,
        );
      }
      defaultMainnetPolicyPath = ensureDefaultMainnetPolicy(dir);
    }

    const bearer = randomBytes(32).toString("hex");
    const tokenFile = join(dir, "timp-proxy.token");
    writePrivateFile(tokenFile, bearer);

    const args = ["up", "--host", "127.0.0.1", "--port", "0", "--bearer-token-file", tokenFile];
    if (wallet) {
      args.push("--private-key-file", wallet.keyPath);
    }

    const childEnv: NodeJS.ProcessEnv = { ...this.env };
    childEnv.PATH = buildChildPath(program, this.home, this.env);
    if (!setting("TIMP_RPC_URL", this.env)) {
      childEnv.TIMP_RPC_URL = resolveRpcUrl(readTimpRpcUrl(this.configPath), this.env);
    }
    if (defaultMainnetPolicyPath) {
      childEnv.TIMP_MARKET_ADDRESS = TIMP_DEFAULT_MARKET_ADDRESS;
      if (!setting("TIMP_MARKET_POLICY", this.env)) childEnv.TIMP_MARKET_POLICY = defaultMainnetPolicyPath;
      if (!setting("TIMP_EXPECTED_CHAIN_ID", this.env)) childEnv.TIMP_EXPECTED_CHAIN_ID = String(BASE_NETWORK.chainId);
      if (!setting("TIMP_CONTRACT_ADDRESS", this.env) && BASE_NETWORK.defaultContract) {
        childEnv.TIMP_CONTRACT_ADDRESS = BASE_NETWORK.defaultContract;
      }
    }
    const savedBudget = readTimpBudgetUsd(this.configPath);
    if (savedBudget) {
      if (!setting("TIMP_BUDGET_USD", this.env)) childEnv.TIMP_BUDGET_USD = savedBudget;
      if (!setting("TIMP_DAILY_USD", this.env)) childEnv.TIMP_DAILY_USD = savedBudget;
    }

    const contractVars = await proxyContractEnv(
      setting("TIMP_CONTRACT_ADDRESS", this.env),
      Boolean(setting("TIMP_MARKET_ADDRESS", this.env) || defaultMainnetPolicyPath),
      () => resolveActiveNetwork(readTimpRpcUrl(this.configPath), this.env, this.fetchImpl),
    );
    Object.assign(childEnv, contractVars);

    delete childEnv.PYTHONPATH;
    delete childEnv.PYTHONSTARTUP;
    delete childEnv.TIMP_PROXY_TOKEN;
    delete childEnv.TIMP_PROXY_ALLOW_ORIGIN;

    const child = spawn(program, args, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const ep = await new Promise<TimpProxyEndpoint>((resolveStart, rejectStart) => {
      let buffer = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChild(child);
        rejectStart(new Error(`${TIMP_FINAL_PREFIX}\`timp up\` was not ready after ${START_TIMEOUT_MS / 1000}s.`));
      }, START_TIMEOUT_MS);

      const finish = (err: Error | null, endpoint?: TimpProxyEndpoint) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectStart(err);
        else resolveStart(endpoint!);
      };

      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split(/\r?\n/);
        // Check every complete line except the trailing partial one.
        for (let i = 0; i < lines.length - 1; i++) {
          const line = lines[i]!.trim();
          if (line.startsWith("export OPENAI_BASE_URL=")) {
            const rawUrl = line.slice("export OPENAI_BASE_URL=".length).trim().replace(/^["']|["']$/g, "");
            const m = /:(\d+)\/v1\/?$/.exec(rawUrl);
            const port = m ? Number(m[1]) : 0;
            if (port > 0 && port <= 65535) {
              finish(null, { url: `http://127.0.0.1:${port}/v1`, token: bearer });
              return;
            }
            killChild(child);
            finish(new Error(`${TIMP_FINAL_PREFIX}${program} did not name its port. Freepi needs ${NEEDS_VERSION}.`));
            return;
          }
        }
      };

      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (err) => finish(new Error(`${TIMP_FINAL_PREFIX}could not start ${program}: ${err.message}`)));
      child.on("close", (code) => {
        if (!settled) {
          finish(new Error(`${TIMP_FINAL_PREFIX}${parseTimpStartError(buffer, code)}`));
        }
      });
    });

    this.child = child;
    this.endpoint = ep;
    this.settingsFp = wantedFp;
    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once("exit", () => {
        if (this.child && this.child.exitCode === null) killChild(this.child, "SIGTERM");
      });
    }

    const portMatch = /:(\d+)\/v1$/.exec(ep.url);
    if (child.pid && portMatch) {
      writePrivateFile(
        join(dir, "timp-proxy.json"),
        JSON.stringify({ pid: child.pid, port: Number(portMatch[1]), token: ep.token, settings: wantedFp }),
      );
    }
    this.refreshBalance();
    return ep;
  }

  refreshBalance(): void {
    const ep = this.getActiveEndpoint();
    if (!ep) return;
    const seq = ++this.balanceSeq;
    const root = ep.url.replace(/\/v1\/?$/, "");
    void (async () => {
      try {
        const res = await this.fetchImpl(`${root}/healthz`, {
          headers: { Authorization: `Bearer ${ep.token}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) return;
        const json = (await res.json()) as unknown;
        const bal = parseTimpHealthBalance(json);
        if (this.balanceSeq === seq) {
          this.latestBalance = bal;
          this.onBalanceChange?.(bal);
        }
      } catch {}
    })();
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.endpoint = undefined;
    this.settingsFp = undefined;
    if (!child || child.exitCode !== null) return;
    killChild(child);
    await new Promise<void>((resolveStop) => {
      const t = setTimeout(() => {
        killChild(child, "SIGKILL");
        resolveStop();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(t);
        resolveStop();
      });
    });
  }
}

function killChild(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try { child.kill(signal); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Loopback OpenAI-compatible bridge for pi.registerProvider("timp", ...)
// ---------------------------------------------------------------------------

export interface DirectTimpBridgeHandle {
  /** Loopback OpenAI baseUrl (http://127.0.0.1:<port>/v1) for pi.registerProvider. */
  baseUrl: string;
  /** Per-launch random bearer token required by the loopback bridge. */
  localToken: string;
  /** Underlying TIMP proxy manager (for /timp status, /proof, balance, warm). */
  manager: TimpProxyManager;
  /** Closes the loopback server and stops any managed `timp up` child. */
  close: () => Promise<void>;
}

async function readBodyLimited(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) throw new Error(`request body exceeded ${maxBytes} bytes`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJsonError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { message, type: "timp_error" } }));
}

export async function startDirectTimpBridge(
  opts: {
    sessionId?: string;
    manager?: TimpProxyManager;
    fetchImpl?: typeof fetch;
    onBalanceChange?: (balance: TimpWalletBalanceSnapshot | undefined) => void;
  } = {},
): Promise<DirectTimpBridgeHandle> {
  const localToken = randomBytes(24).toString("hex");
  const expectedAuth = Buffer.from(`Bearer ${localToken}`, "utf8");
  const manager = opts.manager ?? new TimpProxyManager({ fetchImpl: opts.fetchImpl, onBalanceChange: opts.onBalanceChange });
  const fetchImpl = opts.fetchImpl ?? fetch;
  const paidTracker = new PaidRequestTracker();

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const authHeader = Buffer.from(req.headers.authorization ?? "", "utf8");
    if (authHeader.length !== expectedAuth.length || !timingSafeEqual(authHeader, expectedAuth)) {
      sendJsonError(res, 401, "unauthorized");
      return;
    }

    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && path === "/v1/models") {
      try {
        const ep = await manager.ensureRunning();
        const up = await fetchImpl(`${ep.url}/models`, {
          headers: { Authorization: `Bearer ${ep.token}` },
          signal: AbortSignal.timeout(10_000),
        });
        const text = await up.text();
        res.writeHead(up.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(text);
      } catch (err) {
        sendJsonError(res, 502, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (req.method !== "POST" || path !== "/v1/chat/completions") {
      sendJsonError(res, 404, "not found");
      return;
    }

    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    let rawBody: string;
    try {
      rawBody = await readBodyLimited(req, MAX_LOCAL_BODY_BYTES);
    } catch (err) {
      if (!ac.signal.aborted && !res.destroyed) sendJsonError(res, 413, err instanceof Error ? err.message : String(err));
      return;
    }

    let endpoint: TimpProxyEndpoint;
    try {
      endpoint = await manager.ensureRunning();
    } catch (err) {
      if (!ac.signal.aborted && !res.destroyed) sendJsonError(res, 502, err instanceof Error ? err.message : String(err));
      return;
    }

    if (ac.signal.aborted || res.destroyed || res.writableEnded) {
      return;
    }

    const paid = paidTracker.begin(opts.sessionId, rawBody);

    try {
      const upstream = await fetchImpl(`${endpoint.url}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.token}`,
          "Idempotency-Key": paid.key,
        },
        body: rawBody,
        signal: ac.signal,
      });

      if (!upstream.ok) {
        const errText = await upstream.text().catch(() => "");
        const explained = explainTimpError(upstream.status, errText, false);
        if (explained) {
          sendJsonError(res, upstream.status, explained);
        } else {
          res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
          res.end(errText);
        }
        return;
      }

      const contentType = upstream.headers.get("content-type") ?? "application/json; charset=utf-8";
      res.writeHead(200, { "Content-Type": contentType });

      if (upstream.body) {
        const reader = upstream.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) res.write(value);
          }
          paid.answered();
        } finally {
          reader.releaseLock();
        }
        res.end();
      } else {
        const text = await upstream.text();
        paid.answered();
        res.end(text);
      }
      manager.refreshBalance();
    } catch (err) {
      if (!res.headersSent) {
        const msg = err instanceof Error ? redactNodeUrls(err.message) : String(err);
        sendJsonError(res, 502, msg);
      } else if (!res.destroyed) {
        // Propagate mid-stream failure instead of clean EOF so the client knows the paid answer broke off.
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      paid.release();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    localToken,
    manager,
    close: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await manager.stop();
    },
  };
}
