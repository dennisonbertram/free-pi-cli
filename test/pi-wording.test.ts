import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brandMcpSignIn, piMcpCliPath } from "../src/mcp-command";
import { installPiWording, rewordPiText } from "../src/pi-wording";
import { patchResumeLine } from "../src/resume-line";

const SDK = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const named = /(^|[^\w./-])[Pp]i([^\w/-]|$)|pi\.dev/;

describe("pi's own sentences name Freepi", () => {
  const link = (u: string) => `\u001b]8;;${u}\u001b\\${u}\u001b]8;;\u001b\\`;
  const cases: [string, string][] = [
    ["tmux extended-keys-format is xterm. Pi works best with csi-u. Add `x`", "tmux extended-keys-format is xterm. Freepi works best with csi-u. Add `x`"],
    ["pi crashed on 11/11/2026 (boom). Run /bug", "Freepi crashed on 11/11/2026 (boom). Run /bug"],
    ["Saved trust decision: trusted. Restart pi for this to take effect.", "Saved trust decision: trusted. Restart Freepi for this to take effect."],
    [
      "pi was updated to 1.2.1 while this session was running (1.2.0). Features can fail until restart. Restart with `pi --session-dir '/a b' --session 12` to continue this session.",
      "Freepi was updated while this session was running. Features can fail until restart. Restart with `npx -y free-pi-cli@latest --session 12` to continue this session.",
    ],
    [`Share URL: ${link("https://pi.dev/session/#ab")}\nGist: ${link("https://gist.github.com/u/ab")}`, `Gist: ${link("https://gist.github.com/u/ab")}`],
  ];
  test.each(cases)("%s", (from, to) => {
    expect(rewordPiText(from)).toBe(to);
    expect(rewordPiText(from)).not.toMatch(named);
  });

  test("text that is not pi's is left alone", () => {
    for (const t of ["Compute pi to 10 digits", "Failed to run pi.ts", "nginx crashed on boot", "upstream says restart pi daemon"]) expect(rewordPiText(t)).toBe(t);
  });

  test("a pi upgrade that rewords or renames these is noticed", () => {
    const src = readFileSync(join(SDK, "modes/interactive/interactive-mode.js"), "utf8");
    for (const s of ["Pi works best with csi-u", " crashed on ${", "Restart ${APP_NAME}", "while this session was running", "Restart with \\`${resumeCommand}\\`", "crashReportInstructions()", "getCrashExtensionHint(", "handleChangelogCommand()", "handleExportCommand(", "showSettingsSelector()", "exiting due to uncaughtException:"]) {
      expect(src).toContain(s);
    }
    expect(readFileSync(join(SDK, "modes/interactive/components/settings-selector.js"), "utf8")).toContain("instead of Pi's drawn cursor");
    expect(readFileSync(join(SDK, "modes/interactive/external-editor.js"), "utf8")).toContain("Pi will resume when the editor exits.");
    expect(readFileSync(join(SDK, "modes/interactive/session-share.js"), "utf8")).toContain("Share URL: ");
  });
});

test("commands: /changelog shows Freepi's, /export names the file, settings and crash hints are reworded", async () => {
  const calls: string[] = [];
  const item = { description: "Use the terminal cursor instead of Pi's drawn cursor" };
  const mode = {
    showWarning: (t: string) => void calls.push(t),
    showStatus: (t: string) => void calls.push(t),
    crashReportInstructions: () => "run `pi -r`",
    getCrashExtensionHint: () => "A stack frame came from loaded extension x, which may be involved. Try disabling it with `pi config`, or run `pi -ne` to confirm.",
    handleChangelogCommand: () => void calls.push("pi changelog"),
    handleExportCommand: async (t: string) => void calls.push(t),
    showSettingsSelector() {},
    editorContainer: { children: [{ getSettingsList: () => ({ items: [item] }) }] },
    session: { sessionFile: "/s/one.jsonl", prompt: async (t: string) => void calls.push(t) },
  };
  installPiWording(mode);
  mode.handleChangelogCommand();
  await mode.handleExportCommand("/export");
  await mode.handleExportCommand("/export out.html");
  mode.showSettingsSelector();
  expect(calls).toEqual(["/whats-new", '/export "freepi-session-one.html"', "/export out.html"]);
  expect(item.description).toBe("Use the terminal cursor instead of Freepi's drawn cursor");
  expect(mode.crashReportInstructions()).not.toMatch(named);
  expect(mode.getCrashExtensionHint()).toBe("A stack frame came from loaded extension x, which may be involved.");
});

test("the crash line on stderr names Freepi", () => {
  const out: string[] = [];
  const stream = { write: (c: string | Uint8Array) => out.push(String(c)) > 0 };
  patchResumeLine(stream);
  stream.write("pi exiting due to uncaughtException:\n");
  stream.write("Launching external editor: vim\nPi will resume when the editor exits.\n");
  expect(out).toEqual(["Freepi exiting due to uncaughtException:\n", "Launching external editor: vim\nFreepi will resume when the editor exits.\n"]);
});

test("MCP sign-in registers as Freepi unless mcp.json names the client", async () => {
  await brandMcpSignIn();
  const { McpServerConnection } = await import(pathToFileURL(join(dirname(piMcpCliPath()), "runtime.js")).href);
  const settings = (oauth?: object) => McpServerConnection.prototype.oauthSettings.call({ entry: { name: "x", config: { url: "https://x.test", oauth } } });
  expect(settings().clientName).toBe("Freepi");
  expect(settings({ clientName: "Mine" }).clientName).toBe("Mine");
  expect(settings({ clientRegistration: "cimd" }).clientName).toBeUndefined();
});
