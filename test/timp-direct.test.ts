import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../src/cli-args";
import { readTimpBudgetUsd } from "../src/cli-config";
import { directTimpModelsFor, footerTag, freePiEndpoint, pickerRows } from "../src/pi-launch";
import { TIMP_PROVIDER_NAME } from "../src/provider";
import {
  approvedTimpModels,
  BASE_NETWORK,
  BASE_SEPOLIA_NETWORK,
  chooseNetwork,
  defaultTimpModel,
  explainTimpError,
  formatUnits,
  formatUsdcMicro,
  PaidRequestTracker,
  policyModels,
  proxyContractEnv,
  redactNodeUrls,
  redactRpcUrl,
  resolveContractAddress,
  TIMP_FINAL_PREFIX,
} from "../src/timp";
import { handleTuiTimpCommand, runTimpCli, setTimpLimitText } from "../src/timp-command";
import { parseTimpHealthBalance, parseTimpStartError, startDirectTimpBridge, TimpProxyManager } from "../src/timp-proxy";
import { qrEncodeTerminal } from "../src/timp-qr";
import {
  deriveAddressFromPrivateKey,
  hasValidWallet,
  isValidChecksumOrUniformAddress,
  keccak256,
  loadExistingWalletAddress,
  loadOrCreateWalletAddress,
  normalizePrivateKey,
  timpWalletKeyPath,
  toChecksumAddress,
  validateWithdrawDestination,
} from "../src/timp-wallet";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "freepi-timp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("TIMP crypto, wallet, and migration", () => {
  test("keccak256 matches Ethereum empty & ASCII vectors", () => {
    expect(keccak256(Buffer.from("")).toString("hex")).toBe(
      "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
    );
    expect(keccak256(Buffer.from("testing")).toString("hex")).toBe(
      "5f16f4c7f149ac4f9510d9cf8cf384038ad348b3bcdc01915f95de12df9d1b02",
    );
  });

  test("deriveAddressFromPrivateKey matches canonical Foundry/Hardhat account #0", () => {
    const anvilKey0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    expect(deriveAddressFromPrivateKey(anvilKey0)).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(toChecksumAddress("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266")).toBe(
      "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    );
  });

  test("EIP-55 checksum validation accepts uniform case and valid mixed case, rejects bad checksum", () => {
    expect(isValidChecksumOrUniformAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266")).toBe(true);
    expect(isValidChecksumOrUniformAddress("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266")).toBe(true);
    expect(isValidChecksumOrUniformAddress("0xf39fd6e51aad88F6F4ce6aB8827279cffFb92266")).toBe(false);
  });

  test("creates 0600 wallet, caches address, and stays stable on reload", () => {
    const home = makeTempDir();
    expect(hasValidWallet(home)).toBe(false);
    const created = loadOrCreateWalletAddress(home);
    expect(created.created).toBe(true);
    expect(created.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(hasValidWallet(home)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(created.keyPath).mode & 0o777).toBe(0o600);
    }
    const loaded = loadOrCreateWalletAddress(home);
    expect(loaded.created).toBe(false);
    expect(loaded.address).toBe(created.address);
    expect(loadExistingWalletAddress(home)?.address).toBe(created.address);
  });

  test("migrates existing ~/.bloodtype/timp/wallet.key without creating a second wallet", () => {
    const home = makeTempDir();
    const legacyDir = join(home, ".bloodtype", "timp");
    mkdirSync(legacyDir, { recursive: true });
    const anvilKey0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    writeFileSync(join(legacyDir, "wallet.key"), `${anvilKey0}\n`, "utf8");

    const loaded = loadOrCreateWalletAddress(home);
    expect(loaded.created).toBe(false);
    expect(loaded.address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(existsSync(timpWalletKeyPath(home))).toBe(true);
    expect(normalizePrivateKey(readFileSync(timpWalletKeyPath(home), "utf8"))).toBe(anvilKey0);
  });

  test("refuses to create a second wallet when legacy key is corrupt", () => {
    const home = makeTempDir();
    const legacyDir = join(home, ".typo", "timp");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "wallet.key"), "not-a-valid-key\n", "utf8");

    expect(() => loadOrCreateWalletAddress(home)).toThrow(/Refusing to create a second wallet/);
  });

  test("withdraw destination validation blocks zero address, USDC contract, and bad checksum", () => {
    expect(() => validateWithdrawDestination("0x0000000000000000000000000000000000000000", BASE_NETWORK)).toThrow(
      /zero address/,
    );
    expect(() => validateWithdrawDestination(BASE_NETWORK.usdc, BASE_NETWORK)).toThrow(/USDC token contract/);
    expect(() => validateWithdrawDestination("0xf39fd6e51aad88F6F4ce6aB8827279cffFb92266", BASE_NETWORK)).toThrow(
      /EIP-55 checksum/,
    );
    expect(() => validateWithdrawDestination("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", BASE_NETWORK)).not.toThrow();
  });
});

describe("TIMP core networks, errors, formatting, QR, and idempotency", () => {
  test("chooseNetwork defaults to Base mainnet and respects expected chain or RPC chain", async () => {
    expect(await chooseNetwork(undefined, undefined)).toEqual(BASE_NETWORK);
    expect(await chooseNetwork("84532", undefined)).toEqual(BASE_SEPOLIA_NETWORK);
    expect(await chooseNetwork(undefined, async () => 8453n)).toEqual(BASE_NETWORK);
    expect(await chooseNetwork(undefined, async () => 84532n)).toEqual(BASE_SEPOLIA_NETWORK);
    await expect(chooseNetwork("1", undefined)).rejects.toThrow(/TIMP_EXPECTED_CHAIN_ID/);
    await expect(chooseNetwork(undefined, async () => 1n)).rejects.toThrow(/chain_id 1/);
  });

  test("proxyContractEnv blocks Base Sepolia contract on Base mainnet", async () => {
    await expect(
      proxyContractEnv(BASE_SEPOLIA_NETWORK.defaultContract, false, async () => BASE_NETWORK),
    ).rejects.toThrow(/Base Sepolia contract/);
    expect(await proxyContractEnv(undefined, true, async () => BASE_NETWORK)).toEqual({});
    expect(resolveContractAddress(BASE_NETWORK)).toBe(BASE_NETWORK.defaultContract!);
  });

  test("redactRpcUrl and explainTimpError strip credentials and query strings", () => {
    expect(redactRpcUrl("https://user:pw@rpc.example.com:8545/v2/SECRET?key=1")).toBe("https://rpc.example.com:8545");
    expect(redactNodeUrls("failed at https://node.example/v2/SECRET today")).toBe(
      "failed at https://node.example today",
    );

    const err = explainTimpError(
      402,
      JSON.stringify({ error: { type: "insufficient_balance", message: "rpc https://rpc.example/v2/SECRET empty" } }),
      false,
    );
    expect(err).toContain(TIMP_FINAL_PREFIX);
    expect(err).toContain("/timp add");
    expect(err).not.toContain("SECRET");
  });

  test("formatUnits and formatUsdcMicro preserve small precision without float rounding", () => {
    expect(formatUnits(1_500_000n, 6, 6)).toBe("1.500000");
    expect(formatUsdcMicro(0n)).toBe("0.00");
    expect(formatUsdcMicro(412n)).toBe("0.000412");
    expect(formatUsdcMicro(4_980_000n)).toBe("4.98");
    expect(formatUsdcMicro(12_000_001n)).toBe("12.000001");
  });

  test("PaidRequestTracker keeps Idempotency-Key across retries and clears after answer", () => {
    const tracker = new PaidRequestTracker();
    const first = tracker.begin("sess-1", '{"messages":[]}');
    const concurrent = tracker.begin("sess-1", '{"messages":[]}');
    expect(concurrent.key).not.toBe(first.key);
    first.release();
    const retry = tracker.begin("sess-1", '{"messages":[]}');
    expect(retry.key).toBe(first.key);
    retry.answered();
    const next = tracker.begin("sess-1", '{"messages":[]}');
    expect(next.key).not.toBe(first.key);
  });

  test("policyModels and defaultTimpModel read bundled Base mainnet policy", () => {
    expect(policyModels('{"models":{"A/One":{},"B/Two":{}}}')).toEqual(["A/One", "B/Two"]);
    expect(approvedTimpModels({})).toContain("Jaython/Qwen4-35B-A3B-FP8-Uncensored");
    expect(defaultTimpModel({})).toBe("Jaython/Qwen4-35B-A3B-FP8-Uncensored");
  });

  test("qrEncodeTerminal renders a square Unicode half-block QR code for an Ethereum address", () => {
    const qr = qrEncodeTerminal("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    const lines = qr.split("\n");
    expect(lines.length).toBeGreaterThan(12);
    expect(lines.every((l) => l.length === lines[0]!.length)).toBe(true);
    expect(qr).toMatch(/[█▀▄ ]/);
  });

  test("parseTimpHealthBalance and parseTimpStartError handle proxy payloads", () => {
    expect(
      parseTimpHealthBalance({ status: "ok", wallet: { usdc_balance_micro: 4_980_000, total_remaining_micro_usdc: 20_000 } }),
    ).toEqual({ freeMicro: 4_980_000n, lockedMicro: 20_000n });
    expect(parseTimpStartError("error: cannot reach https://u:p@rpc.example/v2/KEY\n", 1)).toBe(
      "`timp up` did not start: cannot reach https://rpc.example",
    );
    expect(parseTimpStartError("unrecognized arguments", 2)).toContain("too old");
  });
});

describe("Direct TIMP loopback bridge & CLI/TUI commands", () => {
  test("startDirectTimpBridge forwards completions with Idempotency-Key, translates errors, and refreshes balance", async () => {
    const seenHeaders: Array<{ auth?: string; idem?: string }> = [];
    const upstreamServer: Server = createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", wallet: { usdc_balance_micro: 2_500_000, total_remaining_micro_usdc: 500_000 } }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        seenHeaders.push({
          auth: req.headers.authorization,
          idem: req.headers["idempotency-key"] as string | undefined,
        });
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          if (body.includes("TRIGGER_402")) {
            res.writeHead(402, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { type: "insufficient_balance", message: "need USDC" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write('data: {"choices":[{"delta":{"content":"hello from TEE"}}]}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
    const upPort = (upstreamServer.address() as AddressInfo).port;

    const manager = new TimpProxyManager({
      env: { TIMP_PROXY_URL: `http://127.0.0.1:${upPort}/v1`, TIMP_API_KEY: "upstream-secret" },
    });
    const bridge = await startDirectTimpBridge({ sessionId: "s-1", manager });

    try {
      // Reject wrong local token
      const unauth = await fetch(`${bridge.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauth.status).toBe(401);

      // Translate 402 insufficient_balance cleanly
      const errRes = await fetch(`${bridge.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge.localToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "TRIGGER_402" }] }),
      });
      expect(errRes.status).toBe(402);
      const errJson = (await errRes.json()) as { error: { message: string } };
      expect(errJson.error.message).toContain("/timp add");

      // Stream completion and refresh balance
      const okRes = await fetch(`${bridge.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge.localToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toContain("hello from TEE");
      expect(seenHeaders[1]?.auth).toBe("Bearer upstream-secret");
      expect(seenHeaders[1]?.idem).toMatch(/^freepi-[0-9a-f]{32}$/);

      // Wait briefly for background /healthz balance refresh
      await new Promise((r) => setTimeout(r, 80));
      expect(manager.getBalance()).toEqual({ freeMicro: 2_500_000n, lockedMicro: 500_000n });
    } finally {
      await bridge.close();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    }
  });

  test("CLI arg parsing, limit persistence, and withdraw safety guards", async () => {
    expect(parseCliArgs(["timp", "status"])).toEqual({ kind: "timp", args: ["status"] });
    expect(parseCliArgs(["--timp"])).toEqual({ kind: "run" });

    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const msg = setTimpLimitText("$5.50", configPath);
    expect(msg).toContain("$5.50 USD");
    expect(readTimpBudgetUsd(configPath)).toBe("5.5");
    expect(() => setTimpLimitText("0", configPath)).toThrow(/Invalid limit/);

    const logs: string[] = [];
    const errs: string[] = [];
    const code = await runTimpCli(["withdraw", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"], {
      home: dir,
      configPath,
      env: { PI_CODING_AGENT: "1" },
      log: (l) => logs.push(l),
      error: (l) => errs.push(l),
      isTty: () => true,
    });
    expect(code).toBe(1);
    expect(errs.join("\n")).toContain("outside the agent");

    const tuiLimit = await handleTuiTimpCommand("limit", { home: dir, configPath });
    expect(tuiLimit.type).toBe("info");
    expect(tuiLimit.text).toContain("$5.5 USD");
  });

  test("pi-launch wiring exposes direct TIMP models, footer tag, and keeps TIMP out of freePiEndpoint", () => {
    const models = directTimpModelsFor({});
    expect(models.length).toBeGreaterThan(0);
    expect(models[0]!.section).toBe("timp");

    const rows = pickerRows({ baseUrl: "https://api.freepi.ai", jwt: "j", agentDir: "/tmp", model: "deepseek/deepseek-v4-flash", models: [] });
    expect(rows.some((r) => r.provider === TIMP_PROVIDER_NAME && r.timp === true)).toBe(true);

    const tag = footerTag(
      { baseUrl: "https://api.freepi.ai", jwt: "j", agentDir: "/tmp", model: "deepseek/deepseek-v4-flash", models: [] },
      { provider: TIMP_PROVIDER_NAME, id: models[0]!.id },
    );
    expect(tag).toContain("TIMP");

    const ep = freePiEndpoint({ baseUrl: "https://api.freepi.ai" });
    expect(ep.providers).not.toContain(TIMP_PROVIDER_NAME);
  });
});
