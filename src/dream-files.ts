import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicRenameSync } from "./atomic-rename";
import { isAllowedOnSurface, type DreamSurface, type HarnessTree } from "./dream-validate";

// A valid relative name can still point outside the editable tree through a link.
function checkedPath(root: string, rel: string) {
  let path = root;
  for (const component of rel.split("/")) {
    path = join(path, component);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error("Refusing to follow a link at " + path);
  }
  return path;
}

function readFile(root: string, rel: string) {
  const path = checkedPath(root, rel);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("Expected a regular file at " + path);
  return readFileSync(path, "utf8");
}

export function readHarnessTree(root: string, surface: DreamSurface): HarnessTree {
  const tree: HarnessTree = {};
  function include(rel: string) {
    if (!isAllowedOnSurface(surface, rel)) return;
    const content = readFile(root, rel);
    if (content !== undefined) tree[rel] = content;
  }
  function entries(rel: string) {
    const path = checkedPath(root, rel);
    return lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
      ? readdirSync(path, { withFileTypes: true }) : [];
  }

  include(surface.alwaysOnFile);
  for (const dir of entries(surface.skillDir)) {
    if (!dir.isDirectory()) continue;
    const base = surface.skillDir + "/" + dir.name;
    include(base + "/SKILL.md");
    for (const file of entries(base + "/scripts")) {
      if (file.isFile()) include(base + "/scripts/" + file.name);
    }
  }
  return tree;
}

export function treeChanges(root: string, before: HarnessTree, after: HarnessTree) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter(rel => before[rel] !== after[rel])
    .map(rel => ({ root, rel, before: before[rel], after: after[rel] }));
}

type Change = ReturnType<typeof treeChanges>[number];

function replace(change: Change, content: string | undefined) {
  const path = checkedPath(change.root, change.rel);
  if (content === undefined) return unlinkSync(path);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + randomUUID() + ".tmp";
  const mode = lstatSync(path, { throwIfNoEntry: false })?.mode ?? 0o600;
  try {
    writeFileSync(tmp, content, { flag: "wx", mode });
    atomicRenameSync(tmp, path);
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
}

export function saveHarnessChanges(
  agentDir: string,
  groups: { changes: Change[]; backup?: string }[],
  now: Date,
) {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  // Finish all required backups before changing either scope.
  for (const { changes, backup } of groups) {
    if (!backup) continue;
    for (const { rel, before } of changes) {
      if (before === undefined) continue;
      const path = checkedPath(agentDir, `dream-backups/${backup}/${stamp}/${rel}`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, before, { flag: "wx", mode: 0o600 });
    }
  }

  const applied: Change[] = [];
  try {
    for (const { changes } of groups) {
      for (const change of changes) {
        if (readFile(change.root, change.rel) !== change.before) {
          throw new Error(change.rel + " changed during review. Run /dream again.");
        }
        replace(change, change.after);
        applied.push(change);
      }
    }
  } catch (error) {
    const failed: string[] = [];
    for (const change of applied.reverse()) {
      try {
        if (readFile(change.root, change.rel) === change.after) replace(change, change.before);
        else failed.push(change.rel);
      } catch {
        failed.push(change.rel);
      }
    }
    if (failed.length) throw new Error("Could not restore " + failed.join(", ") + ". Check these files.");
    throw error;
  }
}
