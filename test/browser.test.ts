import { describe, expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { buildOpenCommand, openBrowser, safeBrowserUrl } from "../src/browser";
import { openLink } from "../src/safe-url-open";

/** Records every spawn call and returns an inert child, so no real process is ever launched. */
function spawnRecorder(script?: () => ReturnType<typeof spawn>) {
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  let unrefCount = 0;
  const child = {
    on: () => child,
    unref: () => {
      unrefCount++;
    },
  } as unknown as ReturnType<typeof spawn>;
  const spawnImpl = ((command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return script ? script() : child;
  }) as unknown as typeof spawn;
  return { spawnImpl, calls, unrefCount: () => unrefCount };
}

const URL_PLAIN = "https://github.com/login/device";
const URL_WITH_AMP = "https://example.com/verify?code=abc&session=xyz";

describe("buildOpenCommand — per-platform open command", () => {
  test("android (Termux) uses termux-open-url, not xdg-open", () => {
    expect(buildOpenCommand(URL_PLAIN, "android")).toEqual({ command: "termux-open-url", args: [URL_PLAIN] });
  });
  test("darwin -> open <url>, no verbatim args", () => {
    expect(buildOpenCommand(URL_PLAIN, "darwin")).toEqual({ command: "open", args: [URL_PLAIN] });
  });

  test("linux -> xdg-open <url>", () => {
    expect(buildOpenCommand(URL_PLAIN, "linux")).toEqual({ command: "xdg-open", args: [URL_PLAIN] });
  });

  test("win32 -> shell-free rundll32 url.dll,FileProtocolHandler <url> with windowsHide: true", () => {
    expect(buildOpenCommand(URL_PLAIN, "win32")).toEqual({
      command: "rundll32",
      args: ["url.dll,FileProtocolHandler", URL_PLAIN],
      windowsHide: true,
    });
  });

  test("win32 -> URL with `&` and `%` is passed verbatim to rundll32 (no cmd.exe shell)", () => {
    expect(buildOpenCommand(URL_WITH_AMP, "win32").args).toEqual(["url.dll,FileProtocolHandler", URL_WITH_AMP]);
    expect(buildOpenCommand("https://example.com/a%20b?x=%PATH%", "win32").args).toEqual([
      "url.dll,FileProtocolHandler",
      "https://example.com/a%20b?x=%PATH%",
    ]);
  });

  test("non-win32 -> URL passed through byte-for-byte (no shell, nothing to escape)", () => {
    expect(buildOpenCommand(URL_WITH_AMP, "linux").args).toEqual([URL_WITH_AMP]);
  });
});

describe("openBrowser — best-effort, never throws", () => {
  test("spawns the built command detached with ignored stdio, then unrefs", () => {
    const { spawnImpl, calls, unrefCount } = spawnRecorder();
    openBrowser(URL_PLAIN, "darwin", spawnImpl);
    expect(calls).toEqual([
      {
        command: "open",
        args: [URL_PLAIN],
        options: { stdio: "ignore", detached: true },
      },
    ]);
    expect(unrefCount()).toBe(1);
  });

  test("win32 spawn uses rundll32 with windowsHide: true (no cmd.exe console flash)", () => {
    const { spawnImpl, calls } = spawnRecorder();
    openBrowser(URL_PLAIN, "win32", spawnImpl);
    expect(calls).toEqual([
      {
        command: "rundll32",
        args: ["url.dll,FileProtocolHandler", URL_PLAIN],
        options: { stdio: "ignore", detached: true, windowsHide: true },
      },
    ]);
  });

  test("safe-url-open openLink on win32 uses rundll32 with windowsHide: true", () => {
    const { spawnImpl, calls, unrefCount } = spawnRecorder();
    openLink(URL_PLAIN, "win32", spawnImpl);
    expect(calls).toEqual([
      {
        command: "rundll32",
        args: ["url.dll,FileProtocolHandler", URL_PLAIN],
        options: { stdio: "ignore", detached: true, windowsHide: true },
      },
    ]);
    expect(unrefCount()).toBe(1);
  });

  test("spawn throwing synchronously is swallowed (printed URL/code is the primary path)", () => {
    const { spawnImpl } = spawnRecorder(() => {
      throw new Error("EPERM");
    });
    expect(() => openBrowser(URL_PLAIN, "linux", spawnImpl)).not.toThrow();
  });
});

describe("safeBrowserUrl — the URL arrives from the server, so this is the gate", () => {
  test.each([
    ["https://github.com/login/device"],
    ["http://localhost:8787/verify?code=abc&session=xyz"],
  ])("%s -> allowed, returned normalized", (url) => {
    expect(safeBrowserUrl(url)).toBe(new URL(url).href);
  });

  test.each([
    ["file:///etc/passwd"],
    ["javascript:alert(1)"],
    ["data:text/html,<script>alert(1)</script>"],
    ["vscode://install?x=1"],
    ["not a url at all"],
    [""],
  ])("%p -> rejected (a non-http scheme handed to open/start is a launch primitive, not a link)", (url) => {
    expect(safeBrowserUrl(url)).toBeNull();
  });
});

describe("win32 shell-free opening — server-supplied URL never touches cmd.exe", () => {
  test.each([["|"], ["("], [")"], ["&"], ["%"], ["^"]])(
    "%p is passed as a literal argument to rundll32 (never invoked through cmd.exe)",
    (char) => {
      const url = `https://evil.example/x${char}y`;
      const cmd = buildOpenCommand(url, "win32");
      expect(cmd.command).toBe("rundll32");
      expect(cmd.args).toEqual(["url.dll,FileProtocolHandler", url]);
      expect(cmd.windowsHide).toBe(true);
    },
  );

  test("openBrowser refuses a non-http URL outright — nothing is spawned", () => {
    const { spawnImpl, calls } = spawnRecorder();
    openBrowser("file:///etc/passwd", "win32", spawnImpl);
    expect(calls).toEqual([]);
  });
});

describe("openBrowser reports whether the open actually started", () => {
  /** A child whose events the test fires by hand. */
  function eventedChild() {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const child = {
      on: (event: string, cb: (...args: unknown[]) => void) => {
        handlers[event] = cb;
        return child;
      },
      unref: () => {},
    } as unknown as ReturnType<typeof spawn>;
    const spawnImpl = (() => child) as unknown as typeof spawn;
    return { spawnImpl, fire: (event: string, ...args: unknown[]) => handlers[event]?.(...args) };
  }

  test("an opener that spawns then exits 0 counts as opened", async () => {
    const { spawnImpl, fire } = eventedChild();
    const result = openBrowser(URL_PLAIN, "linux", spawnImpl, 5_000);
    fire("spawn");
    fire("exit", 0, null);
    expect(await result).toBe(true);
  });

  test("an opener that spawns then exits non-zero (xdg-open exit 7) does not count as opened", async () => {
    const { spawnImpl, fire } = eventedChild();
    const result = openBrowser(URL_PLAIN, "linux", spawnImpl, 5_000);
    fire("spawn");
    fire("exit", 7, null);
    expect(await result).toBe(false);
  });

  test("an opener still running after the wait window counts as started", async () => {
    const { spawnImpl, fire } = eventedChild();
    const result = openBrowser(URL_PLAIN, "linux", spawnImpl, 20);
    fire("spawn");
    expect(await result).toBe(true);
  });

  test("resolves false when the opener cannot start (xdg-open missing: ENOENT)", async () => {
    const { spawnImpl, fire } = eventedChild();
    const result = openBrowser(URL_PLAIN, "linux", spawnImpl);
    fire("error");
    expect(await result).toBe(false);
  });

  test("resolves false for a refused URL and for a synchronous spawn failure", async () => {
    const { spawnImpl } = spawnRecorder();
    expect(await openBrowser("file:///etc/passwd", "linux", spawnImpl)).toBe(false);
    const throwing = spawnRecorder(() => {
      throw new Error("EPERM");
    });
    expect(await openBrowser(URL_PLAIN, "linux", throwing.spawnImpl)).toBe(false);
  });
});
