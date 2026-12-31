// Guided interactive `/private-setup` TUI modal for direct trustless TIMP (Base mainnet).
// Step 1 of 2: install the hardware verifier (`timp` + `nvattest`) if missing.
// Step 2 of 2: create/migrate the Base wallet, show address + QR (`Tab` copies), and poll
// every 5 seconds until both USDC and ETH arrive, then activate the TIMP model.
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { readTimpRpcUrl } from "./cli-config";
import { copyToClipboard } from "./clipboard";
import { getConfigPath } from "./paths";
import { formatUnits, resolveRpcUrl, type TimpNetwork } from "./timp";
import { ensureTimpVerifierInstalled, findTimpBinary, hasNvattestBinary } from "./timp-proxy";
import { qrEncodeTerminal } from "./timp-qr";
import { fetchWalletBalances, loadOrCreateWalletAddress, resolveActiveNetwork } from "./timp-wallet";

export type PrivateSetupOutcome =
  | { kind: "ready"; address: string; balances: string }
  | { kind: "cancelled"; message: string }
  | { kind: "failed"; message: string };

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];

export interface PrivateSetupDeps {
  home?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export function createPrivateSetupComponent(
  deps: PrivateSetupDeps,
  tui: { requestRender(): void },
  theme: { fg(color: string, text: string): string; bold(text: string): string },
  done: (outcome: PrivateSetupOutcome) => void,
) {
  const home = deps.home ?? homedir();
  const configPath = deps.configPath ?? getConfigPath();
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;

  let disposed = false;
  let step: 1 | 2 = 1;
  let tick = 0;
  let startedAt = Date.now();
  let net: TimpNetwork | undefined;
  let address = "";
  let qrLines: string[] = [];
  let ethWei: bigint | undefined;
  let usdcUnits: bigint | undefined;
  let rpcFailures = 0;
  let copiedMsg = "";
  let installStatus = "Installing TIMP hardware verifier + NVIDIA attestor…";
  let spinTimer: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;

  const finish = (outcome: PrivateSetupOutcome) => {
    if (disposed) return;
    disposed = true;
    if (spinTimer) clearInterval(spinTimer);
    if (pollTimer) clearInterval(pollTimer);
    done(outcome);
  };

  const renderNow = () => {
    if (!disposed) tui.requestRender();
  };

  const pollBalances = async () => {
    if (disposed || polling || !net || !address) return;
    polling = true;
    try {
      const rpcUrl = resolveRpcUrl(readTimpRpcUrl(configPath), env);
      const bal = await fetchWalletBalances(rpcUrl, address, net, fetchImpl);
      if (disposed) return;
      ethWei = bal.ethWei;
      usdcUnits = bal.usdcUnits;
      rpcFailures = 0;
      if (ethWei > 0n && usdcUnits > 0n) {
        const summary = `${formatUnits(ethWei, 18, 6)} ETH | ${formatUnits(usdcUnits, 6, 6)} USDC`;
        finish({ kind: "ready", address, balances: summary });
        return;
      }
    } catch {
      rpcFailures += 1;
    } finally {
      polling = false;
      renderNow();
    }
  };

  const beginStep2 = async () => {
    if (disposed) return;
    step = 2;
    try {
      net = await resolveActiveNetwork(readTimpRpcUrl(configPath), env, fetchImpl);
    } catch (err) {
      finish({ kind: "failed", message: `Unknown network: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    try {
      const w = loadOrCreateWalletAddress(home);
      address = w.address;
      try {
        qrLines = qrEncodeTerminal(address).split("\n");
      } catch {
        qrLines = [];
      }
    } catch (err) {
      finish({ kind: "failed", message: `Could not load wallet: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    renderNow();
    void pollBalances();
    pollTimer = setInterval(() => void pollBalances(), 5_000);
  };

  spinTimer = setInterval(() => {
    tick += 1;
    renderNow();
  }, 120);

  // Kick off Step 1 immediately
  void (async () => {
    const existing = findTimpBinary(home, env);
    if (existing && hasNvattestBinary(existing, home, env)) {
      await beginStep2();
      return;
    }
    startedAt = Date.now();
    renderNow();
    try {
      await ensureTimpVerifierInstalled({
        home,
        env,
        onProgress: (line) => {
          installStatus = line.slice(0, 80);
          renderNow();
        },
      });
      await beginStep2();
    } catch (err) {
      finish({ kind: "failed", message: `Verifier install failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  })();

  const elapsed = (): string => {
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    const mm = Math.floor(secs / 60);
    const ss = String(secs % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  };

  return {
    invalidate() {},
    dispose() {
      disposed = true;
      if (spinTimer) clearInterval(spinTimer);
      if (pollTimer) clearInterval(pollTimer);
    },
    render(width: number): string[] {
      const safeWidth = Math.max(40, width);
      const rule = theme.fg("dim", "─".repeat(Math.min(safeWidth, 72)));
      const spin = SPINNER[tick % SPINNER.length]!;
      const lines: string[] = [rule];

      if (step === 1) {
        lines.push(`  ${theme.bold(theme.fg("accent", "Private Models Setup · 1 of 2"))}`);
        lines.push("");
        lines.push(
          `  ${theme.fg("dim", "Installing the TIMP hardware verifier and NVIDIA attestor so every")}`,
        );
        lines.push(
          `  ${theme.fg("dim", "remote GPU enclave is verified before your prompt leaves this machine.")}`,
        );
        lines.push("");
        lines.push(`  ${theme.fg("accent", spin)} ${installStatus}  ${theme.fg("dim", elapsed())}`);
        lines.push(`  ${theme.fg("dim", "· Wallet & Base funding (next)")}`);
        lines.push("");
        lines.push(`  ${theme.fg("dim", "Esc cancel")}`);
      } else {
        const netName = net?.name ?? "Base";
        lines.push(`  ${theme.bold(theme.fg("accent", `Private Models Setup · 2 of 2 (${netName})`))}`);
        lines.push("");
        lines.push(
          `  ${theme.fg("dim", "Network:")}  ${theme.bold(theme.fg("accent", netName))}  ${theme.fg("dim", `(send only on ${netName})`)}`,
        );
        lines.push(`  ${theme.fg("dim", "Address:")}  ${theme.fg("accent", address)}`);
        if (copiedMsg) lines.push(`  ${theme.fg("success", copiedMsg)}`);
        lines.push("");

        const usdcRow =
          usdcUnits !== undefined && usdcUnits > 0n
            ? `  ${theme.fg("success", "✓")} USDC    ${formatUnits(usdcUnits, 6, 6)} USDC received`
            : usdcUnits !== undefined
              ? `  ${theme.fg("accent", spin)} USDC    waiting ($1–$5 suggested on ${netName})`
              : `  ${theme.fg("accent", spin)} USDC    checking balance…`;
        const ethRow =
          ethWei !== undefined && ethWei > 0n
            ? `  ${theme.fg("success", "✓")} ETH     ${formatUnits(ethWei, 18, 6)} ETH received`
            : ethWei !== undefined
              ? `  ${theme.fg("accent", spin)} ETH     waiting (~$0.05 for gas on ${netName})`
              : `  ${theme.fg("accent", spin)} ETH     checking balance…`;
        lines.push(usdcRow, ethRow);

        if (rpcFailures >= 3) {
          lines.push(`  ${theme.fg("warning", `Cannot reach ${netName} RPC, retrying…`)}`);
        }

        const termRows = process.stdout.rows || 40;
        if (qrLines.length > 0 && lines.length + qrLines.length + 6 <= termRows) {
          lines.push("");
          for (const qr of qrLines) lines.push(`  ${qr}`);
        } else if (qrLines.length > 0) {
          lines.push("");
          lines.push(`  ${theme.fg("dim", "(Press Tab to copy address; resize terminal taller to show QR)")}`);
        }

        lines.push("");
        lines.push(
          `  ${theme.fg("dim", "Unused USDC can be withdrawn anytime with /timp withdraw. Advances automatically when both arrive.")}`,
        );
        lines.push(`  ${theme.fg("dim", "Tab copy address   Esc cancel")}`);
      }

      lines.push(rule);
      return lines.map((l) => (visibleWidth(l) > safeWidth ? truncateToWidth(l, safeWidth) : l));
    },
    handleInput(data: string) {
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        const msg =
          step === 2 && address
            ? `Setup paused. Send Base USDC + ETH to ${address}, then run \`/private-setup\` to finish.`
            : "Private setup cancelled. Run `/private-setup` anytime to resume.";
        finish({ kind: "cancelled", message: msg });
        return;
      }
      if (step === 2 && address && (matchesKey(data, "tab") || data === "\t")) {
        copiedMsg = copyToClipboard(address)
          ? "Address copied to clipboard."
          : "Could not copy. Select the address above.";
        renderNow();
      }
    },
  };
}
