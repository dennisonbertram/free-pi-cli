/** Shared synthetic bytes and fixed parser expectations for CLI/API parity. */
const box = (type: string, payload: Buffer): Buffer => {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, "latin1");
  payload.copy(out, 8);
  return out;
};

const timeBox = (kind: "mvhd" | "mdhd", seconds: number, timescale: number, version: 0 | 1): Buffer => {
  const payload = Buffer.alloc(kind === "mvhd" ? (version === 0 ? 100 : 112) : (version === 0 ? 24 : 36));
  payload[0] = version;
  if (version === 0) {
    payload.writeUInt32BE(timescale, 12);
    payload.writeUInt32BE(Math.round(seconds * timescale), 16);
    if (kind === "mvhd") { payload.writeUInt32BE(0x00010000, 20); payload.writeUInt16BE(0x0100, 24); }
  } else {
    payload.writeUInt32BE(timescale, 20);
    payload.writeBigUInt64BE(BigInt(Math.round(seconds * timescale)), 24);
    if (kind === "mvhd") { payload.writeUInt32BE(0x00010000, 32); payload.writeUInt16BE(0x0100, 36); }
  }
  return box(kind, payload);
};

const track = (handler: "vide" | "soun", seconds: number, timescale = 1000, version: 0 | 1 = 0): Buffer =>
  box("trak", box("mdia", Buffer.concat([
    box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from(handler, "latin1")])),
    timeBox("mdhd", seconds, timescale, version),
  ])));

const fixture = (opts: {
  movieSeconds: number;
  movieTimescale?: number;
  version?: 0 | 1;
  tracks: Buffer[];
}): Buffer => {
  const ftyp = box("ftyp", Buffer.concat([Buffer.from("isom", "latin1"), Buffer.alloc(4), Buffer.from("isomiso2avc1mp41", "latin1")]));
  const mvhd = timeBox("mvhd", opts.movieSeconds, opts.movieTimescale ?? 1000, opts.version ?? 0);
  return Buffer.concat([ftyp, box("moov", Buffer.concat([mvhd, ...opts.tracks]))]);
};

const full = fixture({ movieSeconds: 7.5, tracks: [track("vide", 7.5)] });
const version1 = fixture({ movieSeconds: 5, version: 1, tracks: [track("vide", 5, 1000, 1)] });
const longAudio = fixture({ movieSeconds: 5, tracks: [track("vide", 5), track("soun", 8)] });
const zeroTimescale = fixture({ movieSeconds: 5, movieTimescale: 0, tracks: [track("vide", 5)] });
const truncated = full.subarray(0, 40);
const audioOnly = fixture({ movieSeconds: 5, tracks: [track("soun", 5)] });

export const mp4DurationCases = [
  { name: "7.5 seconds reduces to 15/2", bytes: full, expected: { num: 15n, den: 2n } },
  { name: "version 1 headers parse", bytes: version1, expected: { num: 5n, den: 1n } },
  { name: "the 8 second audio track sets the maximum", bytes: longAudio, expected: { num: 8n, den: 1n } },
  { name: "zero timescale is rejected", bytes: zeroTimescale, expected: null },
  { name: "truncated boxes are rejected", bytes: truncated, expected: null },
  { name: "audio without a video track is rejected", bytes: audioOnly, expected: null },
];
