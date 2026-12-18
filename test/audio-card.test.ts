import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  createAudioCard,
  loadLocalAudio,
  parseWav,
  playLocalAudio,
  renderAudioCapsulePng,
  renderWaveformRow,
  sniffAudioFormat,
} from "../src/audio-card";
import { decodePngSync } from "../src/image-pixels";

const theme = { fg: (_c: "border" | "muted" | "toolOutput" | "accent", s: string) => s };

function makeSineWav(sampleRate = 8000, durationSec = 1): Buffer {
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const env = i / numSamples; // ramp amplitude up so bars vary
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 32000 * env);
    buf.writeInt16LE(v, 44 + i * 2);
  }
  return buf;
}

const clickEvent: TuiMouseEvent = {
  type: "click", button: "left", x: 5, y: 1, screenX: 5, screenY: 1,
  width: 50, height: 4, shift: false, alt: false, ctrl: false,
};

describe("audio-card (pure-TS WAV waveform & safe playback)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "freepi-audio-"));
    writeFileSync(join(dir, "beep.wav"), makeSineWav(8000, 1.5));
    writeFileSync(join(dir, "fake.wav"), "not audio");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("sniffAudioFormat and parseWav decode 16-bit PCM WAV and compute envelope", () => {
    const wavBuf = makeSineWav(8000, 2);
    expect(sniffAudioFormat(wavBuf)).toBe("wav");
    expect(sniffAudioFormat(Buffer.from("fLaC\x00\x00"))).toBe("flac");
    expect(sniffAudioFormat(Buffer.from("not audio"))).toBeUndefined();

    const parsed = parseWav(wavBuf, 64);
    expect(parsed).not.toBeNull();
    expect(parsed!.sampleRate).toBe(8000);
    expect(parsed!.channels).toBe(1);
    expect(parsed!.durationSec).toBeCloseTo(2, 1);
    expect(parsed!.envelope.length).toBe(64);
    expect(parsed!.envelope[63]!).toBeGreaterThan(parsed!.envelope[0]!);

    const row = renderWaveformRow(parsed!.envelope, 32, 0.5);
    expect(visibleWidth(row)).toBe(32);
  });

  test("loadLocalAudio and playLocalAudio enforce containment, extension-vs-format, and SSH guard", () => {
    expect(loadLocalAudio(dir, "../../etc/passwd")).toEqual({ ok: false, reason: "outside_allowed_roots" });
    expect(loadLocalAudio(dir, "fake.wav")).toEqual({ ok: false, reason: "not_an_audio_file" });

    const spawned: Array<{ cmd: string; args: string[] }> = [];
    let killed = false;
    let endedCount = 0;
    const listeners = new Map<string, () => void>();
    const fakeSpawn = ((cmd: string, args: string[]) => {
      spawned.push({ cmd, args });
      return {
        on: (ev: string, fn: () => void) => { listeners.set(ev, fn); },
        unref: () => {},
        kill: () => { killed = true; },
      };
    }) as never;

    const played = playLocalAudio(dir, "beep.wav", {
      platform: "darwin",
      env: {},
      spawnImpl: fakeSpawn,
      onEnded: () => { endedCount++; },
    });
    expect(played.ok).toBe(true);
    expect(spawned[0]?.cmd).toBe("afplay");
    // Natural exit triggers onEnded cleanly
    listeners.get("exit")?.();
    expect(endedCount).toBe(1);
    if (played.ok) played.stop();
    expect(killed).toBe(true);

    // Disabled over SSH
    expect(playLocalAudio(dir, "beep.wav", { platform: "darwin", env: { SSH_CONNECTION: "1 2 3 4" }, spawnImpl: fakeSpawn }))
      .toEqual({ ok: false, reason: "ssh_disabled" });

    // Refuses extension mismatch (WAV bytes in .html file)
    writeFileSync(join(dir, "evil.html"), makeSineWav(8000, 0.2));
    expect(playLocalAudio(dir, "evil.html", { platform: "darwin", env: {}, spawnImpl: fakeSpawn }))
      .toEqual({ ok: false, reason: "extension_mismatch" });
  });

  test("createAudioCard renders aligned Unicode waveform card in fallback mode and toggles playback on click", () => {
    const states: boolean[] = [];
    const card = createAudioCard({
      cwd: dir,
      path: "beep.wav",
      theme,
      supportsImages: false,
      onPlayToggle: (p) => states.push(p),
    });

    const lines = card.render(52);
    expect(lines.length).toBe(4);
    for (const l of lines) expect(visibleWidth(l)).toBe(52);
    expect(lines.join("\n")).toContain("beep.wav · 0:02 · 8kHz mono");
    expect(lines.join("\n")).toContain("▶ Click to play");

    (card as unknown as { handleMouse(e: TuiMouseEvent): unknown }).handleMouse(clickEvent);
    expect(states).toEqual([true]);
    expect(card.render(52).join("\n")).toContain("■ Playing · Click to stop");

    (card as unknown as { handleMouse(e: TuiMouseEvent): unknown }).handleMouse(clickEvent);
    expect(states).toEqual([true, false]);

    // Narrow width guard
    for (const w of [6, 10]) {
      for (const l of card.render(w)) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
    }
  });

  test("renderAudioCapsulePng draws rounded dark capsule with white button and mint played bars", () => {
    const env = new Float32Array(48).fill(0.75);
    const idlePng = renderAudioCapsulePng(env, { progress: 0, playing: false, timeLabel: "0:00 / 0:14" });
    const playPng = renderAudioCapsulePng(env, { progress: 0.5, playing: true, timeLabel: "0:07 / 0:14" });
    const idle = decodePngSync(idlePng);
    const play = decodePngSync(playPng);
    expect(idle).not.toBeNull();
    expect(play).not.toBeNull();
    // Rounded top-left corner is transparent (alpha = 0)
    expect(idle!.rgba[3]).toBe(0);
    // Mint pixels (#5ce1b8 = 92, 225, 184) appear when progress > 0, absent when progress === 0
    const countMint = (rgba: Uint8Array) => {
      let n = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] === 92 && rgba[i + 1] === 225 && rgba[i + 2] === 184) n++;
      }
      return n;
    };
    expect(countMint(idle!.rgba)).toBe(0);
    expect(countMint(play!.rgba)).toBeGreaterThan(100);
  });

  test("createAudioCard renders borderless capsule header in graphics mode and falls back on narrow width", () => {
    const card = createAudioCard({
      cwd: dir,
      path: "beep.wav",
      theme,
      supportsImages: true,
      onPlayToggle: () => {},
    });

    const lines = card.render(64);
    expect(lines[0]).toContain("beep.wav");
    expect(lines[0]).toContain("done");
    expect(lines.join("\n")).not.toContain("╭─");
    expect(lines[lines.length - 1]).toContain("▶ Click to play");

    // Narrow terminal gracefully falls back without overflowing
    const narrow = card.render(16);
    for (const l of narrow) expect(visibleWidth(l)).toBeLessThanOrEqual(16);
  });
});
