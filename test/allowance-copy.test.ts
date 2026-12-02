import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// New, unknown-age and non-GitHub accounts get a smaller (or no) daily cap, and a return bonus depends on later use,
// so no user-facing line may promise 15,000 credits (even "up to") or a comeback bonus.
const MONOREPO_ROOT = join(import.meta.dir, "../../..");
const STANDALONE_ROOT = join(import.meta.dir, "..");
const IN_MONOREPO = existsSync(join(MONOREPO_ROOT, "packages/cli/src/login-ux.ts"));
const FILES = [
  "packages/cli/src/login-ux.ts",
  "packages/cli/src/commands.ts",
  "packages/cli/src/header.ts",
  "packages/cli/src/run.ts",
  "packages/cli/src/usage-tool.ts",
  "packages/cli/src/web-tools.ts",
  "packages/cli/src/image-tool.ts",
  "packages/cli/src/vision-tool.ts",
  "packages/cli/src/bug-report.ts",
  "packages/cli/src/refill-card.ts",
  "packages/pi-ads/src/errors.ts",
  "packages/shared/src/credits.ts",
  // spend-rules.ts GUEST_SIGNIN_MESSAGE is and guest.ts guestLoginMessage are excluded on purpose: migration 0074 seeds the DB rule and spend-store.test pins guestLoginMessage to it with the old text and a test pins DEFAULT_RULES to it; http-error.ts rewrites it for users.
  "apps/server/src/http-error.ts",
];

function resolveFile(f: string): string | null {
  if (IN_MONOREPO) return join(MONOREPO_ROOT, f);
  if (f.startsWith("packages/cli/src/")) return join(STANDALONE_ROOT, "src", f.slice("packages/cli/src/".length));
  if (f.startsWith("packages/pi-ads/src/")) return join(STANDALONE_ROOT, "src/vendor/pi-ads", f.slice("packages/pi-ads/src/".length));
  if (f.startsWith("packages/shared/src/")) return join(STANDALONE_ROOT, "src/vendor/shared", f.slice("packages/shared/src/".length));
  return null;
}

test("no user-facing string promises 15,000 credits a day or a comeback bonus", () => {
  const bad: string[] = [];
  for (const f of FILES) {
    const p = resolveFile(f);
    if (!p) continue;
    readFileSync(p, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (line.includes("(up to )?")) return; // http-error.ts matches the legacy stored server text to rewrite it
      if (/15,000|comeback bonus/i.test(line)) bad.push(`${f}:${i + 1}`);
    });
  }
  expect(bad).toEqual([]);
});
