import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWhatsNewCardComponent,
  formatWhatsNewCard,
  markUpdateWhatsNewSeen,
  maybeWhatsNew,
  shouldOfferUpdateWhatsNew,
  whatsNewForUpdate,
} from "../src/whats-new";
import { parseUpdateOfferKey } from "../src/run";
import { getLastSeenVersionPath } from "../src/paths";

function tmpAgentDir(): string {
  return mkdtempSync(join(tmpdir(), "free-pi-wn-"));
}
function marker(dir: string): string {
  return readFileSync(getLastSeenVersionPath(dir), "utf-8").trim();
}

describe("maybeWhatsNew", () => {
  test("first run (no marker): seeds the marker, shows nothing", () => {
    const dir = tmpAgentDir();
    expect(maybeWhatsNew("0.2.6", dir)).toBeUndefined();
    expect(marker(dir)).toBe("0.2.6");
  });

  test("returning user who updated: shows the banner once, then not again", () => {
    const dir = tmpAgentDir();
    writeFileSync(getLastSeenVersionPath(dir), "0.2.5", "utf-8");

    const banner = maybeWhatsNew("0.2.6", dir);
    expect(banner).toContain("What's new in Freepi 0.2.6");
    expect(banner).toContain("/close-other-session");
    expect(marker(dir)).toBe("0.2.6");

    expect(maybeWhatsNew("0.2.6", dir)).toBeUndefined(); // shown once
  });

  test("same version as last seen: shows nothing", () => {
    const dir = tmpAgentDir();
    writeFileSync(getLastSeenVersionPath(dir), "0.2.6", "utf-8");
    expect(maybeWhatsNew("0.2.6", dir)).toBeUndefined();
  });

  test("downgrade (marker newer than running): shows nothing, marker set to running version", () => {
    const dir = tmpAgentDir();
    writeFileSync(getLastSeenVersionPath(dir), "0.3.0", "utf-8");
    expect(maybeWhatsNew("0.2.6", dir)).toBeUndefined();
    expect(marker(dir)).toBe("0.2.6");
  });

  test("updated to a version with no changelog entry: shows nothing, still advances the marker", () => {
    const dir = tmpAgentDir();
    writeFileSync(getLastSeenVersionPath(dir), "0.2.5", "utf-8");
    expect(maybeWhatsNew("0.2.98", dir)).toBeUndefined();
    expect(marker(dir)).toBe("0.2.98");
  });

  test("multi-version jump rolls up intermediate releases inside a framed card", () => {
    const dir = tmpAgentDir();
    writeFileSync(getLastSeenVersionPath(dir), "0.6.33", "utf-8");
    const banner = maybeWhatsNew("0.6.36", dir);
    expect(banner).toBeDefined();
    expect(banner).toContain("╭─");
    expect(banner).toContain("╰─");
    expect(banner).toContain("What's new in Freepi 0.6.36 (since 0.6.33)");
    expect(banner).toContain("v0.6.36");
    expect(banner).toContain("v0.6.35");
    expect(banner).toContain("v0.6.34");
    expect(banner).toContain("/whats-new");
  });
});

describe("pre-update whats-new & offer helpers", () => {
  test("whatsNewForUpdate returns only server entries strictly newer than cliVersion up to latest", () => {
    const serverEntries = [
      { version: "0.6.37", highlights: ["Unreleased"] },
      { version: "0.6.36", highlights: ["Feature A"] },
      { version: "0.6.35", highlights: ["Feature B"] },
      { version: "0.6.34", highlights: ["Already installed"] },
    ];
    const entries = whatsNewForUpdate("0.6.34", "0.6.36", serverEntries);
    expect(entries.map((e) => e.version)).toEqual(["0.6.36", "0.6.35"]);
  });

  test("shouldOfferUpdateWhatsNew shows once per version and re-offers on a newer release", () => {
    const dir = tmpAgentDir();
    expect(shouldOfferUpdateWhatsNew("0.6.36", dir)).toBe(true);
    markUpdateWhatsNewSeen("0.6.36", dir);
    expect(shouldOfferUpdateWhatsNew("0.6.36", dir)).toBe(false);
    expect(shouldOfferUpdateWhatsNew("0.6.37", dir)).toBe(true);
  });

  test("formatWhatsNewCard renders borders, subtitle, bullets, and footer", () => {
    const card = formatWhatsNewCard({
      title: "What's new in Freepi 0.6.37",
      subtitle: "You're on 0.6.36 — update now or keep working.",
      entries: [{ version: "0.6.37", highlights: ["Faster background updates."] }],
      footer: "Run /whats-new anytime.",
      width: 64,
    });
    expect(card).toContain("╭─ What's new in Freepi 0.6.37");
    expect(card).toContain("You're on 0.6.36");
    expect(card).toContain("• Faster background updates.");
    expect(card).toContain("Run /whats-new anytime.");
    expect(card).toContain("╰─");
  });

  test("parseUpdateOfferKey maps u/y to update, Enter/Esc/n to continue, Ctrl-C to aborted", () => {
    expect(parseUpdateOfferKey("u")).toBe("update");
    expect(parseUpdateOfferKey("U")).toBe("update");
    expect(parseUpdateOfferKey("y")).toBe("update");
    expect(parseUpdateOfferKey("\r")).toBe("continue");
    expect(parseUpdateOfferKey("\n")).toBe("continue");
    expect(parseUpdateOfferKey("\x1b")).toBe("continue");
    expect(parseUpdateOfferKey("n")).toBe("continue");
    expect(parseUpdateOfferKey("\x03")).toBe("aborted");
    expect(parseUpdateOfferKey("x")).toBeUndefined();
  });

  test("createWhatsNewCardComponent re-layouts cleanly across terminal resizes without breaking borders", () => {
    const theme = { fg: (_c: string, text: string) => text };
    const comp = createWhatsNewCardComponent(
      {
        title: "What's new in Freepi 0.6.40 (since 0.6.37)",
        entries: [
          {
            version: "0.6.40",
            highlights: [
              "Client-side Secret Shield (/secret-shield): strips API keys and restores them locally.",
              "VeryLongTokenWithoutSpaces https://freepi.ai/some/very/long/path/that/must/wrap/cleanly",
            ],
          },
        ],
        footer: "Press Esc to dismiss · /whats-new anytime",
      },
      theme,
    );

    for (const width of [100, 62, 44, 28, 120]) {
      const lines = comp.render(width);
      expect(lines.length).toBeGreaterThanOrEqual(5);
      expect(lines[0]!.startsWith(" ╭─")).toBe(true);
      expect(lines[0]!.endsWith("╮")).toBe(true);
      expect(lines.at(-1)!.startsWith(" ╰")).toBe(true);
      expect(lines.at(-1)!.endsWith("╯")).toBe(true);
      const expectedLineWidth = lines[0]!.length;
      for (const line of lines) {
        expect(line.length).toBeLessThanOrEqual(width);
        expect(line.length).toBe(expectedLineWidth);
      }
      for (const middle of lines.slice(1, -1)) {
        expect(middle.startsWith(" │ ")).toBe(true);
        expect(middle.endsWith(" │")).toBe(true);
      }
    }
  });
});
