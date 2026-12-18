// Zero-dependency terminal audio waveform card + safe OS audio playback.
// - Graphics terminals (Kitty/Ghostty/WezTerm/iTerm2): rounded dark capsule PNG
//   with circular play/stop button, symmetric peak-normalized waveform bars
//   (mint played fill + muted grey unplayed), and crisp timestamp, under a
//   unified `● path ━━━━━━━━ done` gradient header.
// - Non-graphics / 16-color / NO_COLOR / tmux / SSH: graceful fallback to a
//   clean framed Unicode bar waveform ("▁▂▃▄▅▆▇█") card.
// Clicking toggles local playback via OS native player (disabled over SSH).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import {
  getCapabilities,
  Image,
  MouseRegion,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import { formatMediaProgress } from "./cli-chrome";
import { drawRoundedBorder, encodePngRgba, type RgbaImage } from "./image-pixels";

const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const BARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

export type AudioFormat = "wav" | "mp3" | "flac" | "ogg" | "m4a";

const ALLOWED_EXTS: Record<AudioFormat, readonly string[]> = {
  wav: [".wav"],
  mp3: [".mp3"],
  flac: [".flac"],
  ogg: [".ogg", ".opus"],
  m4a: [".m4a", ".aac", ".mp4"],
};

/** Sniffs audio container format from magic bytes (never trusts extensions alone). */
export function sniffAudioFormat(buf: Buffer): AudioFormat | undefined {
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return "wav";
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "fLaC") return "flac";
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") return "ogg";
  if (buf.length >= 8 && buf.subarray(4, 8).toString("ascii") === "ftyp") return "m4a";
  if (
    (buf.length >= 3 && buf.subarray(0, 3).toString("ascii") === "ID3") ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)
  ) {
    return "mp3";
  }
  return undefined;
}

export interface ParsedWav {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSec: number;
  /** Mono peak-normalized amplitudes in [0, 1] downsampled to up to 512 buckets. */
  envelope: Float32Array;
}

/**
 * Pure-TS WAV parser supporting PCM (8/16/24/32-bit) and 32-bit IEEE float.
 * Extracts metadata and a downsampled peak envelope for waveform rendering.
 */
export function parseWav(buf: Buffer, maxBuckets = 256): ParsedWav | null {
  if (sniffAudioFormat(buf) !== "wav" || buf.length < 44) return null;

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataLen = 0;

  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.subarray(off, off + 4).toString("ascii");
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (body > buf.length) break;
    const avail = Math.min(size, buf.length - body);
    if (id === "fmt " && avail >= 16) {
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === "data") {
      dataStart = body;
      dataLen = avail;
      break;
    }
    off = body + size + (size & 1);
  }

  if (
    dataStart < 0 ||
    channels <= 0 || channels > 16 ||
    sampleRate <= 0 || sampleRate > 384_000 ||
    (audioFormat !== 1 && audioFormat !== 3)
  ) {
    return null;
  }

  const bytesPerSample = Math.floor(bitsPerSample / 8);
  if (
    (audioFormat === 1 && ![1, 2, 3, 4].includes(bytesPerSample)) ||
    (audioFormat === 3 && bytesPerSample !== 4)
  ) {
    return null;
  }

  const frameBytes = bytesPerSample * channels;
  const totalFrames = Math.floor(dataLen / frameBytes);
  if (totalFrames <= 0) return null;

  const buckets = Math.max(8, Math.min(maxBuckets, totalFrames));
  const envelope = new Float32Array(buckets);

  const readSampleAbs = (byteOffset: number): number => {
    if (audioFormat === 3) {
      const v = buf.readFloatLE(byteOffset);
      return Number.isFinite(v) ? Math.min(1, Math.abs(v)) : 0;
    }
    if (bytesPerSample === 1) return Math.abs((buf[byteOffset]! - 128) / 128);
    if (bytesPerSample === 2) return Math.abs(buf.readInt16LE(byteOffset) / 32768);
    if (bytesPerSample === 3) {
      let v = buf[byteOffset]! | (buf[byteOffset + 1]! << 8) | (buf[byteOffset + 2]! << 16);
      if (v & 0x800000) v |= ~0xffffff;
      return Math.abs(v / 8388608);
    }
    return Math.abs(buf.readInt32LE(byteOffset) / 2147483648);
  };

  let maxPeak = 0;
  for (let b = 0; b < buckets; b++) {
    const f0 = Math.floor((b * totalFrames) / buckets);
    const f1 = Math.max(f0 + 1, Math.floor(((b + 1) * totalFrames) / buckets));
    // Stride large buckets so 50 MB WAVs parse in <10ms
    const step = Math.max(1, Math.floor((f1 - f0) / 128));
    let peak = 0;
    for (let f = f0; f < f1; f += step) {
      const frameOff = dataStart + f * frameBytes;
      for (let ch = 0; ch < channels; ch++) {
        const s = readSampleAbs(frameOff + ch * bytesPerSample);
        if (s > peak) peak = s;
      }
    }
    const clamped = Math.min(1, peak);
    envelope[b] = clamped;
    if (clamped > maxPeak) maxPeak = clamped;
  }

  // Peak-normalize quiet recordings (e.g. -18 dBFS voiceovers) so waveforms remain readable.
  if (maxPeak > 0.001 && maxPeak < 0.95) {
    const gain = 1 / maxPeak;
    for (let b = 0; b < buckets; b++) envelope[b] = Math.min(1, envelope[b]! * gain);
  }

  return {
    sampleRate,
    channels,
    bitsPerSample,
    durationSec: totalFrames / sampleRate,
    envelope,
  };
}

/** Optional ffmpeg fallback to compute a mono 8 kHz envelope for mp3/m4a/ogg/flac. */
function decodeEnvelopeWithFfmpeg(realPath: string, maxBuckets = 128): ParsedWav | undefined {
  try {
    const pcm = execFileSync(
      "ffmpeg",
      ["-v", "error", "-i", realPath, "-ac", "1", "-ar", "8000", "-f", "s16le", "-"],
      { timeout: 3000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
    const totalFrames = Math.floor(pcm.length / 2);
    if (totalFrames <= 0) return undefined;
    const buckets = Math.max(8, Math.min(maxBuckets, totalFrames));
    const envelope = new Float32Array(buckets);
    let maxPeak = 0;
    for (let b = 0; b < buckets; b++) {
      const f0 = Math.floor((b * totalFrames) / buckets);
      const f1 = Math.max(f0 + 1, Math.floor(((b + 1) * totalFrames) / buckets));
      const step = Math.max(1, Math.floor((f1 - f0) / 128));
      let peak = 0;
      for (let f = f0; f < f1; f += step) {
        const s = Math.abs(pcm.readInt16LE(f * 2) / 32768);
        if (s > peak) peak = s;
      }
      envelope[b] = Math.min(1, peak);
      if (envelope[b]! > maxPeak) maxPeak = envelope[b]!;
    }
    if (maxPeak > 0.005 && maxPeak < 0.85) {
      const gain = 0.92 / maxPeak;
      for (let b = 0; b < buckets; b++) envelope[b] = Math.min(1, envelope[b]! * gain);
    }
    return {
      sampleRate: 8000,
      channels: 1,
      bitsPerSample: 16,
      durationSec: totalFrames / 8000,
      envelope,
    };
  } catch {
    return undefined;
  }
}

/** Renders an envelope into a single Unicode bar waveform string of exact column width `cols`. */
export function renderWaveformRow(
  envelope: Float32Array,
  cols: number,
  progress = 0,
  colors?: { played: (s: string) => string; unplayed: (s: string) => string },
): string {
  const width = Math.max(4, Math.floor(cols));
  const split = Math.max(0, Math.min(width, Math.round(width * Math.max(0, Math.min(1, progress)))));
  let playedStr = "";
  let unplayedStr = "";
  for (let i = 0; i < width; i++) {
    const idx = Math.min(envelope.length - 1, Math.floor((i * envelope.length) / width));
    const amp = envelope[idx] ?? 0;
    const bar = BARS[Math.min(BARS.length - 1, Math.floor(amp * (BARS.length - 0.001)))]!;
    if (i < split) playedStr += bar;
    else unplayedStr += bar;
  }
  if (!colors) return playedStr + unplayedStr;
  return (playedStr ? colors.played(playedStr) : "") + (unplayedStr ? colors.unplayed(unplayedStr) : "");
}

function isOutside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

export type ValidatedAudio =
  | { ok: true; realPath: string; format: AudioFormat; bytes: number; wav?: ParsedWav }
  | { ok: false; reason: string };

/** Loads and validates a local audio file inside `cwd` (O_NONBLOCK + realpath + dev/ino + magic bytes). */
export function loadLocalAudio(cwd: string, filePath: string): ValidatedAudio {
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
    if (st.dev !== at.dev || st.ino !== at.ino || !st.isFile()) return { ok: false, reason: "not_a_file" };
    if (st.size === 0 || st.size > MAX_AUDIO_BYTES) return { ok: false, reason: "size_out_of_bounds" };
    const data = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, data, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    const slice = data.subarray(0, off);
    const format = sniffAudioFormat(slice);
    if (!format) return { ok: false, reason: "not_an_audio_file" };
    const wav = format === "wav"
      ? (parseWav(slice) ?? undefined)
      : decodeEnvelopeWithFfmpeg(realPath);
    return { ok: true, realPath, format, bytes: slice.length, wav };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface PlayAudioOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  onEnded?: () => void;
}

/**
 * Spawns the platform native audio player for a vetted local audio file.
 * Disabled over SSH and strictly gated by extension-vs-magic-byte verification.
 * Returns a stop() handle so callers can cleanly terminate playback.
 */
export function playLocalAudio(
  cwd: string,
  filePath: string,
  opts: PlayAudioOptions = {},
): { ok: true; stop: () => void } | { ok: false; reason: string } {
  const env = opts.env ?? process.env;
  if (env.SSH_CONNECTION || env.SSH_TTY) return { ok: false, reason: "ssh_disabled" };
  const check = loadLocalAudio(cwd, filePath);
  if (!check.ok) return { ok: false, reason: check.reason };
  const ext = extname(check.realPath).toLowerCase();
  if (!ALLOWED_EXTS[check.format].includes(ext)) return { ok: false, reason: "extension_mismatch" };

  const platform = opts.platform ?? process.platform;
  const spawnFn = opts.spawnImpl ?? spawn;
  let child: ChildProcess;
  try {
    if (platform === "darwin") {
      child = spawnFn("afplay", [check.realPath], { stdio: "ignore" });
    } else if (platform === "linux") {
      child = spawnFn("ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", check.realPath], { stdio: "ignore" });
    } else if (platform === "win32") {
      if (check.format !== "wav") return { ok: false, reason: "win32_wav_only" };
      const b64 = Buffer.from(check.realPath, "utf8").toString("base64");
      const ps = `$p=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'));(New-Object Media.SoundPlayer $p).PlaySync()`;
      child = spawnFn("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
    } else {
      return { ok: false, reason: "unsupported_platform" };
    }
    let settled = false;
    const onProcExit = () => {
      try { child.kill(); } catch { /* already exited */ }
    };
    const cleanup = () => {
      if (settled) return false;
      settled = true;
      process.removeListener("exit", onProcExit);
      return true;
    };
    const stop = () => {
      cleanup();
      try { child.kill(); } catch { /* already exited */ }
    };
    const onChildDone = () => {
      if (cleanup()) opts.onEnded?.();
    };
    process.on("exit", onProcExit);
    child.on("error", onChildDone);
    child.on("exit", onChildDone);
    child.unref?.();
    return { ok: true, stop };
  } catch {
    return { ok: false, reason: "spawn_failed" };
  }
}

function fmtDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function sanitizeLabel(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

function padLine(text: string, innerWidth: number): string {
  const w = visibleWidth(text);
  return w >= innerWidth ? text : `${text}${" ".repeat(innerWidth - w)}`;
}

// Compact 5x7 pixel font for crisp timestamps ("0:01 / 0:14") inside the audio capsule.
const GLYPH_5X7: Record<string, readonly string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

export interface AudioCapsuleOptions {
  widthPx?: number;
  heightPx?: number;
  progress?: number;
  playing?: boolean;
  timeLabel?: string;
}

/**
 * Pure-TS pixel renderer for the dark rounded Freepi audio capsule PNG:
 * charcoal pill (#14141b) with 1px rounded border, crisp white circular play/stop
 * button, symmetric rounded bars (mint played fill + muted grey unplayed), and
 * right-aligned pixel timestamp. Zero external dependencies (<3ms per frame).
 */
export function renderAudioCapsulePng(envelope: Float32Array, opts: AudioCapsuleOptions = {}): Buffer {
  const w = Math.max(240, Math.min(960, Math.floor(opts.widthPx ?? 560)));
  const h = Math.max(56, Math.min(160, Math.floor(opts.heightPx ?? 76)));
  const progress = Number.isFinite(opts.progress) ? Math.max(0, Math.min(1, opts.progress!)) : 0;
  const playing = Boolean(opts.playing);
  const timeLabel = (opts.timeLabel ?? "").replace(/[^0-9:/ ]/g, "").slice(0, 14);

  const rgba = new Uint8Array(w * h * 4);
  const BG = [20, 20, 27] as const; // #14141b
  const MINT = [92, 225, 184] as const; // #5ce1b8
  const BAR_IDLE = [74, 74, 92] as const; // #4a4a5c
  const BTN_WHITE = [244, 244, 248] as const; // #f4f4f8
  const LABEL_GREY = [154, 154, 176] as const; // #9a9ab0

  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    rgba[o] = BG[0];
    rgba[o + 1] = BG[1];
    rgba[o + 2] = BG[2];
    rgba[o + 3] = 255;
  }

  const blendPx = (px: number, py: number, rgb: readonly [number, number, number], alpha: number) => {
    if (px < 0 || px >= w || py < 0 || py >= h || alpha <= 0) return;
    const a = Math.min(1, alpha);
    const o = (py * w + px) * 4;
    rgba[o] = Math.round(rgb[0] * a + rgba[o]! * (1 - a));
    rgba[o + 1] = Math.round(rgb[1] * a + rgba[o + 1]! * (1 - a));
    rgba[o + 2] = Math.round(rgb[2] * a + rgba[o + 2]! * (1 - a));
  };

  // 1. Crisp anti-aliased white play/stop circle on the left
  const cy = h / 2;
  const btnR = Math.max(14, Math.min(22, Math.floor(h * 0.29)));
  const btnCx = 18 + btnR;
  const samples = [0.125, 0.375, 0.625, 0.875] as const;
  for (let py = Math.floor(cy - btnR - 1); py <= Math.ceil(cy + btnR + 1); py++) {
    for (let px = Math.floor(btnCx - btnR - 1); px <= Math.ceil(btnCx + btnR + 1); px++) {
      let inside = 0;
      for (const sy of samples) {
        const dy = py + sy - cy;
        for (const sx of samples) {
          const dx = px + sx - btnCx;
          if (dx * dx + dy * dy <= btnR * btnR) inside++;
        }
      }
      if (inside > 0) blendPx(px, py, BTN_WHITE, inside / 16);
    }
  }

  // Play triangle (▶) or Stop square (■) inside the white button
  if (playing) {
    const half = Math.max(4, Math.round(btnR * 0.34));
    for (let py = Math.round(cy - half); py <= Math.round(cy + half); py++) {
      for (let px = Math.round(btnCx - half); px <= Math.round(btnCx + half); px++) {
        blendPx(px, py, BG, 1);
      }
    }
  } else {
    const triH = Math.max(6, Math.round(btnR * 0.44));
    const triW = Math.max(8, Math.round(btnR * 0.56));
    const leftX = btnCx - Math.round(triW * 0.36);
    for (let py = Math.floor(cy - triH); py <= Math.ceil(cy + triH); py++) {
      const frac = 1 - Math.abs(py - cy) / Math.max(1, triH);
      const xEnd = leftX + triW * frac;
      for (let px = Math.floor(leftX); px <= Math.ceil(xEnd); px++) {
        const cov = px <= xEnd - 0.5 ? 1 : Math.max(0, xEnd - px + 0.5);
        blendPx(px, py, BG, cov);
      }
    }
  }

  // 2. Right-aligned crisp bitmap timestamp ("0:01 / 0:14")
  const scale = h >= 72 ? 2 : 1;
  const charStep = 6 * scale;
  const labelW = timeLabel ? timeLabel.length * charStep : 0;
  const labelRightPad = 18;
  const labelStartX = w - labelRightPad - labelW;
  if (timeLabel) {
    const topY = Math.round(cy - (7 * scale) / 2);
    for (let ci = 0; ci < timeLabel.length; ci++) {
      const glyph = GLYPH_5X7[timeLabel[ci]!] ?? GLYPH_5X7[" "]!;
      const gx = labelStartX + ci * charStep;
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row]!;
        for (let col = 0; col < 5; col++) {
          if (bits[col] !== "1") continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              blendPx(gx + col * scale + sx, topY + row * scale + sy, LABEL_GREY, 1);
            }
          }
        }
      }
    }
  }

  // 3. Symmetric rounded vertical waveform bars (mint played + muted grey unplayed)
  const waveLeft = btnCx + btnR + 18;
  const waveRight = timeLabel ? labelStartX - 18 : w - 20;
  const waveW = Math.max(24, waveRight - waveLeft);
  const barW = 4;
  const gap = 3;
  const step = barW + gap;
  const barCount = Math.max(6, Math.floor(waveW / step));
  const maxHalfH = Math.max(8, Math.floor(h * 0.34));
  const minHalfH = 2;
  const playedBars = Math.round(progress * barCount);

  for (let i = 0; i < barCount; i++) {
    const idx = envelope.length > 0
      ? Math.min(envelope.length - 1, Math.floor((i * envelope.length) / barCount))
      : 0;
    const amp = Math.max(0, Math.min(1, envelope[idx] ?? 0));
    const halfH = Math.max(minHalfH, Math.round(minHalfH + amp * (maxHalfH - minHalfH)));
    const x0 = waveLeft + i * step;
    const y0 = Math.round(cy - halfH);
    const y1 = Math.round(cy + halfH);
    const rgb = i < playedBars ? MINT : BAR_IDLE;
    const capR = barW / 2;
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px < x0 + barW; px++) {
        let cov = 1;
        // Soft rounded top/bottom bar caps
        if (py === y0 || py === y1) {
          const dx = px + 0.5 - (x0 + capR);
          if (Math.abs(dx) > capR * 0.6) cov = 0.45;
        }
        blendPx(px, py, rgb, cov);
      }
    }
  }

  const bordered = drawRoundedBorder(
    { width: w, height: h, rgba } satisfies RgbaImage,
    14,
    [46, 46, 62, 255],
  );
  return encodePngRgba(bordered.width, bordered.height, bordered.rgba);
}

export interface AudioCardOptions {
  cwd: string;
  path: string;
  maxWidthCells?: number;
  theme: { fg: (color: "border" | "muted" | "toolOutput" | "accent", text: string) => string };
  onPlayToggle?: (playing: boolean, realPath: string) => void;
  playImpl?: typeof playLocalAudio;
  /** Optional callback to trigger a TUI repaint during live playback progress ticks. */
  requestRender?: () => void;
  /** Test override for terminal graphics protocol detection. */
  supportsImages?: boolean;
}

/**
 * Terminal audio card with click-to-play/stop toggle.
 * - Kitty/Ghostty/WezTerm/iTerm2: borderless dark rounded capsule PNG with mint playhead.
 * - Non-graphics / 16-color / NO_COLOR / SSH: graceful framed Unicode bar waveform fallback.
 */
export function createAudioCard(opts: AudioCardOptions): Component {
  const loaded = loadLocalAudio(opts.cwd, opts.path);
  const safePath = sanitizeLabel(opts.path);
  const name = sanitizeLabel(basename(opts.path)) || "audio";
  const maxW = Math.max(4, opts.maxWidthCells ?? 58);
  const playFn = opts.playImpl ?? playLocalAudio;

  let activeStop: (() => void) | undefined;
  let playing = false;
  let playStartedAt = 0;
  let progressTimer: ReturnType<typeof setInterval> | undefined;

  let inlineImg: Image | undefined;
  let lastRenderKey = "";
  let lastTermKey = "";

  const onProcExit = () => clearTimer();
  const clearTimer = () => {
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = undefined;
      process.removeListener("exit", onProcExit);
    }
  };

  const currentProgress = (): number => {
    if (!playing) return 0;
    const dur = loaded.ok && loaded.wav ? loaded.wav.durationSec : 0;
    if (dur <= 0) return 0.15;
    const elapsed = (Date.now() - playStartedAt) / 1000;
    return Math.max(0.05, Math.min(1, elapsed / dur));
  };

  const currentTimeLabel = (): string => {
    if (!loaded.ok || !loaded.wav) return "";
    const dur = loaded.wav.durationSec;
    const elapsed = playing ? Math.min(dur, (Date.now() - playStartedAt) / 1000) : 0;
    return `${fmtDuration(elapsed)} / ${fmtDuration(dur)}`;
  };

  const stopPlaybackState = () => {
    clearTimer();
    activeStop = undefined;
    playing = false;
    inlineImg = undefined;
    lastRenderKey = "";
  };

  const startTimer = () => {
    clearTimer();
    if (!opts.requestRender) return;
    process.on("exit", onProcExit);
    progressTimer = setInterval(() => {
      if (!playing) {
        clearTimer();
        return;
      }
      opts.requestRender?.();
    }, 250);
    progressTimer.unref?.();
  };

  const metaSuffix = loaded.ok && loaded.wav
    ? ` · ${fmtDuration(loaded.wav.durationSec)} · ${(loaded.wav.sampleRate / 1000).toFixed(1).replace(/\.0$/, "")}kHz ${loaded.wav.channels === 1 ? "mono" : `${loaded.wav.channels}ch`}`
    : loaded.ok
      ? ` · ${loaded.format.toUpperCase()} · ${Math.max(1, Math.round(loaded.bytes / 1024))}KB`
      : "";

  const formatTitle = (maxCols: number): string => {
    const full = `${name}${metaSuffix}`;
    if (visibleWidth(full) <= maxCols) return full;
    if (metaSuffix && visibleWidth(metaSuffix) + 4 <= maxCols) {
      const nameRoom = maxCols - visibleWidth(metaSuffix);
      const cut = truncateToWidth(name, nameRoom, "…").replace(/\x1b\[0m/g, "").replace(/ +…$/, "…");
      return `${cut}${metaSuffix}`;
    }
    return truncateToWidth(full, maxCols, "…").replace(/\x1b\[0m/g, "").replace(/ +…$/, "…");
  };

  const errorReason = !loaded.ok
    ? loaded.reason === "not_an_audio_file"
      ? "Not an audio file"
      : loaded.reason === "outside_allowed_roots"
        ? "Outside project folder"
        : loaded.reason === "size_out_of_bounds"
          ? "Audio file too large or empty"
          : "Audio file unreadable"
    : "";

  const inner: Component = {
    render(width: number): string[] {
      if (width <= 0) return [];
      if (width < 8) return [truncateToWidth(name, width, "…")];

      const dim = (s: string) => opts.theme.fg("muted", s);
      const ssh = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
      const transport = !loaded.ok
        ? errorReason
        : ssh && !opts.onPlayToggle
          ? "Playback unavailable over SSH"
          : playing
            ? "■ Playing · Click to stop"
            : "▶ Click to play";

      const hasImages = opts.supportsImages ?? Boolean(!process.env.NO_COLOR && getCapabilities().images);

      // Tier 1: Kitty / Ghostty / WezTerm / iTerm2 — borderless rounded dark capsule PNG
      if (loaded.ok && loaded.wav && hasImages && width >= 24) {
        const imgCols = Math.max(20, Math.min(width - 2, maxW));
        const prog = currentProgress();
        const progBucket = Math.round(prog * 40);
        const timeLabel = currentTimeLabel();
        const renderKey = `${playing ? 1 : 0}:${progBucket}:${timeLabel}`;
        const termKey = `${width}x${process.stdout.rows ?? 0}x${process.stdout.columns ?? 0}`;

        if (!inlineImg || renderKey !== lastRenderKey) {
          const png = renderAudioCapsulePng(loaded.wav.envelope, {
            widthPx: 560,
            heightPx: 76,
            progress: prog,
            playing,
            timeLabel,
          });
          inlineImg = new Image(
            png.toString("base64"),
            "image/png",
            { fallbackColor: (s) => dim(s) },
            { maxWidthCells: imgCols },
            { widthPx: 560, heightPx: 76 },
          );
          lastRenderKey = renderKey;
          lastTermKey = termKey;
        } else if (termKey !== lastTermKey) {
          lastTermKey = termKey;
          inlineImg.invalidate();
        }

        const header = formatMediaProgress(safePath, 1, "done", { maxWidth: width });
        const imgLines = inlineImg.render(imgCols);
        // Preserve pi-tui Kitty reserved-row invariant: indent row 0 only, keep imgLines.slice(1) empty "".
        const placed = imgLines.map((line, i) => (i === 0 ? `  ${line}` : line));
        const caption = `  ${dim(truncateToWidth(transport, Math.max(4, width - 2), "…"))}`;
        return [header, ...placed, caption];
      }

      // Tier 2 & 3: Graceful framed Unicode waveform fallback (truecolor / 16-color / NO_COLOR / SSH / narrow)
      const boxW = Math.min(width, maxW + 4);
      const innerW = Math.max(4, boxW - 4);
      const border = (s: string) => opts.theme.fg("border", s);

      const title = formatTitle(Math.max(1, innerW - 2));
      const topFill = Math.max(0, boxW - 5 - visibleWidth(title));
      // Color border segments separately so any \x1b[0m inserted by truncateToWidth never resets the trailing border.
      const top = `${border("╭─ ")}${border(title)}${border(` ${"─".repeat(topFill)}╮`)}`;
      const bottom = border(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`);
      const transportTrim = truncateToWidth(transport, innerW, "…");

      if (loaded.ok && loaded.wav) {
        const wave = renderWaveformRow(loaded.wav.envelope, innerW, playing ? Math.max(0.25, currentProgress()) : 0, {
          played: (s) => opts.theme.fg("accent", s),
          unplayed: (s) => opts.theme.fg("toolOutput", s),
        });
        return [
          top,
          `${border("│")} ${padLine(wave, innerW)} ${border("│")}`,
          `${border("│")} ${padLine(dim(transportTrim), innerW)} ${border("│")}`,
          bottom,
        ];
      }

      const fallback = truncateToWidth(`[Audio: ${safePath}]`, innerW, "…");
      return [
        top,
        `${border("│")} ${padLine(opts.theme.fg("toolOutput", fallback), innerW)} ${border("│")}`,
        `${border("│")} ${padLine(dim(transportTrim), innerW)} ${border("│")}`,
        bottom,
      ];
    },
    invalidate(): void {
      inlineImg?.invalidate();
    },
  };

  return new MouseRegion(inner, (event: TuiMouseEvent) => {
    if (event.type !== "click" || event.button !== "left" || !loaded.ok) return undefined;
    if (playing) {
      activeStop?.();
      stopPlaybackState();
      opts.onPlayToggle?.(false, loaded.realPath);
      return { handled: true, render: true };
    }
    if (opts.onPlayToggle) {
      playing = true;
      playStartedAt = Date.now();
      inlineImg = undefined;
      lastRenderKey = "";
      startTimer();
      opts.onPlayToggle(true, loaded.realPath);
      return { handled: true, render: true };
    }
    const res = playFn(opts.cwd, opts.path, {
      onEnded: () => {
        stopPlaybackState();
        opts.requestRender?.();
      },
    });
    if (res.ok) {
      activeStop = res.stop;
      playing = true;
      playStartedAt = Date.now();
      inlineImg = undefined;
      lastRenderKey = "";
      startTimer();
      return { handled: true, render: true };
    }
    return { handled: true, render: false };
  });
}
