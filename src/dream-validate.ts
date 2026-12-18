// Harness²-inspired deterministic validators for /dream proposals.
// Enforces a budgeted, hygienic component tree across BOTH scopes:
//   - project: AGENTS.md (<= 8,000 chars), .agents/skills/<name>/SKILL.md, .agents/skills/<name>/scripts/*
//   - global:  AGENTS.md (<= 8,000 chars), skills/<name>/SKILL.md, skills/<name>/scripts/*
// (pi natively loads ~/.free-pi/agent/AGENTS.md and ~/.free-pi/agent/skills/ on every session.)

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const ALWAYS_ON_MAX_CHARS = 8_000;

export type DreamScope = "project" | "global";

export interface DreamSurface {
  scope: DreamScope;
  alwaysOnFile: string;
  skillDir: string;
  triggerLine: (name: string, desc: string) => string;
}

export const PROJECT_SURFACE: DreamSurface = {
  scope: "project",
  alwaysOnFile: "AGENTS.md",
  skillDir: ".agents/skills",
  triggerLine: (name, desc) => `- When ${desc}, read \`.agents/skills/${name}/SKILL.md\` and follow it.`,
};

export const GLOBAL_SURFACE: DreamSurface = {
  scope: "global",
  alwaysOnFile: "AGENTS.md",
  skillDir: "skills",
  triggerLine: (name, desc) => `- When ${desc}, load the \`${name}\` skill.`,
};

export type HarnessTree = Record<string, string>;

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SCRIPT_NAME_RE = /^[A-Za-z0-9_.-]+\.(?:py|sh|ts|js)$/;

export function normalizeRel(rel: string): string {
  const cleaned = rel.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.split("/").includes("..")) {
    throw new Error(`path escapes harness: ${JSON.stringify(rel)}`);
  }
  let out = cleaned;
  while (out.startsWith("./")) out = out.slice(2);
  return out.replace(/\/+$/, "");
}

export function isAllowedOnSurface(surface: DreamSurface, rel: string): boolean {
  let norm: string;
  try {
    norm = normalizeRel(rel);
  } catch {
    return false;
  }
  if (norm === surface.alwaysOnFile) return true;
  const prefix = `${surface.skillDir}/`;
  if (!norm.startsWith(prefix)) return false;
  const rest = norm.slice(prefix.length).split("/");
  if (rest.length === 2 && SLUG_RE.test(rest[0]!) && rest[1] === "SKILL.md") {
    return true;
  }
  if (rest.length === 3 && SLUG_RE.test(rest[0]!) && rest[1] === "scripts" && SCRIPT_NAME_RE.test(rest[2]!)) {
    return true;
  }
  return false;
}

export function listSkillNames(surface: DreamSurface, tree: HarnessTree): string[] {
  const prefix = `${surface.skillDir}/`;
  const names = new Set<string>();
  for (const rel of Object.keys(tree)) {
    if (!rel.startsWith(prefix)) continue;
    const parts = rel.slice(prefix.length).split("/");
    if (parts.length === 2 && SLUG_RE.test(parts[0]!) && parts[1] === "SKILL.md") {
      names.add(parts[0]!);
    }
  }
  return [...names].sort();
}

function skillMetadata(content: string) {
  try {
    const { frontmatter } = parseFrontmatter(content);
    const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
    return { name: frontmatter.name, description };
  } catch {
    return { name: undefined, description: "" };
  }
}

function mentionsSkill(body: string, name: string): boolean {
  return new RegExp(`(^|[^a-zA-Z0-9_-])${name}($|[^a-zA-Z0-9_-])`).test(body);
}

/**
 * Auto-repair missing skill trigger lines in AGENTS.md when room remains under the 8k cap.
 * Returns the skill names that were auto-triggered.
 */
export function autotriggerSkills(surface: DreamSurface, tree: HarnessTree, cap: number = ALWAYS_ON_MAX_CHARS): string[] {
  const repaired: string[] = [];
  for (const name of listSkillNames(surface, tree)) {
    const body = tree[surface.alwaysOnFile] ?? "";
    if (mentionsSkill(body, name)) continue;
    const { description } = skillMetadata(tree[`${surface.skillDir}/${name}/SKILL.md`] ?? "");
    if (!description) continue;
    const line = surface.triggerLine(name, description.replace(/\s+/g, " ").replace(/\.$/, ""));
    const next = body.trim() ? `${body.trimEnd()}\n${line}\n` : `${line}\n`;
    if (next.length > cap) continue;
    tree[surface.alwaysOnFile] = next;
    repaired.push(name);
  }
  return repaired;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  autotriggered: string[];
}

/**
 * Validate a proposed harness tree for one scope against its baseline.
 * Mirrors Harness²'s `tree.validate` rules:
 * - Only allowed paths on the editable surface
 * - Always-on AGENTS.md <= 8,000 chars and never emptied if it previously had content
 * - Every SKILL.md has YAML frontmatter `description:` and matching `name:` (if set)
 * - Every skill name appears verbatim in AGENTS.md (after autotrigger attempt)
 * - Every skill-local script referenced in SKILL.md exists in the tree
 */
export function validateDreamTree(
  surface: DreamSurface,
  before: HarnessTree,
  after: HarnessTree,
  cap: number = ALWAYS_ON_MAX_CHARS,
): ValidationResult {
  const errors: string[] = [];

  for (const rel of Object.keys(after)) {
    if (!isAllowedOnSurface(surface, rel)) {
      errors.push(`${surface.scope}: "${rel}" is outside the editable surface`);
    }
  }

  const emptied = before[surface.alwaysOnFile]?.trim() && !after[surface.alwaysOnFile]?.trim();
  const autotriggered = emptied ? [] : autotriggerSkills(surface, after, cap);

  const nextAlwaysOn = after[surface.alwaysOnFile] ?? "";
  if (nextAlwaysOn.length > cap) {
    errors.push(
      `${surface.scope}: ${surface.alwaysOnFile} is ${nextAlwaysOn.length} chars, over the ${cap}-char cap — trim or move detail into an on-demand skill`,
    );
  }
  if (emptied) {
    errors.push(
      `${surface.scope}: ${surface.alwaysOnFile} cannot be emptied — trim outdated lines instead of wiping it`,
    );
  }

  const skills = listSkillNames(surface, after);
  for (const name of skills) {
    const skillPath = `${surface.skillDir}/${name}/SKILL.md`;
    const content = after[skillPath] ?? "";
    const metadata = skillMetadata(content);
    if (!metadata.description) {
      errors.push(`${surface.scope}: ${skillPath} needs a YAML frontmatter \`description:\``);
    }
    if (metadata.name !== undefined && metadata.name !== name) {
      errors.push(
        `${surface.scope}: ${skillPath} frontmatter \`name: ${String(metadata.name)}\` does not match directory \`${name}\``,
      );
    }
    if (!mentionsSkill(nextAlwaysOn, name)) {
      errors.push(
        `${surface.scope}: skill "${name}" is not mentioned in ${surface.alwaysOnFile} — add a short trigger line naming \`${name}\``,
      );
    }

    // Check references to skill-local helper scripts.
    const refRe = new RegExp(
      `(?:${surface.skillDir.replace(/\./g, "\\.")}/${name}/)?scripts/([A-Za-z0-9_.-]+\\.(?:py|sh|ts|js))`,
      "g",
    );
    for (const match of content.matchAll(refRe)) {
      const scriptRel = `${surface.skillDir}/${name}/scripts/${match[1]}`;
      if (!(scriptRel in after)) {
        errors.push(`${surface.scope}: ${skillPath} references "${scriptRel}" which is missing from the proposal`);
      }
    }
  }

  return { ok: errors.length === 0, errors, autotriggered };
}
