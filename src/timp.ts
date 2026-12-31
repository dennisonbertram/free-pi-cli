// Direct trustless TIMP (TEE Inference Marketplace Protocol) core config, networks,
// policy, error translation, USDC formatting, and Idempotency-Key deduplication.
// Ported from BloodType / Typo TIMP so free-pi-cli users can directly access
// hardware-attested confidential GPU enclaves settled in USDC on Base (8453)
// without routing through Freepi's servers.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import mainnetPolicy from "./timp-mainnet-policy.json";

export const TIMP_PROVIDER_ID = "timp";
export const TIMP_PROVIDER_ALIAS = "tee";
export const TIMP_DISPLAY_NAME = "TIMP (Private TEE · USDC)";
export const TIMP_DEFAULT_PROXY_URL = "http://127.0.0.1:8787/v1";
export const TIMP_DEFAULT_MODEL = "Jaython/Qwen4-35B-A3B-FP8-Uncensored";
export const TIMP_DEFAULT_MARKET_ADDRESS = "0x15753349264a3b813348ce38493f13859ab264f4";
export const TIMP_DEFAULT_API_KEY = "timp-local";
export const TIMP_FINAL_PREFIX = "TIMP: ";
export const TIMP_BROKE_OFF_PREFIX = "The TIMP answer broke off and may already be paid: ";

export const TIMP_DEFAULT_MAINNET_POLICY_JSON: string = JSON.stringify(mainnetPolicy, null, 2);

export interface TimpNetwork {
  readonly chainId: number;
  readonly name: string;
  readonly usdc: string;
  readonly explorer: string;
  readonly rpcUrl: string;
  readonly defaultContract: string | undefined;
}

export const BASE_NETWORK: TimpNetwork = {
  chainId: 8453,
  name: "Base",
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  explorer: "https://basescan.org",
  rpcUrl: "https://base-rpc.publicnode.com",
  defaultContract: "0xb93dd3c9570d60fa8cf316b9cdf8a73430aba7d2",
};

export const BASE_SEPOLIA_NETWORK: TimpNetwork = {
  chainId: 84532,
  name: "Base Sepolia",
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  explorer: "https://sepolia.basescan.org",
  rpcUrl: "https://sepolia.base.org",
  defaultContract: "0xA54538446Add7a6cCbb62087eA9a433eA712806e",
};

export function networkOfChainId(chainId: number | bigint | string): TimpNetwork | undefined {
  const s = String(chainId).trim();
  if (s === "8453") return BASE_NETWORK;
  if (s === "84532") return BASE_SEPOLIA_NETWORK;
  return undefined;
}

export function isValidEthAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

export function resolveContractAddress(network: TimpNetwork, envValue?: string): string {
  const trimmed = envValue?.trim();
  if (!trimmed) {
    if (network.defaultContract) return network.defaultContract;
    throw new Error(`set TIMP_CONTRACT_ADDRESS to the payment contract on ${network.name}`);
  }
  if (!isValidEthAddress(trimmed)) {
    throw new Error("TIMP_CONTRACT_ADDRESS is not an address (0x and 40 hex characters)");
  }
  return trimmed;
}

export function assertChainMatch(network: TimpNetwork, actualChainId: number | bigint, rpcDisplay: string): void {
  if (BigInt(actualChainId) !== BigInt(network.chainId)) {
    throw new Error(
      `RPC (${rpcDisplay}) returned chain_id ${actualChainId}, expected ${network.chainId} (${network.name})`,
    );
  }
}

export function setting(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[name]?.trim();
  return raw ? raw : undefined;
}

/**
 * Determine the target network: TIMP_EXPECTED_CHAIN_ID if set, else the chain reported by
 * TIMP_RPC_URL when explicitly configured, else Base mainnet (8453).
 */
export async function chooseNetwork(
  expectedChainId: string | undefined,
  getNodeChainId?: () => Promise<bigint>,
): Promise<TimpNetwork> {
  if (expectedChainId !== undefined && expectedChainId.trim() !== "") {
    const trimmed = expectedChainId.trim();
    if (/^\d+$/.test(trimmed)) {
      const net = networkOfChainId(trimmed);
      if (net) return net;
    }
    throw new Error(
      `TIMP_EXPECTED_CHAIN_ID is "${trimmed}". Use 8453 (Base) or 84532 (Base Sepolia)`,
    );
  }
  if (!getNodeChainId) return BASE_NETWORK;
  const chain = await getNodeChainId();
  const net = networkOfChainId(chain);
  if (!net) {
    throw new Error(
      `the node of TIMP_RPC_URL is on chain_id ${chain}. TIMP works on 8453 (Base) and 84532 (Base Sepolia)`,
    );
  }
  return net;
}

export async function proxyContractEnv(
  setContract: string | undefined,
  hasMarket: boolean,
  getNetwork: () => Promise<TimpNetwork>,
): Promise<Record<string, string>> {
  const trimmed = setContract?.trim();
  if (trimmed) {
    if (
      BASE_SEPOLIA_NETWORK.defaultContract &&
      trimmed.toLowerCase() === BASE_SEPOLIA_NETWORK.defaultContract.toLowerCase() &&
      (await getNetwork()).chainId === BASE_NETWORK.chainId
    ) {
      throw new Error(
        "TIMP_CONTRACT_ADDRESS is the Base Sepolia contract. Set it to the payment contract on Base",
      );
    }
    return {};
  }
  if (hasMarket) return {};
  const net = await getNetwork();
  const contract = resolveContractAddress(net, undefined);
  return {
    TIMP_CONTRACT_ADDRESS: contract,
    TIMP_EXPECTED_CHAIN_ID: String(net.chainId),
  };
}

export function isTimpProvider(provider: string | undefined): boolean {
  if (!provider) return false;
  const lower = provider.toLowerCase();
  return lower === TIMP_PROVIDER_ID || lower === TIMP_PROVIDER_ALIAS;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return TIMP_DEFAULT_PROXY_URL;
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

export function timpBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = setting("TIMP_PROXY_URL", env);
  return raw ? normalizeBaseUrl(raw) : TIMP_DEFAULT_PROXY_URL;
}

export function managesProxy(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return url.replace(/\/+$/, "") === TIMP_DEFAULT_PROXY_URL && !setting("TIMP_PROXY_URL", env);
}

export function resolveRpcUrl(savedRpcUrl?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = setting("TIMP_RPC_URL", env);
  if (fromEnv) return fromEnv;
  if (savedRpcUrl?.trim()) return savedRpcUrl.trim();
  const expected = setting("TIMP_EXPECTED_CHAIN_ID", env);
  if (expected && /^\d+$/.test(expected)) {
    const net = networkOfChainId(expected);
    if (net) return net.rpcUrl;
  }
  return BASE_NETWORK.rpcUrl;
}

/** Redact embedded API keys, credentials, query strings, and paths from an RPC URL. */
export function redactRpcUrl(raw: string): string {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf("://");
  if (idx > 0) {
    const scheme = trimmed.slice(0, idx);
    const rest = trimmed.slice(idx + 3);
    const end = rest.search(/[/?#]/);
    const authority = end === -1 ? rest : rest.slice(0, end);
    const at = authority.lastIndexOf("@");
    const host = at === -1 ? authority : authority.slice(at + 1);
    if (scheme && host) return `${scheme}://${host}`;
  }
  return "<redacted-rpc-url>";
}

/** Redact any URLs embedded inside an error string (may contain RPC API keys). */
export function redactNodeUrls(text: string): string {
  return text
    .split(" ")
    .map((word) => {
      const idx = word.indexOf("://");
      if (idx === -1) return word;
      let from = idx;
      while (from > 0 && /[A-Za-z0-9]/.test(word[from - 1]!)) from -= 1;
      return `${word.slice(0, from)}${redactRpcUrl(word.slice(from))}`;
    })
    .join(" ");
}

export function isLocalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

/** Translate a TIMP proxy error response into a clear user message (with RPC URLs redacted). */
export function explainTimpError(status: number, body: string, mayBePaid: boolean): string | undefined {
  let detail = "no reason given";
  let kind = "";
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown; type?: unknown } };
    if (typeof parsed?.error?.message === "string" && parsed.error.message.trim()) {
      detail = redactNodeUrls(parsed.error.message.trim());
    }
    if (typeof parsed?.error?.type === "string") {
      kind = parsed.error.type;
    }
  } catch {
    if (body.trim()) detail = redactNodeUrls(body.trim().slice(0, 300));
  }

  let meaning: string | undefined;
  if (mayBePaid) {
    meaning = "this request may already be paid, so Freepi did not repeat it";
  } else if (kind === "insufficient_balance") {
    meaning = "the wallet is empty or holds too little. Add Base USDC and a little ETH: /timp add";
  } else if (kind === "insufficient_budget") {
    meaning = "the spending limit is reached. Raise it with `/timp limit 5` (or set TIMP_BUDGET_USD / TIMP_DAILY_USD)";
  } else if (kind === "model_not_found") {
    meaning = "no provider found for this model";
  } else if (kind === "idempotency_conflict") {
    meaning = "the provider or its rules changed after this request was sent. It may already be paid";
  } else if (status === 401) {
    meaning = "the proxy does not accept the token. Check TIMP_API_KEY";
  }
  if (!meaning) return undefined;
  return `${TIMP_FINAL_PREFIX}${meaning}. (${detail})`;
}

/** Extract approved model IDs from a TIMP market policy JSON string. */
export function policyModels(policyText: string): string[] {
  try {
    const parsed = JSON.parse(policyText) as { models?: unknown };
    if (parsed && typeof parsed.models === "object" && parsed.models !== null && !Array.isArray(parsed.models)) {
      return Object.keys(parsed.models as Record<string, unknown>);
    }
  } catch {}
  return [];
}

/** Models approved by TIMP_MARKET_POLICY, or by the bundled Base mainnet policy. */
export function approvedTimpModels(env: NodeJS.ProcessEnv = process.env): string[] {
  const path = setting("TIMP_MARKET_POLICY", env);
  if (path) {
    try {
      return policyModels(readFileSync(path, "utf8"));
    } catch {
      return [];
    }
  }
  return policyModels(TIMP_DEFAULT_MAINNET_POLICY_JSON);
}

export function defaultTimpModel(env: NodeJS.ProcessEnv = process.env): string {
  const approved = approvedTimpModels(env);
  return approved[0] ?? TIMP_DEFAULT_MODEL;
}

/** Write the bundled Base mainnet market policy to `<dir>/market-policy-8453.json` when missing or changed. */
export function ensureDefaultMainnetPolicy(dir: string): string {
  const path = join(dir, "market-policy-8453.json");
  let current: string | undefined;
  try {
    current = readFileSync(path, "utf8");
  } catch {}
  if (current !== TIMP_DEFAULT_MAINNET_POLICY_JSON) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, TIMP_DEFAULT_MAINNET_POLICY_JSON, { encoding: "utf8", mode: 0o600 });
  }
  return path;
}

/** Format integer token units (BigInt) with `decimals` places, showing `precision` decimal digits. */
export function formatUnits(amount: bigint, decimals: number, precision: number): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const raw = abs.toString().padStart(decimals + 1, "0");
  const split = raw.length - decimals;
  const whole = raw.slice(0, split);
  const frac = raw.slice(split, split + Math.min(precision, decimals));
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/** Format micro-USDC (6 decimals) with at least 2 decimal places, without rounding away small amounts. */
export function formatUsdcMicro(micro: bigint | number): string {
  const n = typeof micro === "bigint" ? micro : BigInt(Math.max(0, Math.trunc(micro)));
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0");
  const full = `${whole}.${frac}`;
  let keep = full.length;
  while (keep > full.length - 4 && full[keep - 1] === "0") keep -= 1;
  return full.slice(0, keep);
}

// ---------------------------------------------------------------------------
// PaidRequest: keeps an Idempotency-Key per unanswered request so retries
// never double-pay on-chain/channel inference.
// ---------------------------------------------------------------------------

interface UnansweredEntry {
  fingerprint: string;
  key: string;
  running: boolean;
}

const MAX_UNANSWERED = 256;

export class PaidRequestTracker {
  private readonly entries: UnansweredEntry[] = [];

  begin(sessionId: string | undefined, body: string): { key: string; answered: () => void; release: () => void } {
    const hash = createHash("sha256")
      .update(sessionId ? `1:${sessionId.length}:${sessionId}` : "0:")
      .update(body)
      .digest("hex");

    const existing = this.entries.find((e) => e.fingerprint === hash && !e.running);
    let entry: UnansweredEntry;
    if (existing) {
      existing.running = true;
      entry = existing;
    } else {
      const key = `freepi-${randomBytes(16).toString("hex")}`;
      if (this.entries.length >= MAX_UNANSWERED) {
        const dropIdx = this.entries.findIndex((e) => !e.running);
        if (dropIdx !== -1) this.entries.splice(dropIdx, 1);
      }
      entry = { fingerprint: hash, key, running: true };
      this.entries.push(entry);
    }

    let released = false;
    return {
      key: entry.key,
      answered: () => {
        const idx = this.entries.findIndex((e) => e.key === entry.key);
        if (idx !== -1) this.entries.splice(idx, 1);
        released = true;
      },
      release: () => {
        if (!released) {
          entry.running = false;
          released = true;
        }
      },
    };
  }
}
