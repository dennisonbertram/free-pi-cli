// TIMP local Base wallet management, pure-Node secp256k1 + Keccak-256 address
// derivation, migration from BloodType/Typo wallets, Base JSON-RPC balance/contract
// queries, channel reclaim, and guarded USDC withdrawals.
//
// Security invariants:
//   - Wallet private keys live in ~/.free-pi/timp/wallet.key (0600, dir 0700).
//   - Private keys are NEVER printed, logged, or passed on CLI argv (stdin only).
//   - RPC URLs are redacted to scheme://host in every user-facing message/error.
//   - Withdrawals verify chain_id, EIP-55 checksum, non-zero/non-USDC destination,
//     and lock ~/.timp/wallet.db.lock around transfers.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertChainMatch,
  chooseNetwork,
  isValidEthAddress,
  redactRpcUrl,
  resolveContractAddress,
  resolveRpcUrl,
  setting,
  type TimpNetwork,
} from "./timp";

// ---------------------------------------------------------------------------
// Minimal pure-JS Keccak-256 (Ethereum / EIP-55, padding 0x01, NOT NIST SHA3)
// ---------------------------------------------------------------------------

const KECCAK_RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const KECCAK_ROTC = [
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
  27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];

const KECCAK_PILN = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
  15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

const MASK64 = 0xffffffffffffffffn;

function rotl64(x: bigint, n: number): bigint {
  return ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64;
}

function keccakF1600(st: BigUint64Array): void {
  const bc = new BigUint64Array(5);
  for (let round = 0; round < 24; round++) {
    for (let i = 0; i < 5; i++) {
      bc[i] = st[i]! ^ st[i + 5]! ^ st[i + 10]! ^ st[i + 15]! ^ st[i + 20]!;
    }
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5]! ^ rotl64(bc[(i + 1) % 5]!, 1);
      for (let j = 0; j < 25; j += 5) st[j + i] = (st[j + i]! ^ t) & MASK64;
    }
    let t = st[1]!;
    for (let i = 0; i < 24; i++) {
      const j = KECCAK_PILN[i]!;
      bc[0] = st[j]!;
      st[j] = rotl64(t, KECCAK_ROTC[i]!);
      t = bc[0]!;
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i]!;
      for (let i = 0; i < 5; i++) {
        st[j + i] = (bc[i]! ^ (~bc[(i + 1) % 5]! & bc[(i + 2) % 5]!)) & MASK64;
      }
    }
    st[0] = (st[0]! ^ KECCAK_RC[round]!) & MASK64;
  }
}

export function keccak256(input: Uint8Array): Buffer {
  const rate = 136; // (1600 - 512) / 8
  const st = new BigUint64Array(25);
  const block = new Uint8Array(rate);
  let pos = 0;

  const absorb = (buf: Uint8Array) => {
    const view = new DataView(buf.buffer, buf.byteOffset, rate);
    for (let i = 0; i < rate / 8; i++) {
      st[i] = (st[i]! ^ view.getBigUint64(i * 8, true)) & MASK64;
    }
    keccakF1600(st);
  };

  for (let i = 0; i < input.length; i++) {
    block[pos++] = input[i]!;
    if (pos === rate) {
      absorb(block);
      pos = 0;
    }
  }
  block.fill(0, pos);
  block[pos] = 0x01;
  block[rate - 1]! |= 0x80;
  absorb(block);

  const out = Buffer.alloc(32);
  const outView = new DataView(out.buffer, out.byteOffset, 32);
  for (let i = 0; i < 4; i++) {
    outView.setBigUint64(i * 8, st[i]!, true);
  }
  return out;
}

/** Convert a 40-hex Ethereum address (with or without 0x) into EIP-55 checksummed 0x format. */
export function toChecksumAddress(addr: string): string {
  const hex = addr.trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hex)) {
    throw new Error(`Invalid Ethereum address "${addr}"`);
  }
  const hashHex = keccak256(Buffer.from(hex, "ascii")).toString("hex");
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const ch = hex[i]!;
    out += parseInt(hashHex[i]!, 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

/** True if `addr` is all-lowercase, all-uppercase, or has a valid EIP-55 checksum. */
export function isValidChecksumOrUniformAddress(addr: string): boolean {
  const trimmed = addr.trim();
  if (!isValidEthAddress(trimmed)) return false;
  const hex = trimmed.slice(2);
  if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) return true;
  return toChecksumAddress(trimmed) === trimmed;
}

/** Normalize and validate a 32-byte hex private key into lowercase `0x...` form. */
export function normalizePrivateKey(raw: string): string {
  const hex = raw.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("Invalid wallet private key (expected 64 hex characters)");
  }
  return `0x${hex.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Minimal pure-BigInt secp256k1 public key derivation (works on Node & Bun/BoringSSL)
// ---------------------------------------------------------------------------

const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP256K1_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

type CurvePoint = [bigint, bigint] | null;

function modP(a: bigint): bigint {
  const r = a % SECP256K1_P;
  return r >= 0n ? r : r + SECP256K1_P;
}

function modInvP(a: bigint): bigint {
  let t = 0n;
  let newT = 1n;
  let r = SECP256K1_P;
  let newR = modP(a);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r !== 1n) throw new Error("secp256k1 modular inverse failed");
  return modP(t);
}

function secp256k1Add(p1: CurvePoint, p2: CurvePoint): CurvePoint {
  if (p1 === null) return p2;
  if (p2 === null) return p1;
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  if (x1 === x2) {
    if (modP(y1 + y2) === 0n) return null;
    const lam = modP(3n * x1 * x1 * modInvP(2n * y1));
    const x3 = modP(lam * lam - 2n * x1);
    const y3 = modP(lam * (x1 - x3) - y1);
    return [x3, y3];
  }
  const lam = modP((y2 - y1) * modInvP(x2 - x1));
  const x3 = modP(lam * lam - x1 - x2);
  const y3 = modP(lam * (x1 - x3) - y1);
  return [x3, y3];
}

function secp256k1PublicKey64(privateKeyHex: string): Buffer {
  const k = BigInt(privateKeyHex);
  if (k <= 0n || k >= SECP256K1_N) {
    throw new Error("Invalid secp256k1 private key scalar");
  }
  let result: CurvePoint = null;
  let addend: CurvePoint = [SECP256K1_GX, SECP256K1_GY];
  let n = k;
  while (n > 0n) {
    if ((n & 1n) === 1n) result = secp256k1Add(result, addend);
    addend = secp256k1Add(addend, addend);
    n >>= 1n;
  }
  if (!result) throw new Error("secp256k1 point at infinity");
  const xHex = result[0].toString(16).padStart(64, "0");
  const yHex = result[1].toString(16).padStart(64, "0");
  return Buffer.from(xHex + yHex, "hex");
}

/** Derive the EIP-55 checksummed Ethereum address from a 32-byte secp256k1 private key (works on Node & Bun). */
export function deriveAddressFromPrivateKey(privateKeyHex: string): string {
  const normalized = normalizePrivateKey(privateKeyHex);
  const pub64 = secp256k1PublicKey64(normalized);
  const hash = keccak256(pub64);
  return toChecksumAddress(hash.subarray(12).toString("hex"));
}

// ---------------------------------------------------------------------------
// Wallet file storage & migration (~/.free-pi/timp/wallet.key, 0600)
// ---------------------------------------------------------------------------

export function timpWalletDir(home: string = homedir()): string {
  return join(home, ".free-pi", "timp");
}

export function timpWalletKeyPath(home: string = homedir()): string {
  return join(timpWalletDir(home), "wallet.key");
}

export function timpWalletAddrPath(home: string = homedir()): string {
  return join(timpWalletDir(home), "wallet.addr");
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeOwnerOnly(path: string, content: string | Buffer, exclusive: boolean): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { chmodSync(dirname(path), 0o700); } catch {}
  }
  const flags = exclusive ? "wx" : "w";
  const fd = openSync(path, flags, 0o600);
  try {
    if (typeof content === "string") writeSync(fd, content);
    else writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  if (process.platform !== "win32") {
    try { chmodSync(path, 0o600); } catch {}
  }
}

function readCachedWalletAddr(keyBytes: Buffer, home: string): string | undefined {
  const addrPath = timpWalletAddrPath(home);
  if (!existsSync(addrPath)) return undefined;
  try {
    const parts = readFileSync(addrPath, "utf8").trim().split(/\s+/);
    if (parts.length !== 2) return undefined;
    const [addr, storedHash] = parts as [string, string];
    const expectedHash = sha256Hex(keyBytes);
    if (isValidEthAddress(addr) && storedHash.length === 64 && storedHash.toLowerCase() === expectedHash.toLowerCase()) {
      return addr;
    }
  } catch {}
  return undefined;
}

function writeCachedWalletAddr(addr: string, keyBytes: Buffer, home: string): void {
  try {
    writeOwnerOnly(timpWalletAddrPath(home), `${addr} ${sha256Hex(keyBytes)}\n`, false);
  } catch {}
}

/**
 * If ~/.free-pi/timp/wallet.key is missing, check ~/.bloodtype/timp/wallet.key and
 * ~/.typo/timp/wallet.key and migrate an existing valid key (0600) so a funded wallet
 * is never orphaned. Fails if an existing legacy key is corrupt rather than creating a second wallet.
 */
export function maybeMigrateLegacyWallet(home: string = homedir()): Buffer | undefined {
  const target = timpWalletKeyPath(home);
  if (existsSync(target)) return undefined;
  const legacyCandidates = [
    join(home, ".bloodtype", "timp", "wallet.key"),
    join(home, ".typo", "timp", "wallet.key"),
  ];
  for (const oldPath of legacyCandidates) {
    if (!existsSync(oldPath)) continue;
    const raw = readFileSync(oldPath);
    try {
      normalizePrivateKey(raw.toString("utf8"));
    } catch (err) {
      throw new Error(
        `Existing wallet at ${oldPath} is invalid (${err instanceof Error ? err.message : String(err)}). Refusing to create a second wallet.`,
      );
    }
    writeOwnerOnly(target, raw, true);
    return raw;
  }
  return undefined;
}

export function loadExistingWalletKey(home: string = homedir()): { keyPath: string; keyBytes: Buffer } | undefined {
  const keyPath = timpWalletKeyPath(home);
  if (existsSync(keyPath)) {
    return { keyPath, keyBytes: readFileSync(keyPath) };
  }
  const migrated = maybeMigrateLegacyWallet(home);
  if (migrated) return { keyPath, keyBytes: migrated };
  return undefined;
}

export function hasValidWallet(home: string = homedir()): boolean {
  try {
    const found = loadExistingWalletKey(home);
    if (!found) return false;
    normalizePrivateKey(found.keyBytes.toString("utf8"));
    return true;
  } catch {
    return false;
  }
}

export function loadExistingWalletAddress(home: string = homedir()): { keyPath: string; address: string } | undefined {
  const found = loadExistingWalletKey(home);
  if (!found) return undefined;
  const cached = readCachedWalletAddr(found.keyBytes, home);
  if (cached) return { keyPath: found.keyPath, address: cached };
  const address = deriveAddressFromPrivateKey(found.keyBytes.toString("utf8"));
  writeCachedWalletAddr(address, found.keyBytes, home);
  return { keyPath: found.keyPath, address };
}

export function loadOrCreateWalletAddress(home: string = homedir()): {
  keyPath: string;
  address: string;
  created: boolean;
} {
  const existing = loadExistingWalletKey(home);
  if (existing) {
    const cached = readCachedWalletAddr(existing.keyBytes, home);
    if (cached) return { keyPath: existing.keyPath, address: cached, created: false };
    const address = deriveAddressFromPrivateKey(existing.keyBytes.toString("utf8"));
    writeCachedWalletAddr(address, existing.keyBytes, home);
    return { keyPath: existing.keyPath, address, created: false };
  }

  const keyPath = timpWalletKeyPath(home);
  const keyHex = `0x${randomBytes(32).toString("hex")}`;
  const keyBytes = Buffer.from(`${keyHex}\n`, "utf8");
  writeOwnerOnly(keyPath, keyBytes, true);
  const address = deriveAddressFromPrivateKey(keyHex);
  writeCachedWalletAddr(address, keyBytes, home);
  return { keyPath, address, created: true };
}

// ---------------------------------------------------------------------------
// Base JSON-RPC helpers (eth_chainId, eth_getBalance, ERC-20 balanceOf, logs)
// ---------------------------------------------------------------------------

export interface WalletBalances {
  ethWei: bigint;
  usdcUnits: bigint;
}

export async function jsonRpcCall(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`RPC request failed (${redactRpcUrl(rpcUrl)}): ${msg.replaceAll(rpcUrl, redactRpcUrl(rpcUrl))}`);
  }
  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status} from ${redactRpcUrl(rpcUrl)}`);
  }
  const parsed = (await res.json()) as { result?: unknown; error?: unknown };
  if (parsed.error !== undefined && parsed.error !== null) {
    throw new Error(`RPC error: ${JSON.stringify(parsed.error)}`);
  }
  if (parsed.result === undefined || parsed.result === null) {
    throw new Error(`Malformed RPC response for ${method}: missing result`);
  }
  return parsed.result;
}

export function parseRpcHexBigInt(val: unknown, method: string): bigint {
  if (typeof val !== "string") {
    throw new Error(`Malformed RPC result for ${method}: expected hex string`);
  }
  const trimmed = val.trim();
  if (!/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    throw new Error(`Malformed RPC result for ${method}: invalid hex "${trimmed}"`);
  }
  return BigInt(trimmed);
}

export async function rpcChainId(rpcUrl: string, fetchImpl: typeof fetch = fetch): Promise<bigint> {
  const res = await jsonRpcCall(rpcUrl, "eth_chainId", [], fetchImpl);
  return parseRpcHexBigInt(res, "eth_chainId");
}

export async function resolveActiveNetwork(
  savedRpcUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TimpNetwork> {
  const explicitRpc = setting("TIMP_RPC_URL", env);
  const rpcUrl = resolveRpcUrl(savedRpcUrl, env);
  return chooseNetwork(
    setting("TIMP_EXPECTED_CHAIN_ID", env),
    explicitRpc ? () => rpcChainId(rpcUrl, fetchImpl) : undefined,
  );
}

export async function fetchWalletBalances(
  rpcUrl: string,
  address: string,
  network: TimpNetwork,
  fetchImpl: typeof fetch = fetch,
): Promise<WalletBalances> {
  const chainId = await rpcChainId(rpcUrl, fetchImpl);
  assertChainMatch(network, chainId, redactRpcUrl(rpcUrl));

  const ethRes = await jsonRpcCall(rpcUrl, "eth_getBalance", [address, "latest"], fetchImpl);
  const ethWei = parseRpcHexBigInt(ethRes, "eth_getBalance");

  const addrHex = address.trim().replace(/^0x/i, "").toLowerCase();
  const callData = `0x70a08231000000000000000000000000${addrHex}`;
  const usdcRes = await jsonRpcCall(rpcUrl, "eth_call", [{ to: network.usdc, data: callData }, "latest"], fetchImpl);
  const usdcUnits = parseRpcHexBigInt(usdcRes, "eth_call");

  return { ethWei, usdcUnits };
}

export async function fetchLatestBlock(rpcUrl: string, fetchImpl: typeof fetch = fetch): Promise<bigint> {
  const res = await jsonRpcCall(rpcUrl, "eth_blockNumber", [], fetchImpl);
  return parseRpcHexBigInt(res, "eth_blockNumber");
}

// ---------------------------------------------------------------------------
// Python helper execution for `timp reclaim` and ERC-20 USDC transfer
// ---------------------------------------------------------------------------

const RECLAIM_SCRIPT = `
import os, subprocess, sys
import timp  # noqa: F401
key = sys.stdin.read().strip()
rpc_url = os.environ["TIMP_RPC_URL"]
contract = os.environ["TIMP_CONTRACT"]
if os.environ.get("TIMP_DRY_RUN") == "1":
    print(f"DRY_RUN:would run \`python -I -m timp reclaim --contract {contract}\` using loaded wallet key")
    sys.exit(0)
env = os.environ.copy()
env["TIMP_BUYER_PRIVATE_KEY"] = key
cmd = [
    sys.executable, "-I", "-m", "timp", "reclaim",
    "--rpc-url", rpc_url,
    "--contract", contract,
]
proc = subprocess.run(cmd, capture_output=True, text=True, cwd="/", env=env)
out = ((proc.stdout or "") + "\\n" + (proc.stderr or "")).strip()
if proc.returncode == 0:
    print("OK:" + (out if out else "no expired channels to reclaim"))
else:
    print("ERR:" + (out if out else f"exit code {proc.returncode}"))
`;

const TRANSFER_SCRIPT = `
import os, sys
from web3 import Web3
from eth_account import Account

key = sys.stdin.read().strip()
rpc = os.environ["TIMP_RPC_URL"]
usdc_addr = Web3.to_checksum_address(os.environ["TIMP_USDC_ADDR"])
raw_dest = os.environ["TIMP_DEST"].strip()
hex_dest = raw_dest[2:] if raw_dest.lower().startswith("0x") else raw_dest
if hex_dest != hex_dest.lower() and hex_dest != hex_dest.upper() and not Web3.is_checksum_address(raw_dest):
    raise RuntimeError(f"Refusing to sign: destination address {raw_dest} has an invalid EIP-55 checksum")
dest = Web3.to_checksum_address(raw_dest)
if dest == "0x0000000000000000000000000000000000000000":
    raise RuntimeError("Refusing to sign: destination is the zero address")
if dest.lower() == usdc_addr.lower():
    raise RuntimeError("Refusing to sign: destination is the USDC token contract")
amount = int(os.environ["TIMP_AMOUNT"])
expected_chain_id = int(os.environ["TIMP_EXPECTED_CHAIN_ID"])

w3 = Web3(Web3.HTTPProvider(rpc))
actual_chain_id = w3.eth.chain_id
if actual_chain_id != expected_chain_id:
    raise RuntimeError(
        f"Refusing to sign: RPC returned chain_id {actual_chain_id}, expected {expected_chain_id}"
    )

acct = Account.from_key(key)
abi = [{"name":"transfer","type":"function","stateMutability":"nonpayable","inputs":[{"name":"to","type":"address"},{"name":"amount","type":"uint256"}],"outputs":[{"name":"","type":"bool"}]}]
contract = w3.eth.contract(address=usdc_addr, abi=abi)
tx = contract.functions.transfer(dest, amount).build_transaction({
    "from": acct.address,
    "nonce": w3.eth.get_transaction_count(acct.address, "pending"),
    "chainId": expected_chain_id,
    "gas": 100000,
    "gasPrice": w3.eth.gas_price,
})
signed = acct.sign_transaction(tx)
raw = getattr(signed, "raw_transaction", None) or signed.rawTransaction
tx_hash = w3.eth.send_raw_transaction(raw)
tx_hex = tx_hash.hex()
if not tx_hex.startswith("0x"):
    tx_hex = "0x" + tx_hex
try:
    receipt = w3.eth.wait_for_transaction_receipt(tx_hash, timeout=60)
    status = receipt.get("status", None) if isinstance(receipt, dict) else getattr(receipt, "status", None)
    block = receipt.get("blockNumber", "") if isinstance(receipt, dict) else getattr(receipt, "blockNumber", "")
    if status == 1:
        print(f"CONFIRMED|{tx_hex}|{block}")
    else:
        print(f"REVERTED|{tx_hex}|{block}")
except Exception as e:
    print(f"PENDING|{tx_hex}|{e}")
`;

export function candidatePythons(timpBin?: string, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = [];
  const pushIf = (p: string) => {
    if (p && existsSync(p) && !candidates.includes(p)) candidates.push(p);
  };
  const envPy = setting("TIMP_PYTHON", env);
  if (envPy) pushIf(envPy);
  if (timpBin) {
    const dir = dirname(timpBin);
    pushIf(join(dir, "python"));
    pushIf(join(dir, "python3"));
  }
  for (const rel of [
    ".free-pi/timp/verifier/bin/python",
    ".bloodtype/timp/verifier/bin/python",
    ".timp-demo/protocol/.venv/bin/python",
    "develop/tee-inference-marketplace-protocol/protocol/.venv/bin/python3",
  ]) {
    pushIf(join(home, rel));
  }
  for (const sysPy of ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]) {
    pushIf(sysPy);
  }
  return candidates;
}

function runPythonHelper(
  script: string,
  stdinPayload: string,
  extraEnv: Record<string, string>,
  timpBin?: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const pythons = candidatePythons(timpBin, home, env);
  let lastErr = "no Python interpreter found";
  for (const python of pythons) {
    const childEnv: NodeJS.ProcessEnv = { ...env, ...extraEnv };
    delete childEnv.PYTHONPATH;
    delete childEnv.PYTHONSTARTUP;
    const res = spawnSync(python, ["-I", "-c", script], {
      cwd: "/",
      env: childEnv,
      input: stdinPayload,
      encoding: "utf8",
      timeout: 90_000,
    });
    if (res.status === 0) {
      return (res.stdout ?? "").trim();
    }
    const stderr = (res.stderr ?? "").trim();
    if (stderr) lastErr = `${python}: ${stderr}`;
  }
  throw new Error(
    `Could not run Python TIMP helper (requires \`timp\` / \`web3\` / \`eth-account\`). Run \`free-pi-cli timp setup\` or set TIMP_PYTHON.\nDetails: ${lastErr}`,
  );
}

export function validateWithdrawDestination(dest: string, network: TimpNetwork): void {
  if (!isValidEthAddress(dest)) {
    throw new Error(`Invalid Ethereum destination address "${dest}" (expected 0x followed by 40 hex characters)`);
  }
  if (!isValidChecksumOrUniformAddress(dest)) {
    throw new Error(`Refusing to withdraw: destination address ${dest} has an invalid EIP-55 checksum`);
  }
  if (dest.toLowerCase() === "0x0000000000000000000000000000000000000000") {
    throw new Error("Refusing to withdraw: destination is the zero address");
  }
  if (dest.toLowerCase() === network.usdc.toLowerCase()) {
    throw new Error("Refusing to withdraw: destination is the USDC token contract");
  }
}

function acquireWalletDbLock(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): () => void {
  const dbPath = setting("TIMP_DB_PATH", env) ?? join(home, ".timp", "wallet.db");
  const lockPath = `${dbPath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  // Best-effort exclusive lock file with stale-PID recovery.
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
    return () => {
      try { unlinkSync(lockPath); } catch {}
    };
  } catch (err) {
    if ((err as { code?: string })?.code === "EEXIST") {
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 120_000) {
          unlinkSync(lockPath);
          const fd = openSync(lockPath, "wx", 0o600);
          writeSync(fd, `${process.pid}\n`);
          closeSync(fd);
          return () => {
            try { unlinkSync(lockPath); } catch {}
          };
        }
      } catch {}
      throw new Error("TIMP wallet is busy (a proxy deposit is in progress). Try again in a moment.");
    }
    throw err;
  }
}

export async function reclaimExpiredChannels(opts: {
  rpcUrl: string;
  network: TimpNetwork;
  dryRun?: boolean;
  timpBin?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{ kind: "OK" | "DRY_RUN" | "SKIP" | "ERR"; message: string }> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const found = loadExistingWalletKey(home);
  if (!found) {
    throw new Error("No TIMP wallet found at ~/.free-pi/timp/wallet.key. Run `free-pi-cli timp setup` first.");
  }
  const key = normalizePrivateKey(found.keyBytes.toString("utf8"));
  const chainId = await rpcChainId(opts.rpcUrl, opts.fetchImpl);
  assertChainMatch(opts.network, chainId, redactRpcUrl(opts.rpcUrl));
  const contract = resolveContractAddress(opts.network, setting("TIMP_CONTRACT_ADDRESS", env));

  const raw = runPythonHelper(
    RECLAIM_SCRIPT,
    key,
    {
      TIMP_RPC_URL: opts.rpcUrl,
      TIMP_CONTRACT: contract,
      TIMP_EXPECTED_CHAIN_ID: String(opts.network.chainId),
      TIMP_DRY_RUN: opts.dryRun ? "1" : "0",
    },
    opts.timpBin,
    home,
    env,
  );
  const redacted = raw.replaceAll(opts.rpcUrl, redactRpcUrl(opts.rpcUrl));
  for (const prefix of ["OK", "DRY_RUN", "SKIP", "ERR"] as const) {
    if (redacted.startsWith(`${prefix}:`)) {
      return { kind: prefix, message: redacted.slice(prefix.length + 1).trim() };
    }
  }
  return { kind: "OK", message: redacted };
}

export async function transferUsdcOnChain(opts: {
  rpcUrl: string;
  network: TimpNetwork;
  destination: string;
  amountUnits: bigint;
  timpBin?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{ status: "CONFIRMED" | "REVERTED" | "PENDING" | "UNKNOWN"; txHash: string; detail: string }> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  validateWithdrawDestination(opts.destination, opts.network);
  const found = loadExistingWalletKey(home);
  if (!found) {
    throw new Error("No TIMP wallet found at ~/.free-pi/timp/wallet.key. Run `free-pi-cli timp setup` first.");
  }
  const key = normalizePrivateKey(found.keyBytes.toString("utf8"));
  const chainId = await rpcChainId(opts.rpcUrl, opts.fetchImpl);
  assertChainMatch(opts.network, chainId, redactRpcUrl(opts.rpcUrl));

  const releaseLock = acquireWalletDbLock(home, env);
  try {
    const raw = runPythonHelper(
      TRANSFER_SCRIPT,
      key,
      {
        TIMP_RPC_URL: opts.rpcUrl,
        TIMP_USDC_ADDR: opts.network.usdc,
        TIMP_DEST: opts.destination,
        TIMP_AMOUNT: opts.amountUnits.toString(),
        TIMP_EXPECTED_CHAIN_ID: String(opts.network.chainId),
      },
      opts.timpBin,
      home,
      env,
    );
    const redacted = raw.replaceAll(opts.rpcUrl, redactRpcUrl(opts.rpcUrl));
    const parts = redacted.split("|");
    const kind = parts[0] as "CONFIRMED" | "REVERTED" | "PENDING" | undefined;
    const rawTx = (parts[1] ?? redacted).trim();
    const txHash = rawTx.startsWith("0x") || rawTx.startsWith("0X") ? rawTx : `0x${rawTx}`;
    const detail = parts.slice(2).join("|").trim();
    if (kind === "CONFIRMED" || kind === "REVERTED" || kind === "PENDING") {
      return { status: kind, txHash, detail };
    }
    return { status: "UNKNOWN", txHash, detail: redacted };
  } finally {
    releaseLock();
  }
}
