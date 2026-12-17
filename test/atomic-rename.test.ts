import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicRename, atomicRenameSync } from "../src/atomic-rename";

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated NTFS lock`), { code });
}

describe("atomicRename (async)", () => {
  test.each([["EPERM"], ["EBUSY"], ["EACCES"]])(
    "win32 retries transient %s with exponential backoff and succeeds once unlocked",
    async (code) => {
      let attempts = 0;
      const delays: number[] = [];
      await atomicRename("a.tmp", "a.json", {
        platform: "win32",
        renameImpl: async () => {
          attempts++;
          if (attempts < 4) throw errno(code);
        },
        sleep: async (ms) => {
          delays.push(ms);
        },
      });
      expect(attempts).toBe(4);
      expect(delays).toEqual([15, 30, 60]);
    },
  );

  test("win32 caps backoff at maxDelayMs and rethrows after maxAttempts", async () => {
    let attempts = 0;
    const delays: number[] = [];
    await expect(
      atomicRename("a.tmp", "a.json", {
        platform: "win32",
        maxAttempts: 5,
        initialDelayMs: 15,
        maxDelayMs: 120,
        renameImpl: async () => {
          attempts++;
          throw errno("EBUSY");
        },
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow("EBUSY");
    expect(attempts).toBe(5);
    expect(delays).toEqual([15, 30, 60, 120]);
  });

  test("win32 does not retry non-retryable errors such as ENOENT or EXDEV", async () => {
    let attempts = 0;
    const delays: number[] = [];
    await expect(
      atomicRename("missing.tmp", "a.json", {
        platform: "win32",
        renameImpl: async () => {
          attempts++;
          throw errno("ENOENT");
        },
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow("ENOENT");
    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
  });

  test("non-win32 does not retry EPERM/EBUSY/EACCES", async () => {
    let attempts = 0;
    const delays: number[] = [];
    await expect(
      atomicRename("a.tmp", "a.json", {
        platform: "darwin",
        renameImpl: async () => {
          attempts++;
          throw errno("EPERM");
        },
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow("EPERM");
    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
  });

  test("renames a real file on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fp-atomic-async-"));
    try {
      const from = join(dir, "from.tmp");
      const to = join(dir, "to.json");
      writeFileSync(from, '{"ok":true}');
      await atomicRename(from, to);
      expect(existsSync(from)).toBe(false);
      expect(readFileSync(to, "utf8")).toBe('{"ok":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("atomicRenameSync", () => {
  test.each([["EPERM"], ["EBUSY"], ["EACCES"]])(
    "win32 retries transient %s with exponential backoff and succeeds once unlocked",
    (code) => {
      let attempts = 0;
      const delays: number[] = [];
      atomicRenameSync("a.tmp", "a.json", {
        platform: "win32",
        renameSyncImpl: () => {
          attempts++;
          if (attempts < 4) throw errno(code);
        },
        sleepSync: (ms) => {
          delays.push(ms);
        },
      });
      expect(attempts).toBe(4);
      expect(delays).toEqual([15, 30, 60]);
    },
  );

  test("win32 rethrows after maxAttempts", () => {
    let attempts = 0;
    const delays: number[] = [];
    expect(() =>
      atomicRenameSync("a.tmp", "a.json", {
        platform: "win32",
        maxAttempts: 5,
        renameSyncImpl: () => {
          attempts++;
          throw errno("EPERM");
        },
        sleepSync: (ms) => {
          delays.push(ms);
        },
      }),
    ).toThrow("EPERM");
    expect(attempts).toBe(5);
    expect(delays).toEqual([15, 30, 60, 120]);
  });

  test("win32 does not retry ENOENT and POSIX does not retry EBUSY", () => {
    let winAttempts = 0;
    expect(() =>
      atomicRenameSync("a.tmp", "a.json", {
        platform: "win32",
        renameSyncImpl: () => {
          winAttempts++;
          throw errno("ENOENT");
        },
        sleepSync: () => {},
      }),
    ).toThrow("ENOENT");
    expect(winAttempts).toBe(1);

    let posixAttempts = 0;
    expect(() =>
      atomicRenameSync("a.tmp", "a.json", {
        platform: "linux",
        renameSyncImpl: () => {
          posixAttempts++;
          throw errno("EBUSY");
        },
        sleepSync: () => {},
      }),
    ).toThrow("EBUSY");
    expect(posixAttempts).toBe(1);
  });

  test("renames a real file on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "fp-atomic-sync-"));
    try {
      const from = join(dir, "from.tmp");
      const to = join(dir, "to.json");
      writeFileSync(from, '{"sync":true}');
      atomicRenameSync(from, to);
      expect(existsSync(from)).toBe(false);
      expect(readFileSync(to, "utf8")).toBe('{"sync":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
