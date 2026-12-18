// MP4/MOV clip duration for billing, parsed from the ISO-BMFF box structure itself —
// the client is untrusted, so nothing about the file's length is taken on faith.
//
// The billed duration is the MAXIMUM of the movie header (moov/mvhd) and every track
// header (trak/mdia/mdhd): a crafted file could declare a short mvhd over a long video
// track, so the first value alone is never enough. Both header versions are read
// (v0 = 32-bit creation/duration fields, v1 = 64-bit).
//
// A clip is refused (null) when:
//  - there is no moov box, or any box along the walked path is truncated or claims
//    more bytes than the file holds;
//  - any track's mdia lacks a parseable hdlr or mdhd, or any header's timescale is 0
//    (a value we cannot turn into seconds is a value we cannot price);
//  - no track declares the 'vide' handler type (the container is not a video clip);
//  - the maximum duration found is zero.

export interface Mp4Duration {
  /** Duration as a rational number of seconds (num/den), reduced. */
  num: bigint;
  den: bigint;
}

const u32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o).getUint32(0);
const u64 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o).getBigUint64(0);
const type = (b: Uint8Array, o: number) => Buffer.from(b.subarray(o + 4, o + 8)).toString("latin1");

/** Box at `off` inside b[0..end): {content offset, content length, next box offset}; null when invalid. */
function box(b: Uint8Array, off: number, end: number): { body: number; len: number; next: number } | null {
  if (off < 0 || off + 8 > end) return null;
  const size = u32(b, off);
  if (size === 1) {
    // 64-bit largesize: header is 16 bytes.
    if (off + 16 > end) return null;
    const big = u64(b, off + 8);
    if (big < 16n || big > BigInt(end - off)) return null;
    return { body: off + 16, len: Number(big) - 16, next: off + Number(big) };
  }
  if (size === 0) return { body: off + 8, len: end - off - 8, next: end }; // box runs to the end of the parent
  if (size < 8 || off + size > end) return null;
  return { body: off + 8, len: size - 8, next: off + size };
}

/** Iterate the direct children of b[start..end); cb gets each box {type, body, len}. Stops at the first malformed box. */
function children(b: Uint8Array, start: number, end: number, cb: (t: string, body: number, len: number) => void): boolean {
  let off = start;
  while (off < end) {
    const x = box(b, off, end);
    if (x === null) return false;
    cb(type(b, off), x.body, x.len);
    if (x.next <= off) return false; // zero advance would loop forever
    off = x.next;
  }
  return off === end;
}

/** mvhd payload -> {num, den} (duration/timescale) or null. */
function mvhd(b: Uint8Array, body: number, len: number): Mp4Duration | null {
  if (len < 4) return null;
  const v = b[body];
  let scale: bigint, dur: bigint;
  // ISO/IEC 14496-12 mvhd: version(1) flags(3), creation, modification, timescale, duration — the same
  // layout as mdhd for these fields (v0 32-bit times: timescale @12, duration @16; v1 64-bit: @20, @24).
  // The old offsets (8 bytes further in) read rate (0x00010000) and volume (0x0100) on v0 files: ~256 s.
  if (v === 0) {
    if (len < 100) return null; // a complete v0 mvhd payload
    scale = BigInt(u32(b, body + 12));
    dur = BigInt(u32(b, body + 16));
  } else if (v === 1) {
    if (len < 112) return null; // a complete v1 mvhd payload
    scale = BigInt(u32(b, body + 20));
    dur = u64(b, body + 24);
  } else return null;
  if (scale === 0n) return null;
  return { num: dur, den: scale };
}

/** mdhd payload -> {num, den} or null. Same field layout as mvhd, shifted by the creation/modification fields. */
function mdhd(b: Uint8Array, body: number, len: number): Mp4Duration | null {
  if (len < 4) return null;
  const v = b[body];
  let scale: bigint, dur: bigint;
  if (v === 0) {
    if (len < 24) return null;
    scale = BigInt(u32(b, body + 12));
    dur = BigInt(u32(b, body + 16));
  } else if (v === 1) {
    if (len < 36) return null;
    scale = BigInt(u32(b, body + 20));
    dur = u64(b, body + 24);
  } else return null;
  if (scale === 0n) return null;
  return { num: dur, den: scale };
}

/** hdlr payload -> handler_type ("vide", "soun", ...) or null. */
function hdlr(b: Uint8Array, body: number, len: number): string | null {
  if (len < 12) return null;
  return Buffer.from(b.subarray(body + 8, body + 12)).toString("latin1");
}

const gcd = (a: bigint, c: bigint): bigint => (c === 0n ? a : gcd(c, a % c));

/**
 * The clip's billed duration in rational seconds, or null when the file cannot be
 * trusted to carry one. The maximum of mvhd and every track's mdhd wins; a video
 * track ('vide' handler) must exist.
 */
export function mp4DurationSeconds(buf: Uint8Array): Mp4Duration | null {
  // Find moov among the top-level boxes. Other top-level boxes (ftyp, free, mdat,
  // even a size-0 tail) are skipped, but a malformed one ends the walk — a file we
  // cannot fully box-walk is a file we cannot price.
  let moovBody = -1;
  let moovLen = 0;
  if (!children(buf, 0, buf.length, (t, body, len) => {
    if (t === "moov" && moovBody < 0) {
      moovBody = body;
      moovLen = len;
    }
  })) return null;
  if (moovBody < 0) return null;

  const found: Mp4Duration[] = [];
  const keep = (d: Mp4Duration | null): boolean => {
    if (d === null) return false;
    found.push(d);
    return true;
  };

  let bad = false;
  let videoTracks = 0;
  const ok = children(buf, moovBody, moovBody + moovLen, (t, body, len) => {
    if (t === "mvhd") {
      if (!keep(mvhd(buf, body, len))) bad = true;
    } else if (t === "trak") {
      // trak > mdia > (hdlr, mdhd): every track must yield a parseable handler type
      // and duration — an unreadable trak could be hiding the real video length.
      let handler: string | null = null;
      let track: Mp4Duration | null = null;
      let mdiaSeen = false;
      const mdiaOk = children(buf, body, body + len, (tt, bbody, blen) => {
        if (tt !== "mdia") return;
        mdiaSeen = true;
        const inMdia = children(buf, bbody, bbody + blen, (t3, b3, l3) => {
          if (t3 === "hdlr" && handler === null) handler = hdlr(buf, b3, l3);
          if (t3 === "mdhd" && track === null) track = mdhd(buf, b3, l3);
        });
        if (!inMdia) bad = true;
      });
      if (!mdiaOk || !mdiaSeen || handler === null || track === null) {
        bad = true;
        return;
      }
      if (handler === "vide") videoTracks++;
      if (!keep(track)) bad = true;
    }
  });
  if (!ok || bad || videoTracks === 0 || found.length === 0) return null;
  const best = found.reduce((a, c) => (c.num * a.den > a.num * c.den ? c : a));
  if (best.num === 0n) return null;
  const g = gcd(best.num, best.den);
  return { num: best.num / g, den: best.den / g };
}
