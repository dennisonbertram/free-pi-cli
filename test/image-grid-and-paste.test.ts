import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCapabilities, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  composeImageGrid,
  createImageGridCard,
  decodePngSync,
  encodePngRgba,
  renderHalfBlock,
} from "../src/image-grid";
import { formatImageChip, ImagePasteStore } from "../src/image-paste";
import { load as loadVisionImage } from "../src/vision-tool";

const theme = { fg: (_c: "border" | "muted" | "toolOutput", s: string) => s };

function solidPng(w: number, h: number, r: number, g: number, b: number): Buffer {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
  }
  return encodePngRgba(w, h, rgba);
}

describe("image-pixels & image-grid", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "freepi-image-grid-"));
    mkdirSync(join(dir, "shots"), { recursive: true });
    writeFileSync(join(dir, "shots/a.png"), solidPng(32, 24, 220, 40, 40));
    writeFileSync(join(dir, "shots/b.png"), solidPng(32, 24, 40, 200, 80));
    writeFileSync(join(dir, "shots/c.png"), solidPng(32, 24, 40, 100, 240));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
  });

  test("encodePngRgba and decodePngSync round-trip exact RGBA pixels", () => {
    const png = solidPng(4, 3, 12, 34, 56);
    const decoded = decodePngSync(png);
    expect(decoded).not.toBeNull();
    expect(decoded!.width).toBe(4);
    expect(decoded!.height).toBe(3);
    expect(decoded!.rgba[0]).toBe(12);
    expect(decoded!.rgba[1]).toBe(34);
    expect(decoded!.rgba[2]).toBe(56);
    expect(decoded!.rgba[3]).toBe(255);
  });

  test("renderHalfBlock emits 24-bit truecolor half-block rows within bounds", () => {
    const decoded = decodePngSync(solidPng(40, 20, 100, 150, 200))!;
    const lines = renderHalfBlock(decoded, 20, 8);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines[0]).toContain("\x1b[38;2;100;150;200;48;2;100;150;200m▀");
  });

  test("composeImageGrid composites 3 images side-by-side into a single valid PNG", () => {
    const a = decodePngSync(solidPng(32, 24, 255, 0, 0))!;
    const b = decodePngSync(solidPng(32, 24, 0, 255, 0))!;
    const c = decodePngSync(solidPng(32, 24, 0, 0, 255))!;
    const grid = composeImageGrid([a, b, c], { cellWidth: 64, cellHeight: 48, gap: 4 });
    expect(grid.columns).toBe(3);
    expect(grid.rows).toBe(1);
    expect(grid.width).toBe(3 * 64 + 4 * 4);
    expect(grid.height).toBe(48 + 2 * 4);
    const reparsed = decodePngSync(grid.png);
    expect(reparsed?.width).toBe(grid.width);
    expect(reparsed?.height).toBe(grid.height);
  });

  test("createImageGridCard renders Kitty, half-block, and text fallback + routes clicks by panel", () => {
    const opened: Array<{ path: string; idx: number }> = [];
    const paths = ["shots/a.png", "shots/b.png", "shots/c.png"];

    // Tier 1: Kitty single composite placement
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    const kittyCard = createImageGridCard({ cwd: dir, paths, theme, onOpen: (p, idx) => opened.push({ path: p, idx }) });
    const kittyOut = kittyCard.render(70).join("\n");
    expect(kittyOut).toContain("\x1b_G");
    expect(kittyOut).toContain("3 images");

    // Tier 2: Truecolor half-block fallback (no graphics protocol)
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    const hbCard = createImageGridCard({ cwd: dir, paths, theme, onOpen: (p, idx) => opened.push({ path: p, idx }) });
    const hbOut = hbCard.render(60).join("\n");
    expect(hbOut).not.toContain("\x1b_G");
    expect(hbOut).toContain("▀");

    // Tier 3: Basic text fallback
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    const textCard = createImageGridCard({ cwd: dir, paths, theme, onOpen: (p, idx) => opened.push({ path: p, idx }) });
    const textOut = textCard.render(60).join("\n");
    expect(textOut).not.toContain("▀");
    expect(textOut).toContain("[1] shots/a.png");

    // Click routing: left third -> panel 0, right third -> panel 2
    const click = (x: number): TuiMouseEvent => ({
      type: "click", button: "left", x, y: 2, screenX: x, screenY: 2,
      width: 60, height: 8, shift: false, alt: false, ctrl: false,
    });
    (textCard as unknown as { handleMouse(e: TuiMouseEvent): unknown }).handleMouse(click(5));
    (textCard as unknown as { handleMouse(e: TuiMouseEvent): unknown }).handleMouse(click(50));
    expect(opened[0]?.idx).toBe(0);
    expect(opened[0]?.path).toEndWith(join("shots", "a.png"));
    expect(opened[1]?.idx).toBe(2);
    expect(opened[1]?.path).toEndWith(join("shots", "c.png"));
  });
});

describe("image-paste & vision-tool allowlist", () => {
  let cwd: string;
  let cacheDir: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "freepi-paste-cwd-"));
    cacheDir = mkdtempSync(join(tmpdir(), "freepi-paste-cache-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  });

  test("ImagePasteStore saves vetted images, resolves [Image #N] chips, and cleans up", () => {
    const store = new ImagePasteStore(cacheDir);
    expect(store.save(Buffer.from("not an image"))).toEqual({ ok: false, reason: "not_an_image" });

    const saved = store.save(solidPng(16, 16, 10, 20, 30));
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.chip).toBe(formatImageChip(1));
    expect(existsSync(saved.path)).toBe(true);
    expect(store.formatStrip()).toContain("[Image #1]");
    expect(store.resolveChips("Check [Image #1] please")).toContain(saved.path);

    // vision-tool load() allows pasted image when cacheDir is in extraRoots, blocks without it
    expect(loadVisionImage(cwd, saved.path).ok).toBe(false);
    const allowed = loadVisionImage(cwd, saved.path, undefined, [cacheDir]);
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.type).toBe("image/png");

    // Still blocks arbitrary outside files
    expect(loadVisionImage(cwd, "/etc/passwd", undefined, [cacheDir]).ok).toBe(false);

    store.cleanup();
    expect(existsSync(saved.path)).toBe(false);
  });
});
