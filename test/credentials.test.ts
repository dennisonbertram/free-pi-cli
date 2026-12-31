import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { mkdir, open, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { clearJwt, CredentialsChangedError, loadCredentials, loadJwt, normalizeOrigin, saveJwt } from "../src/credentials";

function tempCredentialsPath(): string {
  return join(mkdtempSync(join(tmpdir(), "free-pi-cli-creds-")), "credentials.json");
}

describe("normalizeOrigin", () => {
  test("strips path and trailing slash, lowercases scheme+host", () => {
    expect(normalizeOrigin("https://api.freepi.ai")).toBe("https://api.freepi.ai");
    expect(normalizeOrigin("https://api.freepi.ai/")).toBe("https://api.freepi.ai");
    expect(normalizeOrigin("https://api.freepi.ai/auth/login?x=1")).toBe("https://api.freepi.ai");
    expect(normalizeOrigin("HTTP://LOCALHOST:3000/foo")).toBe("http://localhost:3000");
  });
  test("unparseable input is undefined, never a throw", () => {
    expect(normalizeOrigin("not a url")).toBeUndefined();
    expect(normalizeOrigin("")).toBeUndefined();
  });
});

describe("saveJwt/loadCredentials — issuer binding", () => {
  test("saves the normalized issuing origin next to the token", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "tok-1", { issuer: "https://api.freepi.ai/auth/login" });

    const stored = await loadCredentials(credentialsPath);
    expect(stored).toEqual({ token: "tok-1", issuer: "https://api.freepi.ai" });
    // The on-disk shape carries both fields (no bare-token rewrite).
    const raw = JSON.parse(await Bun.file(credentialsPath).text()) as Record<string, unknown>;
    expect(raw).toEqual({ token: "tok-1", issuer: "https://api.freepi.ai" });
  });

  test("saveJwt without issuer keeps the legacy {token}-only shape", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "tok-legacy");
    const raw = JSON.parse(await Bun.file(credentialsPath).text()) as Record<string, unknown>;
    expect(raw).toEqual({ token: "tok-legacy" });
    expect((await loadCredentials(credentialsPath))?.issuer).toBeUndefined();
  });

  test("loadCredentials reads a legacy file (token only, no issuer)", async () => {
    const credentialsPath = tempCredentialsPath();
    await mkdir(join(credentialsPath, ".."), { recursive: true });
    await writeFile(credentialsPath, JSON.stringify({ token: "tok-old" }));

    const stored = await loadCredentials(credentialsPath);
    expect(stored?.token).toBe("tok-old");
    expect(stored?.issuer).toBeUndefined();
    expect(await loadJwt(credentialsPath)).toBe("tok-old");
  });

  test("loadCredentials ignores a non-string/empty issuer field", async () => {
    const credentialsPath = tempCredentialsPath();
    await writeFile(credentialsPath, JSON.stringify({ token: "tok", issuer: 42 }));
    expect((await loadCredentials(credentialsPath))?.issuer).toBeUndefined();
  });

  test("only a missing file reads as null", async () => {
    const credentialsPath = tempCredentialsPath();
    expect(await loadCredentials(credentialsPath)).toBeNull();
    await writeFile(credentialsPath, "not json");
    await expect(loadCredentials(credentialsPath)).rejects.toThrow(/invalid JSON/);
    await writeFile(credentialsPath, JSON.stringify({ token: "" }));
    await expect(loadCredentials(credentialsPath)).rejects.toThrow(/invalid token/);
  });

  // POSIX-only: Windows refuses to rename over a file another handle holds open (EPERM). free-pi never holds credentials.json open
  // while saving it; the atomic replace itself is covered by the other saveJwt tests on every platform.
  test.skipIf(process.platform === "win32")("saveJwt replaces the file atomically and leaves the old open file intact", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "old");
    const old = await open(credentialsPath, "r");
    try {
      await saveJwt(credentialsPath, "new");
      expect(JSON.parse(await old.readFile("utf8"))).toEqual({ token: "old" });
      expect(await loadJwt(credentialsPath)).toBe("new");
      expect(readdirSync(dirname(credentialsPath))).toEqual(["credentials.json"]);
    } finally {
      await old.close();
    }
  });

  test.skipIf(process.platform === "win32")("read and write reject a symlink and leave its target untouched", async () => {
    const credentialsPath = tempCredentialsPath();
    const target = join(dirname(credentialsPath), "target.json");
    await saveJwt(target, "target-token");
    await symlink(target, credentialsPath);

    await expect(loadCredentials(credentialsPath)).rejects.toThrow(/non-file/);
    await expect(saveJwt(credentialsPath, "new")).rejects.toThrow(/non-file/);
    expect(await loadJwt(target)).toBe("target-token");
  });
});

describe("clearJwt — expected-token guard", () => {
  test("an expected absence never removes a sign-in that appeared in the meantime", async () => {
    const credentialsPath = tempCredentialsPath();
    expect(await clearJwt(credentialsPath, null)).toBe("cleared");
    await saveJwt(credentialsPath, "new-sign-in");
    expect(await clearJwt(credentialsPath, null)).toBe("replaced");
    expect(await loadJwt(credentialsPath)).toBe("new-sign-in");
  });

  test("matching token: removes the file", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "mine");
    expect(await clearJwt(credentialsPath, { token: "mine" })).toBe("cleared");
    expect(existsSync(credentialsPath)).toBe(false);
  });

  test("different token on disk: leaves the other sign-in in place", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "theirs");
    expect(await clearJwt(credentialsPath, { token: "mine" })).toBe("replaced");
    expect(existsSync(credentialsPath)).toBe(true);
    expect(await loadJwt(credentialsPath)).toBe("theirs");
  });

  test("a replacement written after quarantine is never deleted", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "mine");
    expect(
      await clearJwt(credentialsPath, { token: "mine" }, {
        id: () => "matching-race",
        afterQuarantine: async () => saveJwt(credentialsPath, "theirs", { onlyIfMissing: true }), // a first-run save takes no lock
      }),
    ).toBe("replaced");
    expect(await loadJwt(credentialsPath)).toBe("theirs");
  });

  test("a newer replacement is not overwritten and the quarantined different token is retained", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "older-other");
    await expect(
      clearJwt(credentialsPath, { token: "mine" }, {
        id: () => "different-race",
        afterQuarantine: async () => saveJwt(credentialsPath, "newer-other", { onlyIfMissing: true }),
      }),
    ).rejects.toThrow(/newer credentials remain/);
    expect(await loadJwt(credentialsPath)).toBe("newer-other");
    const quarantines = readdirSync(dirname(credentialsPath)).filter((name) => name.includes("different-race"));
    expect(quarantines).toHaveLength(1);
    expect(await loadJwt(join(dirname(credentialsPath), quarantines[0]!))).toBe("older-other");
  });

  test("missing file under expected token: 'cleared' (nothing left to remove)", async () => {
    const credentialsPath = tempCredentialsPath();
    expect(await clearJwt(credentialsPath, { token: "mine" })).toBe("cleared");
  });

  test("corrupt file under expected token is restored and reported", async () => {
    const credentialsPath = tempCredentialsPath();
    await writeFile(credentialsPath, "not json");
    await expect(clearJwt(credentialsPath, { token: "mine" })).rejects.toThrow(/invalid JSON/);
    expect(await Bun.file(credentialsPath).text()).toBe("not json");
  });
});

describe("saveJwt replaceToken — replaces only the expected expired token", () => {
  test("replaces the file when it still holds the expected token", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "free-pi-cred-cas-")), "credentials.json");
    await saveJwt(path, "old");
    await saveJwt(path, "new", { replaceToken: "old" });
    expect(await loadJwt(path)).toBe("new");
  });

  test("refuses when another sign-in already replaced it, and keeps that one", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "free-pi-cred-cas-")), "credentials.json");
    await saveJwt(path, "other-terminal");
    await expect(saveJwt(path, "new", { replaceToken: "old" })).rejects.toBeInstanceOf(CredentialsChangedError);
    expect(await loadJwt(path)).toBe("other-terminal");
  });

  test("refuses when the file is gone (logout in another terminal)", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "free-pi-cred-cas-")), "credentials.json");
    await expect(saveJwt(path, "new", { replaceToken: "old" })).rejects.toBeInstanceOf(CredentialsChangedError);
    expect(existsSync(path)).toBe(false);
  });
});

describe("credentials lock — replace and logout are atomic against other terminals", () => {
  test("a replace waits for another terminal's lock and then sees its newer sign-in", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "free-pi-cred-lock-")), "credentials.json");
    await saveJwt(path, "old");
    await writeFile(`${path}.lock`, ""); // another terminal is mid-write
    const pending = saveJwt(path, "new", { replaceToken: "old" });
    await Bun.sleep(150);
    // The other terminal finishes: it writes its newer sign-in, then releases the lock.
    await writeFile(path, JSON.stringify({ token: "other-terminal" }));
    await Bun.$`rm ${path}.lock`;
    await expect(pending).rejects.toBeInstanceOf(CredentialsChangedError);
    expect(await loadJwt(path)).toBe("other-terminal");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("a logout waits for the lock, so a replace in progress is never undone", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "free-pi-cred-lock-")), "credentials.json");
    await saveJwt(path, "old");
    await writeFile(`${path}.lock`, "");
    let done = false;
    const pending = clearJwt(path, { token: "old" }).then((r) => ((done = true), r));
    await Bun.sleep(150);
    expect(done).toBe(false);
    expect(await loadJwt(path)).toBe("old");
    await Bun.$`rm ${path}.lock`;
    expect(await pending).toBe("cleared");
  });

  test("a stale lock left by a crashed terminal is taken over", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "free-pi-cred-lock-")), "credentials.json");
    await saveJwt(path, "old");
    await writeFile(`${path}.lock`, "");
    const past = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, past, past);
    await saveJwt(path, "new", { replaceToken: "old" });
    expect(await loadJwt(path)).toBe("new");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("a stale lock that cannot be removed gives up at the deadline instead of spinning", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "free-pi-cred-lock-")), "credentials.json");
    await mkdir(`${path}.lock`); // unlink on a directory always fails
    const past = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, past, past);
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => (now += 1_000));
    try {
      await expect(saveJwt(path, "new")).rejects.toThrow("credentials are locked");
    } finally {
      clock.mockRestore();
    }
  });
});

// Android's untrusted_app SELinux domain denies linkat(2) inside the app's own data dir, so every
// link() fails with EACCES there while rename() works. The publish path has to survive that.
describe("publishExclusive — kernels without hard links (Android/Termux)", () => {
  const errno = (code: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: permission denied, link`), { code });

  test("a first-run save still lands when the kernel denies link()", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "tok", {
      issuer: "https://api.freepi.ai",
      onlyIfMissing: true,
      linkImpl: async () => {
        throw errno("EACCES");
      },
    });

    expect(await loadCredentials(credentialsPath)).toEqual({ token: "tok", issuer: "https://api.freepi.ai" });
    // Same 0600 the temp file had: the fallback must not widen permissions.
    expect((await stat(credentialsPath)).mode & 0o777).toBe(0o600);
    // No temp files left behind either way.
    expect(readdirSync(dirname(credentialsPath)).filter((n) => n.includes(".save-"))).toHaveLength(0);
  });

  test("the fallback still reports a concurrent sign-in instead of overwriting it", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "theirs");

    await expect(
      saveJwt(credentialsPath, "mine", {
        onlyIfMissing: true,
        linkImpl: async () => {
          throw errno("EACCES");
        },
      }),
    ).rejects.toThrow(CredentialsChangedError);
    expect(await loadJwt(credentialsPath)).toBe("theirs");
  });
});
