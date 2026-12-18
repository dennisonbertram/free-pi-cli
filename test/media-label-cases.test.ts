import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCapabilities, setCapabilities, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { createImageCard } from "../src/image-card";
import { createImageGridCard, encodePngRgba } from "../src/image-grid";
import { createVideoCard } from "../src/video-card";
import { createAudioCard } from "../src/audio-card";
import { create3dCard } from "../src/render-3d";

const theme = { fg: (_color: string, text: string) => text };
const PNG = encodePngRgba(2, 2, new Uint8Array(2 * 2 * 4).fill(200));

const PATH = "assets/target.png";
const SECOND_PATH = "assets/second.png";

/** Fixed visible output for the shared media-label control cleanup contract. */
const MEDIA_LABEL_CASES = [
  { input: "\tTabbed\t title\t", expected: "Tabbed  title" },
  { input: "\nNewline\nlabel\n", expected: "Newline label" },
  { input: "\u001bEscape\u001blabel\u001b", expected: "Escape label" },
  { input: "\u007fDEL\u007flabel\u007f", expected: "DEL label" },
  { input: "\u0085C1\u009flabel\u0085", expected: "C1 label" },
  { input: "left\u0000\u001f\u007f\u0085right", expected: "left    right" },
  { input: "  🧪 emoji  ", expected: "🧪 emoji" },
  { input: "  宽字符 wide  ", expected: "宽字符 wide" },
  { input: " \t\n\u001b\u007f\u0085 ", expected: "" },
] as const;

describe("media label cleanup cases", () => {
  let dir: string;
  let originalCapabilities: ReturnType<typeof getCapabilities>;
  beforeEach(() => {
    originalCapabilities = getCapabilities();
    dir = mkdtempSync(join(tmpdir(), "freepi-media-label-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, PATH), PNG);
    writeFileSync(join(dir, SECOND_PATH), PNG);
    writeFileSync(join(dir, "clip.mp4"), Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
  });
  afterEach(() => {
    setCapabilities(originalCapabilities);
    rmSync(dir, { recursive: true, force: true });
  });

  test("image, video and grid cards clean labels and keep their target paths", () => {
    const makeVideo = (label: string) => createVideoCard({
      cwd: dir, path: "clip.mp4", label, theme,
      execImpl: () => { throw new Error("no decoder"); },
    });
    const renderers = [
      (label: string) => createImageCard({ cwd: dir, path: PATH, label, showImages: false, theme }),
      makeVideo,
      (label: string) => createImageGridCard({ cwd: dir, paths: [PATH, SECOND_PATH], label, showImages: false, theme }),
    ];
    for (const { input, expected } of MEDIA_LABEL_CASES) {
      for (const [index, makeCard] of renderers.entries()) {
        const lines = makeCard(input).render(100);
        const output = lines.join("\n");
        if (expected) expect(output).toContain(expected);
        else expect(output).toContain(index === 0 ? "image" : index === 1 ? "video" : "images");
        expect(lines.every((line) => visibleWidth(line) <= 100)).toBe(true);
        expect(makeCard(input).render(16).every((line) => visibleWidth(line) <= 16)).toBe(true);
      }
    }

    const imageFallback = createImageCard({ cwd: dir, path: PATH, label: " \t\n ", showImages: false, theme }).render(60).join("\n");
    const videoFallback = makeVideo(" \t\n ").render(60).join("\n");
    expect(imageFallback).toContain("image");
    expect(imageFallback).toContain("[Image: assets/target.png]");
    expect(videoFallback).toContain("video");
    expect(videoFallback).toContain("[Video: clip.mp4]");

    const opened: string[] = [];
    const grid = createImageGridCard({ cwd: dir, paths: [PATH, SECOND_PATH], label: "grid", showImages: false, theme, onOpen: (path) => opened.push(path) });
    const gridLines = grid.render(60);
    expect(gridLines.join("\n")).toContain("grid");
    const mouseTarget = grid as unknown as { handleMouse(event: TuiMouseEvent): unknown };
    mouseTarget.handleMouse({ type: "click", button: "left", x: 50, y: 2, screenX: 50, screenY: 2, width: 60, height: gridLines.length, shift: false, alt: false, ctrl: false });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toEndWith(join("assets", "second.png"));
  });

  test("audio and 3D sanitize control characters in synthetic missing paths", () => {
    for (const { input, expected } of MEDIA_LABEL_CASES) {
      const cards = [
        { card: createAudioCard({ cwd: dir, path: input, theme, supportsImages: false }), fallback: "audio" },
        { card: create3dCard({ cwd: dir, path: input, showImages: false, theme }), fallback: "model" },
      ];
      for (const { card, fallback } of cards) {
        const wide = card.render(100);
        expect(wide.join("\n")).toContain(expected || fallback);
        expect(wide.every((line) => visibleWidth(line) <= 100)).toBe(true);
        expect(card.render(16).every((line) => visibleWidth(line) <= 16)).toBe(true);
      }
    }
  });
});
