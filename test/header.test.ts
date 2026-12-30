import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { COMPACTION_NOTE, CONSENT_NOTICE_LINE, createHeaderExtension, fitTail, freeModelBase, gitBranch, headerLines, helpLines, placeLine, type ThemeLike } from "../src/header";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

function asObjectExtension(ext: unknown): { name: string; factory: (pi: unknown) => void } {
  return ext as { name: string; factory: (pi: unknown) => void };
}

/** Fake theme: readable markers instead of real ANSI. */
function fakeTheme(): ThemeLike {
  return {
    fg: (color, text) => `<fg:${color}>${text}</fg>`,
    bold: (text) => `<b>${text}</b>`,
  };
}
const plain = (s: string) => s.replace(/<\/?b>|<fg:[a-z]+>|<\/fg>/g, "");

const FREE = "Particle · 🔥 Free Unlimited: limited time";

describe("headerLines: title and consent notice", () => {
  test("free model: mark, version, fire, model, orange label, plus dim consent notice", () => {
    const lines = headerLines(fakeTheme(), FREE, 120, "0.6.15");
    expect(lines).toHaveLength(2);
    expect(plain(lines[0]!)).toBe(" ›π Freepi v0.6.15 · 🔥 Particle · Free Unlimited: limited time");
    expect(lines[0]).toContain("<fg:accent>›π</fg>");
    expect(lines[0]).toContain("<fg:warning>Free Unlimited: limited time</fg>");
    expect(lines[1]).toBe(` <fg:dim>${CONSENT_NOTICE_LINE}</fg>`);
  });

  test("paid model: name only, no fire and no free label, plus dim consent notice", () => {
    const lines = headerLines(fakeTheme(), "Claude Haiku 5.5", 120, "0.6.15");
    expect(lines).toHaveLength(2);
    expect(plain(lines[0]!)).toBe(" ›π Freepi v0.6.15 · Claude Haiku 5.5");
    expect(lines[0]).not.toContain("🔥");
    expect(lines[0]).not.toContain("Free Unlimited");
    expect(lines[1]).toBe(` <fg:dim>${CONSENT_NOTICE_LINE}</fg>`);
  });

  test("the Ultrafast paid picker label is never treated as a free model", () => {
    const name = "DeepSeek V4.1 Flash Ultrafast 🔥🔥🔥 · ~105x usage";
    expect(freeModelBase(name)).toBeUndefined();
    expect(headerLines(fakeTheme(), name, 120, "0.6.15").join("\n")).toContain(name);
  });

  test("startup noise is gone while keeping the one-line Terms & Privacy consent notice", () => {
    const text = headerLines(fakeTheme(), FREE, 120).join("\n");
    for (const gone of ["Welcome", "ads and training", "doesn't use any credits", "/usage", "ctrl+o"]) {
      expect(text).not.toContain(gone);
    }
    expect(text).toContain("By using Freepi, you consent to our Terms (/tos) and Privacy Policy (/privacy-policy).");
  });

  test("the update banner follows the header line", () => {
    const text = headerLines(fakeTheme(), FREE, 100, "0.6.15", "0.7.0").join("\n");
    expect(text).toContain("New version 0.7.0 is available. Run /whats-new or /update");
    expect(text).not.toContain("pi update");
  });

  test("a line wider than the terminal is shown dim and truncated on plain text", () => {
    const lines = headerLines(fakeTheme(), FREE, 30, "0.6.15");
    expect(lines[0]).toStartWith(" <fg:dim>");
    expect(plain(lines[0]!).length).toBeLessThanOrEqual(30);
  });

  test("on an 80-column terminal, the consent notice wraps cleanly so /tos and /privacy-policy stay readable", () => {
    const lines = headerLines(fakeTheme(), "Claude Haiku 5.5", 80, "0.6.15");
    const joined = lines.map(plain).join("\n");
    expect(joined).toContain("/tos");
    expect(joined).toContain("/privacy-policy");
    for (const l of lines) {
      expect(plain(l).length).toBeLessThanOrEqual(80);
    }
  });

  test("a CJK model name is measured in columns, not JS length, when truncating", () => {
    // 20 wide characters = 40 columns: a length check would call this 20 and keep it all.
    const name = "漢".repeat(20);
    const width = 30;
    const line = headerLines(fakeTheme(), name, width, "0.6.15")[0]!;
    expect(visibleWidth(plain(line))).toBeLessThanOrEqual(width);
  });
});

describe("freeModelBase", () => {
  test("takes the short name from a free picker name", () => {
    expect(freeModelBase(FREE)).toBe("Particle");
    expect(freeModelBase("Claude Haiku 5.5")).toBeUndefined();
    expect(freeModelBase(undefined)).toBeUndefined();
  });
});

describe("/help lists every command", () => {
  test("includes the commands that left the startup screen, /tos and /privacy-policy among them", () => {
    const text = helpLines().join("\n");
    for (const c of ["/model", "/login", "/usage", "/dashboard", "/import", "/tos", "/privacy-policy", "/tools", "/buy-credits", "/close-other-session", "/invite", "/referrals", "/redeem", "/update", "/help"]) {
      expect(text).toContain(c);
    }
  });

  test("lists the ! shell-command prefix", () => {
    expect(helpLines().join("\n")).toContain("!<command>");
    expect(helpLines().join("\n")).toContain("!!<command>");
  });

  test("has no /support command", () => {
    expect(helpLines().join("\n")).not.toContain("/support");
  });

  test("groups commands under Core, Account & Credits, Shell & Other, and More", () => {
    const lines = helpLines([{ name: "todos", description: "task list" }]);
    expect(lines).toContain("Core");
    expect(lines).toContain("Account & Credits");
    expect(lines).toContain("Shell & Other");
    expect(lines).toContain("More");
    expect(lines.indexOf("Core")).toBeLessThan(lines.indexOf("Account & Credits"));
    expect(lines.indexOf("Account & Credits")).toBeLessThan(lines.indexOf("Shell & Other"));
    expect(lines.indexOf("Shell & Other")).toBeLessThan(lines.indexOf("More"));
  });

  test("hive is hidden unless FREEPI_HIVE=1", () => {
    const prev = process.env.FREEPI_HIVE;
    delete process.env.FREEPI_HIVE;
    expect(helpLines().join("\n")).not.toContain("/hive");
    process.env.FREEPI_HIVE = "1";
    try {
      expect(helpLines().join("\n")).toContain("/hive");
    } finally {
      if (prev === undefined) delete process.env.FREEPI_HIVE;
      else process.env.FREEPI_HIVE = prev;
    }
  });
});

describe("createHeaderExtension", () => {
  function setup() {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => unknown }>();
    const pi = {
      on: (name: string, h: (e: unknown, c: unknown) => void) => handlers.set(name, h),
      registerCommand: (name: string, o: { handler: (args: string, ctx: unknown) => unknown }) => commands.set(name, o),
      getCommands: () => [
        { name: "bug", description: "Report a bug", source: "extension" },
        { name: "whats-new", description: "recent releases", source: "extension" },
        { name: "some-skill", description: "x", source: "skill" },
      ],
    };
    return { pi, handlers, commands };
  }

  test("session_start sets the thinking label and a header that follows the active model", () => {
    const { pi, handlers } = setup();
    asObjectExtension(
      createHeaderExtension({ modelName: FREE, modelNameFor: (id) => (id === "particle" ? FREE : "Claude Haiku 5.5") }),
    ).factory(pi);
    let label: string | undefined;
    let factory: ((t: unknown, th: ThemeLike) => { render(w: number): string[] }) | undefined;
    const ctx = { model: { id: "particle" } as { id: string }, ui: { setHiddenThinkingLabel: (l: string) => (label = l), setHeader: (f: typeof factory) => (factory = f) } };
    handlers.get("session_start")!({}, ctx);
    expect(label).toBe("Thinking…");
    const comp = factory!({}, fakeTheme());
    expect(plain(comp.render(120).join(""))).toContain("🔥 Particle");
    ctx.model = { id: "claude-haiku-5.5" }; // /model switch to a paid model
    const after = plain(comp.render(120).join(""));
    expect(after).toContain("Claude Haiku 5.5");
    expect(after).not.toContain("🔥");
  });

  test("startup notes are a widget that survives later notifications and clears at the first prompt", () => {
    const { pi, handlers } = setup();
    asObjectExtension(createHeaderExtension({ modelName: FREE, startupNotes: ["\nAdded 10 credits.\n", "Tip: x"] })).factory(pi);
    const widgets = new Map<string, unknown>();
    const notifies: string[] = [];
    const ctx = {
      ui: {
        setHiddenThinkingLabel() {},
        setHeader() {},
        notify: (m: string) => notifies.push(m),
        setWidget: (k: string, f: unknown) => (f === undefined ? widgets.delete(k) : widgets.set(k, f)),
      },
    };
    handlers.get("session_start")!({}, ctx);
    handlers.get("session_start")!({}, ctx);
    expect(notifies).toEqual([]); // never a notification: the next one (/help, a model switch) would replace it
    const factory = widgets.get("freepi-startup-notes") as (t: unknown, th: ThemeLike) => { render(w: number): string[] };
    expect(plain(factory({}, fakeTheme()).render(80).join("\n"))).toContain("Added 10 credits.");
    expect(plain(factory({}, fakeTheme()).render(80).join("\n"))).toContain("Tip: x");
    handlers.get("agent_start")!({}, ctx); // first prompt
    expect(widgets.has("freepi-startup-notes")).toBe(false);
  });

  test("/help prints the command list", () => {
    const { pi, commands } = setup();
    asObjectExtension(createHeaderExtension({ modelName: FREE })).factory(pi);
    const notes: string[] = [];
    commands.get("help")!.handler("", { ui: { notify: (m: string) => notes.push(m) } });
    expect(notes[0]).toContain("/privacy-policy");
    for (const c of ["/bug", "/whats-new", "/new", "/resume", "/compact", "/logout"]) expect(notes[0]).toContain(c);
    expect(notes[0]).not.toContain("some-skill");
  });

  test("automatic compaction prints the one-line note; manual /compact does not", async () => {
    const { pi, handlers } = setup();
    asObjectExtension(createHeaderExtension({ modelName: FREE })).factory(pi);
    const notes: string[] = [];
    const ctx = { ui: { notify: (m: string) => notes.push(m) } };
    handlers.get("session_compact")!({ reason: "manual" }, ctx);
    expect(notes).toEqual([]);
    handlers.get("session_compact")!({ reason: "threshold" }, ctx);
    handlers.get("session_compact")!({ reason: "overflow" }, ctx);
    await new Promise((r) => setTimeout(r, 400)); // the note is printed just after pi rebuilds the chat
    expect(notes).toEqual([COMPACTION_NOTE]); // back-to-back events print one note
    expect(COMPACTION_NOTE).toBe("◇ Long conversation: earlier steps were summarized to keep replies fast. Some models summarize sooner than others.");
  });

  test("turn_end refreshes the git branch shown in the header after a mid-session checkout", () => {
    const repo = mkdtempSync(join(tmpdir(), "hdr-branch-"));
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git/HEAD"), "ref: refs/heads/main\n");
    const { pi, handlers } = setup();
    asObjectExtension(createHeaderExtension({ modelName: FREE })).factory(pi);
    let factory: ((t: unknown, th: ThemeLike) => { render(w: number): string[] }) | undefined;
    const ctx = {
      cwd: repo,
      model: { id: "particle" },
      ui: { setHiddenThinkingLabel() {}, setHeader: (f: typeof factory) => (factory = f) },
    };
    handlers.get("session_start")!({}, ctx);
    const comp = factory!({}, fakeTheme());
    expect(plain(comp.render(120).join("\n"))).toContain("(main)");
    writeFileSync(join(repo, ".git/HEAD"), "ref: refs/heads/feat/new-branch\n");
    handlers.get("turn_end")!({}, ctx);
    expect(plain(comp.render(120).join("\n"))).toContain("(feat/new-branch)");
  });

  test("updateOffer defaults Enter to Keep working, runs once across /new, calls onShown, and gates deferredInitialMessage", async () => {
    let shownCount = 0;
    let acceptCount = 0;
    let declineCount = 0;
    const sentMessages: string[] = [];
    const selectedChoices: string[][] = [];

    const ext = asObjectExtension(
      createHeaderExtension({
        modelName: FREE,
        updateLatest: "0.9.0",
        deferredInitialMessage: "imported session prompt",
        updateOffer: {
          latest: "0.9.0",
          card: "What's new in 0.9.0",
          onShown: () => {
            shownCount += 1;
          },
          onAccept: () => {
            acceptCount += 1;
          },
          onDecline: () => {
            declineCount += 1;
            return Promise.resolve({ version: "0.9.0", status: "skipped" as const });
          },
        },
      }),
    );

    const runSession = (pickIndex: number) => {
      const { pi, handlers } = setup();
      (pi as unknown as { sendUserMessage: (m: string) => void }).sendUserMessage = (m: string) => sentMessages.push(m);
      ext.factory(pi);
      const ctx = {
        cwd: tmpdir(),
        model: { id: "particle" },
        shutdown() {},
        ui: {
          setHiddenThinkingLabel() {},
          setHeader() {},
          setWidget() {},
          notify() {},
          select: async (_title: string, options: string[]) => {
            selectedChoices.push(options);
            return options[pickIndex];
          },
        },
      };
      handlers.get("session_start")!({}, ctx);
    };

    // First launch: pressing Enter selects index 0 ("Keep working..."), never Update now.
    runSession(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(shownCount).toBe(1);
    expect(selectedChoices).toHaveLength(1);
    expect(selectedChoices[0]![0]).toContain("Keep working");
    expect(selectedChoices[0]![1]).toContain("Update to 0.9.0");
    expect(acceptCount).toBe(0);
    expect(declineCount).toBe(1);
    expect(sentMessages).toEqual(["imported session prompt"]);

    // Second factory invocation (simulating /new) must NOT show the offer again.
    runSession(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(shownCount).toBe(1);
    expect(selectedChoices).toHaveLength(1);
  });

  test("updateOffer accept path shuts down without sending deferredInitialMessage", async () => {
    let acceptCount = 0;
    let shutdownCount = 0;
    const sentMessages: string[] = [];
    const { pi, handlers } = setup();
    (pi as unknown as { sendUserMessage: (m: string) => void }).sendUserMessage = (m: string) => sentMessages.push(m);
    asObjectExtension(
      createHeaderExtension({
        modelName: FREE,
        updateLatest: "0.9.0",
        deferredInitialMessage: "imported session prompt",
        updateOffer: {
          latest: "0.9.0",
          card: "What's new in 0.9.0",
          onAccept: () => {
            acceptCount += 1;
          },
          onDecline: () => undefined,
        },
      }),
    ).factory(pi);
    const ctx = {
      cwd: tmpdir(),
      model: { id: "particle" },
      shutdown() {
        shutdownCount += 1;
      },
      ui: {
        setHiddenThinkingLabel() {},
        setHeader() {},
        setWidget() {},
        notify() {},
        select: async (_title: string, options: string[]) => options[1],
      },
    };
    handlers.get("session_start")!({}, ctx);
    await new Promise((r) => setTimeout(r, 10));
    expect(acceptCount).toBe(1);
    expect(shutdownCount).toBe(1);
    expect(sentMessages).toEqual([]);
  });
});

describe("header place line", () => {
  test("a dim folder and branch line sits under the title, cut to the width", () => {
    const lines = headerLines(fakeTheme(), "Claude Haiku 5.5", 120, "0.6.15", undefined, "~/develop/app (main)");
    expect(lines[1]).toBe(" <fg:dim>~/develop/app (main)</fg>");
    expect(lines[2]).toBe(` <fg:dim>${CONSENT_NOTICE_LINE}</fg>`);
    const narrow = headerLines(fakeTheme(), "M", 13, "0.6.15", undefined, "~/a/very/long/app (main)");
    expect(plain(narrow[1]!)).toBe(" …/app (main)");
    expect(headerLines(fakeTheme(), "M", 120, "0.6.15")).toHaveLength(2);
  });

  test("placeLine shortens home and adds the branch", () => {
    const home = join(sep, "home", "u"); // the platform's own separator: placeLine matches home + sep
    expect(placeLine(join(home, "app"), "main", home)).toBe(`~${sep}app (main)`);
    expect(placeLine(join(sep, "srv", "app"), undefined, home)).toBe(join(sep, "srv", "app"));
    expect(placeLine(home, "dev", home)).toBe("~ (dev)");
  });

  test("gitBranch reads HEAD from a repo, a worktree .git file, and gives up on detached or no repo", () => {
    const root = mkdtempSync(join(tmpdir(), "gb-"));
    mkdirSync(join(root, "repo/.git"), { recursive: true });
    mkdirSync(join(root, "repo/src"), { recursive: true });
    writeFileSync(join(root, "repo/.git/HEAD"), "ref: refs/heads/feat/x\n");
    expect(gitBranch(join(root, "repo/src"))).toBe("feat/x");
    mkdirSync(join(root, "wt"));
    mkdirSync(join(root, "repo/.git/worktrees/wt"), { recursive: true });
    writeFileSync(join(root, "repo/.git/worktrees/wt/HEAD"), "ref: refs/heads/other\n");
    writeFileSync(join(root, "wt/.git"), `gitdir: ${join(root, "repo/.git/worktrees/wt")}\n`);
    expect(gitBranch(join(root, "wt"))).toBe("other");
    writeFileSync(join(root, "repo/.git/HEAD"), "0123456789abcdef\n");
    expect(gitBranch(join(root, "repo"))).toBeUndefined();
    expect(gitBranch(tmpdir())).toBeUndefined();
    writeFileSync(join(root, "repo/.git/HEAD"), "ref: refs/heads/.invalid\n"); // reftable placeholder
    expect(gitBranch(join(root, "repo"))).toBeUndefined();
    mkdirSync(join(root, "bad"));
    writeFileSync(join(root, "bad/.git"), "not a pointer\n");
    writeFileSync(join(root, "bad/HEAD"), "ref: refs/heads/spoof\n"); // an ordinary project file must not count
    expect(gitBranch(join(root, "bad"))).toBeUndefined();
  });
});

describe("fitTail", () => {
  test("cuts by terminal columns from the left, never splitting a character, and neutralises control characters", () => {
    expect(fitTail("~/東京東京 (main)", 12)).toBe("…東京 (main)");
    expect(fitTail("~/a/😀😀 (dev)", 9)).toBe("…😀 (dev)");
    expect(fitTail("~/a\nb", 20)).toBe("~/a?b");
    expect(fitTail("short", 20)).toBe("short");
  });
});

describe("placeLine on Windows", () => {
  test("shortens home prefix case-insensitively with backslash or forward-slash separators", () => {
    expect(placeLine("C:\\Users\\Dev", "main", "C:\\Users\\Dev", "win32")).toBe("~ (main)");
    expect(placeLine("c:\\users\\dev\\app", "main", "C:\\Users\\Dev", "win32")).toBe("~\\app (main)");
    expect(placeLine("C:/Users/Dev/app", undefined, "C:\\Users\\Dev\\", "win32")).toBe("~/app");
    expect(placeLine("C:\\Users\\Dev2\\app", "main", "C:\\Users\\Dev", "win32")).toBe("C:\\Users\\Dev2\\app (main)");
  });
});
