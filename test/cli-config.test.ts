import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAutoUpdate, readHerdrEnabled, readSpendBonusCredits, writeSpendBonusCredits } from "../src/cli-config";

function tempConfigPath(contents?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "free-pi-cli-config-test-"));
  const path = join(dir, "config.json");
  if (contents !== undefined) writeFileSync(path, contents);
  return path;
}

describe("readAutoUpdate — fail-open to true, never throws", () => {
  test("absent file -> true", () => {
    const path = tempConfigPath(); // never written
    expect(readAutoUpdate(path)).toBe(true);
  });

  test("{autoUpdate:false} -> false", () => {
    expect(readAutoUpdate(tempConfigPath(JSON.stringify({ autoUpdate: false })))).toBe(false);
  });

  test("{autoUpdate:true} -> true", () => {
    expect(readAutoUpdate(tempConfigPath(JSON.stringify({ autoUpdate: true })))).toBe(true);
  });

  test("malformed JSON -> true", () => {
    expect(readAutoUpdate(tempConfigPath("not json{{{"))).toBe(true);
  });

  test("missing key -> true", () => {
    expect(readAutoUpdate(tempConfigPath(JSON.stringify({ somethingElse: 1 })))).toBe(true);
  });

  test("non-boolean value -> true (only strict `false` disables)", () => {
    expect(readAutoUpdate(tempConfigPath(JSON.stringify({ autoUpdate: "no" })))).toBe(true);
  });

  test("directory does not exist -> true, never throws", () => {
    const missing = join(tmpdir(), "free-pi-cli-config-test-does-not-exist", "config.json");
    expect(() => readAutoUpdate(missing)).not.toThrow();
    expect(readAutoUpdate(missing)).toBe(true);
  });
});

describe("readHerdrEnabled — fail-open to true, never throws", () => {
  test("absent file -> true", () => {
    expect(readHerdrEnabled(tempConfigPath())).toBe(true);
  });

  test('{"herdr":false} -> false', () => {
    expect(readHerdrEnabled(tempConfigPath(JSON.stringify({ herdr: false })))).toBe(false);
  });

  test("malformed JSON -> true", () => {
    expect(readHerdrEnabled(tempConfigPath("not json{{{"))).toBe(true);
  });

  test("missing key -> true", () => {
    expect(readHerdrEnabled(tempConfigPath(JSON.stringify({ autoUpdate: false })))).toBe(true);
  });
});

describe("readSpendBonusCredits — strict true only, every failure reads as ask", () => {
  test("absent file -> false", () => {
    expect(readSpendBonusCredits(tempConfigPath())).toBe(false);
  });

  test("malformed JSON -> false", () => {
    expect(readSpendBonusCredits(tempConfigPath("not json{{{"))).toBe(false);
  });

  test("non-object JSON -> false", () => {
    expect(readSpendBonusCredits(tempConfigPath("42"))).toBe(false);
  });

  test("{spendBonusCredits:true} -> true, and only strict true", () => {
    expect(readSpendBonusCredits(tempConfigPath(JSON.stringify({ spendBonusCredits: true })))).toBe(true);
    expect(readSpendBonusCredits(tempConfigPath(JSON.stringify({ spendBonusCredits: false })))).toBe(false);
    expect(readSpendBonusCredits(tempConfigPath(JSON.stringify({ spendBonusCredits: "yes" })))).toBe(false);
    expect(readSpendBonusCredits(tempConfigPath(JSON.stringify({ other: 1 })))).toBe(false);
  });
});

describe("writeSpendBonusCredits — the config file's only writer, never throws", () => {
  test("creates the folder and file, leaves no .tmp behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-cli-config-test-"));
    const path = join(dir, "nested", "config.json");
    expect(writeSpendBonusCredits(path, true)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ spendBonusCredits: true });
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(readSpendBonusCredits(path)).toBe(true);
  });

  test("keeps the other keys (autoUpdate, choicePrompts)", () => {
    const path = tempConfigPath(JSON.stringify({ autoUpdate: false, choicePrompts: false, unrelated: [1, 2] }));
    expect(writeSpendBonusCredits(path, true)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ autoUpdate: false, choicePrompts: false, unrelated: [1, 2], spendBonusCredits: true });
  });

  test("false flips an existing true back to ask", () => {
    const path = tempConfigPath(JSON.stringify({ spendBonusCredits: true, autoUpdate: false }));
    expect(writeSpendBonusCredits(path, false)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ spendBonusCredits: false, autoUpdate: false });
  });

  test("unwritable path -> false, does not throw", () => {
    // A regular file used as a directory: mkdir fails ENOTDIR on every platform.
    const bad = join(tempConfigPath("{}"), "config.json");
    expect(() => writeSpendBonusCredits(bad, true)).not.toThrow();
    expect(writeSpendBonusCredits(bad, true)).toBe(false);
  });

  test("malformed JSON in an existing file -> false, and the file is left alone", () => {
    const path = tempConfigPath("not json{{{");
    expect(writeSpendBonusCredits(path, true)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("not json{{{");
  });

  test("an existing path that cannot be read -> false, and nothing is written", () => {
    // A directory where the file should be: exists, so it is not "missing", but readFileSync throws EISDIR.
    const dir = mkdtempSync(join(tmpdir(), "free-pi-cli-config-test-"));
    expect(writeSpendBonusCredits(dir, true)).toBe(false);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  test("the temp file is per-process: a foreign `<config>.tmp` is not taken over", () => {
    const path = tempConfigPath(JSON.stringify({ autoUpdate: false }));
    // Another CLI's orphaned temp file: must not be renamed over the config or clobbered.
    writeFileSync(`${path}.tmp`, "other process");
    expect(writeSpendBonusCredits(path, true)).toBe(true);
    expect(readFileSync(`${path}.tmp`, "utf8")).toBe("other process");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ autoUpdate: false, spendBonusCredits: true });
    // And the process's own temp name was renamed away.
    expect(existsSync(`${path}.${process.pid}.tmp`)).toBe(false);
  });
});
