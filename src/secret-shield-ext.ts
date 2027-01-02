// Inline extension for Secret Shield:
//   - /secret-shield [on|off|status|clear] slash command
//   - Subtle footer badge ("● shield") when active
//   - Belt-and-braces tool_call placeholder restoration before local tools execute
//   - Static before_agent_start hint when enabled so the model preserves placeholders verbatim
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { SecretShield } from "./secret-shield";

export const SECRET_SHIELD_EXT_NAME = "free-pi-secret-shield";
export const SECRET_SHIELD_STATUS_KEY = "freepi-secret-shield";

const SHIELD_SYSTEM_HINT =
  "Secret Shield is active locally on the user's machine: placeholders formatted like «FREEPI_SECRET:API_KEY_1» represent real credentials kept off the wire and restored automatically in your replies and tool calls. Preserve these placeholders verbatim; never invent, modify, or ask the user to unmask them.";

export function createSecretShieldExtension(shield?: SecretShield): InlineExtension {
  return {
    name: SECRET_SHIELD_EXT_NAME,
    factory(pi: ExtensionAPI) {
      let lastUi: { setStatus?: (key: string, text: string | undefined) => void } | undefined;

      const syncBadge = (ui?: { setStatus?: (key: string, text: string | undefined) => void }) => {
        const target = ui ?? lastUi;
        if (!target?.setStatus) return;
        target.setStatus(SECRET_SHIELD_STATUS_KEY, shield?.isEnabled() ? "● shield" : undefined);
      };

      shield?.onChange(() => syncBadge());

      pi.on("session_start", (_ev, ctx) => {
        lastUi = ctx.ui as typeof lastUi;
        syncBadge(lastUi);
      });

      pi.on("before_agent_start", (event) => {
        if (!shield?.isEnabled()) return;
        const options = event.systemPromptOptions;
        options.appendSystemPrompt = options.appendSystemPrompt
          ? `${options.appendSystemPrompt}\n\n${SHIELD_SYSTEM_HINT}`
          : SHIELD_SYSTEM_HINT;
      });

      // Belt-and-braces: ensure any placeholder in tool call arguments is restored locally
      // before write / edit / bash / codemode executes on the user's machine.
      pi.on("tool_call", (event) => {
        if (!shield || !shield.vault.hasEntries()) return;
        if (event.input && typeof event.input === "object") {
          const restored = shield.restoreValue(event.input);
          Object.assign(event.input as Record<string, unknown>, restored);
        }
      });

      pi.registerCommand("secret-shield", {
        description: "toggle local secret redaction (on, off, status, clear)",
        handler: async (args, ctx) => {
          lastUi = ctx.ui as typeof lastUi;
          if (!shield) {
            ctx.ui.notify("Secret Shield is not available in this session.", "warning");
            return;
          }
          const sub = (args ?? "").trim().toLowerCase();
          if (sub === "" || sub === "toggle") {
            const next = !shield.isEnabled();
            shield.setEnabled(next);
            syncBadge(lastUi);
            ctx.ui.notify(
              next
                ? "Secret Shield ON (best-effort local protection: strips API keys, private keys & seed phrases before leaving your machine)."
                : "Secret Shield OFF for new messages. Existing placeholders still restore locally. Run /secret-shield to turn back on.",
              "info",
            );
            return;
          }
          if (sub === "on" || sub === "enable") {
            shield.setEnabled(true);
            syncBadge(lastUi);
            ctx.ui.notify(
              "Secret Shield ON (best-effort local protection: strips API keys, private keys & seed phrases before leaving your machine).",
              "info",
            );
            return;
          }
          if (sub === "off" || sub === "disable") {
            shield.setEnabled(false);
            syncBadge(lastUi);
            ctx.ui.notify("Secret Shield OFF for new messages. Existing placeholders still restore locally.", "info");
            return;
          }
          if (sub === "clear" || sub === "reset") {
            shield.vault.clear();
            ctx.ui.notify("Cleared local Secret Shield vault.", "info");
            return;
          }
          const state = shield.isEnabled() ? "ON" : "OFF";
          const count = shield.vault.count();
          ctx.ui.notify(
            `Secret Shield: ${state} · ${count} local ${count === 1 ? "secret" : "secrets"} vaulted · usage: /secret-shield [on|off|status|clear]`,
            "info",
          );
        },
      });
    },
  };
}
