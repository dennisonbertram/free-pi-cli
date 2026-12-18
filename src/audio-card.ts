// Zero-dependency terminal audio waveform card + safe OS audio playback.
// Parses standard PCM/float .wav files directly in TypeScript to compute a
// peak waveform rendered with Unicode bars ("▁▂▃▄▅▆▇█") inside a framed card.
// Works in every terminal (Kitty, Ghostty, VS Code, Windows Terminal, tmux, SSH).
// Clicking toggles local playback via OS native player (disabled over SSH).
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import {
  MouseRegion,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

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
    envelope[b] = Math.min(1, peak);
  }
  // Peak-normalize so typical speech (-18 dBFS) renders a clear visible waveform instead of a flat line.
  let maxPeak = 0;
  for (let b = 0; b < buckets; b++) {
    if (envelope[b]! > maxPeak) maxPeak = envelope[b]!;
  }
  if (maxPeak > 0.001 && maxPeak < 0.95) {
    const gain = 1 / maxPeak;
    for (let b = 0; b < buckets; b++) {
      envelope[b] = Math.min(1, envelope[b]! * gain);
    }
  }

  return {
    sampleRate,
    channels,
    bitsPerSample,
    durationSec: totalFrames / sampleRate,
    envelope,
  };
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
    const wav = format === "wav" ? (parseWav(slice) ?? undefined) : undefined;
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

export interface AudioCardOptions {
  cwd: string;
  path: string;
  maxWidthCells?: number;
  theme: { fg: (color: "border" | "muted" | "toolOutput" | "accent", text: string) => string };
  onPlayToggle?: (playing: boolean, realPath: string) => void;
  playImpl?: typeof playLocalAudio;
}

/** Framed terminal audio card with Unicode waveform and click-to-play/stop toggle. */
export function createAudioCard(opts: AudioCardOptions): Component {
  const loaded = loadLocalAudio(opts.cwd, opts.path);
  const safePath = sanitizeLabel(opts.path);
  const name = sanitizeLabel(basename(opts.path)) || "audio";
  const maxW = Math.max(4, opts.maxWidthCells ?? 58);
  const playFn = opts.playImpl ?? playLocalAudio;

  let activeStop: (() => void) | undefined;
  let playing = false;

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
      const boxW = Math.min(width, maxW + 4);
      const innerW = Math.max(4, boxW - 4);
      const border = (s: string) => opts.theme.fg("border", s);
      const dim = (s: string) => opts.theme.fg("muted", s);

      const title = formatTitle(Math.max(1, innerW - 2));
      const topFill = Math.max(0, boxW - 5 - visibleWidth(title));
      // Color border segments separately so any \x1b[0m inserted by truncateToWidth never resets the trailing border.
      const top = `${border("╭─ ")}${border(title)}${border(` ${"─".repeat(topFill)}╮`)}`;
      const bottom = border(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`);

      const ssh = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
      const transport = !loaded.ok
        ? errorReason
        : ssh && !opts.onPlayToggle
          ? "Playback unavailable over SSH"
          : playing
            ? "■ Playing · Click to stop"
            : "▶ Click to play";
      const transportTrim = truncateToWidth(transport, innerW, "…");

      if (loaded.ok && loaded.wav) {
        const wave = renderWaveformRow(loaded.wav.envelope, innerW, playing ? 1 : 0, {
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
    invalidate(): void {},
  };

  return new MouseRegion(inner, (event: TuiMouseEvent) => {
    if (event.type !== "click" || event.button !== "left" || !loaded.ok) return undefined;
    if (playing) {
      activeStop?.();
      activeStop = undefined;
      playing = false;
      opts.onPlayToggle?.(false, loaded.realPath);
      return { handled: true, render: true };
    }
    if (opts.onPlayToggle) {
      playing = true;
      opts.onPlayToggle(true, loaded.realPath);
      return { handled: true, render: true };
    }
    const res = playFn(opts.cwd, opts.path, {
      onEnded: () => {
        activeStop = undefined;
        playing = false;
      },
    });
    if (res.ok) {
      activeStop = res.stop;
      playing = true;
      return { handled: true, render: true };
    }
    return { handled: true, render: false };
  });
}
