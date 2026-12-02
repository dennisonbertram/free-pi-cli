import { expect, test } from "bun:test";
import { friendlyImportError } from "../src/commands";

test("file system errors become plain sentences with a short file name", () => {
  const err = Object.assign(new Error("EACCES: permission denied, open '/a/very/long/path/session.jsonl'"), {
    code: "EACCES",
    path: "/a/very/long/path/session.jsonl",
  });
  expect(friendlyImportError(err)).toBe("Couldn't import session.jsonl: permission denied. Run /import again, or start a fresh session.");
});

test("unknown codes and plain errors keep a next step", () => {
  expect(friendlyImportError(Object.assign(new Error("x"), { code: "EWEIRD" }))).toBe(
    "Couldn't import: error EWEIRD. Run /import again, or start a fresh session.",
  );
  expect(friendlyImportError(new Error("Model is busy."), "send the import")).toBe(
    "Couldn't send the import: Model is busy. Run /import again, or start a fresh session.",
  );
});
