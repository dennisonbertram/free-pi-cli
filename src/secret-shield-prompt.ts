// First-launch interactive prompt for Secret Shield.
// Shown once when ~/.free-pi/config.json has no `secretShield` preference yet
// and stdout/stdin are a real interactive TTY.
import { visibleWidth } from "@earendil-works/pi-tui";
import { readOneKeypress } from "./resume-on-launch";

export interface ShieldPromptRenderOptions {
  columns?: number;
  trueColor?: boolean;
  noColor?: boolean;
}

const VIOLET = [155, 107, 255] as const; // #9b6bff
const MINT = [92, 225, 184] as const; // #5ce1b8
const BORDER = [92, 92, 122] as const; // soft slate-violet border
const TEXT = [235, 237, 245] as const; // bright neutral text
const MUTED = [148, 152, 168] as const; // quiet gray
const RESET = "\x1b[0m";

function rgb(c: readonly [number, number, number], s: string): string {
  return `\x1b[38;2;${c[0]};${c[1]};${c[2]}m${s}\x1b[39m`;
}

function bold(s: string): string {
  return `\x1b[1m${s}\x1b[22m`;
}

function colorMode(opts?: ShieldPromptRenderOptions): { trueColor: boolean; noColor: boolean } {
  const noColor = opts?.noColor ?? Boolean(process.env.NO_COLOR);
  if (noColor) return { trueColor: false, noColor: true };
  const trueColor =
    opts?.trueColor ??
    (process.env.COLORTERM === "truecolor" || process.env.COLORTERM === "24bit" || process.env.TERM_PROGRAM === "ghostty" || process.env.TERM_PROGRAM === "iTerm.app");
  return { trueColor, noColor: false };
}

function style(
  text: string,
  kind: "violet" | "mint" | "border" | "text" | "muted" | "bold" | "badge",
  mode: { trueColor: boolean; noColor: boolean },
): string {
  if (mode.noColor) return text;
  if (mode.trueColor) {
    switch (kind) {
      case "violet":
        return rgb(VIOLET, text);
      case "mint":
        return rgb(MINT, text);
      case "border":
        return rgb(BORDER, text);
      case "text":
        return rgb(TEXT, text);
      case "muted":
        return rgb(MUTED, text);
      case "bold":
        return bold(rgb(TEXT, text));
      case "badge":
        return `\x1b[1;38;2;18;22;28;48;2;92;225;184m${text}${RESET}`;
    }
  }
  switch (kind) {
    case "violet":
      return `\x1b[35m${text}\x1b[39m`;
    case "mint":
      return `\x1b[32m${text}\x1b[39m`;
    case "border":
      return `\x1b[90m${text}\x1b[39m`;
    case "text":
      return text;
    case "muted":
      return `\x1b[90m${text}\x1b[39m`;
    case "bold":
      return bold(text);
    case "badge":
      return `\x1b[1;30;42m${text}${RESET}`;
  }
}

export function formatSecretShieldPrompt(opts?: ShieldPromptRenderOptions): string {
  const mode = colorMode(opts);
  const cols = opts?.columns ?? (process.stdout.columns || 80);

  const actionLine = [
    "  ",
    style(" Enter / Y ", "badge", mode),
    " ",
    style("Enable Secret Shield", "bold", mode),
    " ",
    style("(recommended)", "mint", mode),
    "    ",
    style("[N]", "muted", mode),
    " ",
    style("Skip", "muted", mode),
    "  ",
  ].join("");

  // Narrow fallback (< 58 cols): clean unboxed layout with zero wrapping corruption.
  if (cols < 58) {
    return [
      "",
      `${style("●", "mint", mode)} ${style("Secret Shield", "bold", mode)} ${style("· local privacy", "muted", mode)}`,
      style("Best-effort local redaction before messages leave your machine:", "text", mode),
      `  ${style("✓", "mint", mode)} API keys, PEM private keys & crypto seed phrases`,
      `  ${style("✓", "mint", mode)} Restored automatically in replies & tool calls`,
      style("  Vault stays on this device (~/.free-pi/agent) · /secret-shield", "muted", mode),
      "",
      `  ${style("[Y/Enter]", "mint", mode)} Enable   ${style("[N]", "muted", mode)} Skip  `,
    ].join("\n");
  }

  const boxWidth = Math.min(Math.max(cols - 2, 58), 74);
  const innerWidth = boxWidth - 2; // inside │ ... │

  const padRow = (content: string): string => {
    const w = visibleWidth(content);
    const pad = Math.max(0, innerWidth - w);
    return `${style("│", "border", mode)}${content}${" ".repeat(pad)}${style("│", "border", mode)}`;
  };

  const titlePlain = " ● Secret Shield · local privacy ";
  const titleStyled = ` ${style("●", "mint", mode)} ${style("Secret Shield", "bold", mode)} ${style("· local privacy", "violet", mode)} `;
  const topDashes = Math.max(1, innerWidth - 1 - titlePlain.length);
  const topBorder = `${style("╭─", "border", mode)}${titleStyled}${style("─".repeat(topDashes) + "╮", "border", mode)}`;
  const bottomBorder = style(`╰${"─".repeat(innerWidth)}╯`, "border", mode);

  const bullet = (label: string, detail: string) =>
    `  ${style("✓", "mint", mode)} ${style(label, "bold", mode)} ${style(detail, "muted", mode)}`;

  const rows = [
    "",
    topBorder,
    padRow(""),
    padRow(`  ${style("Keep credentials off the wire automatically (best-effort):", "text", mode)}`),
    padRow(""),
    padRow(bullet("API keys & tokens", " (OpenAI, Anthropic, Stripe, GitHub, JWT)")),
    padRow(bullet("Private keys     ", " (PEM / SSH / TLS key blocks)")),
    padRow(bullet("Crypto secrets   ", " (WIF, xprv, EVM keys, Solana, seed phrases)")),
    padRow(""),
    padRow(`  ${style("Replaced with local placeholders before leaving your machine", "muted", mode)}`),
    padRow(`  ${style("and restored transparently in replies and tool calls.", "muted", mode)}`),
    padRow(`  ${style("Vault stays on this device (~/.free-pi/agent) · /secret-shield", "muted", mode)}`),
    padRow(""),
    bottomBorder,
    "",
    actionLine,
  ];
  return rows.join("\n");
}

export const SECRET_SHIELD_PROMPT_TEXT = formatSecretShieldPrompt({ noColor: true, columns: 74 });

export function parseSecretShieldKey(raw: string): "enable" | "disable" | "aborted" | undefined {
  if (raw === "\r" || raw === "\n" || raw === "y" || raw === "Y") return "enable";
  if (raw === "n" || raw === "N" || raw === "\x1b") return "disable";
  if (raw === "\x03") return "aborted";
  return undefined;
}

export async function promptSecretShieldInteractive(
  write: (text: string) => void = (t) => process.stdout.write(t),
  askKey: (prompt: string) => Promise<string> = (p) => readOneKeypress(p),
): Promise<"enable" | "disable" | "aborted"> {
  const mode = colorMode();
  let prompt = formatSecretShieldPrompt();
  for (;;) {
    const choice = parseSecretShieldKey(await askKey(prompt));
    prompt = "";
    if (!choice) continue;
    if (choice === "enable") {
      write(`\n  ${style("✓", "mint", mode)} ${style("Secret Shield enabled", "bold", mode)}\n\n`);
    } else if (choice === "disable") {
      write(`\n  ${style("·", "muted", mode)} ${style("Secret Shield skipped (enable anytime with /secret-shield on)", "muted", mode)}\n\n`);
    } else {
      write("\n");
    }
    return choice;
  }
}
