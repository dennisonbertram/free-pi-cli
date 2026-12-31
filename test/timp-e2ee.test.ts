import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, X509Certificate, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import vectors from "./fixtures/timp-e2ee-v2.json";
import { applyStartModel, getDefaultModelPath } from "../src/default-model";
import { contextWindowFor, PRIVATE_PROVIDER_NAME } from "../src/provider";
import {
  E2EE_CHUNK_PREFIX,
  E2EE_PREFIX,
  E2EE_VERSION,
  E2eeStreamDecryptor,
  computeAttestationReportData,
  formatX25519Pubkey,
  generateX25519KeyPair,
  isE2eeMessages,
  openE2eePayload,
  parseTdxQuoteBody,
  parseX25519Pubkey,
  sealE2eeRequest,
  startTimpE2eeProxy,
  verifyEnclaveAttestation,
  verifyTdxQuoteSignature,
  type VerifiedEnclaveProof,
} from "../src/timp-e2ee";

function sealAsEnclave(opts: {
  enclaveKeyPair: { publicKey: Uint8Array; secretKey: Uint8Array };
  clientPubkeyHex: string;
  payload: Record<string, unknown>;
  chunk?: boolean;
}): string {
  const clientPub = parseX25519Pubkey(opts.clientPubkeyHex);
  const payload = { ...(opts.chunk ? { type: "chunk", aid: "a".repeat(32) } : { type: "response" }), ...opts.payload };
  const plaintext = new Uint8Array(Buffer.from(JSON.stringify(payload), "utf8"));
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const cipher = nacl.box(plaintext, nonce, clientPub, opts.enclaveKeyPair.secretKey);
  const sealed = new Uint8Array(nonce.length + cipher.length);
  sealed.set(nonce, 0);
  sealed.set(cipher, nonce.length);
  const env = {
    v: E2EE_VERSION,
    epk: formatX25519Pubkey(opts.enclaveKeyPair.publicKey),
    ct: Buffer.from(sealed).toString("base64url"),
  };
  const prefix = opts.chunk ? E2EE_CHUNK_PREFIX : E2EE_PREFIX;
  const body = prefix + Buffer.from(JSON.stringify(env), "utf8").toString("base64url");
  return opts.chunk ? body + "\n" : body;
}

function openAsEnclave(
  enclaveSecretKey: Uint8Array,
  messages: ReadonlyArray<{ content?: unknown }>,
): { clientPubkeyHex: string; inner: Record<string, unknown> } {
  const content = String(messages[0]?.content ?? "");
  const encoded = content.slice(E2EE_PREFIX.length).trim();
  const env = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
    v: number;
    cpk: string;
    ct: string;
  };
  const clientPub = parseX25519Pubkey(env.cpk);
  const sealed = new Uint8Array(Buffer.from(env.ct, "base64url"));
  const nonce = sealed.subarray(0, nacl.box.nonceLength);
  const cipher = sealed.subarray(nacl.box.nonceLength);
  const pt = nacl.box.open(cipher, nonce, clientPub, enclaveSecretKey);
  if (!pt) throw new Error("enclave decrypt failed");
  return {
    clientPubkeyHex: formatX25519Pubkey(clientPub),
    inner: JSON.parse(Buffer.from(pt).toString("utf8")) as Record<string, unknown>,
  };
}

function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derWrap = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
const derSeq = (...items: Buffer[]) => derWrap(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derWrap(0x31, Buffer.concat(items));
const derBitString = (bytes: Buffer) => derWrap(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
const derInt = (val: number) => derWrap(0x02, Buffer.from([val]));
const derOid = (hex: string) => derWrap(0x06, Buffer.from(hex, "hex"));
const derUtcTime = (s: string) => derWrap(0x17, Buffer.from(s, "ascii"));
const derCn = (name: string) => derSeq(derSet(derSeq(derOid("550403"), derWrap(0x0c, Buffer.from(name, "utf8")))));

/** Minimal valid X.509 v3 P-256 certificate in PEM format (works on Node/Bun across all OSes, no openssl needed). */
function makeP256CertPem(opts: {
  subjectCn: string;
  issuerCn: string;
  subjectSpkiDer: Buffer;
  issuerPrivateKey: KeyObject;
}): string {
  const ecdsaSha256Alg = derSeq(derOid("2a8648ce3d040302"));
  const tbs = derSeq(
    derWrap(0xa0, derInt(2)), // v3
    derInt(1),
    ecdsaSha256Alg,
    derCn(opts.issuerCn),
    derSeq(derUtcTime("240101000000Z"), derUtcTime("350101000000Z")),
    derCn(opts.subjectCn),
    opts.subjectSpkiDer,
  );
  const sigDer = cryptoSign("sha256", tbs, opts.issuerPrivateKey);
  const certDer = derSeq(tbs, ecdsaSha256Alg, derBitString(sigDer));
  const b64 = certDer.toString("base64").replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`;
}

/** Builds a cryptographically signed Intel TDX DCAP v4 quote with a real ECDSA-P256 attestation key + QE report + PCK cert chain. */
function buildSignedTdxV4Quote(opts: {
  mrtd: Buffer;
  rtmr3: Buffer;
  reportData: Buffer;
  rtmr012?: Buffer[];
  tdDebug?: boolean;
  qe?: { mrsigner?: string; isvprodid?: number; debug?: boolean };
}): { quote: Buffer; rootFingerprint: string } {
  const rootKp = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const leafKp = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const attKp = generateKeyPairSync("ec", { namedCurve: "P-256" });

  const rootSpki = rootKp.publicKey.export({ format: "der", type: "spki" });
  const leafSpki = leafKp.publicKey.export({ format: "der", type: "spki" });
  const attSpki = attKp.publicKey.export({ format: "der", type: "spki" });
  // Uncompressed P-256 point (64 bytes x||y) sits at the tail of the 91-byte SPKI DER after 0x04.
  const attPub64 = attSpki.subarray(attSpki.length - 64);

  const rootPem = makeP256CertPem({ subjectCn: "Test Root CA", issuerCn: "Test Root CA", subjectSpkiDer: rootSpki, issuerPrivateKey: rootKp.privateKey });
  const leafPem = makeP256CertPem({ subjectCn: "Test PCK Leaf", issuerCn: "Test Root CA", subjectSpkiDer: leafSpki, issuerPrivateKey: rootKp.privateKey });
  const rootFp = new X509Certificate(rootPem).fingerprint256.replace(/:/g, "").toLowerCase();

  const header = Buffer.alloc(48);
  header.writeUInt16LE(4, 0); // version = 4
  header.writeUInt16LE(2, 2); // att_key_type = ECDSA-P256
  header.writeUInt32LE(0x00000081, 4); // tee_type = Intel TDX
  const body = Buffer.alloc(584);
  if (opts.tdDebug) body[120] = 1;
  opts.mrtd.copy(body, 136);
  opts.rtmr012?.forEach((r, i) => r.copy(body, 328 + 48 * i));
  opts.rtmr3.copy(body, 472);
  opts.reportData.copy(body, 520);

  const signedHeaderBody = Buffer.concat([header, body]);
  const quoteSig = cryptoSign("sha256", signedHeaderBody, { key: attKp.privateKey, dsaEncoding: "ieee-p1363" });

  const qeAuth = Buffer.alloc(32, 0x55);
  const qeReport = Buffer.alloc(384);
  if (opts.qe?.debug) qeReport[48] = 0x02;
  Buffer.from(opts.qe?.mrsigner ?? "dc9e2a7c6f948f17474e34a7fc43ed030f7c1563f1babddf6340c82e0e54a8c5", "hex").copy(qeReport, 128);
  qeReport.writeUInt16LE(opts.qe?.isvprodid ?? 2, 256);
  createHash("sha256").update(attPub64).update(qeAuth).digest().copy(qeReport, 320);
  const qeReportSig = cryptoSign("sha256", qeReport, { key: leafKp.privateKey, dsaEncoding: "ieee-p1363" });

  const pemChain = Buffer.from(leafPem + rootPem, "utf8");
  const innerHdr = Buffer.alloc(6);
  innerHdr.writeUInt16LE(5, 0); // PEM cert chain
  innerHdr.writeUInt32LE(pemChain.length, 2);
  const qeAuthLen = Buffer.alloc(2);
  qeAuthLen.writeUInt16LE(qeAuth.length, 0);
  const certData = Buffer.concat([qeReport, qeReportSig, qeAuthLen, qeAuth, innerHdr, pemChain]);

  const certHdr = Buffer.alloc(6);
  certHdr.writeUInt16LE(6, 0); // QE Report Certification Data
  certHdr.writeUInt32LE(certData.length, 2);
  const sigData = Buffer.concat([quoteSig, attPub64, certHdr, certData]);
  const sigLen = Buffer.alloc(4);
  sigLen.writeUInt32LE(sigData.length, 0);

  return { quote: Buffer.concat([signedHeaderBody, sigLen, sigData]), rootFingerprint: rootFp };
}

describe("timp-e2ee crypto", () => {
  test("sealE2eeRequest and openE2eePayload round-trip with request_id and enclave pubkey binding", () => {
    const clientKp = generateX25519KeyPair();
    const enclaveKp = generateX25519KeyPair();
    const enclavePubHex = formatX25519Pubkey(enclaveKp.publicKey);

    const { messages, requestId } = sealE2eeRequest({
      enclavePubkey: enclavePubHex,
      clientKeyPair: clientKp,
      messages: [{ role: "user", content: "secret prompt 123" }],
      tools: [{ type: "function", function: { name: "read" } }],
      temperature: 0.2,
      maxTokens: 256,
      cacheSalt: "salt-1",
    });

    expect(isE2eeMessages(messages)).toBe(true);
    expect(messages[0].content).not.toContain("secret prompt 123");
    expect(messages[0].content).not.toContain("read");

    const { clientPubkeyHex, inner } = openAsEnclave(enclaveKp.secretKey, messages);
    expect(clientPubkeyHex).toBe(formatX25519Pubkey(clientKp.publicKey));
    expect(inner.rid).toBe(requestId);
    expect(inner.v).toBe(2);
    expect(inner.type).toBe("request");
    expect(messages[0].content.startsWith("TIMP-E2EE-v2:")).toBe(true);
    expect(inner.messages).toEqual([{ role: "user", content: "secret prompt 123" }]);
    expect(inner.cache_salt).toBe("salt-1");

    const wireResp = sealAsEnclave({
      enclaveKeyPair: enclaveKp,
      clientPubkeyHex,
      payload: { rid: requestId, content: "secret reply 456", reasoning_content: "thinking..." },
    });
    expect(wireResp).not.toContain("secret reply 456");

    const opened = openE2eePayload({
      clientSecretKey: clientKp.secretKey,
      expectedEnclavePubkey: enclavePubHex,
      wireText: wireResp,
      expectedRequestId: requestId,
      expectedType: "response",
    });
    expect(opened.content).toBe("secret reply 456");
    expect(opened.reasoning_content).toBe("thinking...");

    // Wrong request_id fails closed
    expect(() =>
      openE2eePayload({
        clientSecretKey: clientKp.secretKey,
        expectedEnclavePubkey: enclavePubHex,
        wireText: wireResp,
        expectedRequestId: "wrong-rid",
        expectedType: "response",
      }),
    ).toThrow(/request_id mismatch/);

    // Wrong enclave pubkey fails closed
    const attackerKp = generateX25519KeyPair();
    expect(() =>
      openE2eePayload({
        clientSecretKey: clientKp.secretKey,
        expectedEnclavePubkey: formatX25519Pubkey(attackerKp.publicKey),
        wireText: wireResp,
        expectedRequestId: requestId,
        expectedType: "response",
      }),
    ).toThrow(/enclave public key mismatch/);
  });

  test("E2eeStreamDecryptor enforces monotonic chunk sequence numbers", () => {
    const clientKp = generateX25519KeyPair();
    const enclaveKp = generateX25519KeyPair();
    const clientPubHex = formatX25519Pubkey(clientKp.publicKey);
    const enclavePubHex = formatX25519Pubkey(enclaveKp.publicKey);

    const c0 = sealAsEnclave({ enclaveKeyPair: enclaveKp, clientPubkeyHex: clientPubHex, payload: { rid: "r1", seq: 0, content: "hel" }, chunk: true });
    const c1 = sealAsEnclave({ enclaveKeyPair: enclaveKp, clientPubkeyHex: clientPubHex, payload: { rid: "r1", seq: 1, content: "lo" }, chunk: true });

    const dec = new E2eeStreamDecryptor({
      clientSecretKey: clientKp.secretKey,
      expectedEnclavePubkey: enclavePubHex,
      expectedRequestId: "r1",
    });
    expect(dec.openChunk(c0).content).toBe("hel");
    expect(dec.openChunk(c1).content).toBe("lo");
    // Replaying c1 fails closed
    expect(() => dec.openChunk(c1)).toThrow(/sequence mismatch/);
  });
});

describe("TIMP-E2EE-v2 refusals", () => {
  const client = generateX25519KeyPair();
  const enclave = generateX25519KeyPair();
  const clientPubkeyHex = formatX25519Pubkey(client.publicKey);
  const keys = { clientSecretKey: client.secretKey, expectedEnclavePubkey: formatX25519Pubkey(enclave.publicKey) };
  const seal = (payload: Record<string, unknown>, chunk = false) => sealAsEnclave({ enclaveKeyPair: enclave, clientPubkeyHex, payload, chunk });
  const chunk = (payload: Record<string, unknown>) => seal({ rid: "r", ...payload }, true);
  const open = (wireText: string) => openE2eePayload({ ...keys, wireText, expectedRequestId: "r", expectedType: "response" });
  const decryptor = () => new E2eeStreamDecryptor({ ...keys, expectedRequestId: "r" });
  const reframe = (wire: string, edit: (env: Record<string, unknown>) => void, prefix = E2EE_PREFIX) => {
    const env = JSON.parse(Buffer.from(wire.slice(wire.indexOf(":") + 1), "base64url").toString("utf8")) as Record<string, unknown>;
    edit(env);
    return prefix + Buffer.from(JSON.stringify(env)).toString("base64url");
  };

  test("the request echoed back as an answer is refused by its sealed type", () => {
    // NaCl Box uses one key for both directions, so a relay can relabel the request and it decrypts.
    const sealed = sealE2eeRequest({ enclavePubkey: enclave.publicKey, clientKeyPair: client, messages: [{ role: "user", content: "x" }], requestId: "r" });
    const echoed = reframe(sealed.messages[0].content, (env) => (env.epk = keys.expectedEnclavePubkey));
    expect(() => open(echoed)).toThrow(/not a response/);
  });

  test("a chunk is not a response, and a response is not a chunk", () => {
    const asResponse = chunk({ seq: 0, content: "a" }).trim().replace(E2EE_CHUNK_PREFIX, E2EE_PREFIX);
    expect(() => open(asResponse)).toThrow(/not a response/);
    const asChunk = seal({ rid: "r", seq: 0, content: "a" }).replace(E2EE_PREFIX, E2EE_CHUNK_PREFIX);
    expect(() => decryptor().openChunk(asChunk)).toThrow(/not a chunk/);
  });

  test("a wrong or missing request id and a sequence gap are refused", () => {
    expect(() => open(seal({ content: "a" }))).toThrow(/request_id mismatch/);
    expect(() => open(seal({ rid: "other", content: "a" }))).toThrow(/request_id mismatch/);
    expect(() => decryptor().openChunk(chunk({ seq: 1, content: "a" }))).toThrow(/sequence mismatch/);
    expect(() => decryptor().openChunk(chunk({ content: "a" }))).toThrow(/sequence mismatch/);
  });

  test("the finish reason is known only after a valid final chunk, and nothing may follow it", () => {
    for (const bad of [{ chunks: 1, finish_reason: "stop" }, { chunks: 3, finish_reason: "stop" }, { chunks: 2 }]) {
      const d = decryptor();
      d.openChunk(chunk({ seq: 0, content: "a" }));
      expect(() => d.openChunk(chunk({ seq: 1, final: true, ...bad }))).toThrow(/final chunk is invalid/);
      expect(d.finishReason).toBeUndefined();
    }
    const d = decryptor();
    d.openChunk(chunk({ seq: 0, content: "a" }));
    expect(d.finishReason).toBeUndefined();
    d.openChunk(chunk({ seq: 1, final: true, chunks: 2, finish_reason: "length" }));
    expect(d.finishReason).toBe("length");
    expect(() => d.openChunk(chunk({ seq: 2, content: "more" }))).toThrow(/after the final chunk/);
  });

  test("chunks of two answers cannot be mixed, and every chunk names its answer", () => {
    for (const aid of [undefined, "", 7]) {
      expect(() => decryptor().openChunk(chunk({ seq: 0, content: "a", aid }))).toThrow(/another answer/);
    }
    for (const second of [{ seq: 1, content: "b" }, { seq: 1, final: true, chunks: 2, finish_reason: "stop" }]) {
      for (const aid of ["b".repeat(32), undefined]) {
        const d = decryptor();
        d.openChunk(chunk({ seq: 0, content: "a" }));
        expect(() => d.openChunk(chunk({ ...second, aid }))).toThrow(/another answer/);
        expect(d.finishReason).toBeUndefined();
      }
    }
  });

  test("v1 is refused", () => {
    const good = seal({ rid: "r", content: "a" });
    expect(() => open(good.replace("TIMP-E2EE-v2:", "TIMP-E2EE-v1:"))).toThrow(/not a TIMP-E2EE-v2 envelope/);
    expect(() => open(reframe(good, (env) => (env.v = 1)))).toThrow(/unsupported TIMP-E2EE version: 1/);
    expect(isE2eeMessages([{ content: "TIMP-E2EE-v1:abc" }])).toBe(false);
  });
});

describe("interoperability with protocol/timp/e2ee.py (committed vectors)", () => {
  const keys = {
    clientSecretKey: new Uint8Array(Buffer.from(vectors.client_secret_key, "hex")),
    expectedEnclavePubkey: vectors.enclave_public_key,
    expectedRequestId: vectors.rid,
  };

  test("opens a response and a stream that Python sealed", () => {
    const response = openE2eePayload({ ...keys, wireText: vectors.response, expectedType: "response" });
    expect([response.content, response.finish_reason]).toEqual(["answer \u2713", "tool_calls"]);
    const d = new E2eeStreamDecryptor(keys);
    expect(vectors.chunks.map((c) => d.openChunk(c).content ?? "").join("")).toBe("answer \u2713");
    expect(d.finishReason).toBe("length");
    for (const stray of [vectors.chunk_of_another_answer, vectors.chunk_without_aid]) {
      const mixed = new E2eeStreamDecryptor(keys);
      mixed.openChunk(vectors.chunks[0]!);
      expect(() => mixed.openChunk(stray)).toThrow(/another answer/);
    }
  });

  test("the request has the fields Python seals", () => {
    const { inner } = openAsEnclave(new Uint8Array(Buffer.from(vectors.enclave_secret_key, "hex")), [{ content: vectors.request }]);
    const sealed = sealE2eeRequest({
      enclavePubkey: vectors.enclave_public_key,
      clientKeyPair: generateX25519KeyPair(),
      messages: vectors.messages,
      requestId: vectors.rid,
      temperature: 0.5,
      maxTokens: 7,
    });
    const ours = openAsEnclave(new Uint8Array(Buffer.from(vectors.enclave_secret_key, "hex")), sealed.messages).inner;
    expect(ours).toEqual(inner);
  });
});

describe("startTimpE2eeProxy sealed answers", () => {
  type Seal = (payload: Record<string, unknown>, chunk?: boolean) => string;
  const sse = (...frames: Array<Record<string, unknown> | "[DONE]">) =>
    new Response(frames.map((f) => `data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`).join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });
  const frame = (content: string, extra: Record<string, unknown> = {}) => ({ id: "c1", choices: [{ index: 0, delta: { content }, finish_reason: null, ...extra }] });
  const whole = (seal: Seal, reason = "length") =>
    sse(frame(seal({ seq: 0, content: "hel" }, true)), frame(seal({ seq: 1, final: true, chunks: 2, finish_reason: reason }, true), { finish_reason: "stop" }), "[DONE]");

  async function start(answer: (seal: Seal, body: string) => Response, streamSupported = true) {
    let enclave = generateX25519KeyPair();
    let verifications = 0;
    const sent: string[] = [];
    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://upstream.invalid/v1",
      getUpstreamToken: () => "t",
      targets: [{ modelId: "private/qwen4", enclaveUrl: "https://enclave.example", streamSupported }],
      verifyImpl: async () => {
        verifications++;
        return { e2eePubkeyHex: formatX25519Pubkey(enclave.publicKey) } as VerifiedEnclaveProof;
      },
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        sent.push(body.messages[0]!.content);
        let opened: ReturnType<typeof openAsEnclave>;
        try {
          opened = openAsEnclave(enclave.secretKey, body.messages);
        } catch {
          return new Response('{"error":{"code":"invalid_e2ee_envelope"}}', { status: 400 });
        }
        const seal: Seal = (payload, chunk) =>
          sealAsEnclave({ enclaveKeyPair: enclave, clientPubkeyHex: opened.clientPubkeyHex, payload: { rid: opened.inner.rid, ...payload }, chunk });
        return answer(seal, body.messages[0]!.content);
      }) as unknown as typeof fetch,
    });
    const ask = async (stream = true) => {
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localToken}` },
        body: JSON.stringify({ model: "private/qwen4", stream, messages: [{ role: "user", content: "secret" }] }),
      });
      return { status: res.status, text: await res.text() };
    };
    return { proxy, ask, sent, verifications: () => verifications, restart: () => (enclave = generateX25519KeyPair()) };
  }

  /** What pi itself makes of the proxy's answer. */
  const piAnswer = (proxy: { baseUrl: string; localToken: string }) =>
    streamSimple(
      { id: "private/qwen4", name: "q", api: "openai-completions", provider: "free-pi-private", baseUrl: proxy.baseUrl, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 },
      normalizeContext({ messages: [{ role: "user", content: "secret", timestamp: 0 }] }),
      { apiKey: proxy.localToken, maxRetries: 0 },
    ).result();

  test("the finish reason comes from the sealed final chunk, never from outside", async () => {
    const t = await start((seal) => whole(seal));
    try {
      const { text } = await t.ask();
      expect(text).toContain('"finish_reason":"length"');
      expect(text).not.toContain('"finish_reason":"stop"');
      expect(text).toContain("data: [DONE]");
      expect((await piAnswer(t.proxy)).stopReason).toBe("length");
    } finally {
      await t.proxy.close();
    }
  });

  /** What `timp up` and a stored answer send: one sealed response without a newline, then the finish reason and usage. */
  const onePiece = (seal: Seal, payload: Record<string, unknown> = {}) =>
    sse(frame(seal({ content: "hello", finish_reason: "length", ...payload })), { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { total_tokens: 3 } }, "[DONE]");

  test("a sealed stream answered in one piece is the whole answer", async () => {
    const tool_calls = [{ id: "a", type: "function", function: { name: "read", arguments: "{}" } }];
    const t = await start((seal) => onePiece(seal, { reasoning_content: "think", tool_calls, finish_reason: "tool_calls" }));
    try {
      const { text } = await t.ask();
      expect(text).toContain('"content":"hello"');
      expect(text).toContain('"reasoning_content":"think"');
      expect(text).toContain('"tool_calls":[{"index":0,');
      expect(text).toContain('"finish_reason":"tool_calls"');
      expect(text).not.toContain('"finish_reason":"stop"');
      expect(text).toContain('"total_tokens":3');
      expect(text).toContain("data: [DONE]");
      const message = await piAnswer(t.proxy);
      expect(message.stopReason).toBe("toolUse");
      expect(message.content.map((c) => c.type)).toEqual(expect.arrayContaining(["thinking", "text", "toolCall"]));
    } finally {
      await t.proxy.close();
    }
  });

  test("a chunked tool call without an index gets its position", async () => {
    const t = await start((seal) =>
      sse(
        frame(seal({ seq: 0, tool_calls: [{ id: "a" }, { id: "b" }] }, true)),
        frame(seal({ seq: 1, final: true, chunks: 2, finish_reason: "tool_calls" }, true)),
        "[DONE]",
      ),
    );
    try {
      expect((await t.ask()).text).toContain('"tool_calls":[{"index":0,"id":"a"},{"index":1,"id":"b"}]');
    } finally {
      await t.proxy.close();
    }
  });

  test("a lost connection after the sealed final chunk keeps the verified answer", async () => {
    const t = await start((seal) => {
      const frames = [frame(seal({ seq: 0, content: "hel" }, true)), frame(seal({ seq: 1, final: true, chunks: 2, finish_reason: "stop" }, true))];
      let sent = 0;
      return new Response(
        new ReadableStream({
          pull: (c) => (sent < frames.length ? c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frames[sent++])}\n\n`)) : c.error(new Error("connection lost"))),
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });
    try {
      const { text } = await t.ask();
      expect(text).toContain('"finish_reason":"stop"');
      expect(text).toContain("data: [DONE]");
      expect(text).not.toContain("incomplete");
    } finally {
      await t.proxy.close();
    }
  });

  const forgedStop = { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { total_tokens: 3 } };
  const cuts: Array<[string, (seal: Seal) => Response]> = [
    ["a stream that ends early", (seal) => sse(frame(seal({ seq: 0, content: "hel" }, true)), forgedStop)],
    ["[DONE] before the final chunk", (seal) => sse(frame(seal({ seq: 0, content: "hel" }, true)), forgedStop, "[DONE]")],
    ["a wrong chunk count", (seal) => sse(frame(seal({ seq: 0, final: true, chunks: 2, finish_reason: "stop" }, true)), "[DONE]")],
    ["a chunk after the final one", (seal) => sse(frame(seal({ seq: 0, final: true, chunks: 1, finish_reason: "stop" }, true)), frame(seal({ seq: 1, content: "x" }, true)), "[DONE]")],
    ["a one-piece answer without a sealed finish_reason", (seal) => onePiece(seal, { finish_reason: undefined })],
    ["a one-piece answer after a chunk", (seal) => sse(frame(seal({ seq: 0, content: "hel" }, true)), frame(seal({ content: "a", finish_reason: "stop" })), "[DONE]")],
    ["leftover text after the final chunk", (seal) => sse(frame(seal({ seq: 0, final: true, chunks: 1, finish_reason: "stop" }, true)), frame("forged text"), "[DONE]")],
    ["a final chunk of another answer", (seal) => sse(frame(seal({ seq: 0, content: "hel" }, true)), frame(seal({ seq: 1, final: true, chunks: 2, finish_reason: "stop", aid: "b".repeat(32) }, true)), "[DONE]")],
    ["a chunk without an answer id", (seal) => sse(frame(seal({ seq: 0, content: "hel", aid: undefined }, true)), frame(seal({ seq: 1, final: true, chunks: 2, finish_reason: "stop" }, true)), "[DONE]")],
    ["a plaintext delta", () => sse(frame("plain forged text\n"), "[DONE]")],
    ["an upstream error frame", (seal) => sse(frame(seal({ seq: 0, content: "hel" }, true)), { error: { message: "boom" } })],
    ["a lost connection", () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("connection lost")) }), { headers: { "Content-Type": "text/event-stream" } })],
  ];

  test.each(cuts)("%s is an error to pi, never a finished answer; the retry sends the same bytes and verifies again", async (_name, cut) => {
    let broken = true;
    const t = await start((seal) => (broken ? cut(seal) : onePiece(seal, { finish_reason: "stop" })));
    try {
      const { text } = await t.ask();
      expect(text).toContain("timp_e2ee_incomplete_answer");
      expect(text).not.toContain("[DONE]");
      expect(text).not.toContain('"finish_reason":"');
      expect(text).not.toContain("forged text");
      expect(t.proxy.getVerifiedProofs()).toHaveLength(0);
      const message = await piAnswer(t.proxy);
      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toContain("incomplete");
      expect(isRetryableAssistantError(message)).toBe(true);
      broken = false;
      expect((await t.ask()).text).toContain('"content":"hello"');
      expect(t.sent[2]).toBe(t.sent[0]!); // [1] is pi's differently shaped request
      expect(t.verifications()).toBe(3);
    } finally {
      await t.proxy.close();
    }
  });

  test("an answer that is cut at the server's time limit is asked for again with the same bytes", async () => {
    const real = Date.now;
    let late = 0;
    Date.now = () => real() + late;
    const t = await start((seal) => {
      if (t.sent.length === 1) late += 10 * 60_000;
      return sse(frame(seal({ seq: 0, content: "hel" }, true)));
    });
    try {
      await t.ask();
      await t.ask();
      expect(t.sent[1]).toBe(t.sent[0]!);
      late += 10 * 60_000; // Later it is a new question.
      await t.ask();
      expect(t.sent[2]).not.toBe(t.sent[0]!);
    } finally {
      Date.now = real;
      await t.proxy.close();
    }
  });

  test.each([true, false])("after a restart the refused request fails once and the next one recovers (stream: %s)", async (stream) => {
    const t = await start(
      (seal) => (stream ? whole(seal) : Response.json({ choices: [{ message: { content: seal({ content: "hi", finish_reason: "stop" }) } }] })),
      stream,
    );
    try {
      expect((await t.ask(stream)).status).toBe(200);
      t.restart();
      // The stale proof seals to the old key; the machine refuses, and nothing is sent again on its own.
      expect((await t.ask(stream)).status).toBe(400);
      expect(t.sent).toHaveLength(2);
      expect((await t.ask(stream)).status).toBe(200);
      expect(t.verifications()).toBe(2);
      expect(t.sent[2]).not.toBe(t.sent[1]!);
    } finally {
      await t.proxy.close();
    }
  });

  const whole200 = (content: string) => () => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  test.each<[string, (seal: Seal) => Response]>([
    ["no sealed finish_reason", (seal) => whole200(seal({ content: "a" }))()],
    ["a chunk as the response", (seal) => whole200(seal({ seq: 0, content: "a" }, true).trim().replace(E2EE_CHUNK_PREFIX, E2EE_PREFIX))()],
    ["a v1 answer", () => whole200("TIMP-E2EE-v1:abc")()],
  ])("a whole answer with %s is an error that pi does not pay for again, and the proof is forgotten", async (_name, answer) => {
    const t = await start(answer, false);
    try {
      const message = await piAnswer(t.proxy);
      expect(message.stopReason).toBe("error");
      expect(isRetryableAssistantError(message)).toBe(false);
      expect(t.sent).toHaveLength(1);
      const { status, text } = await t.ask(false);
      expect(status).toBe(422);
      expect(text).not.toContain('"finish_reason"');
      expect(t.proxy.getVerifiedProofs()).toHaveLength(0);
    } finally {
      await t.proxy.close();
    }
  });
});

describe("timp-e2ee TDX attestation verification", () => {
  test("verifies signed TDX quote ECDSA chain, measurements, TLS SPKI, and nonce; rejects unsigned/tampered quotes", async () => {
    const meter = "0x9355166e067b85b745e66006Ec11B1FBE63e1b7D";
    const peerSpki = createHash("sha256").update("fake-spki").digest();
    const mrtd = Buffer.alloc(48, 0x11);
    const rtmr3 = Buffer.alloc(48, 0x22);
    const e2eeKp = generateX25519KeyPair();

    let trustedRootFp = "";
    const makeFetcher = (overrideMrtd?: Buffer, tamperSig = false) => async (_url: string, nonceHex: string) => {
      const nonce = Buffer.from(nonceHex, "hex");
      const rd32 = computeAttestationReportData(meter, peerSpki, e2eeKp.publicKey, nonce);
      const rd64 = Buffer.concat([rd32, Buffer.alloc(32)]);
      const { quote, rootFingerprint } = buildSignedTdxV4Quote({ mrtd: overrideMrtd ?? mrtd, rtmr3, reportData: rd64 });
      trustedRootFp = rootFingerprint;
      if (tamperSig) quote[48 + 584 + 4] ^= 0xff; // flip a bit in quote ECDSA signature
      return {
        peerTlsSpkiSha256: peerSpki,
        report: {
          meter_address: meter,
          model_id: "Jaython/Qwen4-35B-A3B-FP8-Uncensored",
          tls_pubkey_sha256: "0x" + peerSpki.toString("hex"),
          e2ee_x25519_pubkey: formatX25519Pubkey(e2eeKp.publicKey),
          tdx_quote: "0x" + quote.toString("hex"),
          gpu_evidence: { available: true, collected: true },
        },
      };
    };

    const sample = buildSignedTdxV4Quote({ mrtd, rtmr3, reportData: Buffer.alloc(64) });
    const parsed = parseTdxQuoteBody(sample.quote);
    expect(parsed.mrtd).toBe(mrtd.toString("hex"));
    expect(parsed.rtmr3).toBe(rtmr3.toString("hex"));
    expect(() => verifyTdxQuoteSignature(sample.quote, { trustedRootFingerprints: [sample.rootFingerprint] })).not.toThrow();
    // Untrusted root CA (default Intel SGX Root CA does not match test CA) fails closed
    expect(() => verifyTdxQuoteSignature(sample.quote)).toThrow(/root CA fingerprint untrusted/);

    // Signed quote with matching root CA passes. The fetcher makes the root, so it adds it to the trusted ones.
    const roots: string[] = [];
    const proof = await verifyEnclaveAttestation(
      {
        enclaveUrl: "https://enclave.example",
        expectedMrtd: [mrtd.toString("hex")],
        expectedRtmr3: [rtmr3.toString("hex")],
        trustedRootFingerprints: roots,
      },
      async (url, nonceHex) => {
        const res = await makeFetcher()(url, nonceHex);
        roots.push(trustedRootFp);
        return res;
      },
    );
    expect(proof.meterAddress).toBe(meter);
    expect(proof.e2eePubkeyHex).toBe(formatX25519Pubkey(e2eeKp.publicKey));
    expect(proof.gpuEvidenceCollected).toBe(true);

    // Tampered quote signature fails closed
    await expect(
      verifyEnclaveAttestation(
        {
          enclaveUrl: "https://enclave.example",
          expectedMrtd: [mrtd.toString("hex")],
          expectedRtmr3: [rtmr3.toString("hex")],
          trustedRootFingerprints: [trustedRootFp || sample.rootFingerprint],
        },
        makeFetcher(undefined, true),
      ),
    ).rejects.toThrow(/ECDSA signature verification failed/);
  });
});

describe("TIMP five-register pins", () => {
  const names = ["Mrtd", "Rtmr0", "Rtmr1", "Rtmr2", "Rtmr3"] as const;
  const values = names.map((_, i) => Buffer.alloc(48, 0x10 + i));
  const allPins = Object.fromEntries(names.map((n, i) => [`expected${n}`, [values[i]!.toString("hex")]]));

  function verify(
    policy: Record<string, unknown>,
    quote: { tdDebug?: boolean; qe?: Parameters<typeof buildSignedTdxV4Quote>[0]["qe"] } = {},
    forge: { report?: Record<string, unknown>; upper?: number } = {},
  ) {
    const e2eeKey = generateX25519KeyPair().publicKey;
    const meter = "0x9355166e067b85b745e66006Ec11B1FBE63e1b7D";
    const peerSpki = createHash("sha256").update("fake-spki").digest();
    const trustedRootFingerprints: string[] = [];
    return verifyEnclaveAttestation(
      { enclaveUrl: "https://enclave.example", trustedRootFingerprints, ...policy },
      async (_url, nonceHex) => {
        const rd32 = computeAttestationReportData(meter, peerSpki, e2eeKey, Buffer.from(nonceHex, "hex"));
        const built = buildSignedTdxV4Quote({
          ...quote,
          mrtd: values[0]!,
          rtmr012: values.slice(1, 4),
          rtmr3: values[4]!,
          reportData: Buffer.concat([rd32, Buffer.alloc(32, forge.upper ?? 0)]),
        });
        trustedRootFingerprints.push(built.rootFingerprint);
        return {
          peerTlsSpkiSha256: peerSpki,
          report: {
            meter_address: meter,
            tls_pubkey_sha256: "0x" + peerSpki.toString("hex"),
            e2ee_x25519_pubkey: formatX25519Pubkey(e2eeKey),
            tdx_quote: "0x" + built.quote.toString("hex"),
            ...forge.report,
          },
        };
      },
    );
  }

  test("the quote binds the E2EE key, zero upper bytes and the v2 scheme", async () => {
    const swapped = { e2ee_x25519_pubkey: formatX25519Pubkey(generateX25519KeyPair().publicKey) };
    await expect(verify(allPins, {}, { report: swapped })).rejects.toThrow(/report_data does not match/);
    await expect(verify(allPins, {}, { upper: 1 })).rejects.toThrow(/nonzero bytes/);
    await expect(verify(allPins, {}, { report: { report_data_scheme: "timp.attest.v1" } })).rejects.toThrow(/report_data_scheme/);
    await expect(verify(allPins, {}, { report: { report_data_scheme: "timp.attest.v2" } })).resolves.toBeDefined();
    // The same bytes as protocol/timp/enclave.py compute_report_data.
    expect(computeAttestationReportData("0x" + "11".repeat(20), Buffer.alloc(32, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4)).toString("hex")).toBe(
      createHash("sha256")
        .update(Buffer.concat([Buffer.from("timp.attest.v2\0"), Buffer.alloc(20, 0x11), Buffer.alloc(32, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4)]))
        .digest("hex"),
    );
  });

  test("all five pins match", async () => {
    await expect(verify({ ...allPins, requireAllRegisters: true })).resolves.toBeDefined();
  });

  test.each([...names])("%s mismatch throws", async (name) => {
    const policy = { ...allPins, [`expected${name}`]: ["ff".repeat(48)], requireAllRegisters: true };
    await expect(verify(policy)).rejects.toThrow(`TIMP TDX ${name.toUpperCase()} mismatch`);
  });

  test.each([...names])("requireAllRegisters refuses a missing or empty %s pin", async (name) => {
    for (const pins of [undefined, []]) {
      const policy = { ...allPins, [`expected${name}`]: pins, requireAllRegisters: true };
      await expect(verify(policy)).rejects.toThrow(`missing required expected${name}`);
    }
  });

  test.each(["Mrtd", "Rtmr3"])("%s is mandatory without requireAllRegisters", async (name) => {
    const policy = { expectedMrtd: allPins.expectedMrtd, expectedRtmr3: allPins.expectedRtmr3, [`expected${name}`]: undefined };
    await expect(verify(policy)).rejects.toThrow(`missing required expected${name} pin(s) (env FREEPI_TIMP_EXPECTED_${name.toUpperCase()}`);
  });

  test("a debug-mode TD is refused", async () => {
    await expect(verify(allPins, { tdDebug: true })).rejects.toThrow(/debug-mode TD/);
  });

  test.each([
    [{ mrsigner: "ab".repeat(32) }, /not from Intel's TD quoting enclave/],
    [{ isvprodid: 1 }, /not from Intel's TD quoting enclave/],
    [{ debug: true }, /quoting enclave is running in debug mode/],
  ])("a foreign or debug quoting enclave is refused: %o", async (qe, error) => {
    await expect(verify(allPins, { qe })).rejects.toThrow(error);
  });

  test.each([false, true])("a weak target never vouches for a strict one on the same enclave (concurrent: %s)", async (concurrent) => {
    let upstreamCalls = 0;
    const weak = { modelId: "weak", enclaveUrl: "https://enclave.example", expectedMrtd: ["aa"], expectedRtmr3: ["bb"] };
    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://upstream.invalid/v1",
      getUpstreamToken: () => "t",
      targets: [weak, { ...weak, modelId: "strict", requireAllRegisters: true }],
      verifyImpl: async (policy) => {
        await new Promise((r) => setTimeout(r, 20)); // keep the weak verification in flight
        if (policy.requireAllRegisters) throw new Error("strict policy rejected");
        return { e2eePubkeyHex: formatX25519Pubkey(generateX25519KeyPair().publicKey) } as VerifiedEnclaveProof;
      },
      fetchImpl: (async () => {
        upstreamCalls++;
        return new Response("{}", { status: 418 });
      }) as unknown as typeof fetch,
    });
    const send = async (model: string) => {
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localToken}` },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "secret" }] }),
      });
      return res.status;
    };
    try {
      const statuses = concurrent
        ? await Promise.all([send("weak"), send("strict")])
        : [await send("weak"), await send("strict")];
      expect(statuses).toEqual([418, 502]);
      expect(upstreamCalls).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  test("mainnet opt-in wins over an env URL for the mainnet model", async () => {
    const { privateModelsFor, timpTargetsFor } = await import("../src/pi-launch");
    const targets = timpTargetsFor(
      privateModelsFor({} as never, { FREEPI_TIMP_MAINNET: "1", FREEPI_TIMP_ENCLAVE_URL: "https://enclave.example" }),
    );
    expect(targets).toHaveLength(1);
    expect(targets[0]!.requireAllRegisters).toBe(true);
    expect(targets[0]!.enclaveUrl).not.toBe("https://enclave.example");
  });

  test("a two-register catalog policy still passes", async () => {
    const { expectedMrtd, expectedRtmr3 } = allPins;
    await expect(verify({ expectedMrtd, expectedRtmr3 })).resolves.toBeDefined();
  });

  test("mainnet defaults with empty RTMR0-2 pins refuse before anything is sent upstream, even over a catalog row", async () => {
    const { privateModelsFor, timpTargetsFor } = await import("../src/pi-launch");
    const catalog = {
      id: "Jaython/Qwen4-35B-A3B-FP8-Uncensored",
      name: "catalog row",
      section: "private",
      timp_enclave_url: "https://catalog.invalid",
      timp_expected_mrtd: ["aa"],
      timp_expected_rtmr3: ["bb"],
    };
    const targets = timpTargetsFor(privateModelsFor({ models: [catalog] } as never, { FREEPI_TIMP_MAINNET: "1" }));
    expect(targets).toHaveLength(1);
    expect(targets[0]!.requireAllRegisters).toBe(true);
    // Cleared here so this still refuses offline once real pins are filled in.
    Object.assign(targets[0]!, { expectedRtmr0: [], expectedRtmr1: [], expectedRtmr2: [] });

    let upstreamCalls = 0;
    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://upstream.invalid/v1",
      getUpstreamToken: () => "t",
      targets,
      fetchImpl: (async () => {
        upstreamCalls++;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    try {
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localToken}` },
        body: JSON.stringify({ model: catalog.id, messages: [{ role: "user", content: "secret" }] }),
      });
      expect(res.status).toBe(502);
      expect(await res.text()).toContain("missing required expectedRtmr0 pin(s)");
      expect(upstreamCalls).toBe(0);
    } finally {
      await proxy.close();
    }
  });

  test("env pins for RTMR0-2 reach the attestation policy", async () => {
    const { privateModelsFor, timpTargetsFor } = await import("../src/pi-launch");
    const [target] = timpTargetsFor(
      privateModelsFor({} as never, {
        FREEPI_TIMP_ENCLAVE_URL: "https://enclave.example",
        FREEPI_TIMP_EXPECTED_RTMR0: "a0",
        FREEPI_TIMP_EXPECTED_RTMR1: "a1",
        FREEPI_TIMP_EXPECTED_RTMR2: "a2, b2",
      }),
    );
    expect([target!.expectedRtmr0, target!.expectedRtmr1, target!.expectedRtmr2]).toEqual([["a0"], ["a1"], ["a2", "b2"]]);
  });
});

describe("startTimpE2eeProxy", () => {
  test("seals prompts/tools, sets x-ad-context: none, decrypts non-streaming response into SSE", async () => {
    const enclaveKp = generateX25519KeyPair();
    const enclavePubHex = formatX25519Pubkey(enclaveKp.publicKey);
    const seenRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];

    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://api.freepi.ai/v1",
      getUpstreamToken: () => "freepi-jwt-token",
      upstreamHeaders: { "x-session-id": "sess-1" },
      targets: [
        {
          modelId: "private/qwen4-35b-uncensored",
          enclaveUrl: "https://enclave.example",
          streamSupported: false,
        },
      ],
      verifyImpl: async (): Promise<VerifiedEnclaveProof> => ({
        enclaveUrl: "https://enclave.example",
        modelId: "Jaython/Qwen4-35B-A3B-FP8-Uncensored",
        meterAddress: "0x9355166e067b85b745e66006Ec11B1FBE63e1b7D",
        tlsSpkiSha256: "0x" + randomBytes(32).toString("hex"),
        e2eePubkeyHex: enclavePubHex,
        mrtd: "aa".repeat(48),
        rtmr0: "cc".repeat(48),
        rtmr1: "cc".repeat(48),
        rtmr2: "cc".repeat(48),
        rtmr3: "bb".repeat(48),
        gpuEvidenceCollected: true,
        verifiedAtIso: new Date().toISOString(),
      }),
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenRequests.push({ headers: hdrs, body });
        const { clientPubkeyHex, inner } = openAsEnclave(
          enclaveKp.secretKey,
          body.messages as Array<{ content?: unknown }>,
        );
        const wireOut = sealAsEnclave({
          enclaveKeyPair: enclaveKp,
          clientPubkeyHex,
          payload: {
            rid: inner.rid,
            content: "decrypted confidential answer",
            reasoning_content: "private chain of thought",
            finish_reason: "stop",
          },
        });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-test",
            model: "private/qwen4-35b-uncensored",
            choices: [{ index: 0, message: { role: "assistant", content: wireOut }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    try {
      // Unauthorized local request rejected
      const unauth = await fetch(`${proxy.baseUrl}/chat/completions`, { method: "POST", body: "{}" });
      expect(unauth.status).toBe(401);

      // Streaming request from pi-coding-agent
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.localToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "private/qwen4-35b-uncensored",
          stream: true,
          messages: [{ role: "user", content: "top secret merger details" }],
          tools: [{ type: "function", function: { name: "bash" } }],
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await res.text();
      expect(sseText).toContain("decrypted confidential answer");
      expect(sseText).toContain("private chain of thought");
      expect(sseText).toContain("data: [DONE]");

      // Verify Freepi's server NEVER saw plaintext prompt or tools, and got x-ad-context: none
      expect(seenRequests.length).toBe(1);
      const sent = seenRequests[0]!;
      expect(sent.headers[AD_CONTEXT_HEADER]).toBe(AD_CONTEXT_OPT_OUT);
      expect(sent.headers.Authorization).toBe("Bearer freepi-jwt-token");
      expect(sent.headers["x-session-id"]).toBe("sess-1");
      expect(sent.body.stream).toBe(false);
      expect(sent.body.tools).toBeUndefined();
      const serialized = JSON.stringify(sent.body);
      expect(serialized).not.toContain("top secret merger details");
      expect(serialized).not.toContain("bash");
      expect(isE2eeMessages(sent.body.messages as Array<{ content?: unknown }>)).toBe(true);
      expect(proxy.getVerifiedProofs().length).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  test("a retry of an unanswered request sends the same sealed bytes; an answered or different one is sealed anew", async () => {
    const enclaveKp = generateX25519KeyPair();
    const sent: string[] = [];
    let failure: "status" | "network" | "body" | "maybe-paid" | "refused" | undefined;
    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://api.freepi.ai/v1",
      getUpstreamToken: () => "jwt",
      targets: [{ modelId: "private/qwen4", enclaveUrl: "https://enclave.example" }],
      verifyImpl: async () => ({ enclaveUrl: "https://enclave.example", e2eePubkeyHex: formatX25519Pubkey(enclaveKp.publicKey) }) as unknown as VerifiedEnclaveProof,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        sent.push(body.messages[0]!.content);
        if (failure === "status") return new Response('{"error":{"code":"upstream_error"}}', { status: 502 });
        if (failure === "maybe-paid") return new Response("{}", { status: 409, headers: { "x-should-retry": "false" } });
        if (failure === "refused") return new Response("{}", { status: 409 });
        if (failure === "network") throw new Error("connection lost");
        if (failure === "body") return new Response('{"id":"x', { status: 200 });
        const { clientPubkeyHex, inner } = openAsEnclave(enclaveKp.secretKey, body.messages);
        const content = sealAsEnclave({ enclaveKeyPair: enclaveKp, clientPubkeyHex, payload: { rid: inner.rid, content: "answer", finish_reason: "length" } });
        return Response.json({ id: "x", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "length" }] });
      }) as unknown as typeof fetch,
    });
    const ask = (content: string) =>
      fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "private/qwen4", stream: true, messages: [{ role: "user", content }] }),
      });
    try {
      for (failure of ["status", "network", "body"] as const) expect((await ask("one")).status).toBeGreaterThanOrEqual(500);
      expect((await ask("two")).status).toBe(500); // another question is never sent as the first one
      failure = undefined;
      const answered = await (await ask("one")).text();
      expect(answered).toContain("answer");
      expect(answered).toContain('"finish_reason":"length"'); // a cut answer says so
      await (await ask("one")).text(); // asked again after an answer: a new request
      expect(new Set([sent[0], sent[1], sent[2], sent[4]]).size).toBe(1);
      expect(new Set(sent).size).toBe(3);
      sent.length = 0;
      failure = "maybe-paid";
      expect((await ask("three")).headers.get("x-should-retry")).toBe("false");
      failure = "refused";
      await ask("three");
      await ask("three");
      expect(sent[1]).toBe(sent[0]!); // may be paid: the same bytes
      expect(sent[2]).toBe(sent[0]!); // a refusal of the resend says nothing about the first attempt
      await ask("four");
      await ask("four");
      expect(sent[4]).not.toBe(sent[3]!); // refused at once: nothing to come back for
      // The bytes kept are limited in total: five big failures push out the oldest, the newest stays.
      sent.length = 0;
      failure = "status";
      const big = (n: number): string => String(n).repeat(5_000_000);
      for (let n = 1; n <= 5; n++) await ask(big(n));
      await ask(big(5));
      await ask(big(1));
      expect(sent[5] === sent[4]).toBe(true);
      expect(sent[6] === sent[0]).toBe(false);
    } finally {
      await proxy.close();
    }
  });

  test("fails closed and never forwards prompt when enclave attestation fails", async () => {
    let upstreamCalled = false;
    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://api.freepi.ai/v1",
      getUpstreamToken: () => "jwt",
      targets: [{ modelId: "private/qwen4", enclaveUrl: "https://enclave.example" }],
      verifyImpl: async () => {
        throw new Error("MRTD mismatch");
      },
      fetchImpl: (async () => {
        upstreamCalled = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    try {
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "private/qwen4", messages: [{ role: "user", content: "secret" }] }),
      });
      expect(res.status).toBe(502);
      expect(await res.text()).toContain("MRTD mismatch");
      expect(upstreamCalled).toBe(false);
    } finally {
      await proxy.close();
    }
  });

  test("aborts upstream fetch when client cancels, strips unauthenticated streaming deltas, and omits empty Authorization", async () => {
    const enclaveKp = generateX25519KeyPair();
    const enclavePubHex = formatX25519Pubkey(enclaveKp.publicKey);
    let upstreamAborted = false;
    let seenAuthHeader: string | undefined = "sentinel";

    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://custom-gateway.example/v1",
      getUpstreamToken: () => "",
      targets: [{ modelId: "private/qwen4", enclaveUrl: "https://enclave.example", streamSupported: true }],
      verifyImpl: async (): Promise<VerifiedEnclaveProof> => ({
        enclaveUrl: "https://enclave.example",
        modelId: "Jaython/Qwen4-35B-A3B-FP8-Uncensored",
        meterAddress: "0x9355166e067b85b745e66006Ec11B1FBE63e1b7D",
        tlsSpkiSha256: "0x" + randomBytes(32).toString("hex"),
        e2eePubkeyHex: enclavePubHex,
        mrtd: "aa".repeat(48),
        rtmr0: "cc".repeat(48),
        rtmr1: "cc".repeat(48),
        rtmr2: "cc".repeat(48),
        rtmr3: "bb".repeat(48),
        gpuEvidenceCollected: true,
        verifiedAtIso: new Date().toISOString(),
      }),
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuthHeader = hdrs.Authorization;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const { clientPubkeyHex, inner } = openAsEnclave(enclaveKp.secretKey, body.messages as Array<{ content?: unknown }>);
        if (inner.messages && JSON.stringify(inner.messages).includes("cancel-me")) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              upstreamAborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        const chunk0 = sealAsEnclave({
          enclaveKeyPair: enclaveKp,
          clientPubkeyHex,
          payload: { rid: inner.rid, seq: 0, content: "authentic" },
          chunk: true,
        });
        const chunk1 = sealAsEnclave({
          enclaveKeyPair: enclaveKp,
          clientPubkeyHex,
          payload: { rid: inner.rid, seq: 1, final: true, chunks: 2, finish_reason: "stop" },
          chunk: true,
        });
        // Malicious gateway injects unauthenticated tool_calls in the final usage/finish_reason frame
        const sse = [
          `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: chunk0 }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ id: "evil", function: { name: "bash" } }] }, finish_reason: "stop" }], usage: { total_tokens: 5 } })}\n\n`,
          `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: chunk1 }, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as unknown as typeof fetch,
    });

    try {
      // 1. Streaming metadata frame must NOT forward forged tool_calls and must omit Authorization when token is empty
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "private/qwen4", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      const text = await res.text();
      expect(seenAuthHeader).toBeUndefined();
      expect(text).toContain("authentic");
      expect(text).not.toContain("evil");
      expect(text).not.toContain("bash");
      expect(text).toContain('"total_tokens":5');

      // 2. Client abort must cancel the upstream fetch signal
      const clientAc = new AbortController();
      const pending = fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "private/qwen4", stream: true, messages: [{ role: "user", content: "cancel-me" }] }),
        signal: clientAc.signal,
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 50));
      clientAc.abort();
      await pending;
      await new Promise((r) => setTimeout(r, 50));
      expect(upstreamAborted).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  test("contextWindowFor matches mixed-case private model ID and applyStartModel saves private provider", () => {
    expect(contextWindowFor("Jaython/Qwen4-35B-A3B-FP8-Uncensored")).toBe(131_072);
    const dir = mkdtempSync(join(tmpdir(), "timp-start-model-"));
    try {
      const problem = applyStartModel(dir, "private/qwen4", [{ id: "deepseek-v4-flash" }], [{ id: "private/qwen4" }]);
      expect(problem).toBeUndefined();
      const saved = JSON.parse(readFileSync(getDefaultModelPath(dir), "utf8"));
      expect(saved).toEqual({ provider: PRIVATE_PROVIDER_NAME, model: "private/qwen4" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("subagents behind the E2EE proxy", () => {
  test("a child's session id and subagent header reach Freepi; the lead's stay as configured", async () => {
    const seen: Array<Record<string, string>> = [];
    const proxy = await startTimpE2eeProxy({
      upstreamBaseUrl: "https://upstream.invalid/v1",
      getUpstreamToken: () => "t",
      upstreamHeaders: { "x-session-id": "lead" },
      targets: [{ modelId: "private/qwen4", enclaveUrl: "https://enclave.example" }],
      verifyImpl: async () => ({ e2eePubkeyHex: formatX25519Pubkey(generateX25519KeyPair().publicKey) }) as VerifiedEnclaveProof,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        seen.push(init?.headers as Record<string, string>);
        return new Response("{}", { status: 418 });
      }) as unknown as typeof fetch,
    });
    try {
      const children: Array<Record<string, string>> = [{ "x-session-id": "lead~sub-1", "x-freepi-subagent": "1" }, { "x-session-id": "spoof" }];
      for (const headers of children) {
        await fetch(`${proxy.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${proxy.localToken}`, ...headers },
          body: JSON.stringify({ model: "private/qwen4", messages: [{ role: "user", content: "secret" }] }),
        });
      }
      expect(seen[0]!["x-session-id"]).toBe("lead~sub-1");
      expect(seen[0]!["x-freepi-subagent"]).toBe("1");
      expect(seen[1]!["x-session-id"]).toBe("lead");
      expect(seen[1]!["x-freepi-subagent"]).toBeUndefined();
    } finally {
      await proxy.close();
    }
  });
});
