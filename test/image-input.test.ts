import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createImageInputExtension, ImagePasteStore } from "../src/image-paste";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

function setup() {
  const cacheDir = join(tmp("imgpaste-cache-"), "pasted-images");
  const store = new ImagePasteStore(cacheDir);
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
  } as unknown as ExtensionAPI;
  (createImageInputExtension(store) as { factory: (p: ExtensionAPI) => void }).factory(pi);
  const input = (text: string) => handlers.get("input")!({ type: "input", text, source: "interactive" }, {});
  return { store, cacheDir, handlers, input };
}

describe("image input extension", () => {
  test("a pasted data URI becomes a paste-cache file and a chip naming its path", () => {
    const { input, cacheDir } = setup();
    const uri = `data:image/png;base64,${PNG.toString("base64")}`;
    const res = input(`look at this ${uri} please`) as { action: string; text: string };
    expect(res.action).toBe("transform");
    expect(res.text).toContain("[Image #1] (");
    expect(res.text).toContain(cacheDir);
    expect(res.text).not.toContain("base64,");
    const saved = res.text.match(/\(([^)]+)\)/)![1]!;
    expect(existsSync(saved)).toBe(true);
  });

  test("typed chips expand to the saved path; unknown chips stay as written", () => {
    const { store, input } = setup();
    const saved = store.save(PNG);
    expect(saved.ok).toBe(true);
    const res = input("what is in [Image #1] and [Image #99]?") as { action: string; text: string };
    expect(res.text).toContain(saved.ok ? saved.path : "");
    expect(res.text).toContain("[Image #99]");
  });

  test("an outside-project image path is copied into the cache and replaced by its chip", () => {
    const { input, cacheDir } = setup();
    const outside = join(tmp("imgpaste-outside-"), "shot.png");
    writeFileSync(outside, PNG);
    const res = input(`check ${outside} now`) as { action: string; text: string };
    expect(res.action).toBe("transform");
    expect(res.text).toContain("[Image #1] (");
    expect(res.text).toContain(cacheDir);
    expect(res.text).not.toContain(outside);
  });

  test("plain text and missing files are untouched", () => {
    const { input } = setup();
    expect(input("hello world")).toBeUndefined();
    expect(input("see /nope/missing.png")).toBeUndefined();
    expect(input("data:text/plain;base64,aGVsbG8=")).toBeUndefined();
  });

  test("session_shutdown cleans up the session's pasted files", () => {
    const { store, handlers } = setup();
    const saved = store.save(PNG);
    expect(saved.ok && existsSync(saved.path)).toBe(true);
    handlers.get("session_shutdown")!({}, {});
    expect(saved.ok && existsSync(saved.path)).toBe(false);
  });
});
