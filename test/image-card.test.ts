import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCapabilities, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  createImageCard,
  openLocalImage,
  sniffImageMime,
  validateLocalImage,
} from "../src/image-card";

// Minimal valid 1x1 PNG header + bytes
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const theme = { fg: (_c: string, s: string) => s };

const clickEvent = (shift = false): TuiMouseEvent => ({
  type: "click",
  button: "left",
  x: 2,
  y: 1,
  screenX: 2,
  screenY: 1,
  width: 40,
  height: 5,
  shift,
  alt: false,
  ctrl: false,
});

describe("image-card", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "freepi-image-card-"));
    mkdirSync(join(dir, "images"), { recursive: true });
    writeFileSync(join(dir, "images/shot.png"), TINY_PNG);
    writeFileSync(join(dir, "images/fake.png"), "not actually a png");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("sniffImageMime checks real magic bytes", () => {
    expect(sniffImageMime(TINY_PNG)).toBe("image/png");
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(Buffer.from("RIFF\x00\x00\x00\x00WEBP"))).toBe("image/webp");
    expect(sniffImageMime(Buffer.from("not an image"))).toBeUndefined();
  });

  test("validateLocalImage allows valid project images and blocks escapes & non-images", () => {
    const ok = validateLocalImage(dir, "images/shot.png");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.mime).toBe("image/png");

    expect(validateLocalImage(dir, "images/fake.png")).toEqual({ ok: false, reason: "not_an_image" });
    expect(validateLocalImage(dir, "../../etc/passwd")).toEqual({ ok: false, reason: "outside_allowed_roots" });

    // Valid filenames starting with ".." inside the project are allowed
    writeFileSync(join(dir, "..shot.png"), TINY_PNG);
    expect(validateLocalImage(dir, "..shot.png").ok).toBe(true);

    // Absolute path through a symlinked project root works (e.g. /tmp -> /private/tmp on macOS)
    const linkParent = mkdtempSync(join(tmpdir(), "freepi-image-link-"));
    try {
      const sym = join(linkParent, "proj");
      symlinkSync(dir, sym);
      expect(validateLocalImage(sym, join(sym, "images/shot.png")).ok).toBe(true);
    } finally {
      rmSync(linkParent, { recursive: true, force: true });
    }
  });

  test("openLocalImage spawns platform viewer and skips over SSH", () => {
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      spawned.push({ cmd, args });
      return { on: () => ({ unref: () => {} }) };
    }) as never;

    expect(openLocalImage(dir, "images/shot.png", { platform: "darwin", env: {}, spawnImpl: fakeSpawn })).toBe(true);
    expect(spawned[0]?.cmd).toBe("open");
    expect(spawned[0]?.args[0]).toEndWith(join("images", "shot.png"));

    // Disabled over SSH
    expect(
      openLocalImage(dir, "images/shot.png", {
        platform: "darwin",
        env: { SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22" },
        spawnImpl: fakeSpawn,
      }),
    ).toBe(false);
    expect(spawned.length).toBe(1);

    // Refuses to launch dangerous extensions even if file starts with PNG magic bytes
    writeFileSync(join(dir, "images/polyglot.html"), TINY_PNG);
    writeFileSync(join(dir, "images/polyglot.command"), TINY_PNG);
    expect(openLocalImage(dir, "images/polyglot.html", { platform: "darwin", env: {}, spawnImpl: fakeSpawn })).toBe(false);
    expect(openLocalImage(dir, "images/polyglot.command", { platform: "darwin", env: {}, spawnImpl: fakeSpawn })).toBe(false);
    expect(spawned.length).toBe(1);
  });

  test("createImageCard renders framed card and dispatches left-click & shift-click", () => {
    const opened: string[] = [];
    const overlays: string[] = [];
    const card = createImageCard({
      cwd: dir,
      path: "images/shot.png",
      showImages: false,
      theme,
      onOpen: (p) => opened.push(p),
      onOverlay: (img) => overlays.push(img.realPath),
    });

    const lines = card.render(50);
    expect(lines.join("\n")).toContain("shot.png");
    expect(lines.join("\n")).toContain("Click to open full size");

    const res1 = (card as unknown as { handleMouse(e: TuiMouseEvent): unknown }).handleMouse(clickEvent(false));
    expect(res1).toEqual({ handled: true, render: false });
    expect(opened.length).toBe(1);

    const res2 = (card as unknown as { handleMouse(e: TuiMouseEvent): unknown }).handleMouse(clickEvent(true));
    expect(res2).toEqual({ handled: true, render: true });
    expect(overlays.length).toBe(1);
  });

  test("Kitty mode frames JPEG fallback text within boxW without cursor-forward CSI C", () => {
    writeFileSync(join(dir, "images/photo.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    try {
      const card = createImageCard({ cwd: dir, path: "images/photo.jpg", showImages: true, theme });
      const lines = card.render(44);
      expect(lines.join("\n")).not.toContain("\x1b[");
      for (const l of lines) expect(visibleWidth(l)).toBe(44);
    } finally {
      setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    }
  });

  test("resizing width forces fresh Kitty transmission even when boxW stays clamped", async () => {
    const { Image } = await import("@earendil-works/pi-tui");
    const origInvalidate = Image.prototype.invalidate;
    let invalidateCalls = 0;
    Image.prototype.invalidate = function (...args) {
      invalidateCalls += 1;
      return origInvalidate.apply(this, args);
    };
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    try {
      const card = createImageCard({ cwd: dir, path: "images/shot.png", showImages: true, maxWidthCells: 40, theme });
      card.render(80);
      expect(invalidateCalls).toBe(0);
      // Same width: cached (no extra invalidation)
      card.render(80);
      expect(invalidateCalls).toBe(0);
      // Different terminal width (still > maxWidthCells + 4): must invalidate so Kitty re-transmits
      card.render(100);
      expect(invalidateCalls).toBe(1);
    } finally {
      Image.prototype.invalidate = origInvalidate;
      setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    }
  });
});
