import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SKILLS_DIR = join(import.meta.dir, "..", "skills");

const PILLAR_SKILLS: Array<{ name: string; requiredBuiltins: string[] }> = [
  { name: "multi-agent-workflows", requiredBuiltins: ["subagent", "/model", "/import", "free-pi-cli mcp"] },
  { name: "desktop-and-live-browser", requiredBuiltins: ["web_search", "docs_lookup", "../browser/SKILL.md", "capture_screenshot", "look_at_image"] },
  { name: "ui-design-studio", requiredBuiltins: ["create_artifact", "../freepi-sites/SKILL.md", "capture_screenshot", "look_at_image"] },
  { name: "database-diagrams", requiredBuiltins: ["create_artifact", "capture_screenshot", "look_at_image"] },
  { name: "video-toolkit", requiredBuiltins: ["create_video", "ffmpeg", "vhs", "look_at_image"] },
  { name: "image-studio", requiredBuiltins: ["generate_image", "image_to_svg", "capture_screenshot", "look_at_image"] },
  { name: "launch-kit", requiredBuiltins: ["satori", "generate_image", "../freepi-sites/SKILL.md", "draft_tweet", "look_at_image"] },
  { name: "pixel-perfect", requiredBuiltins: ["../browser/SKILL.md", "capture_screenshot", "look_at_image", "references/failures.md"] },
];

describe("Freepi consolidated pillar skill library", () => {
  for (const skill of PILLAR_SKILLS) {
    test(`${skill.name}/SKILL.md has valid frontmatter, Freepi-first routing table, and safety guardrails`, () => {
      const path = join(SKILLS_DIR, skill.name, "SKILL.md");
      const raw = readFileSync(path, "utf8");

      // Size budget (< 8 KB per skill)
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThan(8000);

      // Frontmatter contract
      expect(raw.startsWith("---\n")).toBe(true);
      const fmEnd = raw.indexOf("\n---\n", 4);
      expect(fmEnd).toBeGreaterThan(4);
      const fm = raw.slice(4, fmEnd);
      expect(fm).toContain(`name: ${skill.name}`);
      const descMatch = /^description:\s*(.+)$/m.exec(fm);
      expect(descMatch).not.toBeNull();
      expect(descMatch![1]!.trim().length).toBeGreaterThan(20);
      expect(descMatch![1]!.trim().length).toBeLessThanOrEqual(1024);

      // Crystal-clear routing table + Freepi built-ins first
      expect(raw).toContain("## When to use what");
      for (const builtin of skill.requiredBuiltins) {
        expect(raw).toContain(builtin);
      }

      // Safety & brand hygiene
      expect(raw).not.toMatch(/curl\s+[^\n]*\|\s*(ba)?sh/i);
      expect(raw).not.toMatch(/irm\s+[^\n]*\|\s*iex/i);
      expect(raw).not.toContain("spawn_subagent");
      expect(raw).not.toMatch(/\bpi mcp\b/);
      expect(raw).not.toContain("FreePi");
      expect(raw).not.toMatch(/\$0\.\d+/);
    });
  }

  test("desktop-and-live-browser links ../browser/SKILL.md without duplicating npx agent-browser", () => {
    const raw = readFileSync(join(SKILLS_DIR, "desktop-and-live-browser", "SKILL.md"), "utf8");
    expect(raw).toContain("../browser/SKILL.md");
    expect(raw).not.toMatch(/npx\s+-y\s+agent-browser/);
  });

  test("every bundled SKILL.md has valid YAML frontmatter", () => {
    const skillFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry === "SKILL.md") skillFiles.push(full);
      }
    };
    walk(SKILLS_DIR);
    expect(skillFiles.length).toBeGreaterThan(0);
    for (const file of skillFiles) {
      const raw = readFileSync(file, "utf8");
      const match = raw.match(/^---\n([\s\S]*?)\n---/);
      expect(match, `${file} missing YAML frontmatter`).not.toBeNull();
      const parsed = Bun.YAML.parse(match![1]!) as Record<string, unknown>;
      expect(typeof parsed.name, `${file} frontmatter missing name`).toBe("string");
      expect(typeof parsed.description, `${file} frontmatter missing description`).toBe("string");
    }
  });
});
