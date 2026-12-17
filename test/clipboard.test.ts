import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { clipboardAvailable, clipboardCommand, copyToClipboard } from "../src/clipboard";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

describe("clipboardAvailable", () => {
  test("linux without DISPLAY or WAYLAND_DISPLAY is headless", () => {
    expect(clipboardAvailable("linux", { PATH: "/usr/bin" })).toBe(false);
    expect(copyToClipboard("x", "linux", undefined, { PATH: "/usr/bin" })).toBe(false);
  });

  test("linux with DISPLAY still needs the binary on PATH", () => {
    expect(clipboardAvailable("linux", { DISPLAY: ":0", PATH: "/tmp/does-not-exist" })).toBe(false);
  });
});

// Fixture filenames use the exact case the lookup asks for (a bare "clip" is
// tried, then "clip" + each PATHEXT entry verbatim): on a case-sensitive Linux
// filesystem "clip.exe" would never match a lookup for "clip.EXE", and on a
// real Windows runner the fixture dir must come BEFORE C:\Windows\System32 in
// PATH or the real clip.exe would satisfy the lookup instead (issue #1211).
describe("win32 clip lookup", () => {
  test("splits PATH on ';', finds clip.EXE through PATHEXT and returns the absolute path", () => {
    const empty = tmp("clip-empty-");
    const withClip = tmp("clip-bin-");
    writeFileSync(join(withClip, "clip.EXE"), "");
    const env = { PATH: `${withClip};${empty};C:\\Windows\\System32`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    expect(clipboardCommand("win32", env)).toEqual({ command: `${withClip}/clip.EXE`, args: [] });
    expect(clipboardAvailable("win32", env)).toBe(true);
  });

  test("does not split win32 PATH on ':' (a posix-joined PATH is a single entry there)", () => {
    const withClip = tmp("clip-bin-");
    writeFileSync(join(withClip, "clip.EXE"), "");
    expect(clipboardAvailable("win32", { PATH: `C:\\Windows:${withClip}`, PATHEXT: ".EXE" })).toBe(false);
  });

  test("only .exe/.com count — .bat/.cmd fixtures are ignored (a shell-free spawn cannot launch them)", () => {
    const withClip = tmp("clip-bin-");
    // A second fixture dir (never a real PATH entry like C:\Windows\System32 —
    // its real clip.exe would satisfy the lookup on a Windows runner) keeps
    // the "skip .bat/.cmd, keep searching" path hermetic on every OS.
    const empty = tmp("clip-empty-");
    writeFileSync(join(withClip, "clip.BAT"), "");
    writeFileSync(join(withClip, "clip.CMD"), "");
    const env = { PATH: `${withClip};${empty}`, PATHEXT: ".BAT;.CMD;.EXE;.COM" };
    expect(clipboardCommand("win32", env)).toBeNull();
    expect(clipboardAvailable("win32", env)).toBe(false);
  });

  test("PATHEXT still drives order between .com and .exe", () => {
    const withClip = tmp("clip-bin-");
    writeFileSync(join(withClip, "clip.COM"), "");
    writeFileSync(join(withClip, "clip.EXE"), "");
    expect(clipboardCommand("win32", { PATH: withClip, PATHEXT: ".EXE;.COM" })?.command).toBe(`${withClip}/clip.EXE`);
    expect(clipboardCommand("win32", { PATH: withClip, PATHEXT: ".COM;.EXE" })?.command).toBe(`${withClip}/clip.COM`);
  });

  test("copyToClipboard spawns the resolved absolute path with windowsHide and handles stdin EPIPE", () => {
    const withClip = tmp("clip-bin-");
    writeFileSync(join(withClip, "clip.EXE"), "");
    const env = { PATH: `"${withClip}";C:\\Windows\\System32`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const spawned: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    let stdinErrorHandler: (() => void) | undefined;
    const fakeSpawn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
      spawned.push({ cmd, args, opts });
      return {
        on: () => {},
        stdin: {
          on: (ev: string, fn: () => void) => {
            if (ev === "error") stdinErrorHandler = fn;
          },
          write: () => {},
          end: () => {},
        },
      };
    }) as unknown as typeof spawn;
    expect(copyToClipboard("code123", "win32", fakeSpawn, env)).toBe(true);
    expect(spawned).toEqual([
      {
        cmd: `${withClip}/clip.EXE`,
        args: [],
        opts: { stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
      },
    ]);
    expect(stdinErrorHandler).toBeDefined();
    expect(() => stdinErrorHandler?.()).not.toThrow();
  });

  test("strips surrounding quotes from Windows PATH entries", () => {
    const withClip = tmp("clip-quoted-");
    writeFileSync(join(withClip, "clip.EXE"), "");
    const env = { PATH: `"${withClip}";""`, PATHEXT: ".EXE" };
    expect(clipboardCommand("win32", env)).toEqual({ command: `${withClip}/clip.EXE`, args: [] });
  });

  test("non-ASCII UTF-8 text on win32 prefers PowerShell Set-Clipboard and falls back to clip.exe", () => {
    const withPs = tmp("clip-ps-");
    const withClip = tmp("clip-only-");
    writeFileSync(join(withPs, "powershell.EXE"), "");
    writeFileSync(join(withClip, "clip.EXE"), "");
    const psCmd = clipboardCommand("win32", { PATH: `${withPs};${withClip}`, PATHEXT: ".EXE" }, "café 🚀");
    expect(psCmd?.command).toBe(`${withPs}/powershell.EXE`);
    expect(psCmd?.args.join(" ")).toContain("Set-Clipboard");
    expect(psCmd?.args.join(" ")).toContain("UTF8");
    // Falls back to clip.exe when PowerShell is absent
    const fallback = clipboardCommand("win32", { PATH: withClip, PATHEXT: ".EXE" }, "café 🚀");
    expect(fallback).toEqual({ command: `${withClip}/clip.EXE`, args: [] });
    // ASCII still uses clip.exe directly
    const ascii = clipboardCommand("win32", { PATH: `${withPs};${withClip}`, PATHEXT: ".EXE" }, "ABCD-1234");
    expect(ascii).toEqual({ command: `${withClip}/clip.EXE`, args: [] });
  });
});

describe("linux clipboard fallback chain", () => {
  const x11 = (path: string) => ({ DISPLAY: ":0", PATH: path });
  const wayland = (path: string) => ({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1", PATH: path });

  test("Wayland: wl-copy is preferred when all three are on PATH", () => {
    const a = tmp("clip-a-"), b = tmp("clip-b-"), c = tmp("clip-c-");
    writeFileSync(join(a, "wl-copy"), "");
    writeFileSync(join(b, "xclip"), "");
    writeFileSync(join(c, "xsel"), "");
    expect(clipboardCommand("linux", wayland([b, c, a].join(delimiter)))).toEqual({ command: "wl-copy", args: [] });
  });

  test("X11 only (DISPLAY set, WAYLAND_DISPLAY unset): wl-copy is never picked — xclip, then xsel", () => {
    const a = tmp("clip-a-"), b = tmp("clip-b-"), c = tmp("clip-c-");
    writeFileSync(join(a, "wl-copy"), "");
    writeFileSync(join(b, "xclip"), "");
    writeFileSync(join(c, "xsel"), "");
    expect(clipboardCommand("linux", x11([a, b, c].join(delimiter)))).toEqual({ command: "xclip", args: ["-selection", "clipboard"] });
    expect(clipboardCommand("linux", x11([a, c].join(delimiter)))).toEqual({ command: "xsel", args: ["--clipboard", "--input"] });
    // wl-copy alone on X11 is not a usable clipboard for us.
    expect(clipboardCommand("linux", x11(a))).toBeNull();
    expect(clipboardAvailable("linux", x11(a))).toBe(false);
  });

  test("Wayland without wl-copy falls back to xclip, then xsel", () => {
    const b = tmp("clip-b-"), c = tmp("clip-c-");
    writeFileSync(join(b, "xclip"), "");
    writeFileSync(join(c, "xsel"), "");
    expect(clipboardCommand("linux", wayland([c, b].join(delimiter)))).toEqual({ command: "xclip", args: ["-selection", "clipboard"] });
    expect(clipboardCommand("linux", wayland(c))).toEqual({ command: "xsel", args: ["--clipboard", "--input"] });
  });

  test("none of the three installed -> no command, copy returns false", () => {
    const empty = tmp("clip-empty-");
    expect(clipboardCommand("linux", wayland(empty))).toBeNull();
    expect(clipboardCommand("linux", x11(empty))).toBeNull();
    expect(copyToClipboard("x", "linux", undefined, x11(empty))).toBe(false);
  });
});
