// reference_video_links (video-link.ts): URL gate, PATH resolution, the shell-free
// spawn runner (argv arrays, timeout, abort, byte budget, process-group kill),
// temp-dir lifecycle and the yt-dlp/ffmpeg orchestration. spawn is mocked
// everywhere — no test ever runs a real download or encoder. Real temp dirs only,
// cleaned in afterEach.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mp4DurationSeconds } from "../src/video-mp4";
import { mp4DurationCases } from "./mp4-duration-cases";
import {
  checkLinkUrl,
  cleanLinkTmp,
  fetchLinkClip,
  formatClock,
  linkInstallHint,
  linkTmpDir,
  linkToolsMissing,
  resolveOnPath,
  segmentProblem,
  type ReferenceVideoLink,
  type VideoLinkDeps,
} from "../src/video-link";

/**
 * A minimal but REAL mp4 for the duration check: ftyp + moov(mvhd + trak(mdia(
 * mdhd + hdlr 'vide'))), the same boxes the mvhd/mdhd parser reads. `seconds`
 * is the container's own duration — what fetchLinkClip measures after encode.
 */
const box = (type: string, payload: Buffer): Buffer => {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(8 + payload.length, 0);
  b.write(type, 4, "latin1");
  payload.copy(b, 8);
  return b;
};
const timeBox = (type: "mvhd" | "mdhd", seconds: number): Buffer => {
  const p = Buffer.alloc(type === "mvhd" ? 100 : 24); // v0 payloads
  p.writeUInt32BE(1000, 12); // timescale
  p.writeUInt32BE(Math.round(seconds * 1000), 16); // duration
  return box(type, p);
};
const hdlr = box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("vide", "latin1")]));
const mdia = (seconds: number): Buffer => box("mdia", Buffer.concat([timeBox("mdhd", seconds), hdlr]));
const trak = (seconds: number): Buffer => box("trak", mdia(seconds));
const moov = (seconds: number): Buffer => box("moov", Buffer.concat([timeBox("mvhd", seconds), trak(seconds)]));
const ftyp = box("ftyp", Buffer.from("isom\x00\x00\x02\x00isom", "latin1"));
const mp4Fixture = (seconds: number): Buffer => Buffer.concat([ftyp, moov(seconds)]);
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/** A bin dir holding empty placeholder binaries, so the PATH lookup finds them. */
const fakeBin = () => {
  const bin = tempDir("bin-");
  writeFileSync(join(bin, "yt-dlp"), "");
  writeFileSync(join(bin, "ffmpeg"), "");
  return bin;
};

type FakeChild = EventEmitter & { pid: number; stderr: EventEmitter; kills: string[]; kill: (sig?: string) => boolean };

/**
 * A fake ChildProcess. pid is huge on purpose: runProcess's posix group-kill
 * (process.kill(-pid)) then misses with ESRCH, and the child's own kill() — the
 * thing a test asserts — does the recorded work. "silent" children never close
 * on their own, so only the timeout, the abort or the byte budget can finish
 * them; their kill() emits close, like a real process dying.
 */
function fakeChild(opts: { code?: number | null; stderr?: string; silent?: boolean } = {}): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 2_000_000_000;
  child.stderr = new EventEmitter();
  child.kills = [];
  child.kill = (sig) => {
    child.kills.push(sig ?? "SIGTERM");
    if (opts.silent) queueMicrotask(() => child.emit("close", null, null));
    return true;
  };
  if (!opts.silent) {
    queueMicrotask(() => {
      if (opts.stderr !== undefined) child.stderr.emit("data", Buffer.from(opts.stderr));
      child.emit("close", opts.code ?? 0, null);
    });
  }
  return child;
}

type SpawnCall = { cmd: string; args: string[]; opts: Record<string, unknown> };

type SpawnImpl = NonNullable<VideoLinkDeps["spawnImpl"]>;

/** A spawn mock that records cmd/argv/opts and hands each call to `handler`. */
function spawnRecorder(handler: (cmd: string, args: string[]) => FakeChild) {
  const calls: SpawnCall[] = [];
  const spawnImpl = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args: [...args], opts });
    return handler(cmd, args);
  }) as unknown as SpawnImpl;
  return { calls, spawnImpl };
}

/** yt-dlp calls carry --download-sections; everything else is ffmpeg. Writes
 * the file each is expected to produce: the -o template for the download, a
 * real mp4 of exactly the -t duration for the encode. */
function okHandler(cmd: string, args: string[]): FakeChild {
  if (args.includes("--download-sections")) {
    writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
  } else {
    writeFileSync(args[args.length - 1]!, mp4Fixture(Number(args[args.indexOf("-t") + 1])));
  }
  return fakeChild({ code: 0 });
}

const LINK: ReferenceVideoLink = { url: "https://www.youtube.com/watch?v=abc123", start_seconds: 12, end_seconds: 18 };

describe("checkLinkUrl", () => {
  test.each([
    ["file:///etc/passwd", "http(s)"],
    ["/etc/passwd", "does not look like"],
    ["~/Videos/clip.mp4", "does not look like"],
    ["C:\\videos\\clip.mp4", "http(s)"], // parses with a "c:" scheme → rejected on protocol
    ["not a url at all", "does not look like"],
    ["ftp://example.com/v.mp4", "http(s)"],
    ["javascript:alert(1)", "http(s)"],
    ["data:video/mp4;base64,AAAA", "http(s)"],
  ])("rejects %s before anything runs (%s)", (url, frag) => {
    const r = checkLinkUrl(url);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.text).toContain(frag);
  });

  test("a hostile-looking but valid https URL is accepted — the guard is no-shell, not charset", () => {
    // The string parses to a normal URL; it will reach yt-dlp as one argv element
    // and no shell will ever see it. Rejecting it would break real URLs for no gain.
    const r = checkLinkUrl("https://x.com/a;rm -rf ~");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.url.href).toBe("https://x.com/a;rm%20-rf%20~");
  });

  test("display is host+path+query without protocol or www., truncated for the confirm line", () => {
    const r = checkLinkUrl("https://www.youtube.com/watch?v=abc123&t=5s");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.display).toBe("youtube.com/watch?v=abc123&t=5s");
    const long = checkLinkUrl(`https://vimeo.com/${"x".repeat(200)}`);
    expect(long.ok).toBe(true);
    if (long.ok) {
      expect(long.display.length).toBeLessThanOrEqual(80);
      expect(long.display.endsWith("…")).toBe(true);
    }
  });
});

describe("MP4 parser contract", () => {
  test.each(mp4DurationCases)("$name", ({ bytes, expected }) => {
    expect(mp4DurationSeconds(bytes)).toEqual(expected);
  });
});

describe("segmentProblem", () => {
  const b = { min: 2, max: 15 };
  test("catalog bounds: too short, too long, inverted, negative, non-finite", () => {
    expect(segmentProblem(0, 1.5, b)).toContain("at least 2 s");
    expect(segmentProblem(0, 16, b)).toContain("at most 15 s");
    expect(segmentProblem(10, 5, b)).toContain("later than start_seconds");
    expect(segmentProblem(-1, 5, b)).toContain("0 or more");
    expect(segmentProblem(Number.NaN, 5, b)).toContain("numbers");
    expect(segmentProblem(0, 5, b)).toBeUndefined();
    expect(segmentProblem(0, 15, b)).toBeUndefined();
  });
  test("a model's own min/max replaces the served defaults", () => {
    expect(segmentProblem(0, 3, { min: 4, max: 10 })).toContain("at least 4 s");
    expect(segmentProblem(0, 11, { min: 4, max: 10 })).toContain("at most 10 s");
    expect(segmentProblem(0, 6, { min: 4, max: 10 })).toBeUndefined();
  });
  test("a bound the model does not declare is not invented — Wan's absent min allows a 1 s link", () => {
    expect(segmentProblem(0, 1, { max: 15, total: 15 })).toBeUndefined();
    expect(segmentProblem(0, 16, { max: 15, total: 15 })).toContain("at most 15 s");
    expect(segmentProblem(0, 0.5, {})).toBeUndefined(); // still must be positive
    expect(segmentProblem(0, 0.0001, {})).toContain("later than start_seconds"); // sub-ms rounds to zero
  });
  test("millisecond precision: a section exactly on the boundary is not float-rejected", () => {
    // 4.1 − 2.1 is 2.0000000000000004 in binary; rounded to ms it is exactly the min.
    expect(segmentProblem(2.1, 4.1, { min: 2, max: 15 })).toBeUndefined();
    expect(segmentProblem(0, 15.0004, { max: 15 })).toBeUndefined();
    expect(segmentProblem(0, 15.0006, { max: 15 })).toContain("at most 15 s");
  });
});

describe("PATH resolution", () => {
  test("a bare name resolves on PATH; a name with separators is treated as a path", () => {
    const bin = tempDir("bin-");
    writeFileSync(join(bin, "yt-dlp"), "");
    expect(resolveOnPath("yt-dlp", { PATH: bin }, "linux", existsSync)).toBe(`${bin}/yt-dlp`);
    expect(resolveOnPath("ffmpeg", { PATH: bin }, "linux", existsSync)).toBeUndefined();
    expect(resolveOnPath("/abs/tool", { PATH: bin }, "linux", existsSync)).toBeUndefined();
    expect(resolveOnPath("yt-dlp", { PATH: "" }, "linux", existsSync)).toBeUndefined();
  });

  test("win32: PATHEXT exe/com resolve, .bat/.cmd never do (no shell exists to run them)", () => {
    const bin = tempDir("bin-");
    writeFileSync(join(bin, "yt-dlp.exe"), "");
    writeFileSync(join(bin, "ffmpeg.bat"), "");
    // Lowercase PATHEXT so the candidate matches the file byte-for-byte on
    // case-sensitive filesystems; the real-world case-insensitivity is a
    // Windows filesystem detail, not part of what this test checks.
    const env = { PATH: bin, PATHEXT: ".exe;.com;.bat;.cmd" };
    expect(resolveOnPath("yt-dlp", env, "win32", existsSync)).toBe(`${bin}/yt-dlp.exe`);
    expect(resolveOnPath("ffmpeg", env, "win32", existsSync)).toBeUndefined();
  });

  test("linkToolsMissing names each absent binary; the hint matches the OS", () => {
    const empty = tempDir("empty-");
    expect(linkToolsMissing({ env: { PATH: empty }, platform: "darwin" })).toEqual(["yt-dlp", "ffmpeg"]);
    const bin = tempDir("bin-");
    writeFileSync(join(bin, "yt-dlp"), "");
    expect(linkToolsMissing({ env: { PATH: bin }, platform: "linux" })).toEqual(["ffmpeg"]);
    expect(linkInstallHint("darwin")).toContain("brew install yt-dlp ffmpeg");
    expect(linkInstallHint("linux")).toContain("pipx install yt-dlp");
    expect(linkInstallHint("win32")).toContain("winget");
  });
});

describe("formatClock", () => {
  test("seconds to m:ss for the confirm line, millisecond precision kept", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(12)).toBe("0:12");
    expect(formatClock(72)).toBe("1:12");
    expect(formatClock(12.5)).toBe("0:12.5");
    expect(formatClock(12.25)).toBe("0:12.25");
    expect(formatClock(5.9999)).toBe("0:06"); // rounds up through the seconds digit
  });
});

describe("linkTmpDir / cleanLinkTmp", () => {
  test("the work dir is a fresh mkdtemp under the OS temp root — never inside the project", () => {
    const dir = linkTmpDir();
    dirs.push(dir); // belt and suspenders; the test cleans it explicitly below
    expect(dir.startsWith(join(tmpdir(), "freepi-vref-"))).toBe(true);
    writeFileSync(join(dir, "x"), "1");
    cleanLinkTmp(dir);
    expect(existsSync(dir)).toBe(false);
  });

  test("cleanup removes only the recorded path — siblings and the temp root are never touched", () => {
    const dir = linkTmpDir();
    const sibling = join(tmpdir(), `freepi-not-ours-${process.pid}-${Date.now()}`);
    mkdirSync(sibling);
    writeFileSync(join(sibling, "keep.txt"), "1");
    try {
      cleanLinkTmp(dir);
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(join(sibling, "keep.txt"))).toBe(true);
      expect(existsSync(tmpdir())).toBe(true);
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
  });
});

describe("fetchLinkClip", () => {
  const depsFor = (bin: string, extra: Partial<VideoLinkDeps> = {}): VideoLinkDeps => ({ env: { PATH: bin }, ...extra });

  test("yt-dlp and ffmpeg are spawned by absolute path with the exact argv arrays — never a shell", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.path).toBe(join(workDir, "link-1.mp4"));

    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.opts).not.toHaveProperty("shell");
      expect(c.opts.cwd).toBe(workDir);
    }
    const yt = calls[0]!;
    expect(yt.cmd).toBe(`${bin}/yt-dlp`);
    expect(yt.args).toEqual([
      "--ignore-config",
      "--no-plugin-dirs",
      "--no-cache-dir",
      "--no-cookies-from-browser",
      "--no-progress",
      "--download-sections",
      "*12-18",
      "--force-keyframes-at-cuts",
      "--max-filesize",
      "60M",
      "-f",
      "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b",
      "--no-playlist",
      "--playlist-items",
      "1",
      "-o",
      join(workDir, "link-1.dl.%(ext)s"),
      "https://www.youtube.com/watch?v=abc123",
    ]);
    const ff = calls[1]!;
    expect(ff.cmd).toBe(`${bin}/ffmpeg`);
    expect(ff.args).toEqual([
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      join(workDir, "link-1.dl.mp4"),
      "-t",
      "6",
      "-vf",
      "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      join(workDir, "link-1.mp4"),
    ]);
    // The raw download is deleted once the encode is done; only the clip remains.
    expect(existsSync(join(workDir, "link-1.dl.mp4"))).toBe(false);
    expect(existsSync(r.path)).toBe(true);
  });

  test("fractional seconds reach the argv at millisecond precision — the same values validation used", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const r = await fetchLinkClip({ url: "https://example.com/v", start_seconds: 12.25, end_seconds: 18.5 }, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(true);
    expect(calls[0]!.args).toContain("*12.25-18.5");
    expect(calls[1]!.args[calls[1]!.args.indexOf("-t") + 1]).toBe("6.25");
  });

  test("the URL is exactly one argv element — metacharacters cannot reach a shell that does not exist", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const r = await fetchLinkClip({ url: "https://x.com/a;rm -rf ~", start_seconds: 0, end_seconds: 5 }, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(true);
    expect(calls[0]!.args.at(-1)).toBe("https://x.com/a;rm%20-rf%20~");
    expect(calls[0]!.args.filter((a) => a.includes(";rm") || a.includes("-rf")).length).toBe(1);
  });

  test("missing binaries: nothing spawns, the message names them and says nothing was charged", async () => {
    const empty = tempDir("empty-");
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const r = await fetchLinkClip(LINK, tempDir("work-"), "link-1", undefined, { env: { PATH: empty }, platform: "linux", spawnImpl });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("yt-dlp and ffmpeg");
      expect(r.text).toContain("pipx install yt-dlp");
      expect(r.text).toContain("Nothing was charged");
    }
    expect(calls).toHaveLength(0);
  });

  test("a bad URL fails inside fetchLinkClip too — before any spawn", async () => {
    const bin = fakeBin();
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const r = await fetchLinkClip({ url: "file:///etc/passwd", start_seconds: 0, end_seconds: 5 }, tempDir("work-"), "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test.each([
    ["ERROR: Private video", "private"],
    ["ERROR: Sign in to confirm your age", "sign-in"],
    ["Join this channel to get access to members-only content", "private"],
    ["Video unavailable in your country", "region"],
    ["ERROR: Unsupported URL: https://x.test", "does not support"],
    ["some weird low-level failure", "Could not download the section from"],
  ])("a failed yt-dlp maps its stderr to a friendly line: %s", async (stderr, frag) => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { calls, spawnImpl } = spawnRecorder(() => fakeChild({ code: 1, stderr }));
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain(frag);
      expect(r.text).toContain("Nothing was charged");
    }
    expect(calls).toHaveLength(1); // ffmpeg never runs
  });

  test("a stalled download is killed at the timeout and reported", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    let child: FakeChild | undefined;
    const { spawnImpl } = spawnRecorder(() => {
      const c = fakeChild({ silent: true });
      child ??= c;
      return c;
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl, downloadTimeoutMs: 25 }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("took over");
      expect(r.text).toContain("Nothing was charged");
    }
    expect(child!.kills.length).toBeGreaterThan(0);
  });

  test("the work-dir byte budget kills a runaway download mid-run and reports the limit", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    let child: FakeChild | undefined;
    const { spawnImpl } = spawnRecorder(() => {
      const c = fakeChild({ silent: true });
      child ??= c;
      // The "download" lands over the budget; the 5 ms watcher must kill the child.
      queueMicrotask(() => writeFileSync(join(workDir, "link-1.dl.mp4"), Buffer.alloc(2048)));
      return c;
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl, workBudgetBytes: 1024, watchIntervalMs: 5, downloadTimeoutMs: 60_000 }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("grew past");
      expect(r.text).toContain("Nothing was charged");
    }
    expect(child!.kills.length).toBeGreaterThan(0);
  });

  /** Windows abort with a scripted taskkill; returns what the yt-dlp child saw. */
  async function winAbort(taskkill: (ytdlp: FakeChild) => FakeChild, extra: Record<string, unknown> = {}) {
    const bin = fakeBin();
    const ac = new AbortController();
    const children: FakeChild[] = [];
    const { calls, spawnImpl } = spawnRecorder((cmd) => {
      if (cmd === "taskkill") return taskkill(children[0]!);
      const c = fakeChild({ silent: true });
      // A silent child only closes through kill(); taskkill closing it is scripted below.
      c.kill = (sig) => {
        c.kills.push(sig ?? "SIGTERM");
        queueMicrotask(() => c.emit("close", null, null));
        return true;
      };
      children.push(c);
      queueMicrotask(() => ac.abort());
      return c;
    });
    const r = await fetchLinkClip(LINK, tempDir("work-"), "link-1", ac.signal, depsFor(bin, { spawnImpl, platform: "win32", ...extra }));
    return { r, calls, ytdlp: children[0]! };
  }
  const taskkillChild = (code: number | null, ytdlp?: FakeChild, beforeExit?: () => void) => {
    const t = new EventEmitter() as FakeChild;
    t.pid = 1;
    (t as unknown as { unref: () => void }).unref = () => {};
    queueMicrotask(() => {
      beforeExit?.();
      t.emit("exit", code);
      if (code === 0) ytdlp?.emit("close", null, null);
    });
    return t;
  };

  test("on Windows an abort spawns taskkill /T /F /PID and does not race it with child.kill()", async () => {
    const { r, calls, ytdlp } = await winAbort((y) => taskkillChild(0, y));
    expect(r.ok).toBe(false);
    const kill = calls.find((c) => c.cmd === "taskkill");
    expect(kill!.args).toEqual(["/T", "/F", "/PID", "2000000000"]);
    expect(ytdlp.kills).toEqual([]);
  });

  test("on Windows a non-zero taskkill exit falls back to one child.kill()", async () => {
    let killsBeforeVerdict = -1;
    const { ytdlp } = await winAbort((y) =>
      taskkillChild(128, undefined, () => {
        killsBeforeVerdict = y.kills.length;
      }),
    );
    // Zero child.kill() calls before the verdict, exactly one after it.
    expect(killsBeforeVerdict).toBe(0);
    expect(ytdlp.kills.length).toBe(1);
  });

  test("on Windows a taskkill spawn error falls back to one child.kill()", async () => {
    let killsBeforeVerdict = -1;
    const { ytdlp } = await winAbort((y) => {
      const t = new EventEmitter() as FakeChild;
      (t as unknown as { unref: () => void }).unref = () => {};
      queueMicrotask(() => {
        killsBeforeVerdict = y.kills.length; // read before the error reaches kill()
        t.emit("error", new Error("ENOENT"));
      });
      return t;
    });
    expect(killsBeforeVerdict).toBe(0);
    expect(ytdlp.kills.length).toBe(1);
  });

  test("on Windows a taskkill that never answers is bounded: child.kill() after the wait", async () => {
    let killsBeforeDeadline = -1;
    const { ytdlp } = await winAbort((y) => {
      const t = new EventEmitter() as FakeChild;
      (t as unknown as { unref: () => void }).unref = () => {};
      // A 10 ms timer is strictly earlier than the 20 ms fallback deadline, so
      // this samples kills while taskkill is still unanswered.
      setTimeout(() => {
        killsBeforeDeadline = y.kills.length;
      }, 10);
      return t;
    }, { taskkillWaitMs: 20 });
    expect(killsBeforeDeadline).toBe(0);
    expect(ytdlp.kills.length).toBe(1);
  });

  test("on Windows abort + timeout + budget share one taskkill; its failure verdict means one child.kill()", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const ac = new AbortController();
    let ytdlp: FakeChild | undefined;
    const { calls, spawnImpl } = spawnRecorder((cmd) => {
      if (cmd === "taskkill") {
        const t = new EventEmitter() as FakeChild;
        t.pid = 1;
        (t as unknown as { unref: () => void }).unref = () => {};
        // The verdict lands only after all three triggers have called kill() —
        // the one pending attempt's failure drives the single shared fallback.
        setTimeout(() => t.emit("error", new Error("ENOENT")), 40);
        return t;
      }
      const c = fakeChild({ silent: true });
      // The child stays up through every trigger (its kill() only records), so
      // all three reasons get their kill() call in before the run ends.
      c.kill = (sig) => {
        c.kills.push(sig ?? "SIGTERM");
        return true;
      };
      ytdlp = c;
      queueMicrotask(() => {
        ac.abort(); // trigger 1 — the abort signal
        // feeds trigger 2 — the work-dir byte budget (the 5 ms watcher)
        writeFileSync(join(workDir, "link-1.dl.mp4"), Buffer.alloc(2048));
      });
      // trigger 3 is the 25 ms download timeout; the run ends after all three.
      setTimeout(() => c.emit("close", null, null), 60);
      return c;
    });
    const r = await fetchLinkClip(
      LINK,
      workDir,
      "link-1",
      ac.signal,
      depsFor(bin, { spawnImpl, platform: "win32", downloadTimeoutMs: 25, workBudgetBytes: 1024, watchIntervalMs: 5, taskkillWaitMs: 200 }),
    );
    expect(r.ok).toBe(false);
    expect(calls.filter((c) => c.cmd === "taskkill")).toHaveLength(1);
    expect(ytdlp!.kills).toHaveLength(1);
  });

  test("the tool's abort signal kills the download and the encode alike", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const ac = new AbortController();
    const children: FakeChild[] = [];
    const { spawnImpl } = spawnRecorder(() => {
      const c = fakeChild({ silent: true });
      children.push(c);
      queueMicrotask(() => ac.abort());
      return c;
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", ac.signal, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("Stopped");
      expect(r.text).toContain("Nothing was charged");
    }
    expect(children[0]!.kills.length).toBeGreaterThan(0);
  });

  test("an already-aborted signal runs nothing at all", async () => {
    const bin = fakeBin();
    const ac = new AbortController();
    ac.abort();
    const { calls, spawnImpl } = spawnRecorder(okHandler);
    const r = await fetchLinkClip(LINK, tempDir("work-"), "link-1", ac.signal, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.text).toContain("Stopped");
    expect(calls).toHaveLength(0);
  });

  test("a clean yt-dlp exit with no produced file is an error, not a crash", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { spawnImpl } = spawnRecorder(() => fakeChild({ code: 0 }));
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.text).toContain("no video file");
  });

  test("more than one produced file fails — the template is exactly one clip (a playlist entry pair is not)", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { spawnImpl } = spawnRecorder((cmd, args) => {
      if (args.includes("--download-sections")) {
        const out = args[args.indexOf("-o") + 1]!;
        writeFileSync(out.replace("%(ext)s", "mp4"), mp4Fixture(1));
        writeFileSync(out.replace("%(ext)s", "m4a"), mp4Fixture(1));
      }
      return fakeChild({ code: 0 });
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("more than one file");
      expect(r.text).toContain("Nothing was charged");
    }
  });

  test("an encoded clip well short of the request is refused — the source ran out early", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { spawnImpl } = spawnRecorder((cmd, args) => {
      if (args.includes("--download-sections")) {
        writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
      } else {
        // Requested 6 s; the video really ended after 5 s of that window.
        writeFileSync(args[args.length - 1]!, mp4Fixture(Number(args[args.indexOf("-t") + 1]) - 1));
      }
      return fakeChild({ code: 0 });
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("shorter than the requested segment");
      expect(r.text).toContain("Nothing was charged");
    }
  });

  test.each([200, 250])("an encoded clip short by %i ms passes", async (shortMs) => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { spawnImpl } = spawnRecorder((cmd, args) => {
      if (args.includes("--download-sections")) {
        writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
      } else {
        writeFileSync(args[args.length - 1]!, mp4Fixture(Number(args[args.indexOf("-t") + 1]) - shortMs / 1000));
      }
      return fakeChild({ code: 0 });
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(true);
  });

  test("an encoded clip short by 251 ms is refused", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { spawnImpl } = spawnRecorder((cmd, args) => {
      if (args.includes("--download-sections")) writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
      else writeFileSync(args[args.length - 1]!, mp4Fixture(Number(args[args.indexOf("-t") + 1]) - 0.251));
      return fakeChild({ code: 0 });
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.text).toContain("shorter than the requested segment");
  });

  test("an encoded file whose duration cannot be parsed is refused", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { spawnImpl } = spawnRecorder((cmd, args) => {
      if (args.includes("--download-sections")) {
        writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
      } else {
        writeFileSync(args[args.length - 1]!, Buffer.alloc(64, 0xab)); // no moov at all
      }
      return fakeChild({ code: 0 });
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.text).toContain("duration could not be read");
  });

  test("an ffmpeg failure reports the re-encode step with its stderr tail", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const { calls, spawnImpl } = spawnRecorder((cmd, args) => {
      if (args.includes("--download-sections")) {
        writeFileSync(args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4"), mp4Fixture(1));
        return fakeChild({ code: 0 });
      }
      return fakeChild({ code: 1, stderr: "Error muxing: no space" });
    });
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("re-encode");
      expect(r.text).toContain("no space");
      expect(r.text).toContain("Nothing was charged");
    }
    expect(calls).toHaveLength(2);
  });

  test("a spawn that throws is a start failure, not a crash", async () => {
    const bin = fakeBin();
    const workDir = tempDir("work-");
    const spawnImpl = (() => {
      throw new Error("EACCES");
    }) as unknown as SpawnImpl;
    const r = await fetchLinkClip(LINK, workDir, "link-1", undefined, depsFor(bin, { spawnImpl }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.text).toContain("would not start");
      expect(r.text).toContain("Nothing was charged");
    }
  });

  test("resolveOnPath strips surrounding quotes from Windows PATH entries", () => {
    const exists = (p: string) => p === "C:\\Program Files\\yt-dlp/yt-dlp.EXE";
    const resolved = resolveOnPath(
      "yt-dlp",
      { PATH: '"C:\\Program Files\\yt-dlp";""', PATHEXT: ".COM;.EXE" },
      "win32",
      exists,
    );
    expect(resolved).toBe("C:\\Program Files\\yt-dlp/yt-dlp.EXE");
  });
});
