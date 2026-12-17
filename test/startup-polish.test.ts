import { describe, expect, test } from "bun:test";
import { installStartupNewlineGuard } from "../src/pi-launch";

describe("installStartupNewlineGuard", () => {
  test("swallows stray leading \\n and \\r\\n on an empty editor within the startup window", () => {
    const received: string[] = [];
    let text = "";
    let clock = 1000;
    const mode = {
      defaultEditor: {
        getText: () => text,
        handleInput: (d: string) => {
          received.push(d);
          text += d;
        },
      },
    };
    installStartupNewlineGuard(mode, { now: () => clock, windowMs: 350 });

    // Buffered Enter from `y` + Enter at `[Y/n]` resume prompt arrives right after launch: dropped.
    mode.defaultEditor.handleInput("\n");
    mode.defaultEditor.handleInput("\r\n");
    expect(received).toEqual([]);
    expect(text).toBe("");

    // First real character passes through and permanently disarms the guard.
    clock = 1050;
    mode.defaultEditor.handleInput("h");
    mode.defaultEditor.handleInput("\n");
    expect(received).toEqual(["h", "\n"]);
  });

  test("allows intentional newlines once the startup window expires", () => {
    const received: string[] = [];
    let clock = 1000;
    const mode = {
      defaultEditor: {
        getText: () => "",
        handleInput: (d: string) => {
          received.push(d);
        },
      },
    };
    installStartupNewlineGuard(mode, { now: () => clock, windowMs: 350 });

    clock = 1400;
    mode.defaultEditor.handleInput("\n");
    expect(received).toEqual(["\n"]);
  });
});
