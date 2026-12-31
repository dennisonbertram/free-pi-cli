import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCapabilities, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { encodePngRgba } from "../src/image-pixels";
import {
  createVideoCard,
  extractVideoStoryboard,
  formatDuration,
  openLocalVideo,
  probeVideoMeta,
  sniffVideoFormat,
  validateLocalVideo,
  type ExecFileSyncLike,
} from "../src/video-card";
import { createVideoToolExtension, renderVideoResult, VIDEO_READY_MESSAGE_TYPE, VIDEO_TOOL_NAME } from "../src/video-tool";

const FAKE_MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
const FAKE_WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
const FAKE_AVI = Buffer.from("RIFF\x24\x00\x00\x00AVI list", "latin1");

const SAMPLE_PNG = encodePngRgba(8, 4, new Uint8Array(8 * 4 * 4).fill(180));

const theme = { fg: (_color: "border" | "muted" | "toolOutput", text: string) => text };

function clickEvent(): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 5,
    y: 2,
    screenX: 5,
    screenY: 2,
    width: 64,
    height: 12,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

describe("video-card", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "freepi-video-card-"));
    mkdirSync(join(dir, "videos"), { recursive: true });
    writeFileSync(join(dir, "videos/demo-a1b2c3.mp4"), FAKE_MP4);
  });

  afterEach(() => {
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    rmSync(dir, { recursive: true, force: true });
  });

  test("sniffVideoFormat detects mp4, webm, avi and rejects text", () => {
    expect(sniffVideoFormat(FAKE_MP4)).toBe("mp4");
    expect(sniffVideoFormat(FAKE_WEBM)).toBe("webm");
    expect(sniffVideoFormat(FAKE_AVI)).toBe("avi");
    expect(sniffVideoFormat(Buffer.from("not a video"))).toBeUndefined();
  });

  test("validateLocalVideo allows project videos and blocks escapes & non-videos", () => {
    const ok = validateLocalVideo(dir, "videos/demo-a1b2c3.mp4");
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.format).toBe("mp4");
      expect(ok.sizeBytes).toBe(FAKE_MP4.length);
    }
    expect(validateLocalVideo(dir, "../etc/passwd").ok).toBe(false);
    writeFileSync(join(dir, "videos/fake.mp4"), "hello world");
    expect(validateLocalVideo(dir, "videos/fake.mp4").ok).toBe(false);
  });

  test("openLocalVideo spawns native player, skips over SSH, and blocks polyglot extensions", () => {
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      spawned.push({ cmd, args });
      return { on: () => ({ unref: () => {} }) };
    }) as never;

    expect(openLocalVideo(dir, "videos/demo-a1b2c3.mp4", { platform: "darwin", env: {}, spawnImpl: fakeSpawn })).toBe(true);
    expect(spawned[0]?.cmd).toBe("open");
    expect(spawned[0]?.args[0]).toEndWith(join("videos", "demo-a1b2c3.mp4"));

    // Disabled over SSH
    expect(
      openLocalVideo(dir, "videos/demo-a1b2c3.mp4", {
        platform: "darwin",
        env: { SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22" },
        spawnImpl: fakeSpawn,
      }),
    ).toBe(false);
    expect(spawned.length).toBe(1);

    // Polyglot extension blocked even with valid MP4 ftyp header
    writeFileSync(join(dir, "videos/polyglot.html"), FAKE_MP4);
    expect(openLocalVideo(dir, "videos/polyglot.html", { platform: "darwin", env: {}, spawnImpl: fakeSpawn })).toBe(false);
    expect(spawned.length).toBe(1);
  });

  test("probeVideoMeta and extractVideoStoryboard parse metadata and build fast 4-frame ffmpeg args", () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const fakeExec: ExecFileSyncLike = (file, args) => {
      calls.push({ file, args });
      if (file === "ffprobe") {
        return Buffer.from(JSON.stringify({
          streams: [{ width: 1280, height: 720, r_frame_rate: "30000/1001" }],
          format: { duration: "12.5" },
        }));
      }
      return SAMPLE_PNG;
    };

    const meta = probeVideoMeta(join(dir, "videos/demo-a1b2c3.mp4"), fakeExec);
    expect(meta).toEqual({ width: 1280, height: 720, durationSec: 12.5, fps: 30 });

    const png = extractVideoStoryboard(join(dir, "videos/demo-a1b2c3.mp4"), meta.durationSec, fakeExec);
    expect(png).not.toBeNull();
    expect(calls[1]?.file).toBe("ffmpeg");
    expect(calls[1]?.args).toContain("-ss");
    expect(calls[1]?.args).toContain("-filter_complex");
  });

  test("createVideoCard renders Kitty, half-block, and metadata tiers + dispatches click", () => {
    const fakeExec: ExecFileSyncLike = (file) => {
      if (file === "ffprobe") {
        return Buffer.from(JSON.stringify({ streams: [{ width: 1920, height: 1080, r_frame_rate: "24/1" }], format: { duration: "8.0" } }));
      }
      return SAMPLE_PNG;
    };

    // 1. Kitty tier
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    const opened: string[] = [];
    const kittyCard = createVideoCard({
      cwd: dir,
      path: "videos/demo-a1b2c3.mp4",
      theme,
      execImpl: fakeExec,
      onOpen: (p) => opened.push(p),
    });
    const kittyLines = kittyCard.render(64);
    expect(kittyLines.join("\n")).toContain("\x1b_G");
    expect(kittyLines.join("\n")).toContain("1920×1080");
    expect(kittyLines.join("\n")).toContain("8.0s");
    expect(kittyLines.join("\n")).toContain("24fps");
    expect(kittyLines.join("\n")).toContain("Click to play");

    const clickRes = (kittyCard as unknown as { handleMouse(e: TuiMouseEvent): unknown }).handleMouse(clickEvent());
    expect(clickRes).toEqual({ handled: true, render: false });
    expect(opened.length).toBe(1);

    // Narrow width guard
    expect(kittyCard.render(6).length).toBe(1);

    // 2. Truecolor half-block tier
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    const hbCard = createVideoCard({ cwd: dir, path: "videos/demo-a1b2c3.mp4", theme, execImpl: fakeExec });
    const hbLines = hbCard.render(56);
    expect(hbLines.join("\n")).toContain("▀");
    const boxW = visibleWidth(hbLines[0]!);
    for (const l of hbLines) expect(visibleWidth(l)).toBe(boxW);

    // 3. Fallback when ffmpeg is missing
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    const fbCard = createVideoCard({
      cwd: dir,
      path: "videos/demo-a1b2c3.mp4",
      theme,
      execImpl: () => { throw new Error("ENOENT"); },
    });
    const fbLines = fbCard.render(50);
    expect(fbLines.join("\n")).toContain("[Video: videos/demo-a1b2c3.mp4]");
    for (const l of fbLines) expect(visibleWidth(l)).toBe(50);
  });

  test("resizing width forces fresh Kitty transmission even when boxW stays clamped", async () => {
    const { Image } = await import("@earendil-works/pi-tui");
    const origInvalidate = Image.prototype.invalidate;
    let invalidateCalls = 0;
    Image.prototype.invalidate = function (...args) {
      invalidateCalls += 1;
      return origInvalidate.apply(this, args);
    };
    const fakeExec: ExecFileSyncLike = (file) => {
      if (file === "ffprobe") {
        return Buffer.from(JSON.stringify({ streams: [{ width: 1280, height: 720, r_frame_rate: "30/1" }], format: { duration: "6.0" } }));
      }
      return SAMPLE_PNG;
    };
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    try {
      const card = createVideoCard({ cwd: dir, path: "videos/demo-a1b2c3.mp4", maxWidthCells: 44, theme, execImpl: fakeExec });
      card.render(80);
      expect(invalidateCalls).toBe(0);
      card.render(80);
      expect(invalidateCalls).toBe(0);
      card.render(104);
      expect(invalidateCalls).toBe(1);
    } finally {
      Image.prototype.invalidate = origInvalidate;
      setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    }
  });

  test("renderVideoResult hands off inline card for saved videos", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    const res = renderVideoResult(
      { content: [{ type: "text", text: "Saved video to videos/demo-a1b2c3.mp4" }], details: { ok: true, path: "videos/demo-a1b2c3.mp4" } },
      { cwd: dir, showImages: true, state: {} },
      theme,
    );
    expect(res.card).toBeDefined();
    const lines = res.render(56);
    expect(lines.join("\n")).toContain("Saved video to videos/demo-a1b2c3.mp4");
    expect(lines.join("\n")).toContain("demo-a1b2c3.mp4");
  });

  test("create_video runs in the background when enabled and fires follow-up callback with VideoCard", async () => {
    const sent: Array<{ msg: any; opts: any }> = [];
    const tools: Record<string, any> = {};
    const renderers: Record<string, any> = {};
    const handlers: Record<string, () => void> = {};
    const fakePi = {
      registerTool: (t: any) => (tools[t.name] = t),
      registerMessageRenderer: (type: string, fn: any) => (renderers[type] = fn),
      sendMessage: (msg: any, opts: any) => sent.push({ msg, opts }),
      on: (ev: string, fn: () => void) => (handlers[ev] = fn),
    };
    let polls = 0;
    const fakeFetch = (async (url: string) => {
      if (url.endsWith("/tools/video/quote")) {
        return new Response(JSON.stringify({ price_credits: 1000, price_usd: "0.10", model: "wan-3.0", resolution: "480p", duration_seconds: 3, premium_balance_credits: 5000 }));
      }
      if (url.endsWith("/tools/video")) {
        return new Response(JSON.stringify({ job_id: "job-bg-1", price_credits: 1000, model: "wan-3.0" }));
      }
      if (url.endsWith("/tools/video/job-bg-1")) {
        polls += 1;
        return new Response(JSON.stringify({ status: polls >= 2 ? "completed" : "running", model: "wan-3.0" }));
      }
      if (url.endsWith("/tools/video/job-bg-1/file")) {
        return new Response(FAKE_MP4, { headers: { "content-type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const ext = createVideoToolExtension({
      baseUrl: "https://api.example.test",
      getToken: () => "tok",
      fetchImpl: fakeFetch,
      cwd: dir,
      pollMs: 5,
      background: true,
      models: [{
        id: "wan-3.0",
        name: "Wan 3.0",
        summary: "Fast video",
        durations: [3, 5],
        resolutions: [{ id: "480p", credits_per_second: 333 }],
        accepts: { text: true, start_image: false, end_image: false, reference_images: 0, reference_videos: 0 },
      } as any],
    });
    (typeof ext === "function" ? ext : ext.factory)(fakePi as any);

    const res = await tools[VIDEO_TOOL_NAME].execute(
      "call-1",
      {
        model: "wan-3.0",
        duration_seconds: 3,
        aspect_ratio: "16:9",
        subject: "pickle",
        beats: ["pickle sits in barber chair"],
        camera: "medium close-up",
        setting: "barbershop",
        lighting: "warm studio",
        style: "realistic",
        audio: "scissors snipping",
        avoid: "text",
      },
      undefined,
      undefined,
      { hasUI: true, cwd: dir, ui: { confirm: async () => true, setStatus: () => {} } },
    );

    // Returns immediately without blocking the agent turn
    expect(res.details.background).toBe(true);
    expect(res.details.job_id).toBe("job-bg-1");
    expect(res.content[0].text).toContain("Started video render in the background");

    // Wait briefly for the 5ms background poll to finish and invoke pi.sendMessage
    for (let i = 0; i < 40 && sent.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(sent.length).toBe(1);
    expect(sent[0]!.msg.customType).toBe(VIDEO_READY_MESSAGE_TYPE);
    expect(sent[0]!.msg.display).toBe(true);
    expect(sent[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(sent[0]!.msg.details.ok).toBe(true);
    expect(sent[0]!.msg.details.path).toMatch(/^videos\/.+\.mp4$/);

    // Message renderer renders the inline VideoCard
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    const comp = renderers[VIDEO_READY_MESSAGE_TYPE](sent[0]!.msg, {}, theme);
    expect(comp.card).toBeDefined();
    expect(comp.render(60).join("\n")).toContain(sent[0]!.msg.details.path);
  });
});

test("formatDuration rounds before splitting into minutes and seconds", () => {
  expect(formatDuration(119.7)).toBe("2m00s");
  expect(formatDuration(59.96)).toBe("1m00s");
  expect(formatDuration(59.94)).toBe("59.9s");
});
