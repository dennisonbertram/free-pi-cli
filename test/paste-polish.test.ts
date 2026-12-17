import { describe, expect, test } from "bun:test";
import {
  formatPasteMarker,
  installPastePolish,
  isFallbackPasteKey,
  isWindowsDrivePath,
  shouldCollapsePaste,
  wrapBracketedPaste,
} from "../src/paste-polish";

describe("paste-polish helpers", () => {
  test("recognizes Ctrl+V on win32/WSL and non-Latin Alt+V everywhere", () => {
    expect(isFallbackPasteKey("\x16", "win32", {})).toBe(true);
    expect(isFallbackPasteKey("\x16", "linux", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(true);
    expect(isFallbackPasteKey("\x16", "darwin", {})).toBe(false);
    expect(isFallbackPasteKey("\x16", "linux", {})).toBe(false);
    // Russian Alt+V (\x1bм) works on all platforms
    expect(isFallbackPasteKey("\x1b\u043c", "darwin", {})).toBe(true);
    expect(isFallbackPasteKey("\x1b\u043c", "win32", {})).toBe(true);
    expect(isFallbackPasteKey("\x1b\u041c", "linux", {})).toBe(true);
  });

  test("wrapBracketedPaste strips embedded paste end markers", () => {
    expect(wrapBracketedPaste("hello\x1b[201~world")).toBe("\x1b[200~helloworld\x1b[201~");
  });

  test("shouldCollapsePaste triggers at >= 4 lines or > 400 chars", () => {
    expect(shouldCollapsePaste("a\nb\nc")).toBe(false);
    expect(shouldCollapsePaste("a\nb\nc\nd")).toBe(true);
    expect(shouldCollapsePaste("x".repeat(400))).toBe(false);
    expect(shouldCollapsePaste("x".repeat(401))).toBe(true);
  });

  test("formatPasteMarker formats line count or char count matching pi-tui Editor", () => {
    expect(formatPasteMarker(1, "a\nb\nc\nd")).toBe("[paste #1 +4 lines]");
    expect(formatPasteMarker(2, "x".repeat(450))).toBe("[paste #2 450 chars]");
  });

  test("isWindowsDrivePath matches drive-letter paths", () => {
    expect(isWindowsDrivePath("C:\\Users\\dev\\app.ts")).toBe(true);
    expect(isWindowsDrivePath("d:\\proj\\main.dart")).toBe(true);
    expect(isWindowsDrivePath("/Users/dev/app.ts")).toBe(false);
  });
});

describe("installPastePolish", () => {
  test("routes win32 Ctrl+V and Russian Alt+V to onPasteImage", () => {
    let pasteCalls = 0;
    const seen: string[] = [];
    const editor = {
      isInPaste: false,
      onPasteImage: () => { pasteCalls += 1; },
      handleInput: (data: string) => { seen.push(data); },
    };
    const { dispose } = installPastePolish({ defaultEditor: editor }, { platform: "win32", env: {} });
    try {
      editor.handleInput("\x16");
      editor.handleInput("\x1b\u043c");
      editor.handleInput("a");
      expect(pasteCalls).toBe(2);
      expect(seen).toEqual(["a"]);
    } finally {
      dispose();
    }
  });

  test("flushes stuck editor pasteMode after watchdog timeout", async () => {
    const received: string[] = [];
    const editor = {
      isInPaste: false,
      handleInput(data: string) {
        received.push(data);
        if (data.startsWith("\x1b[200~")) this.isInPaste = true;
        if (data.includes("\x1b[201~")) this.isInPaste = false;
      },
    };
    const { dispose } = installPastePolish({ defaultEditor: editor }, { watchdogMs: 25 });
    try {
      editor.handleInput("\x1b[200~truncated paste");
      expect(editor.isInPaste).toBe(true);
      await new Promise((r) => setTimeout(r, 60));
      expect(editor.isInPaste).toBe(false);
      expect(received[received.length - 1]).toBe("\x1b[201~");
    } finally {
      dispose();
    }
  });

  test("flushes stuck StdinBuffer created lazily via terminal.setupStdinBuffer", async () => {
    const emitted: string[] = [];
    const terminal: { stdinBuffer?: Record<string, unknown>; setupStdinBuffer: () => void } = {
      stdinBuffer: undefined,
      setupStdinBuffer() {
        this.stdinBuffer = {
          pasteMode: false,
          pasteBuffer: "",
          process(data: Buffer | string) {
            const s = String(data);
            if (s.startsWith("\x1b[200~")) {
              this.pasteMode = true;
              this.pasteBuffer = String(this.pasteBuffer) + s.slice(6);
            }
          },
          emit(evt: string, val: unknown) {
            if (evt === "paste") emitted.push(String(val));
            return true;
          },
        };
      },
    };
    const { dispose } = installPastePolish({ ui: { terminal } }, { watchdogMs: 25 });
    try {
      terminal.setupStdinBuffer();
      const buf = terminal.stdinBuffer as { pasteMode: boolean; process: (s: string) => void };
      buf.process("\x1b[200~lost-end-marker");
      expect(buf.pasteMode).toBe(true);
      await new Promise((r) => setTimeout(r, 60));
      expect(buf.pasteMode).toBe(false);
      expect(emitted).toEqual(["lost-end-marker"]);
    } finally {
      dispose();
    }
  });

  test("collapses >= 4 line pastes into pi-tui [paste #N ...] marker and auto-spaces Windows paths", () => {
    let inserted = "";
    const editor = {
      pastes: new Map<number, string>(),
      pasteCounter: 0,
      getText: () => inserted,
      insertTextAtCursor: (t: string) => { inserted += t; },
      handlePaste: (t: string) => { inserted += t; },
    };
    const { dispose } = installPastePolish({ defaultEditor: editor });
    try {
      editor.handlePaste("line1\nline2\nline3\nline4");
      expect(inserted).toBe("[paste #1 +4 lines]");
      expect(editor.pastes.get(1)).toBe("line1\nline2\nline3\nline4");

      editor.handlePaste("C:\\Users\\dev\\file.ts");
      expect(inserted).toBe("[paste #1 +4 lines] C:\\Users\\dev\\file.ts");
    } finally {
      dispose();
    }
  });
});
