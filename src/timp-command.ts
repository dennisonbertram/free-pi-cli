// TIMP CLI subcommands (`free-pi-cli timp ...`) and interactive TUI slash commands
// (`/timp`, `/private-setup`, `/proof`, `/keeper`).
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { readTimpBudgetUsd, readTimpRpcUrl, writeTimpBudgetUsd } from "./cli-config";
import { copyToClipboard } from "./clipboard";
import { getConfigPath } from "./paths";
import {
  defaultTimpModel,
  formatUnits,
  isValidEthAddress,
  networkOfChainId,
  redactRpcUrl,
  resolveContractAddress,
  resolveRpcUrl,
  setting,
  type TimpNetwork,
} from "./timp";
import {
  currentTimpProxyEndpoint,
  ensureTimpVerifierInstalled,
  findTimpBinary,
  hasNvattestBinary,
  type TimpProxyManager,
} from "./timp-proxy";
import { qrEncodeTerminal } from "./timp-qr";
import {
  fetchLatestBlock,
  fetchWalletBalances,
  jsonRpcCall,
  loadExistingWalletAddress,
  loadOrCreateWalletAddress,
  reclaimExpiredChannels,
  resolveActiveNetwork,
  transferUsdcOnChain,
  validateWithdrawDestination,
  type WalletBalances,
} from "./timp-wallet";

const NOT_RUNNING_HINT = "Freepi starts the local TIMP proxy automatically when you use a TIMP model.";

export const TIMP_CLI_HELP = `
Usage:
  free-pi-cli timp setup [--no-wait]      Install verifier, create/show Base wallet, QR code, and wait for funds
  free-pi-cli timp status                 Show wallet address, balances, verifier, and proxy health
  free-pi-cli timp add                    Show Base funding address and QR code (alias: fund)
  free-pi-cli timp proof                  Show verified TEE attestation and latest enclave receipt
  free-pi-cli timp limit [usd]            View or set deposit & daily spending limit in USD
  free-pi-cli timp reclaim                Reclaim expired TIMP payment channels back to your wallet
  free-pi-cli timp withdraw <0xDest>      Reclaim expired channels and transfer free USDC to <0xDest>
                                          (asks for confirmation in the terminal; use --dry-run to preview)
  free-pi-cli timp keeper                 Show TIMP settlement keeper status or recent Base channel events

Environment (all optional — defaults to Base mainnet):
  TIMP_PROXY_URL          Address of a proxy you run yourself (default: Freepi starts one)
  TIMP_API_KEY            Token of your own proxy
  TIMP_RPC_URL            RPC URL (default: https://base-rpc.publicnode.com)
  TIMP_EXPECTED_CHAIN_ID  8453 (Base, default) or 84532 (Base Sepolia)
  TIMP_CONTRACT_ADDRESS   Payment contract (defaults to Base mainnet DeliveryChannel)
  TIMP_PYTHON             Optional Python interpreter with \`timp\` / \`web3\` / \`eth_account\`
`.trim();

export interface TimpCommandEnv {
  home?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  manager?: TimpProxyManager;
  log?: (line: string) => void;
  error?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  isTty?: () => boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function normalizeTxHash(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed : `0x${trimmed}`;
}

function formatDurationSecs(secs: number): string {
  const d = Math.floor(secs / 86_400);
  const h = Math.floor((secs % 86_400) / 3_600);
  const m = Math.floor((secs % 3_600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function jsonStr(val: unknown, fallback = "n/a"): string {
  return typeof val === "string" && val.trim() ? val.trim() : fallback;
}

function jsonBigInt(val: unknown): bigint | undefined {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return BigInt(Math.trunc(val));
  if (typeof val === "string") {
    const t = val.trim();
    if (/^0x[0-9a-fA-F]+$/.test(t) || /^\d+$/.test(t)) return BigInt(t);
  }
  return undefined;
}

function formatUsdcField(
  obj: Record<string, unknown>,
  microKeys: readonly string[],
  usdcKeys: readonly string[],
  plainKeys: readonly string[],
): string {
  for (const k of microKeys) {
    const v = jsonBigInt(obj[k]);
    if (v !== undefined) return `${formatUnits(v, 6, 6)} USDC`;
  }
  for (const k of usdcKeys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return `${v.trim()} USDC`;
    if (typeof v === "number" && Number.isFinite(v)) return `${v.toFixed(6)} USDC`;
  }
  for (const k of plainKeys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return `${v.trim()} USDC`;
    const b = jsonBigInt(v);
    if (b !== undefined) return `${formatUnits(b, 6, 6)} USDC`;
    if (typeof v === "number" && Number.isFinite(v)) return `${v.toFixed(6)} USDC`;
  }
  return "n/a";
}

function asObjectList(parsed: Record<string, unknown>, listKey: string, altListKey: string, singleKey: string): Record<string, unknown>[] {
  for (const k of [listKey, altListKey]) {
    if (Array.isArray(parsed[k])) {
      return (parsed[k] as unknown[]).filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    }
  }
  const single = parsed[singleKey];
  if (single && typeof single === "object" && !Array.isArray(single)) return [single as Record<string, unknown>];
  return [];
}

async function fetchJsonAuth(
  url: string,
  token: string | undefined,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; json: Record<string, unknown> | undefined; raw: string }> {
  const headers: Record<string, string> = {};
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const raw = (await res.text()).trim();
  let json: Record<string, unknown> | undefined;
  try {
    const p = JSON.parse(raw) as unknown;
    if (p && typeof p === "object" && !Array.isArray(p)) json = p as Record<string, unknown>;
  } catch {}
  return { status: res.status, json, raw };
}

export function setTimpLimitText(
  raw: string,
  configPath: string = getConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const cleaned = raw.trim().replace(/^\$/, "").trim();
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0.000001 || parsed >= 1_000_000_000) {
    throw new Error(`Invalid limit "${raw}". Enter a finite USD amount of at least 0.000001 (e.g. 5 or 2.50).`);
  }
  if (!writeTimpBudgetUsd(configPath, parsed)) {
    throw new Error(`Could not write TIMP limit to ${configPath}`);
  }
  if (setting("TIMP_PROXY_URL", env)) {
    return `TIMP spending limit saved ($${cleaned} USD) for Freepi-managed proxies. Note: TIMP_PROXY_URL is set, so configure limits on your self-hosted proxy directly.`;
  }
  return `TIMP spending limit saved: $${cleaned} USD (deposit & daily limit). Takes effect on the next request.`;
}

export async function renderTimpStatusText(opts: TimpCommandEnv = {}): Promise<string> {
  const home = opts.home ?? homedir();
  const configPath = opts.configPath ?? getConfigPath();
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const savedRpc = readTimpRpcUrl(configPath);
  const rpcUrl = resolveRpcUrl(savedRpc, env);
  const rpcDisplay = redactRpcUrl(rpcUrl);
  const ep = currentTimpProxyEndpoint({ manager: opts.manager, home, configPath, env });
  const proxyRoot = ep.url.replace(/\/v1\/?$/, "");

  let net: TimpNetwork | undefined;
  let netErr: string | undefined;
  try {
    net = await resolveActiveNetwork(savedRpc, env, fetchImpl);
  } catch (err) {
    netErr = err instanceof Error ? err.message : String(err);
  }

  const lines: string[] = [];
  lines.push(`TIMP Status${net ? ` (${net.name})` : ""}`);
  if (net) {
    let contractLine: string;
    try {
      contractLine = resolveContractAddress(net, setting("TIMP_CONTRACT_ADDRESS", env));
    } catch (err) {
      contractLine = `not set (${err instanceof Error ? err.message : String(err)})`;
    }
    lines.push(`  Contract:     ${contractLine}`);
  }

  const timpBin = findTimpBinary(home, env);
  if (timpBin) {
    const nv = hasNvattestBinary(timpBin, home, env) ? " + nvattest" : " (nvattest missing)";
    lines.push(`  Verifier:     installed (${timpBin}${nv})`);
  } else {
    lines.push("  Verifier:     not installed (run `/private-setup` or `free-pi-cli timp setup`)");
  }

  const externalProxy = Boolean(setting("TIMP_PROXY_URL", env));
  const budget = setting("TIMP_BUDGET_USD", env) ?? readTimpBudgetUsd(configPath) ?? "1.00 (default)";
  lines.push(
    externalProxy
      ? `  Spend limit:  managed by external TIMP_PROXY_URL (local saved: $${budget} USD)`
      : `  Spend limit:  $${budget} USD`,
  );

  try {
    const wallet = loadExistingWalletAddress(home);
    if (!wallet) {
      lines.push("  Wallet:       not initialized (run `/private-setup` or `/timp add`)");
    } else {
      lines.push(`  Wallet key:   ${wallet.keyPath}`);
      lines.push(`  Address:      ${wallet.address}`);
      if (net) {
        try {
          const bal = await fetchWalletBalances(rpcUrl, wallet.address, net, fetchImpl);
          lines.push(`  RPC:          ${rpcDisplay}`);
          lines.push(`  Balances:     ${formatUnits(bal.ethWei, 18, 6)} ETH  |  ${formatUnits(bal.usdcUnits, 6, 6)} USDC`);
        } catch (err) {
          lines.push(`  Balances:     RPC unavailable (${err instanceof Error ? err.message : String(err)})`);
        }
      } else if (netErr) {
        lines.push(`  Network:      unknown (${netErr})`);
      }
    }
  } catch (err) {
    lines.push(`  Wallet:       error (${err instanceof Error ? err.message : String(err)})`);
  }

  lines.push(`  Proxy URL:    ${ep.url}`);
  try {
    const { status, json, raw } = await fetchJsonAuth(`${proxyRoot}/healthz`, ep.token, 3_000, fetchImpl);
    if (status >= 200 && status < 300) {
      const st = json ? jsonStr(json.status, "ok") : "ok";
      lines.push(`  Proxy health: RUNNING (${st})`);
      if (json?.model) lines.push(`  Model:        ${String(json.model)}`);
      if (json?.channel_id) lines.push(`  Channel:      ${String(json.channel_id)}`);
      if (!json && raw) lines.push(`  Response:     ${raw}`);
      try {
        const modelsRes = await fetchJsonAuth(`${ep.url}/models`, ep.token, 3_000, fetchImpl);
        const data = modelsRes.json?.data;
        if (modelsRes.status >= 200 && modelsRes.status < 300 && Array.isArray(data)) {
          const ids = data
            .map((m) => (m && typeof m === "object" ? (m as { id?: unknown }).id : undefined))
            .filter((id): id is string => typeof id === "string");
          if (ids.length > 0) lines.push(`  Models:       ${ids.join(", ")}`);
        }
      } catch {}
    } else {
      lines.push(`  Proxy health: UNHEALTHY (HTTP ${status}: ${raw.slice(0, 120)})`);
    }
  } catch {
    lines.push(`  Proxy health: NOT RUNNING (${proxyRoot}/healthz)`);
    const problem = opts.manager?.getProblem();
    lines.push(`  ${problem ?? NOT_RUNNING_HINT}`);
  }

  return lines.join("\n");
}

export async function renderTimpFundingText(
  installVerifier: boolean,
  opts: TimpCommandEnv = {},
): Promise<{ text: string; address?: string; funded: boolean; verifierOk: boolean; network?: TimpNetwork }> {
  const home = opts.home ?? homedir();
  const configPath = opts.configPath ?? getConfigPath();
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let verifierBin: string | undefined;
  let verifierErr: string | undefined;
  if (installVerifier) {
    try {
      verifierBin = await ensureTimpVerifierInstalled({ home, env });
    } catch (err) {
      verifierErr = err instanceof Error ? err.message : String(err);
    }
  } else {
    verifierBin = findTimpBinary(home, env);
  }
  const verifierOk = Boolean(verifierBin && hasNvattestBinary(verifierBin, home, env));

  const savedRpc = readTimpRpcUrl(configPath);
  const rpcUrl = resolveRpcUrl(savedRpc, env);
  let net: TimpNetwork | undefined;
  let netErr: string | undefined;
  try {
    net = await resolveActiveNetwork(savedRpc, env, fetchImpl);
  } catch (err) {
    netErr = err instanceof Error ? err.message : String(err);
  }

  const wallet = loadOrCreateWalletAddress(home);
  const lines: string[] = [];
  lines.push(`TIMP Wallet Funding${net ? ` (${net.name})` : ""}`);
  lines.push(`  ${wallet.created ? "Created key:" : "Wallet key: "} ${wallet.keyPath}`);
  lines.push(`  Address:     ${wallet.address}`);
  if (net) {
    lines.push(`  BaseScan:    ${net.explorer}/address/${wallet.address}`);
    lines.push(`  USDC (${net.chainId}): ${net.usdc}`);
  } else {
    lines.push(`  Do not fund this wallet yet, the network is unknown: ${netErr}`);
    return { text: lines.join("\n"), address: wallet.address, funded: false, verifierOk, network: undefined };
  }

  lines.push("");
  try {
    for (const qrLine of qrEncodeTerminal(wallet.address).split("\n")) {
      lines.push(`  ${qrLine}`);
    }
  } catch (err) {
    lines.push(`  (Could not render QR code: ${err instanceof Error ? err.message : String(err)})`);
  }

  lines.push("");
  let funded = false;
  try {
    const bal = await fetchWalletBalances(rpcUrl, wallet.address, net, fetchImpl);
    lines.push(`  Balances:    ${formatUnits(bal.ethWei, 18, 6)} ETH  |  ${formatUnits(bal.usdcUnits, 6, 6)} USDC`);
    funded = bal.ethWei > 0n && bal.usdcUnits > 0n;
  } catch (err) {
    lines.push(`  Balances:    unavailable (${err instanceof Error ? err.message : String(err)})`);
  }

  if (verifierBin && verifierOk) {
    lines.push(`  Verifier:    installed (${verifierBin})`);
  } else if (verifierErr) {
    lines.push(`  Verifier:    install failed (${verifierErr})`);
  } else {
    lines.push("  Verifier:    not installed (run `/private-setup` or `free-pi-cli timp setup`)");
  }

  lines.push(
    `  Suggested:   $1–$5 USDC + ~$0.05 ${net.name} ETH for gas, then pick a TIMP model in /model (${defaultTimpModel(env)})`,
  );
  return { text: lines.join("\n"), address: wallet.address, funded, verifierOk, network: net };
}

export async function renderTimpProofText(opts: TimpCommandEnv = {}): Promise<{ ok: boolean; running: boolean; text: string }> {
  const home = opts.home ?? homedir();
  const configPath = opts.configPath ?? getConfigPath();
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const ep = currentTimpProxyEndpoint({ manager: opts.manager, home, configPath, env });
  const proxyRoot = ep.url.replace(/\/v1\/?$/, "");
  const proofUrl = `${proxyRoot}/timp/proof`;

  let status: number;
  let parsed: Record<string, unknown> | undefined;
  let raw: string;
  try {
    ({ status, json: parsed, raw } = await fetchJsonAuth(proofUrl, ep.token, 4_000, fetchImpl));
  } catch (err) {
    return {
      ok: false,
      running: false,
      text: `TIMP Proof unavailable (proxy not running)\n  Could not reach ${proofUrl}: ${err instanceof Error ? err.message : String(err)}\n  ${NOT_RUNNING_HINT}`,
    };
  }

  if (status === 404) {
    return {
      ok: false,
      running: true,
      text: `TIMP Proof endpoint not found\n  ${proxyRoot} returned HTTP 404 for /timp/proof.`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      ok: false,
      running: true,
      text: `TIMP Proof authentication failed (HTTP ${status})\n  Check that TIMP_API_KEY matches the proxy's bearer token.`,
    };
  }
  if (status < 200 || status >= 300 || !parsed) {
    return {
      ok: false,
      running: true,
      text: `TIMP Proof request failed (HTTP ${status}): ${raw || "(empty body)"}`,
    };
  }

  const lines: string[] = ["TIMP Cryptographic Proof"];
  const providers = asObjectList(parsed, "providers", "pinned_providers", "provider");
  const verifiedProvider = providers.some(
    (p) => jsonStr(p.trust_level, "") === "verified_dcap_v4" && p.policy_current === true,
  );
  const receipt = parsed.last_receipt && typeof parsed.last_receipt === "object"
    ? (parsed.last_receipt as Record<string, unknown>)
    : undefined;
  const hasReceipt = Boolean(receipt && jsonStr(receipt.witness_sig, "") && jsonStr(receipt.job_id, ""));

  if (verifiedProvider && hasReceipt) {
    lines.push("  ✓ Last answer came from a hardware-verified confidential machine.");
  } else if (verifiedProvider) {
    lines.push("  ✓ Confidential machine hardware-verified (no answer sent yet).");
  } else {
    lines.push("  ⚠ Hardware attestation not yet verified.");
  }

  const buyer = jsonStr(parsed.buyer_address ?? parsed.buyer);
  const chainNum = typeof parsed.chain_id === "number" ? parsed.chain_id : undefined;
  let net = chainNum !== undefined ? networkOfChainId(chainNum) : undefined;
  if (!net) {
    try {
      net = await resolveActiveNetwork(readTimpRpcUrl(configPath), env, fetchImpl);
    } catch {}
  }
  const chainLabel = net ? `${net.chainId} (${net.name})` : chainNum !== undefined ? String(chainNum) : "n/a";
  const contractAddr = jsonStr(
    parsed.contract_address ?? parsed.delivery_channel ?? parsed.contract,
    net?.defaultContract ?? "n/a",
  );
  lines.push(`  Buyer:           ${buyer}`);
  lines.push(`  Chain ID:        ${chainLabel}`);
  lines.push(`  DeliveryChannel: ${contractAddr}`);
  if (net && contractAddr !== "n/a") {
    lines.push(`  BaseScan:        ${net.explorer}/address/${contractAddr}`);
  }

  lines.push("\nPinned TEE Provider(s)");
  if (providers.length === 0) {
    lines.push("  (none reported)");
  } else {
    providers.forEach((p, idx) => {
      if (idx > 0) lines.push("");
      lines.push(`  Provider:        ${jsonStr(p.provider_id, "unknown")}  [trust: ${jsonStr(p.trust_level)}]`);
      lines.push(`  URL:             ${jsonStr(p.url)}`);
      lines.push(`  MRTD:            ${jsonStr(p.expected_mrtd)}`);
      lines.push(`  RTMR3:           ${jsonStr(p.expected_rtmr3)}`);
      lines.push(`  Meter address:   ${jsonStr(p.expected_meter_address)}`);
      lines.push(`  TLS pubkey pin:  ${jsonStr(p.tls_pubkey_sha256 ?? p.expected_tls_pubkey_sha256)}`);
    });
  }

  const channels = asObjectList(parsed, "channels", "active_channels", "channel");
  lines.push("\nActive Channel(s)");
  if (channels.length === 0) {
    lines.push("  (no active channels)");
  } else {
    for (const ch of channels) {
      const deposit = formatUsdcField(ch, ["deposit_micro_usdc", "deposited_micro_usdc"], ["deposit_usdc", "deposited_usdc"], ["deposit", "deposited"]);
      const reserved = formatUsdcField(ch, ["reserved_micro_usdc"], ["reserved_usdc"], ["reserved"]);
      const spent = formatUsdcField(ch, ["spent_micro_usdc"], ["spent_usdc"], ["spent"]);
      const remaining = formatUsdcField(ch, ["remaining_micro_usdc"], ["remaining_usdc"], ["remaining"]);
      lines.push(`  Channel ID:      ${jsonStr(ch.channel_id)}`);
      lines.push(
        remaining === "n/a"
          ? `  Balance:         deposit ${deposit}  |  reserved ${reserved}  |  spent ${spent}`
          : `  Balance:         deposit ${deposit}  |  reserved ${reserved}  |  spent ${spent}  |  remaining ${remaining}`,
      );
    }
  }

  lines.push("\nLatest Verified Receipt");
  if (receipt) {
    const micro = jsonBigInt(receipt.actual_charge_micro_usdc);
    const charge = micro !== undefined ? `${micro} micro-USDC ($${formatUnits(micro, 6, 6)})` : "n/a";
    lines.push(`  Job ID:          ${jsonStr(receipt.job_id)}`);
    lines.push(`  Model:           ${jsonStr(receipt.model)}`);
    lines.push(`  Actual charge:   ${charge}`);
    lines.push(`  Witness sig:     ${jsonStr(receipt.witness_sig)}`);
  } else {
    lines.push("  (no verified receipt yet — run an inference prompt first)");
  }

  return { ok: true, running: true, text: lines.join("\n") };
}

export async function renderTimpKeeperText(opts: TimpCommandEnv = {}): Promise<string> {
  const configPath = opts.configPath ?? getConfigPath();
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const keeperUrlRaw = setting("TIMP_KEEPER_STATUS_URL", env);
  if (keeperUrlRaw) {
    const trimmed = keeperUrlRaw.replace(/\/+$/, "");
    const statusUrl = trimmed.endsWith("/api/status") ? trimmed : `${trimmed}/api/status`;
    const lines = ["TIMP Settlement Keeper", `  Endpoint:        ${statusUrl}`];
    try {
      const { status, json, raw } = await fetchJsonAuth(statusUrl, undefined, 5_000, fetchImpl);
      if (status >= 200 && status < 300 && json) {
        lines.push(`  Status:          ${jsonStr(json.status, "unknown")}`);
        if (typeof json.uptime_seconds === "number") lines.push(`  Uptime:          ${formatDurationSecs(json.uptime_seconds)}`);
        if (typeof json.keeper_address === "string") lines.push(`  Keeper address:  ${json.keeper_address}`);
        const metrics = (json.metrics && typeof json.metrics === "object" ? json.metrics : json) as Record<string, unknown>;
        lines.push(`  Batches settled: ${jsonBigInt(metrics.batches_settled) ?? 0n}`);
        lines.push(`  Jobs settled:    ${jsonBigInt(metrics.jobs_settled) ?? 0n}`);
        const totalMicro = jsonBigInt(metrics.total_charge_micro_usdc) ?? 0n;
        lines.push(`  Total settled:   $${formatUnits(totalMicro, 6, 6)} USDC`);
        if (typeof metrics.last_error === "string" && metrics.last_error) {
          lines.push(`  Last error:      ${metrics.last_error}`);
        }
      } else {
        lines.push(`  HTTP ${status}: ${raw.slice(0, 160)}`);
      }
    } catch (err) {
      lines.push(`  Unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    return lines.join("\n");
  }

  const savedRpc = readTimpRpcUrl(configPath);
  const rpcUrl = resolveRpcUrl(savedRpc, env);
  const lines = ["TIMP Settlement Keeper", `  RPC:             ${redactRpcUrl(rpcUrl)}`];
  try {
    const net = await resolveActiveNetwork(savedRpc, env, fetchImpl);
    const contractAddr = resolveContractAddress(net, setting("TIMP_CONTRACT_ADDRESS", env));
    lines[0] = `TIMP Settlement Keeper (${net.name})`;
    lines.push(`  DeliveryChannel: ${contractAddr}`);
    const block = await fetchLatestBlock(rpcUrl, fetchImpl);
    lines.push(`  Latest block:    ${block}`);
    const code = await jsonRpcCall(rpcUrl, "eth_getCode", [contractAddr, "latest"], fetchImpl);
    if (typeof code === "string" && code.length > 2) {
      lines.push(`  Contract status: deployed & active on ${net.name}`);
    }
    const fromBlock = block > 2_000n ? block - 2_000n : 0n;
    try {
      const logs = await jsonRpcCall(
        rpcUrl,
        "eth_getLogs",
        [{ address: contractAddr, fromBlock: `0x${fromBlock.toString(16)}`, toBlock: "latest" }],
        fetchImpl,
      );
      if (Array.isArray(logs)) {
        const seen: string[] = [];
        for (let i = logs.length - 1; i >= 0 && seen.length < 3; i--) {
          const tx = (logs[i] as { transactionHash?: unknown })?.transactionHash;
          if (typeof tx === "string") {
            const norm = normalizeTxHash(tx);
            if (!seen.includes(norm)) seen.push(norm);
          }
        }
        if (seen.length > 0) {
          lines.push("  Recent contract txs (last ~2000 blocks):");
          for (const tx of seen) lines.push(`    ${net.explorer}/tx/${tx}`);
        }
      }
    } catch {}
    lines.push(`  BaseScan Events: ${net.explorer}/address/${contractAddr}#events`);
  } catch (err) {
    lines.push(`  Unavailable:     ${err instanceof Error ? err.message : String(err)}`);
  }
  return lines.join("\n");
}

export async function renderTuiWithdrawText(rest: string, opts: TimpCommandEnv = {}): Promise<string> {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  let dest: string | undefined;
  let confirmed = false;
  for (const tok of tokens) {
    if (tok === "--confirm") confirmed = true;
    else if (tok === "--dry-run") confirmed = false;
    else if (!tok.startsWith("-") && !dest) dest = tok;
    else throw new Error(`Unexpected argument "${tok}". Usage: /timp withdraw <0xDestination> [--confirm]`);
  }
  if (!dest) throw new Error("Usage: /timp withdraw <0xDestination> [--confirm]");

  const home = opts.home ?? homedir();
  const configPath = opts.configPath ?? getConfigPath();
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const wallet = loadExistingWalletAddress(home);
  if (!wallet) throw new Error("No TIMP wallet found. Run `/private-setup` or `/timp add` first.");
  const savedRpc = readTimpRpcUrl(configPath);
  const rpcUrl = resolveRpcUrl(savedRpc, env);
  const net = await resolveActiveNetwork(savedRpc, env, fetchImpl);
  validateWithdrawDestination(dest, net);

  const bal = await fetchWalletBalances(rpcUrl, wallet.address, net, fetchImpl);
  const lines = [
    `TIMP Withdraw (${net.name})`,
    `  From:        ${wallet.address} (${wallet.keyPath})`,
    `  Destination: ${dest}`,
    `  Balances:    ${formatUnits(bal.ethWei, 18, 6)} ETH  |  ${formatUnits(bal.usdcUnits, 6, 6)} USDC`,
  ];

  if (!confirmed) {
    lines.push("  Mode:        preview (no transaction sent)");
    lines.push("  Note:        Reclaims expired channels first, then sweeps ALL free USDC (pre-reclaim free balance shown above; ETH stays for gas; active deposits unlock after ~2 hours).");
    lines.push("  To reclaim expired channels and sweep all free USDC to this address, run:");
    lines.push(`    /timp withdraw ${dest} --confirm`);
    return lines.join("\n");
  }

  if (bal.ethWei === 0n) {
    throw new Error(`Cannot withdraw: wallet ${wallet.address} has 0 ${net.name} ETH for gas.`);
  }

  const timpBin = findTimpBinary(home, env);
  try {
    const rec = await reclaimExpiredChannels({ rpcUrl, network: net, timpBin, home, env, fetchImpl });
    lines.push(`  Reclaim:     ${rec.message}`);
  } catch (err) {
    lines.push(`  Reclaim:     warning (${err instanceof Error ? err.message : String(err)})`);
  }

  const afterBal = await fetchWalletBalances(rpcUrl, wallet.address, net, fetchImpl);
  if (afterBal.usdcUnits === 0n) {
    lines.push("  No free USDC to send.");
    return lines.join("\n");
  }

  const res = await transferUsdcOnChain({
    rpcUrl,
    network: net,
    destination: dest,
    amountUnits: afterBal.usdcUnits,
    timpBin,
    home,
    env,
    fetchImpl,
  });

  if (res.status === "REVERTED") {
    throw new Error(`USDC transfer reverted in block ${res.detail} (${res.txHash})`);
  }
  const amountStr = formatUnits(afterBal.usdcUnits, 6, 6);
  if (res.status === "CONFIRMED") {
    lines.push(`  Sent:        ${amountStr} USDC -> ${dest} (block ${res.detail})`);
  } else {
    lines.push(`  Submitted:   ${amountStr} USDC -> ${dest} (${res.detail || res.status})`);
  }
  lines.push(`  Tx:          ${net.explorer}/tx/${res.txHash}`);
  return lines.join("\n");
}

/** Interactive TUI handler for `/timp [setup|status|add|limit|proof|reclaim|withdraw|keeper]`. */
export async function handleTuiTimpCommand(
  args: string,
  opts: TimpCommandEnv = {},
): Promise<{ text: string; type: "info" | "warning" | "error" }> {
  const trimmed = args.trim();
  const space = trimmed.indexOf(" ");
  const cmd = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const rest = space === -1 ? "" : trimmed.slice(space + 1).trim();

  try {
    switch (cmd) {
      case "":
      case "status":
        return { text: await renderTimpStatusText(opts), type: "info" };
      case "setup": {
        const res = await renderTimpFundingText(true, opts);
        return { text: res.text, type: res.verifierOk ? "info" : "warning" };
      }
      case "add":
      case "fund":
      case "qr": {
        const res = await renderTimpFundingText(false, opts);
        if (res.address) copyToClipboard(res.address);
        return { text: res.text, type: "info" };
      }
      case "proof": {
        const res = await renderTimpProofText(opts);
        return { text: res.text, type: res.ok ? "info" : "warning" };
      }
      case "keeper":
        return { text: await renderTimpKeeperText(opts), type: "info" };
      case "limit": {
        const configPath = opts.configPath ?? getConfigPath();
        if (!rest) {
          const current = readTimpBudgetUsd(configPath) ?? "1.00 (default)";
          return {
            text: `TIMP Spending Limit\n  Current limit: $${current} USD\n  Change with:   /timp limit 5`,
            type: "info",
          };
        }
        return { text: `TIMP Spending Limit\n  ${setTimpLimitText(rest, configPath, opts.env)}`, type: "info" };
      }
      case "reclaim": {
        const home = opts.home ?? homedir();
        const configPath = opts.configPath ?? getConfigPath();
        const env = opts.env ?? process.env;
        const fetchImpl = opts.fetchImpl ?? fetch;
        const savedRpc = readTimpRpcUrl(configPath);
        const rpcUrl = resolveRpcUrl(savedRpc, env);
        const net = await resolveActiveNetwork(savedRpc, env, fetchImpl);
        const rec = await reclaimExpiredChannels({
          rpcUrl,
          network: net,
          timpBin: findTimpBinary(home, env),
          home,
          env,
          fetchImpl,
        });
        if (rec.kind === "ERR") return { text: `TIMP Reclaim (${net.name})\n  ${rec.message}`, type: "error" };
        return { text: `TIMP Reclaim (${net.name})\n  ${rec.message}`, type: "info" };
      }
      case "withdraw":
        return { text: await renderTuiWithdrawText(rest, opts), type: "info" };
      default:
        return {
          text: `Unknown /timp subcommand "${cmd}".\n  Usage: /timp [setup | status | add | limit <usd> | proof | reclaim | withdraw <0xDest> | keeper]`,
          type: "warning",
        };
    }
  } catch (err) {
    return { text: `TIMP error: ${err instanceof Error ? err.message : String(err)}`, type: "error" };
  }
}

/** CLI dispatcher for `free-pi-cli timp <subcommand>` (runs before Freepi login/consent). */
export async function runTimpCli(args: readonly string[], opts: TimpCommandEnv = {}): Promise<number> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const error = opts.error ?? ((line: string) => console.error(line));
  const sleep = opts.sleep ?? defaultSleep;
  const isTty = opts.isTty ?? (() => Boolean(process.stdin.isTTY && process.stdout.isTTY));

  const sub = (args[0] ?? "").toLowerCase();
  const rest = args.slice(1);

  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    log(TIMP_CLI_HELP);
    return 0;
  }

  try {
    switch (sub) {
      case "status":
        log(await renderTimpStatusText(opts));
        return 0;
      case "proof": {
        const res = await renderTimpProofText(opts);
        log(res.text);
        return res.ok ? 0 : 1;
      }
      case "keeper":
        log(await renderTimpKeeperText(opts));
        return 0;
      case "limit": {
        const configPath = opts.configPath ?? getConfigPath();
        if (rest.length === 0) {
          const current = readTimpBudgetUsd(configPath) ?? "1.00 (default)";
          log(`TIMP spending limit: $${current} USD`);
          log("Set a new limit with: free-pi-cli timp limit <usd>  (e.g. free-pi-cli timp limit 5)");
          return 0;
        }
        log(setTimpLimitText(rest[0]!, configPath, opts.env));
        return 0;
      }
      case "reclaim": {
        const home = opts.home ?? homedir();
        const configPath = opts.configPath ?? getConfigPath();
        const env = opts.env ?? process.env;
        const fetchImpl = opts.fetchImpl ?? fetch;
        const savedRpc = readTimpRpcUrl(configPath);
        const rpcUrl = resolveRpcUrl(savedRpc, env);
        const net = await resolveActiveNetwork(savedRpc, env, fetchImpl);
        const rec = await reclaimExpiredChannels({
          rpcUrl,
          network: net,
          timpBin: findTimpBinary(home, env),
          home,
          env,
          fetchImpl,
        });
        log(`TIMP Reclaim (${net.name})\n  ${rec.message}`);
        return rec.kind === "ERR" ? 1 : 0;
      }
      case "setup":
      case "add":
      case "fund": {
        const installVerifier = sub === "setup";
        const noWait = !installVerifier || rest.includes("--no-wait");
        const res = await renderTimpFundingText(installVerifier, opts);
        log(res.text);
        if (installVerifier && !res.verifierOk) return 1;
        if (installVerifier && res.verifierOk && !res.funded && !noWait && isTty() && res.address && res.network) {
          const savedRpc = readTimpRpcUrl(opts.configPath ?? getConfigPath());
          const rpcUrl = resolveRpcUrl(savedRpc, opts.env ?? process.env);
          log(`\nWaiting for USDC + ETH on ${res.network.name} (checking every 5s; Ctrl+C to stop)...`);
          while (true) {
            await sleep(5_000);
            try {
              const bal: WalletBalances = await fetchWalletBalances(rpcUrl, res.address, res.network, opts.fetchImpl);
              if (bal.ethWei > 0n && bal.usdcUnits > 0n) {
                log(`Received: ${formatUnits(bal.ethWei, 18, 6)} ETH | ${formatUnits(bal.usdcUnits, 6, 6)} USDC`);
                log(`\nReady! Run \`free-pi-cli --timp\` (or select ${defaultTimpModel(opts.env)} in /model).`);
                return 0;
              }
            } catch {}
          }
        }
        if (installVerifier && res.verifierOk && res.funded) {
          log(`\nReady! Run \`free-pi-cli --timp\` (or select ${defaultTimpModel(opts.env)} in /model).`);
        }
        return 0;
      }
      case "withdraw": {
        const dryRun = rest.includes("--dry-run");
        const dest = rest.find((a) => !a.startsWith("-"));
        if (!dest) {
          error("Usage: free-pi-cli timp withdraw <0xDestination> [--dry-run]");
          return 1;
        }
        if (!isValidEthAddress(dest)) {
          error(`Invalid Ethereum destination address "${dest}" (expected 0x followed by 40 hex characters)`);
          return 1;
        }
        if (!dryRun) {
          const env = opts.env ?? process.env;
          if (env.PI_CODING_AGENT || !isTty()) {
            error(
              "`free-pi-cli timp withdraw` moves money and needs your confirmation. Run it yourself in an interactive terminal, outside the agent.",
            );
            return 1;
          }
          const preview = await renderTuiWithdrawText(`${dest} --dry-run`, opts);
          log(preview);
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            const answer = (await rl.question('\nThis cannot be undone. Type "withdraw" to send it: ')).trim();
            if (answer !== "withdraw") {
              log("Cancelled. Nothing was sent.");
              return 1;
            }
          } finally {
            rl.close();
          }
        }
        const out = await renderTuiWithdrawText(`${dest} ${dryRun ? "--dry-run" : "--confirm"}`, opts);
        log(out);
        return 0;
      }
      default:
        error(`Unknown timp subcommand "${sub}". Run \`free-pi-cli timp --help\` for usage.`);
        return 1;
    }
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
