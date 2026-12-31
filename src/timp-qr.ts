// Compact ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L, Versions 2–4:
// handles up to 78 bytes, ideal for 42-char Ethereum addresses).
// Zero external dependencies; renders scannable Unicode half-block terminal QR codes.

interface QrSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecCodewords: number;
  alignment: number;
}

const QR_SPECS: readonly QrSpec[] = [
  { version: 2, size: 25, dataCodewords: 34, ecCodewords: 10, alignment: 18 },
  { version: 3, size: 29, dataCodewords: 55, ecCodewords: 15, alignment: 22 },
  { version: 4, size: 33, dataCodewords: 80, ecCodewords: 20, alignment: 26 },
];

function gfMul(a: number, b: number): number {
  let x = a & 0xff;
  let y = b & 0xff;
  let res = 0;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) res ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi !== 0) x ^= 0x1d; // x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
    y >>= 1;
  }
  return res;
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const poly = new Uint8Array(ecLen);
  poly[ecLen - 1] = 1;
  let root = 1;
  for (let i = 0; i < ecLen; i++) {
    for (let j = 0; j < ecLen; j++) {
      poly[j] = gfMul(poly[j]!, root);
      if (j + 1 < ecLen) poly[j]! ^= poly[j + 1]!;
    }
    root = gfMul(root, 2);
  }

  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1]!;
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      rem[j]! ^= gfMul(poly[j]!, factor);
    }
  }
  return rem;
}

function pushBits(bits: boolean[], val: number, count: number): void {
  for (let i = count - 1; i >= 0; i--) {
    bits.push(((val >>> i) & 1) !== 0);
  }
}

function buildCodewords(payload: Uint8Array, spec: QrSpec): Uint8Array {
  const bits: boolean[] = [];
  // Byte mode indicator (0100) + 8-bit character count + payload bytes.
  pushBits(bits, 0b0100, 4);
  pushBits(bits, payload.length, 8);
  for (const b of payload) pushBits(bits, b, 8);

  const maxBits = spec.dataCodewords * 8;
  const term = Math.min(4, maxBits - bits.length);
  pushBits(bits, 0, term);
  while (bits.length % 8 !== 0) bits.push(false);

  const data = new Uint8Array(spec.dataCodewords);
  let idx = 0;
  for (let at = 0; at < bits.length; at += 8) {
    let byte = 0;
    for (let i = at; i < at + 8; i++) byte = (byte << 1) | (bits[i] ? 1 : 0);
    data[idx++] = byte;
  }
  let padToggle = false;
  while (idx < spec.dataCodewords) {
    data[idx++] = padToggle ? 0x11 : 0xec;
    padToggle = !padToggle;
  }
  const ec = rsRemainder(data, spec.ecCodewords);
  const out = new Uint8Array(data.length + ec.length);
  out.set(data, 0);
  out.set(ec, data.length);
  return out;
}

class QrGrid {
  readonly size: number;
  readonly modules: Uint8Array;
  readonly isFunction: Uint8Array;

  constructor(size: number, modules?: Uint8Array, isFunction?: Uint8Array) {
    this.size = size;
    this.modules = modules ? new Uint8Array(modules) : new Uint8Array(size * size);
    this.isFunction = isFunction ? new Uint8Array(isFunction) : new Uint8Array(size * size);
  }

  get(x: number, y: number): boolean {
    return this.modules[y * this.size + x] === 1;
  }

  setFunc(x: number, y: number, dark: boolean): void {
    const idx = y * this.size + x;
    this.modules[idx] = dark ? 1 : 0;
    this.isFunction[idx] = 1;
  }

  drawFinder(cx: number, cy: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= this.size || y >= this.size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        this.setFunc(x, y, dist !== 2 && dist !== 4);
      }
    }
  }

  drawAlignment(cx: number, cy: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        this.setFunc(cx + dx, cy + dy, dist !== 1);
      }
    }
  }

  drawFormatBits(mask: number): void {
    // EC Level L = 0b01
    const data = (1 << 3) | (mask & 0x7);
    let rem = data;
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ (((rem >> 9) & 1) * 0x537);
    }
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (k: number): boolean => ((bits >> k) & 1) !== 0;

    const s = this.size;
    for (let i = 0; i < 6; i++) this.setFunc(i, 8, bit(14 - i));
    this.setFunc(7, 8, bit(8));
    this.setFunc(8, 8, bit(7));
    this.setFunc(8, 7, bit(6));
    for (let i = 0; i < 6; i++) this.setFunc(8, 5 - i, bit(5 - i));

    for (let i = 0; i < 7; i++) this.setFunc(8, s - 1 - i, bit(14 - i));
    for (let i = 0; i < 8; i++) this.setFunc(s - 8 + i, 8, bit(7 - i));
  }

  placeCodewords(codewords: Uint8Array): void {
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let col = this.size - 1;
    let upward = true;
    while (col >= 1) {
      if (col === 6) col -= 1;
      for (let step = 0; step < this.size; step++) {
        const y = upward ? this.size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const x = col - dx;
          const idx = y * this.size + x;
          if (!this.isFunction[idx]) {
            const dark =
              bitIdx < totalBits &&
              (((codewords[bitIdx >> 3]! >> (7 - (bitIdx & 7))) & 1) !== 0);
            this.modules[idx] = dark ? 1 : 0;
            bitIdx += 1;
          }
        }
      }
      upward = !upward;
      col -= 2;
    }
  }

  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        const idx = y * this.size + x;
        if (this.isFunction[idx]) continue;
        let invert = false;
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break;
          case 1: invert = y % 2 === 0; break;
          case 2: invert = x % 3 === 0; break;
          case 3: invert = (x + y) % 3 === 0; break;
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        }
        if (invert) this.modules[idx] = this.modules[idx] ? 0 : 1;
      }
    }
  }

  private runPenalty(line: number, across: boolean): number {
    let penalty = 0;
    let runColor = across ? this.get(0, line) : this.get(line, 0);
    let runLen = 1;
    for (let i = 1; i < this.size; i++) {
      const c = across ? this.get(i, line) : this.get(line, i);
      if (c === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = c;
        runLen = 1;
      }
    }
    return penalty;
  }

  penaltyScore(): number {
    let penalty = 0;
    const s = this.size;
    for (let y = 0; y < s; y++) penalty += this.runPenalty(y, true);
    for (let x = 0; x < s; x++) penalty += this.runPenalty(x, false);
    for (let y = 0; y < s - 1; y++) {
      for (let x = 0; x < s - 1; x++) {
        const c = this.get(x, y);
        if (c === this.get(x + 1, y) && c === this.get(x, y + 1) && c === this.get(x + 1, y + 1)) {
          penalty += 3;
        }
      }
    }
    let dark = 0;
    for (const m of this.modules) if (m === 1) dark += 1;
    const total = s * s;
    const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
    penalty += k * 10;
    return penalty;
  }
}

export function qrEncodeMatrix(text: string): { size: number; get: (x: number, y: number) => boolean } {
  const payload = Buffer.from(text, "utf8");
  const spec = QR_SPECS.find((s) => payload.length + 2 <= s.dataCodewords);
  if (!spec) {
    throw new Error("Input too long for built-in QR encoder (max 78 bytes)");
  }

  const codewords = buildCodewords(payload, spec);
  const base = new QrGrid(spec.size);

  for (let i = 0; i < spec.size; i++) {
    base.setFunc(6, i, i % 2 === 0);
    base.setFunc(i, 6, i % 2 === 0);
  }
  base.drawFinder(3, 3);
  base.drawFinder(spec.size - 4, 3);
  base.drawFinder(3, spec.size - 4);
  base.drawAlignment(spec.alignment, spec.alignment);
  base.setFunc(8, 4 * spec.version + 9, true);
  base.drawFormatBits(0);
  base.placeCodewords(codewords);

  let bestMask = 0;
  let bestScore = Number.MAX_SAFE_INTEGER;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = new QrGrid(base.size, base.modules, base.isFunction);
    candidate.applyMask(mask);
    candidate.drawFormatBits(mask);
    const score = candidate.penaltyScore();
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
    }
  }
  base.applyMask(bestMask);
  base.drawFormatBits(bestMask);
  return { size: base.size, get: (x, y) => base.get(x, y) };
}

/**
 * Render a scannable Unicode half-block QR code (inverted for dark terminals:
 * `█` = light/quiet zone, ` ` = dark module, `▀`/`▄` = mixed vertical pair).
 */
export function qrEncodeTerminal(text: string): string {
  const grid = qrEncodeMatrix(text);
  const border = 2;
  const total = grid.size + border * 2;
  const isDark = (x: number, y: number): boolean =>
    x >= border && y >= border && x - border < grid.size && y - border < grid.size && grid.get(x - border, y - border);

  const lines: string[] = [];
  for (let y = 0; y < total; y += 2) {
    let row = "";
    for (let x = 0; x < total; x++) {
      const topDark = isDark(x, y);
      const botDark = y + 1 < total && isDark(x, y + 1);
      if (topDark) row += botDark ? " " : "▄";
      else row += botDark ? "▀" : "█";
    }
    lines.push(row);
  }
  return lines.join("\n");
}
