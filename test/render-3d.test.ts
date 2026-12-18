import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCapabilities, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { decodePngSync } from "../src/image-pixels";
import {
  create3dCard,
  createPreview3dToolExtension,
  loadLocalMesh,
  parseObj,
  parseStl,
  PREVIEW_3D_TOOL_NAME,
  render3dContactSheet,
  render3dResult,
  render3dViewport,
} from "../src/render-3d";

const theme = { fg: (_c: "border" | "muted" | "toolOutput", s: string) => s };

const UNIT_CUBE_OBJ = `
# Simple unit cube
v -1 -1 -1
v  1 -1 -1
v  1  1 -1
v -1  1 -1
v -1 -1  1
v  1 -1  1
v  1  1  1
v -1  1  1
f 1 2 3 4
f 5 6 7 8
f 1 2 6 5
f 2 3 7 6
f 3 4 8 7
f 4 1 5 8
`;

function makeBinaryStlTriangle(): Buffer {
  const buf = Buffer.alloc(84 + 50);
  buf.writeUInt32LE(1, 80);
  // 3 vertices at offset 84+12
  const verts = [0, 0, 0, 10, 0, 0, 5, 10, 5];
  verts.forEach((v, i) => buf.writeFloatLE(v, 96 + i * 4));
  return buf;
}

describe("render-3d (pure-TS STL/OBJ rasterizer & card)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "freepi-3d-"));
    writeFileSync(join(dir, "cube.obj"), UNIT_CUBE_OBJ);
    writeFileSync(join(dir, "part.stl"), makeBinaryStlTriangle());
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
  });

  test("parseObj triangulates quads and computes exact bounds", () => {
    const mesh = parseObj(Buffer.from(UNIT_CUBE_OBJ));
    expect(mesh).not.toBeNull();
    expect(mesh!.format).toBe("obj");
    expect(mesh!.triangleCount).toBe(12);
    expect(mesh!.bounds).toEqual({ min: [-1, -1, -1], max: [1, 1, 1] });
  });

  test("parseStl parses both binary and ASCII STL", () => {
    const bin = parseStl(makeBinaryStlTriangle());
    expect(bin?.format).toBe("stl-binary");
    expect(bin?.triangleCount).toBe(1);

    const ascii = parseStl(Buffer.from(`
solid tri
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 1 0 0
      vertex 0 1 0
    endloop
  endfacet
endsolid tri
`));
    expect(ascii?.format).toBe("stl-ascii");
    expect(ascii?.triangleCount).toBe(1);
  });

  test("render3dContactSheet produces a valid decodable 2x2 PNG", () => {
    const mesh = parseObj(Buffer.from(UNIT_CUBE_OBJ))!;
    const sheet = render3dContactSheet(mesh, { panelWidth: 80, panelHeight: 60, gap: 6 });
    expect(sheet.width).toBe(166);
    expect(sheet.height).toBe(126);
    const reparsed = decodePngSync(sheet.png);
    expect(reparsed?.width).toBe(166);
    expect(reparsed?.height).toBe(126);
  });

  test("loadLocalMesh blocks path escapes outside cwd", () => {
    expect(loadLocalMesh(dir, "../../etc/passwd")).toEqual({ ok: false, reason: "outside_allowed_roots" });
    expect(loadLocalMesh(dir, "cube.obj").ok).toBe(true);
  });

  test("create3dCard renders Kitty, truecolor half-block, and basic metadata tiers cleanly", () => {
    // Tier 1: Kitty
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    const kCard = create3dCard({ cwd: dir, path: "cube.obj", theme });
    const kOut = kCard.render(60).join("\n");
    expect(kOut).toContain("\x1b_G");
    expect(kOut).toContain("12 tris");

    // Tier 2: Half-block
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    const hCard = create3dCard({ cwd: dir, path: "cube.obj", theme });
    const hLines = hCard.render(60);
    expect(hLines.join("\n")).toContain("▀");
    const boxW = visibleWidth(hLines[0]!);
    for (const l of hLines) expect(visibleWidth(l)).toBe(boxW);

    // Tier 3: Basic metadata fallback + narrow width guard (< 12 cols never overflows)
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    const tCard = create3dCard({ cwd: dir, path: "part.stl", theme });
    const tLines = tCard.render(50);
    expect(tLines.join("\n")).toContain("[3D Model: part.stl]");
    expect(tLines.join("\n")).toContain("STL-BINARY · 1 tris");
    for (const w of [6, 10]) {
      for (const l of tCard.render(w)) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
    }
  });

  test("render3dViewport draws rounded dark CAD viewport with wireframe and rotates with camera", () => {
    const mesh = parseObj(Buffer.from(UNIT_CUBE_OBJ))!;
    const a = render3dViewport(mesh, { yaw: 0.4, pitch: -0.35 }, { width: 220, height: 140 });
    const b = render3dViewport(mesh, { yaw: 1.4, pitch: -0.6 }, { width: 220, height: 140 });
    const decA = decodePngSync(a.png);
    const decB = decodePngSync(b.png);
    expect(decA).not.toBeNull();
    expect(decB).not.toBeNull();
    // Top-left corner is transparent (rounded border mask)
    expect(decA!.rgba[3]).toBe(0);
    // Rotating camera changes pixels
    expect(Buffer.compare(Buffer.from(decA!.rgba), Buffer.from(decB!.rgba))).not.toBe(0);
  });

  test("create3dCard supports live drag-to-turn rotation without firing onOpen", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    const opened: string[] = [];
    const card = create3dCard({
      cwd: dir,
      path: "cube.obj",
      theme,
      onOpen: (p) => opened.push(p),
    });

    const before = card.render(60).join("\n");
    expect(before).toContain("cube.obj");
    expect(before).toContain("done");
    expect(before).toContain("drag to turn");
    expect(before).not.toContain("╭─");

    const mouseTarget = card as unknown as { handleMouse(e: TuiMouseEvent): { handled?: boolean; render?: boolean } | undefined };
    const baseEv = { button: "left" as const, screenX: 10, screenY: 5, width: 60, height: 14, shift: false, alt: false, ctrl: false };

    mouseTarget.handleMouse({ ...baseEv, type: "press", x: 10, y: 5 });
    const dragRes = mouseTarget.handleMouse({ ...baseEv, type: "drag", x: 22, y: 8 });
    expect(dragRes).toEqual({ handled: true, render: true });
    mouseTarget.handleMouse({ ...baseEv, type: "release", x: 22, y: 8 });
    mouseTarget.handleMouse({ ...baseEv, type: "click", x: 22, y: 8 });
    expect(opened).toEqual([]);

    const after = card.render(60).join("\n");
    expect(after).not.toBe(before);

    // Plain click without dragging triggers onOpen
    mouseTarget.handleMouse({ ...baseEv, type: "press", x: 10, y: 5 });
    mouseTarget.handleMouse({ ...baseEv, type: "release", x: 10, y: 5 });
    mouseTarget.handleMouse({ ...baseEv, type: "click", x: 10, y: 5 });
    expect(opened.length).toBe(1);
  });

  test("rejects NaN / Float32-overflow (1e40) coordinates cleanly", () => {
    const badObj = parseObj(Buffer.from("v 1e40 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\n"));
    expect(badObj).toBeNull();
  });

  test("preview_3d_model tool executes on local mesh and hands off inline 3D card", async () => {
    const tools: Record<string, any> = {};
    const ext = createPreview3dToolExtension();
    (typeof ext === "function" ? ext : ext.factory)({ registerTool: (t: any) => (tools[t.name] = t) } as any);
    expect(tools[PREVIEW_3D_TOOL_NAME]).toBeDefined();

    const res = await tools[PREVIEW_3D_TOOL_NAME].execute("call-1", { path: "cube.obj" }, undefined, undefined, { cwd: dir });
    expect(res.details.ok).toBe(true);
    expect(res.details.triangleCount).toBe(12);
    expect(res.content[0].text).toContain("cube.obj");

    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    const rendered = render3dResult(res, { cwd: dir, showImages: true, state: {} }, theme);
    expect(rendered.card).toBeDefined();
    expect(rendered.render(56).join("\n")).toContain("▀");
  });
});
