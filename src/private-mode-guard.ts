// Interactive privacy confirmation dialogs when entering or leaving Ultra Private (TIMP-E2EE-v2).
//
// 1. Entering Ultra Private (`free-pi-private`): sets clear expectations up front (end-to-end
//    encrypted to an Intel TDX + H200 enclave, purchased credits only, whole-reply delivery,
//    ~4,000-token output cap, /proof verification) and lets the user confirm or cancel back.
// 2. Leaving Ultra Private (`free-pi-private` or direct `timp`) when the active chat branch
//    already has messages: warns that keeping chat history sends those messages in plaintext to
//    the next model, and lets the user clear history & switch, keep history & switch, or stay.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { BYO_INPUT_ENTRY, BYO_SUMMARY_ENTRY } from "@freepi/pi-ads";
import { DELEGATE_EXTERNAL_AGENT_TOOL } from "./external-agents";
import { IMAGE_TOOL_NAME } from "./image-tool";
import { PRIVATE_PROVIDER_NAME, isPrivateProvider } from "./provider";
import { STACK_TOOL_NAME } from "./stack-tool";
import { SVG_TOOL_NAME } from "./svg-tool";
import { TWEET_TOOL_NAME } from "./tweet-tool";
import { VIDEO_TOOL_NAME } from "./video-tool";

export const ULTRA_PRIVATE_CONFIRM_OPTION = "Use Ultra Private";
export const ULTRA_PRIVATE_BUY_CREDITS_OPTION = "Buy more Premium credits";
export const LEAVE_CLEAR_AND_SWITCH_OPTION = "Clear chat history & switch (keep privacy)";
export const LEAVE_KEEP_AND_SWITCH_OPTION = "Keep history & switch (ends privacy)";
export const LEAVE_STAY_OPTION = "Stay on Ultra Private";

/** Written when the user chooses to send this chat's private messages to another model: what came before it may be sent. */
export const PRIVATE_RELEASE_ENTRY = "free-pi-private-released";

/**
 * True when the entries hold text from a private chat that the user has not chosen to send elsewhere: a message, one typed for a
 * private model but not delivered yet, or a /tree summary of private turns. Pass the whole session, not one branch: queued
 * messages and subagents outlive a /tree jump.
 */
export function hasUnreleasedPrivateHistory(entries: ReadonlyArray<unknown>): boolean {
  let found = false;
  let provider: string | undefined; // from model_change: a user message has no provider of its own
  for (const raw of entries) {
    const e = raw as { type?: string; provider?: string; customType?: string; data?: { provider?: string; tee?: boolean }; message?: { provider?: string } };
    if (e.type === "custom" && e.customType === PRIVATE_RELEASE_ENTRY) {
      found = false;
      provider = undefined;
    } else if (e.type === "model_change") {
      provider = e.provider;
    } else if (e.type === "custom" && e.customType === BYO_INPUT_ENTRY) {
      if (isPrivateProvider(e.data?.provider ?? provider)) found = true;
    } else if (e.type === "custom" && e.customType === BYO_SUMMARY_ENTRY) {
      if (e.data?.tee) found = true;
    } else if (e.type === "message" || e.type === "custom_message" || e.type === "branch_summary" || e.type === "compaction") {
      if (isPrivateProvider(e.message?.provider) || isPrivateProvider(provider)) found = true;
    }
  }
  return found;
}

interface SessionEntries {
  getBranch(): ReadonlyArray<unknown>;
  getEntries?(): ReadonlyArray<unknown>;
}
/** Every entry of the session, not only the current branch. */
export const allEntries = (s: SessionEntries): ReadonlyArray<unknown> => s.getEntries?.() ?? s.getBranch();

export interface PrivateGate {
  /** The lead session whose history decides. Subagent requests are checked against it too: their task text comes from it. */
  watch(sessionManager: SessionEntries | undefined): void;
  /** Why a request to `provider` must not be sent, or undefined when it may. */
  refusal(provider: string | undefined): string | undefined;
  /** Private /tree summaries of a chat being copied: /clone at the summary leaves its mark behind, so the copy gets it again. */
  copiedSummaries?: Set<string>;
}

export const PRIVATE_NOT_SENT =
  "Not sent: this chat has private history and you have not chosen to send it outside the encryption. Send your message again to choose, or run /new.";

/** The one check every model request passes (byo.ts guardModelRuntime). */
export function createPrivateGate(): PrivateGate {
  let session: SessionEntries | undefined;
  return {
    copiedSummaries: new Set(),
    watch(sessionManager) {
      if (typeof sessionManager?.getBranch === "function") session = sessionManager;
    },
    refusal(provider) {
      if (isPrivateProvider(provider) || !session) return undefined;
      try {
        return hasUnreleasedPrivateHistory(allEntries(session)) ? PRIVATE_NOT_SENT : undefined;
      } catch {
        return PRIVATE_NOT_SENT; // unreadable history: do not send
      }
    },
  };
}

/** True while chat text must stay inside the encryption: a private model is selected, or private history is not released. */
export const isPrivateChat = (gate: PrivateGate | undefined, provider: string | undefined): boolean =>
  isPrivateProvider(provider) || gate?.refusal(provider) !== undefined;

/** Tools that hand text or files from the chat to another model or service. Web lookups are not here: /private-tools off covers them. */
const OUTSIDE_TOOLS = new Set<string>([
  DELEGATE_EXTERNAL_AGENT_TOOL,
  IMAGE_TOOL_NAME,
  STACK_TOOL_NAME,
  SVG_TOOL_NAME,
  TWEET_TOOL_NAME,
  VIDEO_TOOL_NAME,
]);

export interface PrivateModelRef {
  provider?: string;
  id?: string;
  name?: string;
}

export interface PrivateModeGuardOptions {
  /** Told which session is current, so requests can be refused until the user has chosen. */
  gate?: PrivateGate;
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
const isPrivateTee = (m: PrivateModelRef | undefined): boolean => isPrivateProvider(m?.provider);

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
    "• For the most privacy, turn off tools with /private-tools off.",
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

      const revertTo = async (previous: unknown, persist: boolean): Promise<boolean> => {
        if (!previous) return false;
        suppressGuard = true;
        try {
          if (opts.revertModel) {
            await opts.revertModel(previous, persist);
          } else {
            await pi.setModel(previous as never);
          }
          return true;
        } catch {
          return false;
        } finally {
          suppressGuard = false;
        }
      };

      /** Keeps the history for another model: recorded in the session, so it holds after /resume. */
      const release = () => pi.appendEntry(PRIVATE_RELEASE_ENTRY, {});

      pi.on("session_start", (_event, ctx) => {
        const copied = opts.gate?.copiedSummaries;
        if (copied?.size) {
          const entries = allEntries(ctx.sessionManager) as Array<{ id?: string; type?: string; customType?: string; data?: { summaryId?: string } }>;
          const marked = new Set(entries.filter((e) => e.customType === BYO_SUMMARY_ENTRY).map((e) => e.data?.summaryId));
          for (const e of entries) {
            if (e.type === "branch_summary" && e.id && copied.has(e.id) && !marked.has(e.id)) pi.appendEntry(BYO_SUMMARY_ENTRY, { summaryId: e.id, ownKey: false, tee: true });
          }
          copied.clear();
        }
        opts.gate?.watch(ctx.sessionManager);
      });
      pi.on("session_before_fork", (_event, ctx) => {
        const entries = allEntries(ctx.sessionManager) as Array<{ customType?: string; data?: { summaryId?: string; tee?: boolean } }>;
        if (!hasUnreleasedPrivateHistory(entries)) return;
        for (const e of entries) if (e.customType === BYO_SUMMARY_ENTRY && e.data?.tee && e.data.summaryId) opts.gate?.copiedSummaries?.add(e.data.summaryId);
      });

      // pi queues text typed during a compaction without an input event, so nothing says which model it was typed for.
      let compacting = false;
      pi.on("session_before_compact", () => void (compacting = true));
      pi.on("session_compact", () => void (compacting = false));
      pi.on("session_compact_failed", () => void (compacting = false));

      pi.on("tool_call", (event, ctx) =>
        OUTSIDE_TOOLS.has(event.toolName) && isPrivateChat(opts.gate, (ctx.model as PrivateModelRef | undefined)?.provider)
          ? { block: true, reason: `Not run: this chat is private, and ${event.toolName} would send text from it outside the encryption. Do not call it again in this chat. Tell the user it works after switching to another model with /model.` }
          : undefined,
      );

      // A chat can reach another model without the leave dialog: /resume when the private model is unavailable, or a dialog
      // that was dismissed. Ask before the message is sent; without a screen, the gate refuses the request.
      pi.on("input", async (event, ctx) => {
        opts.gate?.watch(ctx.sessionManager);
        const e = event as { source?: string; text?: string; streamingBehavior?: string };
        const model = ctx.model as PrivateModelRef | undefined;
        if (!ctx.hasUI || e.source === "extension" || e.streamingBehavior || !model || isPrivateTee(model)) return { action: "continue" as const };
        const branch = ctx.sessionManager ? allEntries(ctx.sessionManager) : [];
        if (!hasUnreleasedPrivateHistory(branch)) return { action: "continue" as const };
        const label = labelOf(model);
        const choice = await ctx.ui.select(leaveUltraPrivateTitle(label), [
          LEAVE_CLEAR_AND_SWITCH_OPTION,
          LEAVE_KEEP_AND_SWITCH_OPTION,
          LEAVE_STAY_OPTION,
        ]);
        if (choice === LEAVE_KEEP_AND_SWITCH_OPTION) {
          release();
          ctx.ui.notify(`Switched to ${label} with existing chat history (no longer private).`, "warning");
          return { action: "continue" as const };
        }
        const text = e.text ?? "";
        const ui = ctx.ui;
        if (choice === LEAVE_CLEAR_AND_SWITCH_OPTION && opts.clearSessionAndSelectModel) {
          const clear = opts.clearSessionAndSelectModel;
          // Replacing the session from inside its own input handler is not safe: do it after this returns.
          setTimeout(() => {
            void clear(ctx.model, `Chat history cleared — switched to ${label}.`)
              .catch(() => false)
              .then(() => ui.setEditorText(text));
          }, 0);
          return { action: "handled" as const };
        }
        ui.setEditorText(text);
        const last = [...branch].reverse().find((x) => {
          const c = x as { type?: string; provider?: string };
          return c.type === "model_change" && isPrivateProvider(c.provider);
        }) as { provider: string; modelId: string } | undefined;
        const previous = last ? ctx.modelRegistry.find(last.provider, last.modelId) : undefined;
        if (previous) await revertTo(previous, false);
        ui.notify("Not sent. This chat is private: pick Ultra Private with /model, or run /new.", "info");
        return { action: "handled" as const };
      });

      pi.on("model_select", (event, ctx) => {
        opts.gate?.watch(ctx.sessionManager);
        if (suppressGuard) return;
        if (!ctx.hasUI) return;
        if (event.source !== "set" && event.source !== "cycle") return;

        const next = event.model as PrivateModelRef | undefined;
        const prev = event.previousModel as PrivateModelRef | undefined;
        if (compacting && isPrivateTee(prev) && !isPrivateTee(next)) pi.appendEntry(BYO_INPUT_ENTRY, { provider: prev?.provider });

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
              release();
              ctx.ui.notify(`Switched to ${targetLabel} with existing chat history (no longer private).`, "warning");
              return;
            }

            // "Stay on Ultra Private" or Escape: revert without re-triggering the enter dialog.
            if (await revertTo(event.previousModel, event.source === "set")) ctx.ui.notify("Stayed on Ultra Private.", "info");
            else ctx.ui.notify(`Could not switch back to Ultra Private. ${targetLabel} is selected, and it has received nothing from this chat. Pick Ultra Private with /model.`, "warning");
          });
        }
      });
    },
  };
}
