import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SKILLS_DIR } from "../src/pi-launch";

describe("bundled freepi-sites skill", () => {
  const file = join(SKILLS_DIR, "freepi-sites", "SKILL.md");
  test("exists with valid frontmatter", () => {
    expect(existsSync(file)).toBe(true);
    const fm = readFileSync(file, "utf8").replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/)![1]!;
    expect(fm).toMatch(/^name: freepi-sites$/m);
    const desc = fm.match(/^description: (.+)$/m)![1]!;
    expect(desc.length).toBeGreaterThan(0);
    expect(desc.length).toBeLessThan(1024);
  });
  test("covers the contract and carries no hardcoded user-content domain", () => {
    const body = readFileSync(file, "utf8");
    for (const s of ["private-inbox", "public-read", "public-guestbook", "freepi.db", "/_db/collections/", "freepi.json", "public", "no ads", "only when the user asks"]) expect(body).toContain(s);
    expect(body).not.toContain("sandboxes.club");
  });
  test("names the current tools and the create_artifact / create_website decision rule", () => {
    const body = readFileSync(file, "utf8");
    for (const s of ["create_website", "manage_websites", "create_artifact", "other people visit or use"]) expect(body).toContain(s);
    expect(body).not.toContain("free_pi_sites");
    expect(body).not.toContain("here.now");
  });
  test("says the project's artifacts/ folder is never published", () => {
    const body = readFileSync(file, "utf8");
    expect(body).toContain("artifacts/");
    expect(body).toContain("never published");
  });
});
