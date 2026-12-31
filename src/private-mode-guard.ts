// Interactive privacy confirmation dialogs when entering or leaving Ultra Private (TIMP-E2EE-v2).
//
// 1. Entering Ultra Private (`free-pi-private`): sets clear expectations up front (end-to-end
//    encrypted to an Intel TDX + H200 enclave, purchased credits only, whole-reply delivery,
//    ~4,000-token output cap, /proof verification) and lets the user confirm or cancel back.
// 2. Leaving Ultra Private (`free-pi-private` or direct `timp`) when the active chat branch
//    already has messages: warns that keeping chat history sends those messages in plaintext to
//    the next model, and lets the user clear history & switch, keep history & switch, or stay.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { PRIVATE_PROVIDER_NAME, TIMP_PROVIDER_NAME } from "./provider";

export const ULTRA_PRIVATE_CONFIRM_OPTION = "Use Ultra Private";
export const ULTRA_PRIVATE_BUY_CREDITS_OPTION = "Buy more Premium credits";
export const LEAVE_CLEAR_AND_SWITCH_OPTION = "Clear chat history & switch (keep privacy)";
export const LEAVE_KEEP_AND_SWITCH_OPTION = "Keep history & switch (ends privacy)";
export const LEAVE_STAY_OPTION = "Stay on Ultra Private";

export interface PrivateModelRef {
  provider?: string;
  id?: string;
  name?: string;
}

export interface PrivateModeGuardOptions {
  /** Human-readable model label for dialog copy (falls back to model.name / model.id). */
  modelLabel?: (model: PrivateModelRef) => string;
  /**
   * Reverts back to `previousModel` when the user cancels an Ultra Private switch.
   * Passing `persist: true` restores `default-model.json` when `/model` had persisted the switch.
   */
  revertModel?: (model: unknown, persist: boolean) => Promise<void>;
  /**
   * Starts a fresh empty session (clearing conversation history), selects `targetModel`,
   * and optionally shows `clearedNotice` on the *new* session's UI context (never the stale
   * pre-replacement `ctx`). Returns true if cleared and switched, false if cancelled/unavailable.
   */
  clearSessionAndSelectModel?: (targetModel: unknown, clearedNotice?: string) => Promise<boolean>;
  /**
   * Opens the buy-credits flow when the user selects "Buy more Premium credits" from the
   * Ultra Private entry dialog. When omitted, falls back to telling the user to run /buy-credits.
   */
  buyCredits?: (ctx: { ui: { notify: (msg: string, level?: "info" | "warning" | "error") => void } }) => Promise<void>;
  /**
   * Schedules the interactive confirmation dialog after pi's `/model` picker finishes closing
   * (`done()` runs right after `setModel()` emits `model_select`, which would otherwise dismiss
   * a dialog opened synchronously inside `model_select`). Defaults to `setTimeout(fn, 0)`.
   */
  deferDialog?: (fn: () => Promise<void>) => void | Promise<void>;
}

const isUltraPrivate = (m: PrivateModelRef | undefined): boolean => m?.provider === PRIVATE_PROVIDER_NAME;
const isPrivateTee = (m: PrivateModelRef | undefined): boolean =>
  m?.provider === PRIVATE_PROVIDER_NAME || m?.provider === TIMP_PROVIDER_NAME;

function hasSessionMessages(ctx: ExtensionContext): boolean {
  try {
    const branch = ctx.sessionManager?.getBranch?.();
    if (Array.isArray(branch)) {
      return branch.some((e) => (e as { type?: string } | null)?.type === "message");
    }
    const entries = ctx.sessionManager?.getEntries?.();
    if (Array.isArray(entries)) {
      return entries.some((e) => (e as { type?: string } | null)?.type === "message");
    }
  } catch {
    // If session inspection fails, fail safe and assume messages may exist.
    return true;
  }
  return false;
}

export function enterUltraPrivateTitle(): string {
  return [
    "🔒 Ultra Private (Hardware TEE)",
    "End-to-end encrypted on your device to an Intel TDX + H200 enclave — Freepi sees only ciphertext (no ads, no traces, no training).",
    "• Uses Premium credits (not daily free credits), 1 live request at a time.",
    "• Replies arrive all at once (no streaming yet), ~4,000-token reply limit.",
    "• Run /proof after a turn to inspect live hardware attestation.",
  ].join("\n");
}

export function leaveUltraPrivateTitle(targetLabel: string): string {
  return [
    "⚠ Leaving Ultra Private",
    `This chat has private history. Switching to ${targetLabel} with history kept sends those messages in plaintext to the next model, ending their privacy.`,
  ].join("\n");
}

export function createPrivateModeGuardExtension(opts: PrivateModeGuardOptions = {}): InlineExtension {
  const labelOf = (m: PrivateModelRef | undefined): string => {
    if (!m) return "previous model";
    return opts.modelLabel?.(m) || m.name || m.id || "previous model";
  };

  const deferDialog =
    opts.deferDialog ??
    ((fn: () => Promise<void>) => {
      setTimeout(() => {
        void fn();
      }, 0);
    });

  return {
    name: "free-pi-private-mode-guard",
    factory(pi: ExtensionAPI) {
      let suppressGuard = false;

      const revertTo = async (previous: unknown, persist: boolean): Promise<void> => {
        if (!previous) return;
        suppressGuard = true;
        try {
          if (opts.revertModel) {
            await opts.revertModel(previous, persist);
          } else {
            await pi.setModel(previous as never);
          }
        } catch {
          /* best-effort revert */
        } finally {
          suppressGuard = false;
        }
      };

      pi.on("model_select", (event, ctx) => {
        if (suppressGuard) return;
        if (!ctx.hasUI) return;
        if (event.source !== "set" && event.source !== "cycle") return;

        const next = event.model as PrivateModelRef | undefined;
        const prev = event.previousModel as PrivateModelRef | undefined;

        // 1. Entering Ultra Private: set clear expectations and ask for confirmation.
        if (!isUltraPrivate(prev) && isUltraPrivate(next)) {
          return deferDialog(async () => {
            const cancelOption = prev ? `Cancel — stay on ${labelOf(prev)}` : "Cancel";
            const choice = await ctx.ui.select(enterUltraPrivateTitle(), [
              ULTRA_PRIVATE_CONFIRM_OPTION,
              ULTRA_PRIVATE_BUY_CREDITS_OPTION,
              cancelOption,
            ]);
            if (choice === ULTRA_PRIVATE_BUY_CREDITS_OPTION) {
              if (opts.buyCredits) {
                await opts.buyCredits(ctx);
              } else {
                ctx.ui.notify("Run /buy-credits to add Premium credits.", "info");
              }
              return;
            }
            if (choice !== ULTRA_PRIVATE_CONFIRM_OPTION) {
              await revertTo(event.previousModel, event.source === "set");
              return;
            }
            ctx.ui.notify("Ultra Private active — end-to-end encrypted to Intel TDX + H200 TEE.", "info");
          });
        }

        // 2. Leaving a private TEE model to a non-private model while chat history exists.
        if (isPrivateTee(prev) && !isPrivateTee(next) && hasSessionMessages(ctx)) {
          return deferDialog(async () => {
            const targetLabel = labelOf(next);
            const choice = await ctx.ui.select(leaveUltraPrivateTitle(targetLabel), [
              LEAVE_CLEAR_AND_SWITCH_OPTION,
              LEAVE_KEEP_AND_SWITCH_OPTION,
              LEAVE_STAY_OPTION,
            ]);

            if (choice === LEAVE_CLEAR_AND_SWITCH_OPTION) {
              if (!opts.clearSessionAndSelectModel) {
                await revertTo(event.previousModel, event.source === "set");
                ctx.ui.notify("Could not clear chat history — stayed on Ultra Private. Run /new first to switch privately.", "warning");
                return;
              }
              suppressGuard = true;
              let cleared = false;
              try {
                cleared = await opts.clearSessionAndSelectModel(
                  event.model,
                  `Chat history cleared — switched to ${targetLabel}.`,
                );
              } catch {
                cleared = false;
              } finally {
                suppressGuard = false;
              }
              if (!cleared) {
                await revertTo(event.previousModel, event.source === "set");
                ctx.ui.notify("Could not clear chat history — stayed on Ultra Private.", "warning");
                return;
              }
              return;
            }

            if (choice === LEAVE_KEEP_AND_SWITCH_OPTION) {
              ctx.ui.notify(`Switched to ${targetLabel} with existing chat history (no longer private).`, "warning");
              return;
            }

            // "Stay on Ultra Private" or Escape: revert without re-triggering the enter dialog.
            await revertTo(event.previousModel, event.source === "set");
            ctx.ui.notify("Stayed on Ultra Private.", "info");
          });
        }
      });
    },
  };
}
