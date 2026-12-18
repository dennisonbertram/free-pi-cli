// Zero-dependency pure-TS 3D/CAD software rasterizer + terminal contact-sheet card.
// Parses binary/ASCII .stl and Wavefront .obj directly in TypeScript (bounded
// memory/triangle caps) and renders a 2x2 studio-lit contact sheet (Front, Side,
// Top, Isometric) to PNG via image-pixels.ts. Displays in Tier 1 (Kitty/iTerm2),
// Tier 2 (24-bit half-block), and Tier 3 (framed geometry metadata card).
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  Image,
  Text,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { encodePngRgba, renderHalfBlock, type RgbaImage } from "./image-pixels";

export const PREVIEW_3D_TOOL_NAME = "preview_3d_model";

const MAX_3D_BYTES = 25 * 1024 * 1024;
const MAX_TRIANGLES = 250_000;

export interface Mesh3d {
  /** Flat array of 9 floats per triangle: [ax,ay,az, bx,by,bz, cx,cy,cz, ...]. */
  positions: Float32Array;
  triangleCount: number;
  bounds: { min: [number, number, number]; max: [number, number, number] };
  format: "stl-binary" | "stl-ascii" | "obj";
}

function computeBounds(positions: Float32Array): { min: [number, number, number]; max: [number, number, number] } {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  if (
    !Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) || !Number.isFinite(maxY) || !Number.isFinite(maxZ)
  ) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/** Parses binary or ASCII STL buffers into a normalized Mesh3d. */
export function parseStl(buf: Buffer): Mesh3d | null {
  if (buf.length < 15) return null;

  // Binary STL: 80-byte header + uint32 triangle count + 50 bytes per triangle
  if (buf.length >= 84) {
    const triCount = buf.readUInt32LE(80);
    if (triCount > 0 && triCount <= MAX_TRIANGLES && 84 + triCount * 50 === buf.length) {
      const positions = new Float32Array(triCount * 9);
      let out = 0;
      for (let i = 0; i < triCount; i++) {
        const base = 84 + i * 50 + 12; // skip 12-byte normal
        let validTri = true;
        const tri = new Float32Array(9);
        for (let v = 0; v < 9; v++) {
          const val = buf.readFloatLE(base + v * 4);
          if (!Number.isFinite(val)) { validTri = false; break; }
          tri[v] = val;
        }
        if (validTri) {
          positions.set(tri, out);
          out += 9;
        }
      }
      const validCount = out / 9;
      if (validCount === 0) return null;
      const finalPos = validCount === triCount ? positions : positions.subarray(0, out);
      return { positions: finalPos, triangleCount: validCount, bounds: computeBounds(finalPos), format: "stl-binary" };
    }
  }

  // ASCII STL fallback
  const text = buf.toString("utf8");
  if (!/^\s*solid\b/i.test(text)) return null;
  const coords: number[] = [];
  const re = /vertex\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const x = Math.fround(Number(m[1])), y = Math.fround(Number(m[2])), z = Math.fround(Number(m[3]));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    coords.push(x, y, z);
    if (coords.length >= MAX_TRIANGLES * 9) break;
  }
  const triCount = Math.floor(coords.length / 9);
  if (triCount === 0) return null;
  const positions = Float32Array.from(coords.slice(0, triCount * 9));
  return { positions, triangleCount: triCount, bounds: computeBounds(positions), format: "stl-ascii" };
}

/** Parses Wavefront .obj files (v + f, fan-triangulating quads/n-gons). */
export function parseObj(buf: Buffer): Mesh3d | null {
  const text = buf.toString("utf8");
  const verts: number[] = [];
  const tris: number[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    if (tris.length >= MAX_TRIANGLES * 9) break;
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("v ")) {
      const parts = line.split(/\s+/);
      if (parts.length >= 4) {
        const x = Math.fround(Number(parts[1])), y = Math.fround(Number(parts[2])), z = Math.fround(Number(parts[3]));
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          verts.push(x, y, z);
        }
      }
    } else if (line.startsWith("f ")) {
      const parts = line.split(/\s+/).slice(1);
      if (parts.length < 3) continue;
      const vCount = verts.length / 3;
      const idxs: number[] = [];
      for (const tok of parts) {
        const rawIdx = Number(tok.split("/")[0]);
        if (!Number.isInteger(rawIdx) || rawIdx === 0) continue;
        const resolved = rawIdx > 0 ? rawIdx - 1 : vCount + rawIdx;
        if (resolved >= 0 && resolved < vCount) idxs.push(resolved);
      }
      for (let i = 1; i + 1 < idxs.length; i++) {
        if (tris.length >= MAX_TRIANGLES * 9) break;
        const a = idxs[0]! * 3, b = idxs[i]! * 3, c = idxs[i + 1]! * 3;
        tris.push(
          verts[a]!, verts[a + 1]!, verts[a + 2]!,
          verts[b]!, verts[b + 1]!, verts[b + 2]!,
          verts[c]!, verts[c + 1]!, verts[c + 2]!,
        );
      }
    }
  }

  const triangleCount = Math.floor(tris.length / 9);
  if (triangleCount === 0) return null;
  const positions = Float32Array.from(tris);
  return { positions, triangleCount, bounds: computeBounds(positions), format: "obj" };
}

export interface CameraAngles {
  yaw: number;   // radians around Y
  pitch: number; // radians around X
}

/**
 * Software-rasterizes `mesh` into an RGBA image from `(yaw, pitch)` with a
 * Z-buffer and studio directional + rim lighting.
 */
export function rasterizeMesh(
  mesh: Mesh3d,
  rawWidth: number,
  rawHeight: number,
  cam: CameraAngles,
  bg: readonly [number, number, number] = [24, 24, 27],
): RgbaImage {
  const width = Math.max(1, Math.min(2048, Number.isFinite(rawWidth) ? Math.floor(rawWidth) : 160));
  const height = Math.max(1, Math.min(2048, Number.isFinite(rawHeight) ? Math.floor(rawHeight) : 120));
  const rgba = new Uint8Array(width * height * 4);
  const zbuf = new Float32Array(width * height);
  zbuf.fill(-Infinity);

  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bg[0]; rgba[i + 1] = bg[1]; rgba[i + 2] = bg[2]; rgba[i + 3] = 255;
  }

  const yaw = Number.isFinite(cam.yaw) ? cam.yaw : 0;
  const pitch = Number.isFinite(cam.pitch) ? cam.pitch : 0;
  const cx = (mesh.bounds.min[0] + mesh.bounds.max[0]) * 0.5;
  const cy = (mesh.bounds.min[1] + mesh.bounds.max[1]) * 0.5;
  const cz = (mesh.bounds.min[2] + mesh.bounds.max[2]) * 0.5;
  const dx = mesh.bounds.max[0] - mesh.bounds.min[0];
  const dy = mesh.bounds.max[1] - mesh.bounds.min[1];
  const dz = mesh.bounds.max[2] - mesh.bounds.min[2];
  const radius = Math.max(1e-6, Math.hypot(dx, dy, dz) * 0.5);
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz) || !Number.isFinite(radius)) {
    return { width, height, rgba };
  }

  const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
  const cpitch = Math.cos(pitch), spitch = Math.sin(pitch);
  const scale = Math.min(width, height) * 0.44;
  const halfW = width * 0.5;
  const halfH = height * 0.5;

  // Light direction (top-right-front)
  const lx = 0.45, ly = 0.7, lz = 0.55;
  const llen = Math.hypot(lx, ly, lz);
  const nlx = lx / llen, nly = ly / llen, nlz = lz / llen;

  const transform = (x: number, y: number, z: number): [number, number, number] => {
    const nx = (x - cx) / radius;
    const ny = (y - cy) / radius;
    const nz = (z - cz) / radius;
    const rx = nx * cyaw + nz * syaw;
    const rz1 = -nx * syaw + nz * cyaw;
    const ry = ny * cpitch - rz1 * spitch;
    const rz = ny * spitch + rz1 * cpitch;
    return [rx, ry, rz];
  };

  const pos = mesh.positions;
  let pixelBudget = width * height * 128;
  for (let t = 0; t < mesh.triangleCount; t++) {
    const o = t * 9;
    const [ax, ay, az] = transform(pos[o]!, pos[o + 1]!, pos[o + 2]!);
    const [bx, by, bz] = transform(pos[o + 3]!, pos[o + 4]!, pos[o + 5]!);
    const [cx3, cy3, cz3] = transform(pos[o + 6]!, pos[o + 7]!, pos[o + 8]!);
    if (
      !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
      !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz) ||
      !Number.isFinite(cx3) || !Number.isFinite(cy3) || !Number.isFinite(cz3)
    ) continue;

    // Face normal in camera space
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx3 - ax, vy = cy3 - ay, vz = cz3 - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const nlen = Math.hypot(nx, ny, nz);
    if (nlen < 1e-8) continue;
    const fnx = nx / nlen, fny = ny / nlen, fnz = nz / nlen;

    // Two-sided Lambert + cool CAD metallic tint + subtle rim
    const ndl = Math.abs(fnx * nlx + fny * nly + fnz * nlz);
    const rim = Math.pow(1 - Math.abs(fnz), 2) * 0.18;
    const shade = Math.min(1, 0.22 + ndl * 0.72 + rim);
    const r = Math.round(shade * 158 + 20);
    const g = Math.round(shade * 188 + 24);
    const b = Math.round(shade * 230 + 25);

    // Screen-space coords
    const sx0 = halfW + ax * scale, sy0 = halfH - ay * scale;
    const sx1 = halfW + bx * scale, sy1 = halfH - by * scale;
    const sx2 = halfW + cx3 * scale, sy2 = halfH - cy3 * scale;

    const minX = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
    const minY = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(sy0, sy1, sy2)));
    if (maxX < minX || maxY < minY) continue;
    pixelBudget -= (maxX - minX + 1) * (maxY - minY + 1);
    if (pixelBudget <= 0) break;

    const denom = (sy1 - sy2) * (sx0 - sx2) + (sx2 - sx1) * (sy0 - sy2);
    if (Math.abs(denom) < 1e-5) continue;
    const invDenom = 1 / denom;

    for (let py = minY; py <= maxY; py++) {
      const fy = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const fx = px + 0.5;
        const w0 = ((sy1 - sy2) * (fx - sx2) + (sx2 - sx1) * (fy - sy2)) * invDenom;
        const w1 = ((sy2 - sy0) * (fx - sx2) + (sx0 - sx2) * (fy - sy2)) * invDenom;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * az + w1 * bz + w2 * cz3;
        const pIdx = py * width + px;
        if (z > zbuf[pIdx]!) {
          zbuf[pIdx] = z;
          const cIdx = pIdx * 4;
          rgba[cIdx] = r; rgba[cIdx + 1] = g; rgba[cIdx + 2] = b; rgba[cIdx + 3] = 255;
        }
      }
    }
  }

  return { width, height, rgba };
}

const CONTACT_VIEWS: readonly CameraAngles[] = [
  { yaw: 0, pitch: 0 },                   // Front
  { yaw: Math.PI / 2, pitch: 0 },         // Side
  { yaw: 0, pitch: -Math.PI / 2 },        // Top
  { yaw: Math.PI / 4, pitch: -0.55 },     // Isometric 3/4
];

/** Renders a 2x2 studio contact sheet (Front, Side, Top, Isometric) into a single PNG. */
export function render3dContactSheet(
  mesh: Mesh3d,
  opts: { panelWidth?: number; panelHeight?: number; gap?: number } = {},
): RgbaImage & { png: Buffer } {
  const pw = Math.max(48, Math.min(1024, Number.isFinite(opts.panelWidth) ? Math.floor(opts.panelWidth!) : 180));
  const ph = Math.max(48, Math.min(1024, Number.isFinite(opts.panelHeight) ? Math.floor(opts.panelHeight!) : 140));
  const gap = Math.max(0, Math.min(128, Number.isFinite(opts.gap) ? Math.floor(opts.gap!) : 10));
  const outW = pw * 2 + gap;
  const outH = ph * 2 + gap;
  const out = new Uint8Array(outW * outH * 4);
  const bg = [24, 24, 27, 255] as const;
  const border = [63, 63, 70, 255] as const;

  for (let i = 0; i < out.length; i += 4) {
    out[i] = bg[0]; out[i + 1] = bg[1]; out[i + 2] = bg[2]; out[i + 3] = bg[3];
  }

  CONTACT_VIEWS.forEach((cam, idx) => {
    const view = rasterizeMesh(mesh, pw - 2, ph - 2, cam);
    const ox = (idx % 2) * (pw + gap);
    const oy = Math.floor(idx / 2) * (ph + gap);

    for (let x = ox; x < ox + pw; x++) {
      for (const y of [oy, oy + ph - 1]) {
        const p = (y * outW + x) * 4;
        out[p] = border[0]; out[p + 1] = border[1]; out[p + 2] = border[2]; out[p + 3] = border[3];
      }
    }
    for (let y = oy; y < oy + ph; y++) {
      for (const x of [ox, ox + pw - 1]) {
        const p = (y * outW + x) * 4;
        out[p] = border[0]; out[p + 1] = border[1]; out[p + 2] = border[2]; out[p + 3] = border[3];
      }
    }
    for (let y = 0; y < view.height; y++) {
      const srcRow = view.rgba.subarray(y * view.width * 4, (y + 1) * view.width * 4);
      out.set(srcRow, ((oy + 1 + y) * outW + (ox + 1)) * 4);
    }
  });

  return { width: outW, height: outH, rgba: out, png: encodePngRgba(outW, outH, out) };
}

function isOutside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

/** Loads and parses a vetted local .stl or .obj file inside `cwd` (O_NONBLOCK safe). */
export function loadLocalMesh(cwd: string, filePath: string): { ok: true; mesh: Mesh3d; realPath: string } | { ok: false; reason: string } {
  let fd: number | undefined;
  try {
    const rawRoot = resolve(cwd);
    const realRoot = realpathSync(rawRoot);
    const candidate = resolve(rawRoot, filePath);
    if (isOutside(rawRoot, candidate) && isOutside(realRoot, candidate)) {
      return { ok: false, reason: "outside_allowed_roots" };
    }
    if (!statSync(candidate).isFile()) return { ok: false, reason: "not_a_file" };
    fd = openSync(candidate, constants.O_RDONLY | constants.O_NONBLOCK);
    const realPath = realpathSync(candidate);
    if (isOutside(realRoot, realPath)) return { ok: false, reason: "outside_allowed_roots" };
    const st = fstatSync(fd);
    const at = statSync(realPath);
    if (st.dev !== at.dev || st.ino !== at.ino || !st.isFile() || st.size === 0 || st.size > MAX_3D_BYTES) {
      return { ok: false, reason: "size_out_of_bounds" };
    }
    const data = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, data, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    const ext = extname(realPath).toLowerCase();
    const slice = data.subarray(0, off);
    const mesh = ext === ".stl" ? parseStl(slice) : ext === ".obj" ? parseObj(slice) : null;
    if (!mesh) return { ok: false, reason: "unsupported_or_invalid_mesh" };
    return { ok: true, mesh, realPath };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function padLine(text: string, innerWidth: number): string {
  const w = visibleWidth(text);
  return w >= innerWidth ? text : `${text}${" ".repeat(innerWidth - w)}`;
}

export interface ThreeDCardOptions {
  cwd: string;
  path: string;
  showImages?: boolean;
  maxWidthCells?: number;
  maxHeightCells?: number;
  theme: { fg: (color: "border" | "muted" | "toolOutput", text: string) => string };
}

function sanitizeLabel(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

/** Framed terminal card for .stl / .obj 3D models (Kitty -> half-block -> metadata). */
export function create3dCard(opts: ThreeDCardOptions): Component {
  const loaded = loadLocalMesh(opts.cwd, opts.path);
  const safePath = sanitizeLabel(opts.path);
  const label = sanitizeLabel(basename(opts.path)) || "model";
  const caps = getCapabilities();
  const wantImages = opts.showImages ?? true;
  const maxW = opts.maxWidthCells ?? 56;
  const maxH = opts.maxHeightCells ?? 18;

  const sheet = loaded.ok && wantImages && (caps.images || caps.trueColor) ? render3dContactSheet(loaded.mesh) : undefined;
  let inlineImg: Image | undefined;
  if (sheet && caps.images) {
    inlineImg = new Image(
      sheet.png.toString("base64"),
      "image/png",
      { fallbackColor: (s) => opts.theme.fg("muted", s) },
      { maxWidthCells: maxW, maxHeightCells: maxH },
    );
  }

  const metaLine = loaded.ok
    ? `${loaded.mesh.format.toUpperCase()} · ${loaded.mesh.triangleCount.toLocaleString()} tris · ${(loaded.mesh.bounds.max[0] - loaded.mesh.bounds.min[0]).toFixed(1)}×${(loaded.mesh.bounds.max[1] - loaded.mesh.bounds.min[1]).toFixed(1)}×${(loaded.mesh.bounds.max[2] - loaded.mesh.bounds.min[2]).toFixed(1)}`
    : safePath;

  let lastTermKey = "";
  return {
    render(width: number): string[] {
      if (width <= 0) return [];
      if (width < 8) return [truncateToWidth(label, width, "…")];
      const capBoxW = Math.min(width, maxW + 4);
      const capInnerW = Math.max(4, capBoxW - 4);
      const border = (s: string) => opts.theme.fg("border", s);
      const dim = (s: string) => opts.theme.fg("muted", s);

      const chrome = (boxW: number) => {
        const innerW = Math.max(4, boxW - 4);
        const title = truncateToWidth(label, Math.max(1, innerW - 2), "…").replace(/\x1b\[0m/g, "");
        const topFill = Math.max(0, boxW - 5 - visibleWidth(title));
        const top = `${border("╭─ ")}${border(title)}${border(` ${"─".repeat(topFill)}╮`)}`;
        const footer = truncateToWidth(metaLine, innerW, "…").replace(/\x1b\[0m/g, "");
        const bottom = border(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`);
        return { innerW, top, footer, bottom };
      };
      const footerMinW = Math.min(capBoxW, visibleWidth(metaLine) + 4);

      if (inlineImg) {
        const termKey = `${width}x${process.stdout.rows ?? 0}x${process.stdout.columns ?? 0}`;
        if (lastTermKey !== "" && lastTermKey !== termKey) {
          inlineImg.invalidate();
        }
        lastTermKey = termKey;
        // Leave Kitty/iTerm2 empty reserved rows ("") untouched so pi-tui's
        // TuiMainScreen.getKittyImageReservedRows preserves all image rows cleanly.
        // Center row 0 horizontally with plain leading spaces (safe for pi-tui width math).
        const imgLines = inlineImg.render(capInnerW);
        const first = imgLines[0] ?? "";
        const m = caps.images === "kitty" && first.includes("\x1b_G") ? /,c=(\d+)/.exec(first) : null;
        const imgCols = m ? Number(m[1]) : capInnerW;
        const boxW = m ? Math.max(Math.min(capBoxW, Math.max(30, footerMinW)), Math.min(capBoxW, imgCols + 4)) : capBoxW;
        const { innerW, top, footer, bottom } = chrome(boxW);
        const padLeft = m ? Math.max(0, Math.floor((boxW - imgCols) / 2)) : 0;
        const centeredLines =
          padLeft > 0 && imgLines.length > 0
            ? [`${" ".repeat(padLeft)}${imgLines[0]!}`, ...imgLines.slice(1)]
            : imgLines;
        return [top, ...centeredLines, `${border("│")} ${padLine(dim(footer), innerW)} ${border("│")}`, bottom];
      }

      if (sheet && caps.trueColor) {
        const hb = renderHalfBlock(sheet, capInnerW, Math.min(maxH, 14));
        const hbW = hb[0] ? visibleWidth(hb[0]) : capInnerW;
        const boxW = Math.max(Math.min(capBoxW, Math.max(30, footerMinW)), Math.min(capBoxW, hbW + 4));
        const { innerW, top, footer, bottom } = chrome(boxW);
        const padLeft = Math.max(0, Math.floor((innerW - hbW) / 2));
        return [
          top,
          ...hb.map((l) => `${border("│")} ${" ".repeat(padLeft)}${padLine(l, innerW - padLeft)} ${border("│")}`),
          `${border("│")} ${padLine(dim(footer), innerW)} ${border("│")}`,
          bottom,
        ];
      }

      const { innerW, top, footer, bottom } = chrome(capBoxW);
      const fb = truncateToWidth(`[3D Model: ${safePath}]`, innerW, "…");
      return [
        top,
        `${border("│")} ${padLine(opts.theme.fg("toolOutput", fb), innerW)} ${border("│")}`,
        `${border("│")} ${padLine(dim(footer), innerW)} ${border("│")}`,
        bottom,
      ];
    },
    invalidate(): void {
      lastTermKey = "";
      inlineImg?.invalidate();
    },
  };
}

export function render3dResult(
  res: { content: Array<{ type: string; text?: string }>; details?: unknown },
  ctx: { cwd: string; showImages: boolean; state: any },
  theme: { fg: (c: any, s: string) => string },
) {
  const d = res.details as { ok?: boolean; path?: string } | undefined;
  const text = res.content.find((c) => c.type === "text")?.text ?? "";
  const textBlock = new Text(theme.fg("toolOutput", text), 0, 0);
  let card: Component | undefined;
  if (d?.ok && typeof d.path === "string" && (ctx.showImages || getCapabilities().trueColor)) {
    try {
      const st = ctx.state as { path?: string; card?: Component };
      if (st.path !== d.path) {
        st.path = d.path;
        st.card = create3dCard({ cwd: ctx.cwd, path: d.path, showImages: ctx.showImages, theme });
      }
      card = st.card;
    } catch { /* unreadable mesh: text only */ }
  }
  return {
    card,
    render: (width: number) => (card ? [...textBlock.render(width), "", ...card.render(width)] : textBlock.render(width)),
    handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => card?.handleMouse?.(event),
    invalidate: () => {
      textBlock.invalidate();
      card?.invalidate();
    },
  };
}

const PREVIEW_3D_GUIDELINES = [
  "When the user asks to create or inspect a 3D or CAD model, write a clean .obj or .stl mesh (e.g. using a short stdlib-only Python or Node script — no need to install heavy CAD packages unless the user explicitly asks for STEP/B-rep) and call preview_3d_model on the saved file so it renders a 2x2 studio-lit contact sheet (Front / Side / Top / Isometric) right inside the terminal.",
];

export function createPreview3dToolExtension(): InlineExtension {
  return {
    name: "free-pi-preview-3d",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: PREVIEW_3D_TOOL_NAME,
        label: "Preview 3D Model",
        description:
          "Render a local .stl or .obj 3D/CAD mesh inside the terminal as a 2x2 studio-lit contact sheet (Front, Side, Top, Isometric) with triangle count and bounding-box dimensions.",
        promptSnippet: "Render a local .stl or .obj 3D/CAD model inline in the terminal (2x2 Front/Side/Top/Iso views)",
        promptGuidelines: PREVIEW_3D_GUIDELINES,
        parameters: Type.Object({
          path: Type.String({ minLength: 1, description: "Relative path to a .stl or .obj file inside the project" }),
        }),
        async execute(_id, params, _signal, _onUpdate, ctx) {
          const cwd = ctx?.cwd ?? process.cwd();
          const loaded = loadLocalMesh(cwd, params.path);
          if (!loaded.ok) {
            return {
              content: [{ type: "text" as const, text: `Could not preview 3D model ${params.path}: ${loaded.reason}` }],
              details: { ok: false, path: params.path, reason: loaded.reason },
            };
          }
          const { mesh } = loaded;
          const dx = (mesh.bounds.max[0] - mesh.bounds.min[0]).toFixed(2);
          const dy = (mesh.bounds.max[1] - mesh.bounds.min[1]).toFixed(2);
          const dz = (mesh.bounds.max[2] - mesh.bounds.min[2]).toFixed(2);
          return {
            content: [
              {
                type: "text" as const,
                text: `Rendered ${params.path} (${mesh.format.toUpperCase()}, ${mesh.triangleCount.toLocaleString()} tris, bounds ${dx}×${dy}×${dz}).`,
              },
            ],
            details: { ok: true, path: params.path, format: mesh.format, triangleCount: mesh.triangleCount, bounds: mesh.bounds },
          };
        },
        renderResult(result, _options, theme, context) {
          return render3dResult(
            result as { content: Array<{ type: string; text?: string }>; details?: unknown },
            { cwd: context.cwd, showImages: context.showImages, state: context.state },
            theme,
          );
        },
      });
    },
  };
}
