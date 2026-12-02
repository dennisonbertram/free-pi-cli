import type { ExperimentVariant } from "@freepi/shared";

export const LOGIN_VALUE_LINE =
  "sign in free on freepi.ai: full daily allowance, FREE abliterated DeepSeek, history saved";

export const GUEST_NEAR_WALL_LINE = `A few guest requests left. ${LOGIN_VALUE_LINE}`;

/** The device-code prompt's treatment line: that flow is GitHub only. */
export const DEVICE_VALUE_LINE = LOGIN_VALUE_LINE.replace("on freepi.ai", "with GitHub");

export const SIGNED_IN_CONTINUE_LINE =
  "Signed in. Your conversation continues — full daily allowance is unlocked.";

export const HEADLESS_FALLBACK_LINE =
  "No browser or clipboard here — open the URL and enter the code above.";

export const GUEST_HANDOFF_TREATMENT_LINE = LOGIN_VALUE_LINE;

/** Plain-ASCII box so it renders on Windows consoles. Every line has the same width. */
export function formatGuestBonusBox(claimCode: string, credits: number): string[] {
  const amount = credits.toLocaleString("en-US");
  const rows = [
    `GUEST BONUS  *  code ${claimCode}`,
    `Connect GitHub with /login  ->  +${amount} credits`,
    "One time, on your first GitHub sign-in.",
  ];
  const inner = Math.max(...rows.map((r) => r.length)) + 4;
  const edge = `+${"-".repeat(inner)}+`;
  return [edge, ...rows.map((r) => `|  ${r.padEnd(inner - 2)}|`), edge];
}

export function isHandoffTreatment(variant: ExperimentVariant | undefined): boolean {
  return variant === "treatment";
}

export const GUEST_NOTES = [
  "Signed-in users get the Defense models in /model, for security work on code and systems you own. Sign in free with /login.",
  "With the Defense models you can audit your own repo for vulnerabilities and get fixes, without the usual refusals. /login to unlock.",
  "Write detection rules and review your server configs with the Defense models. Sign in free with /login.",
  "More on security work with free-pi: https://freepi.ai/cybersecurity. /login to unlock the Defense models.",
] as const;

const GUEST_NOTE_EVERY_TURNS = 3;

/**
 * Guest-only UI notes about what signing in unlocks. After every 3rd completed agent turn, one
 * note (in order, at most GUEST_NOTES.length per session). UI only: this extension registers no
 * context or provider hook, so note text never reaches the model.
 */
export function createGuestNotesExtension(opts: { isGuest: () => boolean }) {
  let turns = 0;
  let shown = 0;
  return {
    name: "free-pi-guest-notes",
    factory(pi: { on: (event: string, handler: (event: any, ctx: any) => void) => void }) {
      pi.on("agent_end", (event, ctx) => {
        if (!opts.isGuest() || shown >= GUEST_NOTES.length) return;
        const last = [...(event.messages as Array<{ role?: string; stopReason?: string }>)]
          .reverse()
          .find((m) => m.role === "assistant");
        if (last?.stopReason !== "stop") return;
        if (++turns % GUEST_NOTE_EVERY_TURNS !== 0) return;
        ctx.ui.notify(GUEST_NOTES[shown++], "info");
      });
    },
  };
}
