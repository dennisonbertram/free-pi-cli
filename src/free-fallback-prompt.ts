// One-keystroke recovery prompt shown when a completion fails with a paid-model or credit-only refusal,
// and (same component) when no_serving_step recovery offers a free healthy model.
// Y / Enter switches to the best available free model and replays the prompt; N / Esc cancels cleanly.
// no_serving: Enter retries; m opens the model picker.
import { decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type FreeFallbackChoice = "accept" | "decline" | "picker";

export interface FreeFallbackPromptStyle {
  accent(s: string): string;
  dim(s: string): string;
  bold(s: string): string;
  text(s: string): string;
}

export interface FreeFallbackPromptOptions {
  targetLabel?: string;
  isUnlimited: boolean;
  signal?: AbortSignal;
  /** Default: paid-model fallback. no_serving adds the m-to-picker path. */
  kind?: "free_fallback" | "no_serving";
  /** One-line explanation shown above the actions (no_serving). */
  reasonLine?: string;
}

/** Pure renderer for the one-keystroke free-model fallback prompt; safe at any terminal width. */
export function renderFreeFallbackPrompt(
  opts: FreeFallbackPromptOptions & { selected: 0 | 1 },
  width: number,
  st: FreeFallbackPromptStyle,
): string[] {
  const safeWidth = Math.max(10, width);
  const inner = Math.max(1, safeWidth - 2);
  const rule = st.dim("─".repeat(safeWidth));
  const noServing = opts.kind === "no_serving";
  const tier = opts.isUnlimited ? "free unlimited" : "free daily allowance";
  const titleText = noServing
    ? (opts.reasonLine ?? "This model is not serving right now.")
    : opts.targetLabel
      ? `Switch to ${opts.targetLabel} (${tier}) and resend your prompt?`
      : "Switch to the free model and resend this prompt?";
  const acceptText = noServing
    ? opts.targetLabel
      ? `[Enter] Switch to ${opts.targetLabel} and retry`
      : "[Enter] Switch to the free model and retry"
    : opts.targetLabel
      ? `[Y] Switch to ${opts.targetLabel} & resend`
      : "[Y] Switch to free model & resend";
  const declineText = noServing ? "[m] Pick another model" : "[N] Stay on current model";
  const hintText = noServing
    ? "Enter switch & retry · m pick another model · Esc cancel"
    : "Y / Enter switch & resend · N / Esc cancel · ↑↓ choose";

  const wrapLine = (s: string, prefix = " ") =>
    wrapTextWithAnsi(s, Math.max(1, inner - visibleWidth(prefix))).map((l) => prefix + l);
  const optionLine = (label: string, active: boolean) => {
    const marker = active ? st.accent("→ ") : "  ";
    const styled = active ? st.accent(label) : st.text(label);
    return truncateToWidth(` ${marker}${styled}`, safeWidth);
  };

  const lines = [
    rule,
    ...wrapLine(st.bold(titleText)),
    "",
    optionLine(acceptText, opts.selected === 0),
    optionLine(declineText, opts.selected === 1),
    "",
    ...wrapLine(st.dim(hintText)),
    rule,
  ];
  return lines.map((l) => (visibleWidth(l) > safeWidth ? truncateToWidth(l, safeWidth) : l));
}

/** Builds a TUI component for ctx.ui.custom that resolves on a single keystroke (Y/Enter vs N/Esc). */
export function createFreeFallbackPromptComponent(
  opts: FreeFallbackPromptOptions,
  tui: { requestRender(): void },
  theme: { fg(color: string, text: string): string; bold(text: string): string },
  done: (result: FreeFallbackChoice | undefined) => void,
) {
  let selected: 0 | 1 = 0;
  let finished = false;
  const finish = (choice: FreeFallbackChoice | undefined) => {
    if (finished) return;
    finished = true;
    opts.signal?.removeEventListener("abort", onAbort);
    done(choice);
  };
  const onAbort = () => finish(undefined);
  if (opts.signal?.aborted) queueMicrotask(onAbort);
  else opts.signal?.addEventListener("abort", onAbort, { once: true });

  const style: FreeFallbackPromptStyle = {
    accent: (s) => theme.fg("accent", s),
    dim: (s) => theme.fg("dim", s),
    bold: (s) => theme.bold(s),
    text: (s) => theme.fg("text", s),
  };

  return {
    invalidate() {},
    dispose() {
      opts.signal?.removeEventListener("abort", onAbort);
    },
    render: (width: number) => renderFreeFallbackPrompt({ ...opts, selected }, width, style),
    handleInput(data: string) {
      const printable = decodeKittyPrintable(data);
      const ch = (printable ?? data).toLowerCase();
      const noServing = opts.kind === "no_serving";
      if (noServing && (ch === "m" || matchesKey(data, "m") || matchesKey(data, "shift+m"))) {
        finish("picker");
        return;
      }
      if (!noServing && (ch === "y" || matchesKey(data, "y") || matchesKey(data, "shift+y"))) {
        finish("accept");
      } else if (noServing && (ch === "y" || matchesKey(data, "y") || matchesKey(data, "shift+y"))) {
        if (opts.targetLabel) finish("accept");
      } else if (
        ch === "n" ||
        matchesKey(data, "n") ||
        matchesKey(data, "shift+n") ||
        matchesKey(data, "escape") ||
        matchesKey(data, "ctrl+c") ||
        data === "\x1b" ||
        data === "\x03"
      ) {
        finish(noServing ? undefined : "decline");
      } else if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
        if (noServing && selected === 0 && !opts.targetLabel) {
          finish("picker");
          return;
        }
        finish(selected === 0 ? "accept" : noServing ? "picker" : "decline");
      } else if (
        matchesKey(data, "up") ||
        matchesKey(data, "down") ||
        matchesKey(data, "tab") ||
        ch === "j" ||
        ch === "k"
      ) {
        selected = selected === 0 ? 1 : 0;
        tui.requestRender();
      }
    },
  };
}
