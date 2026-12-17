import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectStackSkills, stackSkillPaths } from "../src/stack-skills";

const GATED_DIR = fileURLToPath(new URL("../skills-gated/", import.meta.url));

describe("stack-skills auto-detection", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "freepi-stack-skills-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns empty list for an empty or plain repo (zero token overhead)", () => {
    writeFileSync(join(dir, "package.json"), '{"name":"plain-web","dependencies":{"react":"19.0.0"}}');
    expect(detectStackSkills(dir, "darwin")).toEqual([]);
    expect(detectStackSkills(dir, "win32")).toEqual([]);
  });

  test("detects flutter-mobile from pubspec.yaml containing flutter:", () => {
    writeFileSync(join(dir, "pubspec.yaml"), "name: my_app\ndependencies:\n  flutter:\n    sdk: flutter\n");
    expect(detectStackSkills(dir, "darwin")).toEqual(["flutter-mobile"]);
    expect(stackSkillPaths(dir, GATED_DIR, "darwin")).toEqual([join(GATED_DIR, "flutter-mobile")]);
  });

  test("detects godot-game-ui from project.godot", () => {
    writeFileSync(join(dir, "project.godot"), "[application]\nconfig/name=\"Demo\"\n");
    expect(detectStackSkills(dir, "linux")).toEqual(["godot-game-ui"]);
    expect(stackSkillPaths(dir, GATED_DIR, "linux")).toEqual([join(GATED_DIR, "godot-game-ui")]);
  });

  test("detects browser-extension from manifest.json in root, public/, or src/", () => {
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "public", "manifest.json"), '{"manifest_version": 3, "name": "Ext"}');
    expect(detectStackSkills(dir, "darwin")).toEqual(["browser-extension"]);
    expect(stackSkillPaths(dir, GATED_DIR, "darwin")).toEqual([join(GATED_DIR, "browser-extension")]);
  });

  test("detects windows-desktop-erp only on win32 with desktop markers", () => {
    writeFileSync(join(dir, "App.csproj"), "<Project />");
    expect(detectStackSkills(dir, "darwin")).toEqual([]);
    expect(detectStackSkills(dir, "win32")).toEqual(["windows-desktop-erp"]);
    expect(stackSkillPaths(dir, GATED_DIR, "win32")).toEqual([join(GATED_DIR, "windows-desktop-erp")]);
  });
});
