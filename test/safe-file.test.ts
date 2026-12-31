// File identity (Node on Windows can report two device ids for one file) and publishing a new file where hard links are
// refused (Android/Termux). The link failures are injected through publishFs; everything else is real files in temp folders.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDriveStatePath, getFile, readDriveState, saveFile, type AgentDriveOptions } from "../src/agent-drive-tool";
import { withFileLock } from "../src/byo";
import { clearJwt, CredentialsChangedError, loadJwt, saveJwt } from "../src/credentials";
import { publishFs, publishNew, sameFile } from "../src/safe-file";
import { load, type VisionFs } from "../src/vision-tool";
import { startFakeAgentDrive, type FakeAgentDrive } from "./agent-drive-fake";

const HIGH = 0x1234_5678n << 32n;
const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
const posix = process.platform !== "win32";

let undo: Array<() => void> = [];
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "free-pi-safe-file-")));
  undo.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const setPlatform = (value: NodeJS.Platform) => {
  const was = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...was, value });
  undo.push(() => Object.defineProperty(process, "platform", was));
};
const refuse = (fn: "link" | "copyFile", code: string) => {
  const spy = spyOn(publishFs, fn).mockImplementation(async () => {
    throw errno(code);
  });
  undo.push(() => spy.mockRestore());
};
afterEach(() => {
  for (const f of undo.reverse()) f();
  undo = [];
});

describe("sameFile", () => {
  const id = (dev: bigint, ino: bigint) => ({ dev, ino });
  test("a device id that differs only in its high 32 bits is the same file on win32 and a different one elsewhere", () => {
    expect(sameFile(id(HIGH + 7n, 42n), id(7n, 42n), "win32")).toBe(true);
    expect(sameFile(id(7n, 42n), id(HIGH + 7n, 42n), "win32")).toBe(true);
    for (const p of ["linux", "darwin", "android"] as const) expect(sameFile(id(HIGH + 7n, 42n), id(7n, 42n), p)).toBe(false);
  });
  test("two different full-width device ids are refused on win32 even when their low 32 bits match", () => {
    expect(sameFile(id(HIGH + 7n, 42n), id((HIGH << 1n) + 7n, 42n), "win32")).toBe(false);
    expect(sameFile(id(HIGH + 7n, 42n), id(HIGH + 7n, 42n), "win32")).toBe(true);
  });
  test("one device id of 0 is accepted on win32 only", () => {
    expect(sameFile(id(0n, 42n), id(HIGH + 7n, 42n), "win32")).toBe(true);
    expect(sameFile(id(HIGH + 7n, 42n), id(0n, 42n), "win32")).toBe(true);
    expect(sameFile(id(0n, 42n), id(7n, 42n), "linux")).toBe(false);
  });
  test("different low device bits or a different inode are refused, also inodes a double cannot tell apart", () => {
    expect(sameFile(id(8n, 42n), id(7n, 42n), "win32")).toBe(false);
    for (const p of ["win32", "linux"] as const) {
      expect(sameFile(id(7n, 42n), id(7n, 42n), p)).toBe(true);
      expect(sameFile(id(7n, 41n), id(7n, 42n), p)).toBe(false);
      expect(sameFile(id(7n, 2n ** 60n), id(7n, 2n ** 60n + 1n), p)).toBe(false);
    }
  });
  test("an inode of 0 or a missing one never makes the device check looser", () => {
    const none = { dev: 7n } as { dev: bigint; ino: bigint };
    for (const ino of [0n, none.ino]) {
      expect(sameFile(id(0n, ino), id(7n, ino), "win32")).toBe(false);
      expect(sameFile(id(0n, ino), id(0n, ino), "win32")).toBe(false);
      expect(sameFile(id(HIGH + 7n, ino), id(7n, ino), "win32")).toBe(false);
    }
  });
});

describe("readers on a Node that reports two device ids for one file", () => {
  /** Every path stat gets high device bits the open descriptor does not have, as on Windows with libuv 1.49-1.50. */
  const visionFs: VisionFs = {
    openSync,
    fstatSync,
    realpathSync,
    statSync: ((p: string, o?: { bigint?: boolean }) => {
      const s = statSync(p, o as { bigint: true });
      if (o?.bigint) s.dev += HIGH;
      return s;
    }) as unknown as typeof statSync,
  };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

  test("look_at_image reads the file on win32, and still refuses it elsewhere", () => {
    const cwd = temp();
    writeFileSync(join(cwd, "a.png"), png);
    setPlatform("win32");
    expect(load(cwd, "a.png", visionFs).ok).toBe(true);
    setPlatform("linux");
    expect(load(cwd, "a.png", visionFs).ok).toBe(false);
  });

  test("look_at_image still refuses a swapped file on win32", () => {
    const cwd = temp();
    writeFileSync(join(cwd, "a.png"), png);
    writeFileSync(join(cwd, "b.png"), png);
    setPlatform("win32");
    const swapped = { ...visionFs, realpathSync: ((p: string) => (p.endsWith("a.png") ? join(cwd, "b.png") : realpathSync(p))) as typeof realpathSync };
    expect(load(cwd, "a.png", swapped).ok).toBe(false);
  });

  /** Takes the credentials reader's Windows path (no O_NOFOLLOW) and changes what the open file's stat reports. */
  async function windowsReader(onStat: (s: { dev: bigint }) => void): Promise<void> {
    const flags = constants as { O_NOFOLLOW?: number };
    const was = flags.O_NOFOLLOW;
    flags.O_NOFOLLOW = undefined;
    undo.push(() => (flags.O_NOFOLLOW = was));
    const h = await open(import.meta.path);
    const proto = Object.getPrototypeOf(h) as { stat: (...a: unknown[]) => Promise<{ dev: bigint }> };
    await h.close();
    const stat = proto.stat;
    proto.stat = async function (this: unknown, ...a: unknown[]) {
      const s = await stat.apply(this, a);
      onStat(s);
      return s;
    };
    undo.push(() => (proto.stat = stat));
    setPlatform("win32");
  }

  test("saved credentials load when only the high device bits differ", async () => {
    const path = join(temp(), "credentials.json");
    await saveJwt(path, "tok");
    await windowsReader((s) => (s.dev = typeof s.dev === "bigint" ? s.dev + HIGH : ((s.dev as number) + 2 ** 40) as never));
    expect(await loadJwt(path)).toBe("tok");
  });

  test("credentials are refused when the two path stats differ, even if each could match the open file", async () => {
    const path = join(temp(), "credentials.json");
    await saveJwt(path, "tok");
    await windowsReader((s) => (s.dev = 0n)); // an open file that reports no device id matches any device
    // The reader calls isFile() on the first path stat, the open file's stat and the second path stat, in that order.
    let proto = Object.getPrototypeOf(statSync(path, { bigint: true })) as { isFile: () => boolean };
    while (!Object.hasOwn(proto, "isFile")) proto = Object.getPrototypeOf(proto);
    const isFile = proto.isFile;
    let calls = 0;
    proto.isFile = function (this: { dev: bigint }) {
      if (++calls === 3) this.dev += HIGH;
      return isFile.call(this);
    };
    undo.push(() => (proto.isFile = isFile));
    await expect(loadJwt(path)).rejects.toThrow(/changed while opening/);
    expect(calls).toBe(3);
  });

  // Windows itself refuses to rename over a file that is open.
  test.skipIf(!posix)("credentials swapped after the open are refused", async () => {
    const path = join(temp(), "credentials.json");
    await saveJwt(path, "tok");
    writeFileSync(`${path}.other`, JSON.stringify({ token: "planted" }));
    await windowsReader(() => {
      if (existsSync(`${path}.other`)) renameSync(`${path}.other`, path);
    });
    await expect(loadJwt(path)).rejects.toThrow(/changed while opening/);
  });
});

/** Another process writes `path` after link() was refused and before the fallback runs. */
const racingWriter = (path: string, content: string) => {
  const spy = spyOn(publishFs, "link").mockImplementation(async () => {
    writeFileSync(path, content);
    throw errno("EACCES");
  });
  undo.push(() => spy.mockRestore());
};

describe("publishNew without hard links", () => {
  const files = () => {
    const dir = temp();
    writeFileSync(join(dir, "tmp"), "new", { mode: 0o600 });
    return { tmp: join(dir, "tmp"), dest: join(dir, "dest") };
  };

  test.each(["EACCES", "EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"])("link %s: the file is copied, private, and tmp stays for the caller", async (code) => {
    refuse("link", code);
    const { tmp, dest } = files();
    await publishNew(tmp, dest);
    expect(readFileSync(dest, "utf8")).toBe("new");
    expect(readFileSync(tmp, "utf8")).toBe("new");
    if (posix) expect(statSync(dest).mode & 0o777).toBe(0o600);
  });
  test("an existing destination is untouched and reported as EEXIST", async () => {
    refuse("link", "EACCES");
    const { tmp, dest } = files();
    writeFileSync(dest, "theirs");
    await expect(publishNew(tmp, dest)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(dest, "utf8")).toBe("theirs");
  });
  test("a destination created between the link attempt and the copy is untouched", async () => {
    const { tmp, dest } = files();
    racingWriter(dest, "theirs");
    await expect(publishNew(tmp, dest)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(dest, "utf8")).toBe("theirs");
  });
  test("any other link error is thrown without trying to copy", async () => {
    refuse("link", "EIO");
    const { tmp, dest } = files();
    await expect(publishNew(tmp, dest)).rejects.toMatchObject({ code: "EIO" });
    expect(existsSync(dest)).toBe(false);
  });
});

describe("credentials without hard links", () => {
  beforeEach(() => refuse("link", "EACCES"));

  test("the first sign-in is saved, private, with nothing left behind", async () => {
    const dir = temp();
    const path = join(dir, "credentials.json");
    await saveJwt(path, "first", { onlyIfMissing: true });
    expect(await loadJwt(path)).toBe("first");
    if (posix) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });

  test("an existing sign-in is kept", async () => {
    const dir = temp();
    const path = join(dir, "credentials.json");
    await saveJwt(path, "theirs");
    await expect(saveJwt(path, "mine", { onlyIfMissing: true })).rejects.toBeInstanceOf(CredentialsChangedError);
    expect(await loadJwt(path)).toBe("theirs");
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });

  test("a sign-in saved by another terminal during the first save is kept", async () => {
    const path = join(temp(), "credentials.json");
    racingWriter(path, JSON.stringify({ token: "theirs" }));
    await expect(saveJwt(path, "mine", { onlyIfMissing: true })).rejects.toBeInstanceOf(CredentialsChangedError);
    expect(await loadJwt(path)).toBe("theirs");
  });

  test("of several first sign-ins at once, exactly one is saved and the others are told", async () => {
    const path = join(temp(), "credentials.json");
    const tokens = ["a", "b", "c", "d"];
    const results = await Promise.allSettled(tokens.map((t) => saveJwt(path, t, { onlyIfMissing: true })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(CredentialsChangedError);
    expect(await loadJwt(path)).toBe(tokens[results.findIndex((r) => r.status === "fulfilled")]!);
  });

  test("a failed copy leaves no credentials, temporary file or lock", async () => {
    refuse("copyFile", "EIO");
    const dir = temp();
    await expect(saveJwt(join(dir, "credentials.json"), "tok", { onlyIfMissing: true })).rejects.toMatchObject({ code: "EIO" });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a logout puts another terminal's sign-in back", async () => {
    const dir = temp();
    const path = join(dir, "credentials.json");
    await saveJwt(path, "theirs");
    expect(await clearJwt(path, { token: "mine" })).toBe("replaced");
    expect(await loadJwt(path)).toBe("theirs");
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  });

  test("a logout never puts the old sign-in over a newer one", async () => {
    const path = join(temp(), "credentials.json");
    await saveJwt(path, "older");
    const newer = async () => saveJwt(path, "newer", { onlyIfMissing: true }); // a first save takes no lock, so this cannot wait on the logout
    await expect(clearJwt(path, { token: "mine" }, { afterQuarantine: newer })).rejects.toThrow(/newer credentials remain/);
    expect(await loadJwt(path)).toBe("newer");
  });
});

describe("Agent Drive without hard links", () => {
  let fake: FakeAgentDrive;
  beforeEach(() => {
    refuse("link", "EACCES");
    fake = startFakeAgentDrive();
    undo.push(() => fake.stop());
  });

  test("the first key is saved, and a download never replaces a file", async () => {
    const agentDir = temp();
    const project = temp();
    const jwt = `h.${Buffer.from(JSON.stringify({ sub: "uid-1" })).toString("base64url")}.sig`;
    const o: AgentDriveOptions = { baseUrl: fake.url, getToken: () => jwt, agentDir };
    writeFileSync(join(project, "a.txt"), "hello");
    expect(await saveFile(o, project, { local_path: "a.txt", remote_path: "/a.txt" })).toMatchObject({ ok: true });
    expect((await readDriveState(agentDriveStatePath(agentDir)))?.drive_key).toBeString();
    if (posix) expect(statSync(agentDriveStatePath(agentDir)).mode & 0o777).toBe(0o600);

    mkdirSync(join(project, "out"));
    expect(await getFile(o, project, { remote_path: "/a.txt", local_path: "out/a.txt" })).toMatchObject({ ok: true });
    expect(readFileSync(join(project, "out", "a.txt"), "utf8")).toBe("hello");
    expect(readdirSync(join(project, "out"))).toEqual(["a.txt"]);
    if (posix) expect(statSync(join(project, "out", "a.txt")).mode & 0o777).toBe(0o600);
    racingWriter(join(project, "out", "b.txt"), "user data");
    expect(await getFile(o, project, { remote_path: "/a.txt", local_path: "out/b.txt" })).toMatchObject({ ok: false, text: expect.stringContaining("already exists") });
    expect(readFileSync(join(project, "out", "b.txt"), "utf8")).toBe("user data");
    expect(readdirSync(join(project, "out")).sort()).toEqual(["a.txt", "b.txt"]);
  });
});

test("without hard links, a live key lock moved aside by mistake is put back", async () => {
  refuse("link", "EACCES");
  const dir = temp();
  const lock = join(dir, "k.lock");
  const live = `${process.pid}:live`;
  writeFileSync(lock, "999999:crashed", { mode: 0o600 });
  const kill = process.kill;
  // Another terminal replaces the dead lock right after it was judged stale.
  const spy = spyOn(process, "kill").mockImplementation(((pid: number, signal?: number) => {
    if (pid !== 999999) return kill.call(process, pid, signal);
    writeFileSync(lock, live);
    throw errno("ESRCH");
  }) as typeof process.kill);
  undo.push(() => spy.mockRestore());
  await expect(withFileLock(lock, async () => "ran", 200)).rejects.toThrow(/Another Freepi session/);
  expect(readFileSync(lock, "utf8")).toBe(live);
  if (posix) expect(statSync(lock).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(["k.lock"]);
});
