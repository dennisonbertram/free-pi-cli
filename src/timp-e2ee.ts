// TIMP-E2EE-v2: Blind-Proxy End-to-End Encryption over standard OpenAI /v1/chat/completions.
//
// Wire-compatible with protocol/timp/e2ee.py (NaCl Box: X25519 ECDH + XSalsa20-Poly1305,
// 24-byte random nonce prepended to ciphertext, base64url without padding):
//   - Request:  messages = [{ role: "user", content: "TIMP-E2EE-v2:<b64url>" }]
//   - Response: choices[0].message.content = "TIMP-E2EE-v2:<b64url>"
//   - Stream:   choices[0].delta.content   = "TIMP-E2EE-CHUNK-v2:<b64url>\n"
//
// In Option A (Blind-Proxy over Freepi Credits), the CLI runs a local loopback shim
// (127.0.0.1:0) for the `free-pi-private` provider:
//   1. Directly fetches and verifies /v1/attestation?nonce=<32B> from the TIMP enclave
//      (extracting live TLS peer SPKI SHA-256, parsing the Intel TDX v4/v5 quote body,
//      checking report_data binding and pinned MRTD/RTMR0-3, and pinning e2ee_x25519_pubkey).
//   2. Seals messages/tools/settings into TIMP-E2EE-v2 before forwarding to Freepi's
//      /v1/chat/completions with x-ad-context: none so Freepi bills credits without ever
//      seeing plaintext prompts, tool calls, or completions.
//   3. Decrypts the enclave's TIMP-E2EE-v2 response (non-streaming JSON or chunked SSE)
//      and streams standard OpenAI SSE frames back to pi-coding-agent.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify, X509Certificate } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { connect as tlsConnect } from "node:tls";
import nacl from "tweetnacl";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared";

export const E2EE_PREFIX = "TIMP-E2EE-v2:";
export const E2EE_CHUNK_PREFIX = "TIMP-E2EE-CHUNK-v2:";
export const E2EE_VERSION = 2;
const ATTEST_SCHEME = "timp.attest.v2";
const TDX_TEE_TYPE = 0x00000081;
const TDX_ATT_KEY_ECDSA_P256 = 2;
/** Official Intel SGX Root CA SHA-256 fingerprint (used for Intel TDX/SGX DCAP PCK certificate chains). */
export const INTEL_SGX_ROOT_CA_SHA256 = "44a0196b2b99f889b8e149e95b807a350e7424964399e885a7cbb8ccfab674d3";
// Intel's TD quoting enclave, from the signed TD QE identity (id TD_QE):
// https://api.trustedservices.intel.com/tdx/certification/v4/qe/identity
const TD_QE_MRSIGNER = "dc9e2a7c6f948f17474e34a7fc43ed030f7c1563f1babddf6340c82e0e54a8c5";
const TD_QE_ISVPRODID = 2;
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d03010703420004", "hex");
const MAX_LOCAL_BODY_BYTES = 8 * 1024 * 1024;
const RESEAL_AFTER_MS = 10 * 60_000;
const MAX_UNANSWERED = 16;
/** Total ciphertext kept for them, in characters; one request may be up to MAX_LOCAL_BODY_BYTES. */
const MAX_UNANSWERED_CHARS = 32 * 1024 * 1024;

export interface X25519KeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export function generateX25519KeyPair(): X25519KeyPair {
  return nacl.box.keyPair();
}

export function parseX25519Pubkey(raw: string | Uint8Array): Uint8Array {
  if (raw instanceof Uint8Array) {
    if (raw.length !== 32) {
      throw new Error(`expected 32-byte X25519 public key, got ${raw.length}`);
    }
    return raw;
  }
  const cleaned = raw.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) {
    throw new Error(`expected 32-byte hex X25519 public key, got ${cleaned.length / 2} bytes`);
  }
  return new Uint8Array(Buffer.from(cleaned, "hex"));
}

export function formatX25519Pubkey(pubkey: Uint8Array): string {
  if (pubkey.length !== 32) {
    throw new Error(`expected 32-byte X25519 public key, got ${pubkey.length}`);
  }
  return "0x" + Buffer.from(pubkey).toString("hex");
}

function b64uEncode(raw: Uint8Array | Buffer | string): string {
  const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw);
  return buf.toString("base64url");
}

function b64uDecode(text: string): Buffer {
  return Buffer.from(text.trim(), "base64url");
}

function normalizeHex(value: string): string {
  return value.trim().toLowerCase().replace(/^0x/, "");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isE2eeMessages(messages: ReadonlyArray<{ content?: unknown }> | undefined): boolean {
  if (!messages || messages.length !== 1) return false;
  const content = messages[0]?.content;
  return typeof content === "string" && content.startsWith(E2EE_PREFIX);
}

export interface SealE2eeRequestOptions {
  enclavePubkey: string | Uint8Array;
  clientKeyPair: X25519KeyPair;
  messages: ReadonlyArray<Record<string, unknown>>;
  requestId?: string;
  tools?: ReadonlyArray<Record<string, unknown>>;
  toolChoice?: unknown;
  parallelToolCalls?: boolean;
  temperature?: number;
  maxTokens?: number;
  cacheSalt?: string;
}

/** Seal an OpenAI chat payload into a single standard OpenAI user message. */
export function sealE2eeRequest(opts: SealE2eeRequestOptions): {
  messages: [{ role: "user"; content: string }];
  requestId: string;
} {
  const encPub = parseX25519Pubkey(opts.enclavePubkey);
  const rid = opts.requestId ?? randomBytes(16).toString("hex");
  const inner: Record<string, unknown> = {
    v: E2EE_VERSION,
    type: "request",
    rid,
    messages: opts.messages.map((m) => ({ ...m })),
  };
  if (opts.tools !== undefined) inner.tools = opts.tools.map((t) => ({ ...t }));
  if (opts.toolChoice !== undefined) inner.tool_choice = opts.toolChoice;
  if (opts.parallelToolCalls !== undefined) inner.parallel_tool_calls = Boolean(opts.parallelToolCalls);
  if (opts.temperature !== undefined) inner.temperature = Number(opts.temperature);
  if (opts.maxTokens !== undefined) inner.max_tokens = Math.trunc(Number(opts.maxTokens));
  if (opts.cacheSalt !== undefined) inner.cache_salt = String(opts.cacheSalt);

  const plaintext = new Uint8Array(Buffer.from(JSON.stringify(inner), "utf8"));
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const cipher = nacl.box(plaintext, nonce, encPub, opts.clientKeyPair.secretKey);
  const sealed = new Uint8Array(nonce.length + cipher.length);
  sealed.set(nonce, 0);
  sealed.set(cipher, nonce.length);

  const envelope = {
    v: E2EE_VERSION,
    cpk: formatX25519Pubkey(opts.clientKeyPair.publicKey),
    ct: b64uEncode(sealed),
  };
  const token = E2EE_PREFIX + b64uEncode(JSON.stringify(envelope));
  return {
    messages: [{ role: "user", content: token }],
    requestId: rid,
  };
}

export interface OpenE2eePayloadOptions {
  clientSecretKey: Uint8Array;
  expectedEnclavePubkey: string | Uint8Array;
  wireText: string;
  expectedRequestId: string;
  /** The prefix of `wireText` is not authenticated, so the type inside the box decides what it is. */
  expectedType: "response" | "chunk";
  /** Required for a chunk. */
  expectedSeq?: number;
}

/** Decrypt a TIMP-E2EE-v2 response or chunk on the client, pinning enclavePubkey. */
export function openE2eePayload(opts: OpenE2eePayloadOptions): Record<string, unknown> {
  const expectedPub = parseX25519Pubkey(opts.expectedEnclavePubkey);
  const trimmed = opts.wireText.trim();
  let encoded: string;
  if (trimmed.startsWith(E2EE_CHUNK_PREFIX)) {
    encoded = trimmed.slice(E2EE_CHUNK_PREFIX.length);
  } else if (trimmed.startsWith(E2EE_PREFIX)) {
    encoded = trimmed.slice(E2EE_PREFIX.length);
  } else {
    throw new Error("wireText is not a TIMP-E2EE-v2 envelope");
  }

  const envelope = JSON.parse(b64uDecode(encoded).toString("utf8")) as Record<string, unknown>;
  if (envelope.v !== E2EE_VERSION) {
    throw new Error(`unsupported TIMP-E2EE version: ${String(envelope.v)}`);
  }
  if (typeof envelope.epk !== "string" || typeof envelope.ct !== "string") {
    throw new Error("TIMP-E2EE envelope missing epk or ct");
  }
  const senderPub = parseX25519Pubkey(envelope.epk);
  if (!bytesEqual(senderPub, expectedPub)) {
    throw new Error("TIMP-E2EE enclave public key mismatch");
  }

  const sealed = new Uint8Array(b64uDecode(envelope.ct));
  if (sealed.length <= nacl.box.nonceLength) {
    throw new Error("TIMP-E2EE ciphertext truncated");
  }
  const nonce = sealed.subarray(0, nacl.box.nonceLength);
  const cipher = sealed.subarray(nacl.box.nonceLength);
  const plaintext = nacl.box.open(cipher, nonce, expectedPub, opts.clientSecretKey);
  if (!plaintext) {
    throw new Error("TIMP-E2EE decryption failed (authentication tag mismatch)");
  }

  const opened = JSON.parse(Buffer.from(plaintext).toString("utf8")) as Record<string, unknown>;
  if (opened?.type !== opts.expectedType) {
    throw new Error(`TIMP-E2EE message is not a ${opts.expectedType}`);
  }
  if (opened.rid !== opts.expectedRequestId) {
    throw new Error(
      `TIMP-E2EE request_id mismatch: expected ${JSON.stringify(opts.expectedRequestId)}, got ${JSON.stringify(opened.rid)}`,
    );
  }
  if (opts.expectedType === "chunk" && (opts.expectedSeq === undefined || opened.seq !== opts.expectedSeq)) {
    throw new Error(
      `TIMP-E2EE chunk sequence mismatch: expected ${opts.expectedSeq}, got ${JSON.stringify(opened.seq)}`,
    );
  }
  return opened;
}

/**
 * Stateful verifier for TIMP-E2EE-v2 SSE chunks (detects cut/drop/reorder/replay/splice). Until `finishReason` is set, by a valid
 * final chunk, the answer may be incomplete.
 */
export class E2eeStreamDecryptor {
  private nextSeq = 0;
  private answerId?: string;
  private sealedFinishReason?: string;
  private readonly expectedPub: Uint8Array;
  private readonly clientSecretKey: Uint8Array;
  private readonly expectedRequestId: string;

  constructor(opts: {
    clientSecretKey: Uint8Array;
    expectedEnclavePubkey: string | Uint8Array;
    expectedRequestId: string;
  }) {
    this.clientSecretKey = opts.clientSecretKey;
    this.expectedPub = parseX25519Pubkey(opts.expectedEnclavePubkey);
    this.expectedRequestId = opts.expectedRequestId;
  }

  get finishReason(): string | undefined {
    return this.sealedFinishReason;
  }

  openChunk(wireText: string): Record<string, unknown> {
    if (this.sealedFinishReason !== undefined) {
      throw new Error("TIMP-E2EE chunk after the final chunk");
    }
    const opened = openE2eePayload({
      clientSecretKey: this.clientSecretKey,
      expectedEnclavePubkey: this.expectedPub,
      wireText,
      expectedRequestId: this.expectedRequestId,
      expectedType: "chunk",
      expectedSeq: this.nextSeq,
    });
    // Two answers to one request share the rid and the sequence numbers, so each names itself.
    if (typeof opened.aid !== "string" || !opened.aid || (this.answerId !== undefined && opened.aid !== this.answerId)) {
      throw new Error("TIMP-E2EE chunk belongs to another answer");
    }
    this.answerId = opened.aid;
    if (opened.final === true) {
      if (opened.chunks !== this.nextSeq + 1 || typeof opened.finish_reason !== "string") {
        throw new Error("TIMP-E2EE final chunk is invalid");
      }
      this.sealedFinishReason = opened.finish_reason;
    }
    this.nextSeq += 1;
    return opened;
  }
}

// ------------------------------------------------------------------ Intel TDX v4/v5 quote parsing & direct enclave attestation

export interface ParsedTdxQuote {
  version: number;
  teeType: number;
  mrtd: string;
  rtmr0: string;
  rtmr1: string;
  rtmr2: string;
  rtmr3: string;
  /** TD_ATTRIBUTES.DEBUG: the host can read and write a debug TD's memory. */
  debug: boolean;
  reportData: Buffer;
}

/** Parse structural fields and measurements from an Intel TDX DCAP Quote (v4 or v5). */
export function parseTdxQuoteBody(quoteBytes: Buffer): ParsedTdxQuote {
  if (quoteBytes.length < 48) {
    throw new Error(`TDX quote too short for header (${quoteBytes.length} bytes)`);
  }
  const version = quoteBytes.readUInt16LE(0);
  const teeType = quoteBytes.readUInt32LE(4);
  if (version !== 4 && version !== 5) {
    throw new Error(`unsupported TDX quote version ${version}; expected 4 or 5`);
  }
  if (teeType !== TDX_TEE_TYPE) {
    throw new Error(`unexpected quote TEE type 0x${teeType.toString(16)}; expected Intel TDX 0x81`);
  }

  let bodyOffset: number;
  let bodySize: number;
  if (version === 4) {
    bodyOffset = 48;
    bodySize = 584;
  } else {
    if (quoteBytes.length < 54) {
      throw new Error("TDX quote v5 too short for body descriptor");
    }
    const bodyType = quoteBytes.readUInt16LE(48);
    bodySize = quoteBytes.readUInt32LE(50);
    if ((bodyType !== 2 && bodyType !== 3) || bodySize < 584) {
      throw new Error(`unsupported TDX quote v5 body_type=${bodyType} body_size=${bodySize}`);
    }
    bodyOffset = 54;
  }

  const sigLenOffset = bodyOffset + bodySize;
  if (quoteBytes.length < sigLenOffset + 4) {
    throw new Error(`TDX quote truncated before signature length (${quoteBytes.length} bytes)`);
  }
  const sigLen = quoteBytes.readUInt32LE(sigLenOffset);
  if (sigLen === 0 || quoteBytes.length < sigLenOffset + 4 + sigLen) {
    throw new Error(`TDX quote signature missing or truncated (sig_len=${sigLen})`);
  }

  const body = quoteBytes.subarray(bodyOffset, bodyOffset + bodySize);
  return {
    version,
    teeType,
    debug: (body[120]! & 1) === 1, // td_attributes (bytes 120..128), TUD.DEBUG
    mrtd: body.subarray(136, 184).toString("hex"),
    rtmr0: body.subarray(328, 376).toString("hex"),
    rtmr1: body.subarray(376, 424).toString("hex"),
    rtmr2: body.subarray(424, 472).toString("hex"),
    rtmr3: body.subarray(472, 520).toString("hex"),
    reportData: Buffer.from(body.subarray(520, 584)),
  };
}

/**
 * Cryptographically verifies an Intel TDX DCAP Quote (v4 or v5) ECDSA-P256 signature and
 * PCK X.509 certificate chain rooted at the pinned Intel SGX Root CA.
 * Throws if any signature, QE report binding, certificate validity window, or root pin fails.
 */
export function verifyTdxQuoteSignature(
  quoteBytes: Buffer,
  opts: { trustedRootFingerprints?: readonly string[]; now?: Date } = {},
): void {
  // Structural check first
  parseTdxQuoteBody(quoteBytes);

  const version = quoteBytes.readUInt16LE(0);
  const attKeyType = quoteBytes.readUInt16LE(2);
  if (attKeyType !== TDX_ATT_KEY_ECDSA_P256) {
    throw new Error(`unsupported TDX attestation key type ${attKeyType}; expected ECDSA-P256 (2)`);
  }
  const bodyOffset = version === 4 ? 48 : 54;
  const bodySize = version === 4 ? 584 : quoteBytes.readUInt32LE(50);
  const sigLenOffset = bodyOffset + bodySize;
  const sigLen = quoteBytes.readUInt32LE(sigLenOffset);
  if (sigLen < 134) {
    throw new Error(`TDX quote signature data too short (${sigLen} bytes)`);
  }

  const sigData = quoteBytes.subarray(sigLenOffset + 4, sigLenOffset + 4 + sigLen);
  const quoteSig = sigData.subarray(0, 64);
  const attPubKey = sigData.subarray(64, 128);
  const certDataType = sigData.readUInt16LE(128);
  const certDataSize = sigData.readUInt32LE(130);
  if (134 + certDataSize > sigData.length) {
    throw new Error("TDX quote certification data truncated");
  }

  // 1. Verify ECDSA-P256 quote signature over header || body using the quote's attestation key.
  const attKeyObj = createPublicKey({
    key: Buffer.concat([P256_SPKI_PREFIX, attPubKey]),
    format: "der",
    type: "spki",
  });
  const signedQuotePayload = quoteBytes.subarray(0, sigLenOffset);
  if (!cryptoVerify("sha256", signedQuotePayload, { key: attKeyObj, dsaEncoding: "ieee-p1363" }, quoteSig)) {
    throw new Error("TDX quote ECDSA signature verification failed");
  }

  // 2. Parse QE Report Certification Data (type 6) and verify QE report_data binds attPubKey || qeAuthData.
  if (certDataType !== 6) {
    throw new Error(`unsupported TDX certification data type ${certDataType}; expected QE Report Certification Data (6)`);
  }
  const certData = sigData.subarray(134, 134 + certDataSize);
  if (certData.length < 450) {
    throw new Error("TDX QE report certification data too short");
  }
  const qeReport = certData.subarray(0, 384);
  const qeReportSig = certData.subarray(384, 448);
  const qeAuthSize = certData.readUInt16LE(448);
  const innerOff = 450 + qeAuthSize;
  if (innerOff + 6 > certData.length) {
    throw new Error("TDX QE auth data truncated");
  }
  const qeAuthData = certData.subarray(450, innerOff);
  const expectedQeReportData = createHash("sha256").update(attPubKey).update(qeAuthData).digest();
  if (!bytesEqual(qeReport.subarray(320, 352), expectedQeReportData)) {
    throw new Error("TDX QE report_data does not match SHA256(attestation_pubkey || qe_auth_data)");
  }

  // 3. Parse PCK certificate chain (type 5 = PEM chain) and verify QE report signature + X.509 chain to pinned Intel Root CA.
  const innerType = certData.readUInt16LE(innerOff);
  const innerSize = certData.readUInt32LE(innerOff + 2);
  if (innerType !== 5 || innerOff + 6 + innerSize > certData.length) {
    throw new Error(`unsupported or truncated TDX PCK cert data (type=${innerType})`);
  }
  const pemText = certData.subarray(innerOff + 6, innerOff + 6 + innerSize).toString("utf8");
  const pemBlocks = pemText.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (pemBlocks.length < 2) {
    throw new Error(`TDX PCK certificate chain incomplete (${pemBlocks.length} certs)`);
  }
  const certs = pemBlocks.map((pem) => new X509Certificate(pem));
  const nowMs = (opts.now ?? new Date()).getTime();
  for (let i = 0; i < certs.length; i++) {
    const c = certs[i]!;
    if (nowMs < c.validFromDate.getTime() || nowMs > c.validToDate.getTime()) {
      throw new Error(`TDX certificate chain[${i}] expired or not yet valid`);
    }
  }
  if (!cryptoVerify("sha256", qeReport, { key: certs[0]!.publicKey, dsaEncoding: "ieee-p1363" }, qeReportSig)) {
    throw new Error("TDX QE report signature verification failed against PCK leaf certificate");
  }
  // Any enclave on the platform can get a PCK-signed report, so require Intel's own quoting enclave.
  // SGX report body: attributes at 48 (DEBUG = 0x02), MRSIGNER at 128, ISVPRODID at 256.
  if (qeReport.subarray(128, 160).toString("hex") !== TD_QE_MRSIGNER || qeReport.readUInt16LE(256) !== TD_QE_ISVPRODID) {
    throw new Error("TDX QE report is not from Intel's TD quoting enclave (MRSIGNER / ISVPRODID mismatch)");
  }
  if (qeReport[48]! & 0x02) {
    throw new Error("TDX quoting enclave is running in debug mode");
  }
  for (let i = 0; i < certs.length - 1; i++) {
    if (!certs[i]!.verify(certs[i + 1]!.publicKey)) {
      throw new Error(`TDX certificate chain verification failed at link ${i} -> ${i + 1}`);
    }
  }
  const root = certs[certs.length - 1]!;
  if (!root.verify(root.publicKey)) {
    throw new Error("TDX root CA certificate self-signature verification failed");
  }
  const trustedRoots = new Set(
    (opts.trustedRootFingerprints ?? [INTEL_SGX_ROOT_CA_SHA256]).map((fp) => fp.replace(/:/g, "").toLowerCase()),
  );
  const rootFp = root.fingerprint256.replace(/:/g, "").toLowerCase();
  if (!trustedRoots.has(rootFp)) {
    throw new Error(`TDX root CA fingerprint untrusted: ${rootFp}`);
  }
}

/**
 * Compute TIMP's bound 32-byte attestation report_data digest (`timp.attest.v2`):
 *   sha256("timp.attest.v2\0" || meter_address_20B || tls_spki_sha256_32B || e2ee_x25519_pubkey_32B || nonce_32B)
 */
export function computeAttestationReportData(
  meterAddress: string,
  tlsSpkiSha256: Buffer,
  e2eePubkey: Uint8Array,
  nonce: Buffer,
): Buffer {
  const meterHex = normalizeHex(meterAddress);
  if (!/^[0-9a-f]{40}$/.test(meterHex)) {
    throw new Error(`invalid meter_address: ${meterAddress}`);
  }
  if (tlsSpkiSha256.length !== 32) {
    throw new Error(`invalid tls_spki_sha256 length: ${tlsSpkiSha256.length}`);
  }
  if (e2eePubkey.length !== 32) {
    throw new Error(`invalid e2ee_x25519_pubkey length: ${e2eePubkey.length}`);
  }
  if (nonce.length !== 32) {
    throw new Error(`invalid nonce length: ${nonce.length}`);
  }
  return createHash("sha256")
    .update(Buffer.from(`${ATTEST_SCHEME}\x00`, "utf8"))
    .update(Buffer.from(meterHex, "hex"))
    .update(tlsSpkiSha256)
    .update(e2eePubkey)
    .update(nonce)
    .digest();
}

export interface EnclaveAttestationPolicy {
  enclaveUrl: string;
  expectedMrtd?: ReadonlyArray<string>;
  expectedRtmr0?: ReadonlyArray<string>;
  expectedRtmr1?: ReadonlyArray<string>;
  expectedRtmr2?: ReadonlyArray<string>;
  expectedRtmr3?: ReadonlyArray<string>;
  /** Refuse unless all five registers are pinned. MRTD and RTMR3 are always required. */
  requireAllRegisters?: boolean;
  expectedModelId?: string;
}

const REGISTER_PINS = [
  ["mrtd", "expectedMrtd"],
  ["rtmr0", "expectedRtmr0"],
  ["rtmr1", "expectedRtmr1"],
  ["rtmr2", "expectedRtmr2"],
  ["rtmr3", "expectedRtmr3"],
] as const;

export interface VerifiedEnclaveProof {
  enclaveUrl: string;
  modelId: string;
  meterAddress: string;
  tlsSpkiSha256: string;
  e2eePubkeyHex: string;
  mrtd: string;
  rtmr0: string;
  rtmr1: string;
  rtmr2: string;
  rtmr3: string;
  gpuEvidenceCollected: boolean;
  verifiedAtIso: string;
}

export type AttestationFetcher = (
  enclaveUrl: string,
  nonceHex: string,
) => Promise<{ report: Record<string, unknown>; peerTlsSpkiSha256: Buffer }>;

/**
 * Fetch /v1/attestation?nonce=<hex> directly from the enclave over TLS and extract the
 * live peer certificate's SPKI SHA-256. Self-signed enclave certs are authenticated by
 * the TDX quote's report_data binding rather than WebPKI.
 */
export async function fetchEnclaveAttestationDirect(
  enclaveUrl: string,
  nonceHex: string,
  timeoutMs = 15_000,
): Promise<{ report: Record<string, unknown>; peerTlsSpkiSha256: Buffer }> {
  const base = enclaveUrl.replace(/\/+$/, "");
  const target = new URL(`${base}/v1/attestation?nonce=${encodeURIComponent(nonceHex)}`);
  if (target.protocol !== "https:") {
    throw new Error(`TIMP enclave URL must use https:// (got ${target.protocol})`);
  }

  return await new Promise((resolve, reject) => {
    const port = target.port ? Number(target.port) : 443;
    let settled = false;
    const finish = (err: Error | null, result?: { report: Record<string, unknown>; peerTlsSpkiSha256: Buffer }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(result!);
    };

    const socket = tlsConnect(
      {
        host: target.hostname,
        port,
        servername: target.hostname,
        rejectUnauthorized: false,
      },
      () => {
        const peer = socket.getPeerCertificate(true);
        if (!peer || !peer.raw) {
          finish(new Error("TIMP enclave TLS handshake did not present a peer certificate"));
          return;
        }
        try {
          const x509 = new X509Certificate(peer.raw);
          const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
          peerTlsSpkiSha256 = createHash("sha256").update(spkiDer).digest();
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const hostHeader = target.port ? `${target.hostname}:${target.port}` : target.hostname;
        const reqHead =
          `GET ${target.pathname}${target.search} HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          `Accept: application/json\r\n` +
          `User-Agent: free-pi-cli-timp/1.0\r\n` +
          `Connection: close\r\n\r\n`;
        socket.write(reqHead);
      },
    );

    let peerTlsSpkiSha256: Buffer | undefined;
    const chunks: Buffer[] = [];
    let total = 0;

    socket.setTimeout(timeoutMs, () => finish(new Error("TIMP /v1/attestation timed out")));
    socket.on("error", (err) => finish(err));
    socket.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        finish(new Error("TIMP attestation response exceeded 2 MiB"));
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => {
      if (!peerTlsSpkiSha256) {
        finish(new Error("TIMP enclave TLS connection closed before certificate extraction"));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const sepIdx = raw.indexOf("\r\n\r\n");
      if (sepIdx === -1) {
        finish(new Error("TIMP /v1/attestation returned malformed HTTP response"));
        return;
      }
      const head = raw.slice(0, sepIdx);
      let body = raw.slice(sepIdx + 4);
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(head);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      if (statusCode !== 200) {
        finish(new Error(`TIMP /v1/attestation returned HTTP ${statusCode}: ${body.slice(0, 200)}`));
        return;
      }
      if (/transfer-encoding:\s*chunked/i.test(head)) {
        const decoded: string[] = [];
        let pos = 0;
        while (pos < body.length) {
          const lineEnd = body.indexOf("\r\n", pos);
          if (lineEnd === -1) break;
          const size = parseInt(body.slice(pos, lineEnd).split(";")[0]!.trim(), 16);
          if (!Number.isFinite(size) || size <= 0) break;
          pos = lineEnd + 2;
          decoded.push(body.slice(pos, pos + size));
          pos += size + 2;
        }
        body = decoded.join("");
      }
      try {
        const report = JSON.parse(body) as Record<string, unknown>;
        finish(null, { report, peerTlsSpkiSha256 });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/**
 * Directly verify a TIMP enclave's TDX attestation report, TLS SPKI binding, measurement
 * pins (MRTD / RTMR0-3), and attested E2EE X25519 public key.
 */
export async function verifyEnclaveAttestation(
  policy: EnclaveAttestationPolicy & { trustedRootFingerprints?: readonly string[] },
  fetcher: AttestationFetcher = fetchEnclaveAttestationDirect,
): Promise<VerifiedEnclaveProof> {
  // Checked before any network call: an incomplete policy never verifies.
  for (const [register, field] of REGISTER_PINS) {
    const required = policy.requireAllRegisters || register === "mrtd" || register === "rtmr3";
    if (required && !policy[field]?.length) {
      const envVar = `FREEPI_TIMP_EXPECTED_${register.toUpperCase()}`;
      throw new Error(`TIMP attestation policy missing required ${field} pin(s) (env ${envVar} for an env-configured enclave)`);
    }
  }
  const challenge = randomBytes(32);
  const { report, peerTlsSpkiSha256 } = await fetcher(policy.enclaveUrl, challenge.toString("hex"));

  const meterAddress = report.meter_address;
  if (typeof meterAddress !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(meterAddress)) {
    throw new Error("TIMP attestation missing valid meter_address");
  }
  const reportedTls = report.tls_pubkey_sha256;
  const peerTlsHex = "0x" + peerTlsSpkiSha256.toString("hex");
  if (typeof reportedTls !== "string" || normalizeHex(reportedTls) !== normalizeHex(peerTlsHex)) {
    throw new Error(`TIMP attestation tls_pubkey_sha256 mismatch (live peer ${peerTlsHex})`);
  }
  if (report.report_data_scheme !== undefined && report.report_data_scheme !== ATTEST_SCHEME) {
    throw new Error(`TIMP attestation uses report_data_scheme ${JSON.stringify(report.report_data_scheme)}, not ${ATTEST_SCHEME}`);
  }
  const e2eePubRaw = report.e2ee_x25519_pubkey;
  if (typeof e2eePubRaw !== "string") {
    throw new Error("TIMP attestation missing e2ee_x25519_pubkey (enclave does not support TIMP-E2EE-v2)");
  }
  const e2eePubkeyHex = formatX25519Pubkey(parseX25519Pubkey(e2eePubRaw));

  const tdxQuoteRaw = report.tdx_quote;
  if (typeof tdxQuoteRaw !== "string" || !tdxQuoteRaw.trim()) {
    throw new Error("TIMP attestation missing tdx_quote");
  }
  const quoteBytes = Buffer.from(normalizeHex(tdxQuoteRaw), "hex");
  verifyTdxQuoteSignature(quoteBytes, { trustedRootFingerprints: policy.trustedRootFingerprints });
  const parsed = parseTdxQuoteBody(quoteBytes);

  if (parsed.debug) {
    throw new Error("TIMP TDX quote is from a debug-mode TD");
  }

  const expectedReportData = computeAttestationReportData(
    meterAddress,
    peerTlsSpkiSha256,
    parseX25519Pubkey(e2eePubkeyHex),
    challenge,
  );
  if (!bytesEqual(parsed.reportData.subarray(0, 32), expectedReportData)) {
    throw new Error("TIMP TDX quote report_data does not match (meter, live TLS SPKI, E2EE key, nonce)");
  }
  if (parsed.reportData.subarray(32).some((byte) => byte !== 0)) {
    throw new Error("TIMP TDX quote report_data has nonzero bytes after the binding");
  }

  for (const [register, field] of REGISTER_PINS) {
    const pins = policy[field];
    if (pins?.length && !pins.map(normalizeHex).includes(parsed[register])) {
      throw new Error(`TIMP TDX ${register.toUpperCase()} mismatch: got ${parsed[register]}`);
    }
  }

  const modelId = typeof report.model_id === "string" ? report.model_id : "";
  if (policy.expectedModelId && modelId && modelId !== policy.expectedModelId) {
    throw new Error(`TIMP enclave model_id mismatch: expected ${policy.expectedModelId}, got ${modelId}`);
  }

  const gpu = report.gpu_evidence as Record<string, unknown> | undefined;
  const gpuCollected = Boolean(gpu && gpu.available === true && gpu.collected === true);

  return {
    enclaveUrl: policy.enclaveUrl.replace(/\/+$/, ""),
    modelId: modelId || policy.expectedModelId || "unknown",
    meterAddress,
    tlsSpkiSha256: peerTlsHex,
    e2eePubkeyHex,
    mrtd: parsed.mrtd,
    rtmr0: parsed.rtmr0,
    rtmr1: parsed.rtmr1,
    rtmr2: parsed.rtmr2,
    rtmr3: parsed.rtmr3,
    gpuEvidenceCollected: gpuCollected,
    verifiedAtIso: new Date().toISOString(),
  };
}

// ------------------------------------------------------------------ Local loopback blind-proxy shim for free-pi-cli

export interface TimpModelTarget extends EnclaveAttestationPolicy {
  /** Catalog model id sent to Freepi (or upstream OpenAI proxy). */
  modelId: string;
  /** Whether upstream supports streaming TIMP-E2EE-CHUNK-v2 SSE; false forces stream:false upstream and synthesizes SSE locally. */
  streamSupported?: boolean;
}

export interface TimpE2eeProxyOptions {
  /** Upstream OpenAI-compatible completions base URL (e.g. https://api.freepi.ai/v1). */
  upstreamBaseUrl: string;
  /** Returns the current Freepi JWT (or upstream bearer token). */
  getUpstreamToken: () => string;
  /** Extra headers forwarded to upstream (e.g. x-session-id, x-client-version). */
  upstreamHeaders?: Record<string, string>;
  /** Map from model id -> enclave attestation policy. */
  targets: ReadonlyArray<TimpModelTarget>;
  /** Optional custom fetch (for tests). */
  fetchImpl?: typeof fetch;
  /** Optional custom attestation verifier (for tests). */
  verifyImpl?: (policy: EnclaveAttestationPolicy) => Promise<VerifiedEnclaveProof>;
}

export interface TimpE2eeProxyHandle {
  /** Loopback OpenAI baseUrl (http://127.0.0.1:<port>/v1) to pass to pi.registerProvider. */
  baseUrl: string;
  /** Per-launch random bearer token required by the loopback server. */
  localToken: string;
  /** Returns the cached verified enclave proofs for /proof. */
  getVerifiedProofs: () => VerifiedEnclaveProof[];
  /** Closes the loopback HTTP server. */
  close: () => Promise<void>;
}

function writeSseChunk(res: ServerResponse, payload: Record<string, unknown>): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/** The outer fields that may be forwarded. Everything else outside the box, such as content or a finish reason, is unauthenticated. */
function outerMeta(frame: Record<string, unknown>): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const k of ["id", "object", "created", "model", "usage"] as const) {
    if (frame[k] !== undefined) meta[k] = frame[k];
  }
  return meta;
}

/** Streamed tool calls need an `index`; one that has none gets its array position. */
function indexedToolCalls(toolCalls: unknown[]): unknown[] {
  return toolCalls.map((tc, index) => ({ index, ...(typeof tc === "object" && tc !== null ? tc : {}) }));
}

/** The streaming delta for an opened chunk or response. */
function openedDelta(opened: Record<string, unknown>): Record<string, unknown> {
  const delta: Record<string, unknown> = {};
  if (typeof opened.content === "string") delta.content = opened.content;
  if (typeof opened.reasoning_content === "string") delta.reasoning_content = opened.reasoning_content;
  if (Array.isArray(opened.tool_calls)) delta.tool_calls = indexedToolCalls(opened.tool_calls);
  return delta;
}

function emitSynthesizedSse(
  res: ServerResponse,
  opts: {
    id: string;
    model: string;
    content?: string;
    reasoningContent?: string;
    toolCalls?: unknown[];
    finishReason?: string;
    usage?: Record<string, unknown>;
  },
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const created = Math.floor(Date.now() / 1000);
  if (opts.reasoningContent) {
    writeSseChunk(res, {
      id: opts.id,
      object: "chat.completion.chunk",
      created,
      model: opts.model,
      choices: [{ index: 0, delta: { role: "assistant", reasoning_content: opts.reasoningContent }, finish_reason: null }],
    });
  }
  if (opts.content) {
    writeSseChunk(res, {
      id: opts.id,
      object: "chat.completion.chunk",
      created,
      model: opts.model,
      choices: [{ index: 0, delta: { role: "assistant", content: opts.content }, finish_reason: null }],
    });
  }
  if (opts.toolCalls && opts.toolCalls.length > 0) {
    const indexed = indexedToolCalls(opts.toolCalls);
    writeSseChunk(res, {
      id: opts.id,
      object: "chat.completion.chunk",
      created,
      model: opts.model,
      choices: [{ index: 0, delta: { role: "assistant", tool_calls: indexed }, finish_reason: null }],
    });
  }
  writeSseChunk(res, {
    id: opts.id,
    object: "chat.completion.chunk",
    created,
    model: opts.model,
    choices: [{ index: 0, delta: {}, finish_reason: opts.finishReason || "stop" }],
    ...(opts.usage ? { usage: opts.usage } : {}),
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

async function readBodyLimited(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`request body exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJsonError(res: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  const body = JSON.stringify({ error: { code, message, type: "timp_e2ee_error" } });
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(body);
}

/** A subagent streams under its own session id; under the parent's the server refuses it as a second stream. */
function subagentHeaders(headers: IncomingMessage["headers"]): Record<string, string> {
  const flag = headers["x-freepi-subagent"];
  const sid = headers["x-session-id"];
  return typeof flag === "string" && typeof sid === "string" ? { "x-freepi-subagent": flag, "x-session-id": sid } : {};
}

/**
 * Start a per-launch loopback OpenAI-compatible blind-proxy shim on 127.0.0.1:0.
 * pi-coding-agent talks standard OpenAI completions to this shim; the shim verifies the
 * TIMP enclave directly, seals prompts into TIMP-E2EE-v2, forwards ciphertext to Freepi
 * with x-ad-context: none, and decrypts the enclave's response locally.
 */
export async function startTimpE2eeProxy(opts: TimpE2eeProxyOptions): Promise<TimpE2eeProxyHandle> {
  const localToken = randomBytes(24).toString("hex");
  const expectedAuth = Buffer.from(`Bearer ${localToken}`, "utf8");
  const clientKeyPair = generateX25519KeyPair();
  const sessionSalt = randomBytes(16).toString("hex");
  const targetByModel = new Map<string, TimpModelTarget>(opts.targets.map((t) => [t.modelId, t]));
  const proofByEnclave = new Map<string, VerifiedEnclaveProof>();
  const inflightAttestation = new Map<string, Promise<VerifiedEnclaveProof>>();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const verifyImpl = opts.verifyImpl ?? ((p: EnclaveAttestationPolicy) => verifyEnclaveAttestation(p));
  const upstreamUrl = opts.upstreamBaseUrl.replace(/\/+$/, "") + "/chat/completions";

  /** The enclave makes new keys at every start, so a proof that just failed is verified again on the next attempt. */
  function forgetProof(proof: VerifiedEnclaveProof): void {
    for (const [key, cached] of proofByEnclave) if (cached === proof) proofByEnclave.delete(key);
  }

  async function ensureVerified(target: TimpModelTarget): Promise<VerifiedEnclaveProof> {
    const { modelId: _modelId, streamSupported: _stream, ...policy } = target;
    policy.enclaveUrl = policy.enclaveUrl.replace(/\/+$/, "");
    // Keyed by the whole policy, so a model with weaker pins never vouches for a stricter one on the same enclave.
    const key = JSON.stringify(policy);
    const cached = proofByEnclave.get(key);
    if (cached) return cached;
    let pending = inflightAttestation.get(key);
    if (!pending) {
      pending = verifyImpl(policy).then(
        (proof) => {
          proofByEnclave.set(key, proof);
          inflightAttestation.delete(key);
          return proof;
        },
        (err) => {
          inflightAttestation.delete(key);
          throw err;
        },
      );
      inflightAttestation.set(key, pending);
    }
    return pending;
  }

  // Sealed requests that got no complete answer, by the hash of their plaintext. Freepi may have paid for one already, and it knows a
  // resend only by identical ciphertext, so a retry must send the same sealed bytes: sealing again would buy a second answer. Taken on
  // use and dropped after RESEAL_AFTER_MS, so asking the same thing again later is a new request.
  type Sealed = ReturnType<typeof sealE2eeRequest>;
  const unanswered = new Map<string, { sealed: Sealed; at: number }>();

  const server: Server = createServer(async (req, res) => {
    const ac = new AbortController();
    let pending: { key: string; sealed: Sealed; at: number } | undefined;
    let resent = false;
    let proofInUse: VerifiedEnclaveProof | undefined; // cleared by a usable answer
    // Observe premature response close from the start of request handling (req "close" fires as soon as
    // readBodyLimited finishes reading the request body, NOT when the client later aborts the response).
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });
    try {
      const authHeader = Buffer.from(req.headers.authorization ?? "", "utf8");
      if (authHeader.length !== expectedAuth.length || !timingSafeEqual(authHeader, expectedAuth)) {
        sendJsonError(res, 401, "unauthorized", "invalid local TIMP proxy token");
        return;
      }

      if (req.method === "GET" && req.url === "/v1/timp/proof") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ proofs: [...proofByEnclave.values()] }));
        return;
      }

      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        sendJsonError(res, 404, "not_found", "unsupported route on local TIMP E2EE proxy");
        return;
      }

      const rawBody = await readBodyLimited(req, MAX_LOCAL_BODY_BYTES);
      if (ac.signal.aborted) return;
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      const model = typeof body.model === "string" ? body.model : "";
      const target = targetByModel.get(model) ?? (opts.targets.length === 1 ? opts.targets[0] : undefined);
      if (!target) {
        sendJsonError(res, 400, "unknown_private_model", `no TIMP enclave configured for model ${model}`);
        return;
      }

      let proof: VerifiedEnclaveProof;
      try {
        proof = await ensureVerified(target);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJsonError(res, 502, "timp_attestation_failed", `TIMP enclave attestation failed (fail-closed; prompt not sent): ${msg}`);
        return;
      }
      if (ac.signal.aborted) return;

      const rawMessages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
      if (rawMessages.length === 0) {
        sendJsonError(res, 400, "missing_messages", "messages array is required");
        return;
      }

      const key = createHash("sha256").update(`${proof.e2eePubkeyHex}\n${rawBody}`).digest("hex");
      const earlier = unanswered.get(key);
      unanswered.delete(key);
      const reuse = earlier && Date.now() - earlier.at < RESEAL_AFTER_MS ? earlier : undefined;
      resent = reuse !== undefined;
      const sealed = reuse?.sealed ?? sealE2eeRequest({
        enclavePubkey: proof.e2eePubkeyHex,
        clientKeyPair,
        messages: rawMessages,
        tools: Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : undefined,
        toolChoice: body.tool_choice,
        parallelToolCalls: typeof body.parallel_tool_calls === "boolean" ? body.parallel_tool_calls : undefined,
        temperature: typeof body.temperature === "number" ? body.temperature : undefined,
        maxTokens:
          typeof body.max_completion_tokens === "number"
            ? body.max_completion_tokens
            : typeof body.max_tokens === "number"
              ? body.max_tokens
              : undefined,
        cacheSalt: sessionSalt,
      });
      const { messages: sealedMessages, requestId } = sealed;
      pending = { key, sealed, at: reuse?.at ?? Date.now() };
      proofInUse = proof;

      const clientWantsStream = body.stream === true;
      const upstreamStream = Boolean(clientWantsStream && target.streamSupported);

      // Forward ONLY opaque TIMP-E2EE-v2 ciphertext + non-sensitive metering fields.
      // Plaintext tools, tool_choice, and prompts stay strictly inside the NaCl Box.
      const upstreamBody: Record<string, unknown> = {
        model,
        messages: sealedMessages,
        stream: upstreamStream,
      };
      if (typeof body.max_tokens === "number") upstreamBody.max_tokens = body.max_tokens;
      if (typeof body.max_completion_tokens === "number") upstreamBody.max_completion_tokens = body.max_completion_tokens;
      if (typeof body.temperature === "number") upstreamBody.temperature = body.temperature;
      if (upstreamStream && body.stream_options) upstreamBody.stream_options = body.stream_options;

      const upstreamToken = opts.getUpstreamToken();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: upstreamStream ? "text/event-stream" : "application/json",
        ...(opts.upstreamHeaders ?? {}),
        ...subagentHeaders(req.headers),
        [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT,
        ...(upstreamToken ? { Authorization: `Bearer ${upstreamToken}` } : {}),
      };

      const upstreamRes = await fetchImpl(upstreamUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(upstreamBody),
        signal: ac.signal,
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => "");
        const noRetry = upstreamRes.headers.get("x-should-retry") === "false";
        if (upstreamRes.status < 500 && !noRetry && !reuse) pending = undefined; // refused at once: no earlier attempt to come back for
        res.writeHead(upstreamRes.status, {
          "Content-Type": upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8",
          ...(noRetry ? { "x-should-retry": "false" } : {}),
        });
        res.end(errText);
        return;
      }

      const contentType = upstreamRes.headers.get("content-type") ?? "";
      if (upstreamStream && contentType.includes("text/event-stream") && upstreamRes.body) {
        // Streaming TIMP-E2EE-CHUNK-v2 decryption
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const decryptor = new E2eeStreamDecryptor({
          clientSecretKey: clientKeyPair.secretKey,
          expectedEnclavePubkey: proof.e2eePubkeyHex,
          expectedRequestId: requestId,
        });
        const reader = upstreamRes.body.getReader();
        const onAbort = () => {
          void reader.cancel().catch(() => {});
        };
        ac.signal.addEventListener("abort", onAbort, { once: true });
        const decoder = new TextDecoder();
        let buffer = "";
        let chunkLineBuffer = "";
        let lastMeta: Record<string, unknown> = {};
        let upstreamError = ""; // why the stream broke off, if it did; a verified answer that is already here stands
        let openError = "";
        let sawChunk = false;
        try {
          let sawDone = false;
          while (!ac.signal.aborted && !sawDone) {
            let done = true;
            let value: Uint8Array | undefined;
            try {
              ({ done, value } = await reader.read());
            } catch (err) {
              upstreamError = err instanceof Error ? err.message : String(err);
            }
            buffer += done ? "\n" : decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line.startsWith("data:")) continue;
              const dataStr = line.slice(5).trim();
              if (dataStr === "[DONE]") {
                sawDone = true;
                break;
              }
              let parsedChunk: Record<string, unknown>;
              try {
                parsedChunk = JSON.parse(dataStr) as Record<string, unknown>;
              } catch {
                continue;
              }
              if (parsedChunk.error) {
                const message = (parsedChunk.error as { message?: unknown }).message;
                upstreamError = typeof message === "string" ? message : "upstream error";
                sawDone = true; // nothing after an error frame is read
                break;
              }
              lastMeta = outerMeta(parsedChunk);
              const choices = parsedChunk.choices as Array<Record<string, unknown>> | undefined;
              const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
              chunkLineBuffer += typeof delta?.content === "string" ? delta.content : "";
              const envLines = chunkLineBuffer.split("\n");
              chunkLineBuffer = envLines.pop() ?? "";
              for (const envLine of envLines) {
                if (!envLine.trim()) continue;
                const outDelta = openedDelta(decryptor.openChunk(envLine));
                sawChunk = true;
                if (Object.keys(outDelta).length === 0) continue; // the final chunk
                writeSseChunk(res, { ...lastMeta, usage: undefined, choices: [{ index: 0, delta: outDelta, finish_reason: null }] });
              }
              if (parsedChunk.usage) writeSseChunk(res, { ...lastMeta, choices: [] });
            }
            if (done) break;
          }
        } catch (err) {
          openError = err instanceof Error ? err.message : String(err);
        } finally {
          ac.signal.removeEventListener("abort", onAbort);
          void reader.cancel().catch(() => {});
        }
        if (ac.signal.aborted) return;
        // The finish reason comes only from inside the box, and is held until here so that nothing can follow it. It is in the
        // final chunk, or the whole answer is one sealed response without a newline (`timp up`, stored answers).
        let whole: Record<string, unknown> | undefined;
        let finishReason: string | undefined;
        const rest = chunkLineBuffer.trim();
        if (!openError && !rest) {
          finishReason = decryptor.finishReason;
        } else if (!openError && !sawChunk && rest.startsWith(E2EE_PREFIX)) {
          try {
            whole = openE2eePayload({
              clientSecretKey: clientKeyPair.secretKey,
              expectedEnclavePubkey: proof.e2eePubkeyHex,
              wireText: rest,
              expectedRequestId: requestId,
              expectedType: "response",
            });
            if (typeof whole.finish_reason !== "string") throw new Error("TIMP-E2EE response has no sealed finish_reason");
            finishReason = whole.finish_reason;
          } catch (err) {
            openError = err instanceof Error ? err.message : String(err);
          }
        }
        if (finishReason === undefined) {
          // An error event, not a silent end: the OpenAI client in pi throws it. "ended without" also makes pi retry, and the
          // retry sends the same sealed bytes (`pending` stays set), so it is not paid twice.
          const reason = openError || upstreamError;
          writeSseChunk(res, {
            error: {
              type: "timp_e2ee_error",
              code: "timp_e2ee_incomplete_answer",
              message: `TIMP private answer is incomplete: the stream ended without a verified final chunk${reason ? ` (${reason})` : ""}`,
            },
          });
          res.end();
          return;
        }
        pending = undefined;
        proofInUse = undefined;
        if (whole) writeSseChunk(res, { ...lastMeta, usage: undefined, choices: [{ index: 0, delta: openedDelta(whole), finish_reason: null }] });
        writeSseChunk(res, { ...lastMeta, usage: undefined, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // Non-streaming JSON response containing TIMP-E2EE-v2 ciphertext
      const respJson = (await upstreamRes.json()) as Record<string, unknown>;
      if (!ac.signal.aborted) pending = undefined; // a whole answer, even one that cannot be opened: the same again would not help
      // It may be paid for, so pi must not ask again by itself: that would buy a new answer.
      const unusable = (code: string, message: string) => sendJsonError(res, 422, code, message, { "x-should-retry": "false" });
      const choices = respJson.choices as Array<Record<string, unknown>> | undefined;
      const msg = choices?.[0]?.message as Record<string, unknown> | undefined;
      const wireOut = typeof msg?.content === "string" ? msg.content : "";
      if (!wireOut.startsWith(E2EE_PREFIX)) {
        unusable("timp_e2ee_unencrypted_response", "upstream did not return a TIMP-E2EE-v2 encrypted response");
        return;
      }
      let opened: Record<string, unknown>;
      try {
        opened = openE2eePayload({
          clientSecretKey: clientKeyPair.secretKey,
          expectedEnclavePubkey: proof.e2eePubkeyHex,
          wireText: wireOut,
          expectedRequestId: requestId,
          expectedType: "response",
        });
      } catch (err) {
        unusable("timp_e2ee_unusable_answer", err instanceof Error ? err.message : String(err));
        return;
      }
      const finishReason = opened.finish_reason;
      if (typeof finishReason !== "string") {
        unusable("timp_e2ee_unusable_answer", "TIMP-E2EE response has no sealed finish_reason");
        return;
      }
      proofInUse = undefined;

      const plainContent = typeof opened.content === "string" ? opened.content : "";
      const plainReasoning = typeof opened.reasoning_content === "string" ? opened.reasoning_content : undefined;
      const plainToolCalls = Array.isArray(opened.tool_calls) ? opened.tool_calls : undefined;
      const usage = respJson.usage as Record<string, unknown> | undefined;

      if (clientWantsStream) {
        emitSynthesizedSse(res, {
          id: typeof respJson.id === "string" ? respJson.id : `chatcmpl-${requestId}`,
          model: typeof respJson.model === "string" ? respJson.model : model,
          content: plainContent,
          reasoningContent: plainReasoning,
          toolCalls: plainToolCalls,
          finishReason,
          usage,
        });
        return;
      }

      const decryptedResponse: Record<string, unknown> = {
        ...outerMeta(respJson),
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: plainContent,
              ...(plainReasoning !== undefined ? { reasoning_content: plainReasoning } : {}),
              ...(plainToolCalls !== undefined ? { tool_calls: plainToolCalls } : {}),
            },
            finish_reason: finishReason,
          },
        ],
      };
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(decryptedResponse));
    } catch (err) {
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJsonError(res, 500, "timp_e2ee_proxy_error", msg);
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      if (proofInUse) forgetProof(proofInUse);
      if (pending) {
        // Counted from the first failure: the server's own limit is as long as this one, and a retry comes after it.
        if (!resent) pending.at = Date.now();
        unanswered.set(pending.key, pending);
        let kept = 0;
        // Newest first: drop the expired ones, and the oldest past the limits.
        [...unanswered].reverse().forEach(([k, u], i) => {
          kept += u.sealed.messages[0].content.length;
          if (i >= MAX_UNANSWERED || kept > MAX_UNANSWERED_CHARS || Date.now() - u.at >= RESEAL_AFTER_MS) unanswered.delete(k);
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    localToken,
    getVerifiedProofs: () => [...proofByEnclave.values()],
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
