// look_at_image (vision-tool.ts `load`) and create_video (video-tool.ts
// `loadImage`) read a project image for upload under one shared contract: a
// strict signature check — the full 8-byte PNG magic, the JPEG SOI marker,
// RIFF+WEBP — and a short-read loop that returns exactly the bytes the open
// descriptor yielded, never the padded buffer. The preview sniffer
// (image-card.ts sniffImageMime) is looser — it accepts GIF and a 4-byte PNG
// prefix — so files it accepts must still be refused for upload. Byte limits
// and allowed roots stay per tool; every refusal must close its descriptor.
// Tool-level "refusals send no request" cases live in the tool test suites.
import { afterEach, describe, expect, test } from "bun:test";
import { fstatSync, mkdtempSync, openSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runCliChild } from "./run-cli-child";
import { loadImage, type VideoImageFs } from "../src/video-tool";
import { load as loadVision, type VisionFs } from "../src/vision-tool";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG = Buffer.concat([PNG_SIG, Buffer.from("rest")]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const riff = (type: string) => Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([0x10, 0, 0, 0]), Buffer.from(type, "latin1")]);
// sniffImageMime accepts a 4-byte PNG prefix and GIF; upload needs all 8 PNG magic bytes and refuses GIF.
const PNG_PREFIX_ONLY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x0d]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00", "latin1");
const pngOfSize = (bytes: number) => Buffer.concat([PNG_SIG, Buffer.alloc(bytes - PNG_SIG.length)]);

const visionFs: VisionFs = { openSync, fstatSync, statSync, realpathSync };
const videoFs: VideoImageFs = { openSync, fstatSync, realpathSync };

// Wraps the real fs seam so `grab` sees every descriptor the loader opens; the
// descriptor must already be closed when the loader returns.
const grabbing = <T extends { openSync: typeof openSync }>(base: T, grab: (fd: number) => void): T => {
  const fs = { ...base };
  fs.openSync = ((p: Parameters<typeof openSync>[0], flags: string | number) => {
    const fd = openSync(p, flags);
    grab(fd);
    return fd;
  }) as typeof openSync;
  return fs;
};

// fstatSync reports the file `extra` bytes bigger than it is: the descriptor
// then comes up short — the case the readSync loop exists for.
const inflating = <T extends { fstatSync: typeof fstatSync }>(base: T, extra: number): T => {
  const fs = { ...base };
  fs.fstatSync = ((fd: number, o?: { bigint?: boolean }) => {
    if (o?.bigint) return fstatSync(fd, { bigint: true }); // the identity check reads exact dev/ino
    const s = fstatSync(fd);
    return { ...s, size: s.size + extra, isFile: () => s.isFile() };
  }) as unknown as typeof fstatSync;
  return fs;
};

type FsWrap = <T extends { openSync: typeof openSync; fstatSync: typeof fstatSync }>(fs: T) => T;

const LOADERS = [
  {
    tool: "look_at_image",
    limit: 5 * 1024 * 1024,
    limitText: "5 MB",
    run: (cwd: string, path: string, wrap?: FsWrap) => loadVision(cwd, path, wrap ? wrap(visionFs) : visionFs),
  },
  {
    tool: "create_video",
    limit: 10 * 1024 * 1024,
    limitText: "10 MB",
    run: (cwd: string, path: string, wrap?: FsWrap) => loadImage(cwd, path, wrap ? wrap(videoFs) : videoFs),
  },
] as const;

/** The loader's finally must have closed the descriptor: fstatSync on it throws EBADF. */
const expectClosed = (fd: number | undefined): void => {
  let code: string | undefined;
  try {
    fstatSync(fd!);
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code;
  }
  expect(code).toBe("EBADF");
};

describe("upload signature check", () => {
  const cases: ReadonlyArray<{ name: string; bytes: Buffer; type?: string }> = [
    { name: "a valid PNG", bytes: PNG, type: "image/png" },
    { name: "a valid JPEG", bytes: JPEG, type: "image/jpeg" },
    { name: "a valid WebP", bytes: riff("WEBPVP8 "), type: "image/webp" },
    { name: "a truncated PNG signature", bytes: PNG_SIG.subarray(0, 7) },
    { name: "a PNG prefix with a corrupt tail", bytes: PNG_PREFIX_ONLY },
    { name: "a truncated RIFF/WebP header", bytes: riff("WE") },
    { name: "a RIFF file that is not WebP", bytes: riff("AVI ") },
    { name: "a GIF", bytes: GIF },
  ];
  for (const { tool, run } of LOADERS) {
    for (const c of cases) {
      test(`${tool} ${c.type ? "accepts" : "refuses"} ${c.name}`, () => {
        const cwd = tmp("mi-sig-");
        writeFileSync(join(cwd, "f.img"), c.bytes);
        let fd: number | undefined;
        const res = run(cwd, "f.img", (fs) => grabbing(fs, (d) => (fd = d)));
        // Accepted: exact bytes back, never padding or a truncated copy.
        expect(res).toEqual(
          c.type === undefined
            ? { ok: false, text: "f.img is not a PNG, JPEG or WebP image." }
            : { ok: true, type: c.type, data: c.bytes },
        );
        expectClosed(fd);
      });
    }
  }
});

describe("short reads", () => {
  for (const { tool, run } of LOADERS) {
    test(`${tool} returns exactly the bytes a short read yields, never the padded buffer`, () => {
      const cwd = tmp("mi-short-");
      writeFileSync(join(cwd, "p.png"), PNG);
      let fd: number | undefined;
      const res = run(cwd, "p.png", (fs) => inflating(grabbing(fs, (d) => (fd = d)), 4096));
      expect(res).toEqual({ ok: true, type: "image/png", data: PNG });
      expectClosed(fd);
    });
  }

  for (const { tool } of LOADERS) {
    test(`${tool} reads the remaining bytes after a partial PNG signature`, () => {
      expect(runCliChild("partial-media-read.ts", tool)).toEqual({
        type: "image/png",
        data: PNG.toString("base64"),
        reads: [3, PNG.length - 3],
        closed: true,
      });
    });
  }
});

describe("per-tool byte limits", () => {
  for (const { tool, limit, limitText, run } of LOADERS) {
    test(`${tool} accepts an image at exactly ${limitText} and refuses one byte over`, () => {
      const cwd = tmp("mi-lim-");
      writeFileSync(join(cwd, "at.png"), pngOfSize(limit));
      writeFileSync(join(cwd, "over.png"), pngOfSize(limit + 1));
      expect(run(cwd, "at.png")).toEqual({ ok: true, type: "image/png", data: pngOfSize(limit) });
      let fd: number | undefined;
      expect(run(cwd, "over.png", (fs) => grabbing(fs, (d) => (fd = d)))).toEqual({
        ok: false,
        text: `over.png is larger than ${limitText}, so it cannot be sent. Resize or crop it first.`,
      });
      expectClosed(fd);
    });
  }

  test("a 6 MiB image separates the tools: inside the video limit, over the vision limit", () => {
    const cwd = tmp("mi-6mb-");
    writeFileSync(join(cwd, "six.png"), pngOfSize(6 * 1024 * 1024));
    expect(loadVision(cwd, "six.png")).toEqual({
      ok: false,
      text: "six.png is larger than 5 MB, so it cannot be sent. Resize or crop it first.",
    });
    expect(loadImage(cwd, "six.png")).toEqual({ ok: true, type: "image/png", data: pngOfSize(6 * 1024 * 1024) });
  });
});

describe("allowed roots", () => {
  test("look_at_image reads an image inside an extra allowed root and refuses the same path without it", () => {
    const cwd = tmp("mi-vis-cwd-");
    const extra = tmp("mi-vis-extra-");
    writeFileSync(join(extra, "shot.png"), PNG);
    const abs = join(extra, "shot.png");
    expect(loadVision(cwd, abs, visionFs, [extra])).toEqual({ ok: true, type: "image/png", data: PNG });
    let opens = 0;
    expect(loadVision(cwd, abs, grabbing(visionFs, () => opens++))).toEqual({
      ok: false,
      text: "look_at_image only reads images inside the project folder.",
    });
    expect(opens).toBe(0);
  });

  test("create_video refuses an image path outside the project without opening it", () => {
    const cwd = tmp("mi-vid-cwd-");
    const out = tmp("mi-vid-out-");
    writeFileSync(join(out, "o.png"), PNG);
    for (const path of [join(out, "o.png"), `../${basename(out)}/o.png`]) {
      let opens = 0;
      expect(loadImage(cwd, path, grabbing(videoFs, () => opens++))).toEqual({
        ok: false,
        text: "create_video only reads images inside the project folder.",
      });
      expect(opens).toBe(0);
    }
  });
});
