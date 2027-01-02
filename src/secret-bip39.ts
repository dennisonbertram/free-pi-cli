// Crypto private key and seed-phrase span detectors for Secret Shield.
// Pure Node built-ins (node:crypto) + linear scans:
//   - Bitcoin WIF & BIP-32 extended private keys (xprv/yprv/zprv/tprv): verified with Base58Check double-SHA256.
//   - Bech32 secret keys (nsec1, AGE-SECRET-KEY-1, suiprivkey1).
//   - Solana 64-byte JSON keypair arrays ([0..255] x 64).
//   - Context-gated EVM 32-byte hex private keys (never touches git SHAs or file hashes).
//   - Context-gated 12/15/18/21/24-word mnemonic / seed phrases (never touches ordinary prose).
import { createHash } from "node:crypto";
import type { SecretSpan } from "@freepi/shared/secret-patterns";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, number>();
for (let i = 0; i < BASE58_ALPHABET.length; i++) BASE58_MAP.set(BASE58_ALPHABET[i]!, i);

function decodeBase58(input: string): Uint8Array | undefined {
  if (!input || input.length > 160) return undefined;
  const bytes: number[] = [0];
  for (let i = 0; i < input.length; i++) {
    const val = BASE58_MAP.get(input[i]!);
    if (val === undefined) return undefined;
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === "1") leadingZeros++;
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i]!;
  return out;
}

function isValidBase58Check(input: string): Uint8Array | undefined {
  const decoded = decodeBase58(input);
  if (!decoded || decoded.length < 5) return undefined;
  const payload = decoded.subarray(0, decoded.length - 4);
  const checksum = decoded.subarray(decoded.length - 4);
  const hash1 = createHash("sha256").update(payload).digest();
  const hash2 = createHash("sha256").update(hash1).digest();
  if (
    hash2[0] === checksum[0] &&
    hash2[1] === checksum[1] &&
    hash2[2] === checksum[2] &&
    hash2[3] === checksum[3]
  ) {
    return payload;
  }
  return undefined;
}

const WIF_CANDIDATE = /\b[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}\b/g;
const XPRV_CANDIDATE = /\b[xyzt]prv[1-9A-HJ-NP-Za-km-z]{100,115}\b/g;
const BECH32_SECRET = /\b(?:nsec1[02-9ac-hj-np-z]{58}|AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}|suiprivkey1[02-9ac-hj-np-z]{58,64})\b/g;
const SOLANA_KEYPAIR = /\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){63}\s*\]/g;
const EVM_HEX_KEY = /\b(?:0x)?[0-9a-fA-F]{64}\b/g;
const KEY_CONTEXT = /(?:private[_ -]?key|priv[_ -]?key|secret[_ -]?key|wallet[_ -]?key|signer|deployer|keystore|eth[_ -]?key|evm[_ -]?key|foundry|hardhat)/i;
export const MNEMONIC_CONTEXT = /(?:mnemonic|seed[_ -]?phrase|recovery[_ -]?phrase|secret[_ -]?phrase|wallet[_ -]?phrase|bip[- ]?39|passphrase)/i;
const MNEMONIC_RUN = /\b[a-z]{3,8}(?:[ \t]+[a-z]{3,8}){11,23}\b/g;

export function scanCryptoSpans(text: string): SecretSpan[] {
  if (!text) return [];
  const spans: SecretSpan[] = [];

  // 1. Bitcoin WIF private keys (Base58Check verified)
  WIF_CANDIDATE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIF_CANDIDATE.exec(text)) !== null) {
    const payload = isValidBase58Check(m[0]);
    if (
      payload &&
      (payload[0] === 0x80 || payload[0] === 0xef) &&
      (payload.length === 33 || (payload.length === 34 && payload[33] === 0x01))
    ) {
      spans.push({ type: "crypto_wif", start: m.index, end: m.index + m[0].length });
    }
  }

  // 2. BIP-32 extended private keys (Base58Check verified)
  if (text.includes("prv")) {
    XPRV_CANDIDATE.lastIndex = 0;
    while ((m = XPRV_CANDIDATE.exec(text)) !== null) {
      const payload = isValidBase58Check(m[0]);
      if (payload && payload.length === 78) {
        spans.push({ type: "crypto_xprv", start: m.index, end: m.index + m[0].length });
      }
    }
  }

  // 3. Bech32 private keys (Nostr nsec, Age, Sui)
  if (text.includes("nsec1") || text.includes("AGE-SECRET-KEY-1") || text.includes("suiprivkey1")) {
    BECH32_SECRET.lastIndex = 0;
    while ((m = BECH32_SECRET.exec(text)) !== null) {
      spans.push({ type: "crypto_key", start: m.index, end: m.index + m[0].length });
    }
  }

  // 4. Solana 64-byte JSON keypair arrays
  if (text.includes("[") && text.includes(",")) {
    SOLANA_KEYPAIR.lastIndex = 0;
    while ((m = SOLANA_KEYPAIR.exec(text)) !== null) {
      const nums = m[0]
        .slice(1, -1)
        .split(",")
        .map((s) => Number(s.trim()));
      if (
        nums.length === 64 &&
        nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
        new Set(nums).size >= 8
      ) {
        spans.push({ type: "solana_keypair", start: m.index, end: m.index + m[0].length });
      }
    }
  }

  // 5. Context-gated EVM 32-byte hex private keys
  if (KEY_CONTEXT.test(text)) {
    EVM_HEX_KEY.lastIndex = 0;
    while ((m = EVM_HEX_KEY.exec(text)) !== null) {
      const before = text.slice(Math.max(0, m.index - 80), m.index);
      if (KEY_CONTEXT.test(before)) {
        spans.push({ type: "evm_private_key", start: m.index, end: m.index + m[0].length });
      }
    }
  }

  // 6. Context-gated 12/15/18/21/24-word mnemonic / seed phrases
  if (MNEMONIC_CONTEXT.test(text)) {
    MNEMONIC_RUN.lastIndex = 0;
    while ((m = MNEMONIC_RUN.exec(text)) !== null) {
      const words = m[0].trim().split(/[ \t]+/);
      if (![12, 15, 18, 21, 24].includes(words.length)) continue;
      const before = text.slice(Math.max(0, m.index - 80), m.index);
      if (MNEMONIC_CONTEXT.test(before)) {
        spans.push({ type: "seed_phrase", start: m.index, end: m.index + m[0].length });
      }
    }
  }

  return spans;
}
