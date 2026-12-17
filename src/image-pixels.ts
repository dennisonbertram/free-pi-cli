// Pure-TypeScript, zero-dependency PNG encoder/decoder and 24-bit truecolor
// Unicode half-block ("▀") terminal renderer. Shared by image-card.ts,
// image-grid.ts, and 3D/CAD terminal rendering.
import { deflateSync, inflateSync } from "node:zlib";

export interface RgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

/** Encodes raw RGBA pixels into a valid 8-bit RGBA PNG buffer using node:zlib. */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    throw new Error("Invalid RGBA dimensions");
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Synchronous pure-TS decoder for non-interlaced 8-bit PNGs (grayscale, RGB, RGBA).
 * Returns null for unsupported PNG variants or non-PNG buffers.
 */
export function decodePngSync(buf: Buffer): RgbaImage | null {
  if (buf.length < 33) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) return null;
    if (type === "IHDR" && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      interlace = buf[dataStart + 12]!;
    } else if (type === "IDAT") {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;
  if (bitDepth !== 8 || interlace !== 0) return null;
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 0;
  if (bpp === 0 || idatParts.length === 0) return null;

  const stride = width * bpp;
  const expectedBytes = (stride + 1) * height;
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: expectedBytes });
  } catch {
    return null;
  }

  if (inflated.length < expectedBytes) return null;
  const recon = new Uint8Array(stride * height);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]!;
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = inflated[srcOff + x]!;
      const a = x >= bpp ? recon[dstOff + x - bpp]! : 0;
      const b = y > 0 ? recon[dstOff - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? recon[dstOff - stride + x - bpp]! : 0;
      let val = rawByte;
      if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) return null;
      recon[dstOff + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (bpp === 4) {
    rgba.set(recon);
  } else if (bpp === 3) {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]!;
      rgba[j + 1] = recon[i + 1]!;
      rgba[j + 2] = recon[i + 2]!;
      rgba[j + 3] = 255;
    }
  } else if (bpp === 2) {
    for (let i = 0, j = 0; i < recon.length; i += 2, j += 4) {
      const g = recon[i]!;
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = recon[i + 1]!;
    }
  } else {
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const g = recon[i]!;
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = 255;
    }
  }
  return { width, height, rgba };
}

/**
 * Downsamples an RGBA image and renders it as 24-bit ANSI truecolor half-block ("▀") lines.
 * Each terminal row encodes 2 vertical pixel rows (top = foreground, bottom = background).
 */
export function renderHalfBlock(
  img: RgbaImage,
  maxCols: number,
  maxRows: number,
  bgRgb: readonly [number, number, number] = [24, 24, 27],
): string[] {
  const colsLimit = Math.max(2, Math.floor(maxCols));
  const rowsLimit = Math.max(1, Math.floor(maxRows));
  const aspect = img.width / Math.max(1, img.height);
  let targetW = colsLimit;
  let targetH = Math.max(2, Math.round(targetW / aspect));
  if (targetH > rowsLimit * 2) {
    targetH = rowsLimit * 2;
    targetW = Math.max(2, Math.min(colsLimit, Math.round(targetH * aspect)));
  }
  if (targetH % 2 !== 0) targetH += 1;

  const sample = (px: number, py: number): [number, number, number] => {
    const x0 = Math.floor((px * img.width) / targetW);
    const x1 = Math.max(x0 + 1, Math.floor(((px + 1) * img.width) / targetW));
    const y0 = Math.floor((py * img.height) / targetH);
    const y1 = Math.max(y0 + 1, Math.floor(((py + 1) * img.height) / targetH));
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < Math.min(y1, img.height); y++) {
      for (let x = x0; x < Math.min(x1, img.width); x++) {
        const idx = (y * img.width + x) * 4;
        const a = img.rgba[idx + 3]! / 255;
        r += img.rgba[idx]! * a + bgRgb[0] * (1 - a);
        g += img.rgba[idx + 1]! * a + bgRgb[1] * (1 - a);
        b += img.rgba[idx + 2]! * a + bgRgb[2] * (1 - a);
        n++;
      }
    }
    if (n === 0) return [bgRgb[0], bgRgb[1], bgRgb[2]];
    return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
  };

  const lines: string[] = [];
  for (let py = 0; py < targetH; py += 2) {
    let line = "";
    for (let px = 0; px < targetW; px++) {
      const [tr, tg, tb] = sample(px, py);
      const [br, bg, bb] = sample(px, py + 1);
      line += `\x1b[38;2;${tr};${tg};${tb};48;2;${br};${bg};${bb}m▀`;
    }
    line += "\x1b[0m";
    lines.push(line);
  }
  return lines;
}

/**
 * Returns a copy of `img` with smooth anti-aliased rounded corners (alpha masked).
 * Only touches pixels in the 4 corner squares (`radiusPx × radiusPx`), so it runs in <1ms.
 */
export function applyRoundedCorners(img: RgbaImage, radiusPx: number): RgbaImage {
  const r = Math.max(0, Math.min(Math.floor(radiusPx), Math.floor(Math.min(img.width, img.height) / 2)));
  const out = new Uint8Array(img.rgba);
  if (r <= 0) return { width: img.width, height: img.height, rgba: out };

  const w = img.width;
  const h = img.height;
  const r2 = r * r;
  // 4x4 subpixel supersampling in each corner square for crisp anti-aliased edges
  const samples = [0.125, 0.375, 0.625, 0.875] as const;

  const maskCorner = (px: number, py: number, cx: number, cy: number) => {
    let inside = 0;
    for (const sy of samples) {
      const dy = py + sy - cy;
      for (const sx of samples) {
        const dx = px + sx - cx;
        if (dx * dx + dy * dy <= r2) inside++;
      }
    }
    const cov = inside / 16;
    const idx = (py * w + px) * 4 + 3;
    out[idx] = Math.round(out[idx]! * cov);
  };

  for (let y = 0; y < r; y++) {
    for (let x = 0; x < r; x++) {
      maskCorner(x, y, r, r); // top-left
      maskCorner(w - 1 - x, y, w - r, r); // top-right
      maskCorner(x, h - 1 - y, r, h - r); // bottom-left
      maskCorner(w - 1 - x, h - 1 - y, w - r, h - r); // bottom-right
    }
  }
  return { width: w, height: h, rgba: out };
}

/**
 * Draws a subtle 1px anti-aliased rounded rectangle border onto a copy of `img`
 * and alpha-masks outside the rounded corners. Used for dark capsules & 3D viewports.
 */
export function drawRoundedBorder(
  img: RgbaImage,
  radiusPx: number,
  borderRgba: readonly [number, number, number, number] = [48, 48, 66, 255],
): RgbaImage {
  const w = img.width;
  const h = img.height;
  const r = Math.max(1, Math.min(Math.floor(radiusPx), Math.floor(Math.min(w, h) / 2)));
  const out = new Uint8Array(img.rgba);
  const [br, bg, bb, ba] = borderRgba;
  const bAlpha = ba / 255;

  const blend = (px: number, py: number, cov: number) => {
    const idx = (py * w + px) * 4;
    const a = cov * bAlpha;
    out[idx] = Math.round(br * a + out[idx]! * (1 - a));
    out[idx + 1] = Math.round(bg * a + out[idx + 1]! * (1 - a));
    out[idx + 2] = Math.round(bb * a + out[idx + 2]! * (1 - a));
    out[idx + 3] = Math.min(255, Math.round(out[idx + 3]! + (255 - out[idx + 3]!) * a));
  };

  // Straight edges
  for (let x = r; x < w - r; x++) {
    blend(x, 0, 1);
    blend(x, h - 1, 1);
  }
  for (let y = r; y < h - r; y++) {
    blend(0, y, 1);
    blend(w - 1, y, 1);
  }

  // Anti-aliased corner arcs (ring between r-1 and r)
  const rOuter2 = r * r;
  const rInner2 = (r - 1.15) * (r - 1.15);
  const samples = [0.125, 0.375, 0.625, 0.875] as const;
  const arcCorner = (px: number, py: number, cx: number, cy: number) => {
    let inside = 0;
    let onRing = 0;
    for (const sy of samples) {
      const dy = py + sy - cy;
      for (const sx of samples) {
        const dx = px + sx - cx;
        const d2 = dx * dx + dy * dy;
        if (d2 <= rOuter2) {
          inside++;
          if (d2 >= rInner2) onRing++;
        }
      }
    }
    if (onRing > 0) blend(px, py, onRing / 16);
    const idx = (py * w + px) * 4 + 3;
    out[idx] = Math.round(out[idx]! * (inside / 16));
  };

  for (let y = 0; y < r; y++) {
    for (let x = 0; x < r; x++) {
      arcCorner(x, y, r, r);
      arcCorner(w - 1 - x, y, w - r, r);
      arcCorner(x, h - 1 - y, r, h - r);
      arcCorner(w - 1 - x, h - 1 - y, w - r, h - r);
    }
  }
  return { width: w, height: h, rgba: out };
}
