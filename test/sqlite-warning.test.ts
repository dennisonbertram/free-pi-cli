import { describe, expect, test } from "bun:test";
import { withoutNodeSqliteExperimentalWarning } from "../src/import-opencode";

describe("withoutNodeSqliteExperimentalWarning", () => {
  test("drops only node:sqlite's ExperimentalWarning, forwards other warnings, and restores emitWarning", () => {
    const seen: string[] = [];
    const original = process.emitWarning;
    const record = ((warning: string | Error, ...args: unknown[]) => {
      seen.push(`${typeof warning === "string" ? warning : warning.message}|${String(args[0] ?? "")}`);
    }) as typeof process.emitWarning;
    process.emitWarning = record;
    try {
      const result = withoutNodeSqliteExperimentalWarning(() => {
        process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
        process.emitWarning("Something else", "ExperimentalWarning");
        process.emitWarning("SQLite deprecation", "DeprecationWarning");
        return 42;
      });
      expect(result).toBe(42);
      expect(seen).toEqual(["Something else|ExperimentalWarning", "SQLite deprecation|DeprecationWarning"]);
      expect(process.emitWarning).toBe(record);
    } finally {
      process.emitWarning = original;
    }
  });

  test("restores emitWarning even when the load throws", () => {
    const original = process.emitWarning;
    expect(() =>
      withoutNodeSqliteExperimentalWarning(() => {
        throw new Error("load failed");
      }),
    ).toThrow("load failed");
    expect(process.emitWarning).toBe(original);
  });
});
