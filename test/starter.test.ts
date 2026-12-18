import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type RunDeps } from "../src/run";
import { saveJwt } from "../src/credentials";
import {
  formatStarterMenu,
  getStarterMarkerPath,
  parseStarterKey,
  starterChoices,
  STARTER_EMPTY,
  STARTER_GENERAL,
  STARTER_HEADER_GENERAL,
  STARTER_PROJECT,
} from "../src/starter";

const tmp = () => mkdtempSync(join(tmpdir(), "free-pi-starter-"));

describe("starterChoices", () => {
  test("project folder gets the project set, empty/.DS_Store the build set, home/general folders the safe general set", () => {
    const home = tmp();
    writeFileSync(join(home, "package.json"), "{}");
    const desktop = join(home, "Desktop");
    const downloads = join(home, "Downloads");
    mkdirSync(desktop, { recursive: true });
    mkdirSync(downloads, { recursive: true });
    const proj = tmp();
    writeFileSync(join(proj, "package.json"), "{}");
    const dsOnly = tmp();
    writeFileSync(join(dsOnly, ".DS_Store"), "");
    const other = tmp();
    writeFileSync(join(other, "notes.txt"), "x");

    expect(starterChoices(proj, home)).toEqual(STARTER_PROJECT);
    expect(starterChoices(tmp(), home)).toEqual(STARTER_EMPTY);
    expect(starterChoices(dsOnly, home)).toEqual(STARTER_EMPTY);
    expect(starterChoices(other, home)).toEqual(STARTER_GENERAL);
    expect(starterChoices(home, home)).toEqual(STARTER_GENERAL);
    expect(starterChoices(desktop, home)).toEqual(STARTER_GENERAL);
    expect(starterChoices(downloads, home)).toEqual(STARTER_GENERAL);
  });

  test("STARTER_GENERAL prompts are safe for home/general folders and formatStarterMenu renders its header", () => {
    expect(STARTER_GENERAL).toHaveLength(3);
    for (const c of STARTER_GENERAL) {
      expect(c.prompt).toMatch(/Do not modify any files|inside a new \.\/my-app subdirectory/);
    }
    const menu = formatStarterMenu(STARTER_GENERAL);
    expect(menu).toContain(STARTER_HEADER_GENERAL);
    for (const c of STARTER_GENERAL) expect(menu).toContain(c.label);
  });

  test("keys: 1-3 pick, anything else dismisses, Ctrl-C aborts", () => {
    expect(parseStarterKey("2", 3)).toBe(1);
    expect(parseStarterKey("4", 3)).toBe("dismiss");
    expect(parseStarterKey("\r", 3)).toBe("dismiss");
    expect(parseStarterKey("\x03", 3)).toBe("abort");
  });
});

function stubServer() {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/me") return Response.json({ user_id: "u1", handle: "octocat", remaining_usd_today: 5 });
      return new Response("nf", { status: 404 });
    },
  });
  return { url: `http://localhost:${server.port}`, stop: () => server.stop(true) };
}

async function launch(opts: {
  arm?: "control" | "treatment";
  tty?: boolean;
  key?: string;
  argv?: string[];
  cwd: string;
  dir?: string;
}) {
  const stub = stubServer();
  const dir = opts.dir ?? tmp();
  await saveJwt(join(dir, "credentials.json"), "jwt", { issuer: stub.url });
  const events: string[] = [];
  const logs: string[] = [];
  let message: string | undefined;
  let asked = 0;
  const prev = process.cwd();
  process.chdir(opts.cwd);
  try {
    const deps: RunDeps = {
      baseUrl: stub.url,
      agentDir: dir,
      credentialsPath: join(dir, "credentials.json"),
      promptConsent: async () => true,
      openBrowser: () => {},
      sleep: async () => {},
      launchPi: async (o) => {
        message = o.initialMessage;
      },
      log: (m) => logs.push(m),
      checkClientVersion: async () => ({
        action: "ok",
        ...(opts.arm ? { experiments: { first_session_starter: { variant: opts.arm } } } : {}),
      }),
      maybeSelfUpdate: async () => "blocked",
      stdinIsTTY: opts.tty ?? true,
      askStarterKey: async () => {
        asked++;
        return opts.key ?? "x";
      },
      reportStarterEvent: (e) => events.push(e),
    };
    await run(deps, opts.argv ?? ["node", "free-pi-cli"]);
  } finally {
    process.chdir(prev);
    stub.stop();
  }
  return { events, logs, message, asked, dir };
}

describe("first-session starter in run()", () => {
  const proj = () => {
    const d = tmp();
    writeFileSync(join(d, "package.json"), "{}");
    return d;
  };

  test("treatment: pick 1 sends that prompt as the first message, reports shown+picked", async () => {
    const r = await launch({ arm: "treatment", key: "1", cwd: proj() });
    expect(r.message).toBe(STARTER_PROJECT[0]!.prompt);
    expect(r.events).toEqual(["starter_shown", "starter_picked"]);
    expect(r.logs.join("\n")).toContain(STARTER_PROJECT[0]!.label);
  });

  test("treatment in an empty folder offers the build set", async () => {
    const r = await launch({ arm: "treatment", key: "1", cwd: tmp() });
    expect(r.message).toBe(STARTER_EMPTY[0]!.prompt);
  });

  test("treatment in a non-project general folder offers STARTER_GENERAL", async () => {
    const general = tmp();
    writeFileSync(join(general, "notes.txt"), "x");
    const r = await launch({ arm: "treatment", key: "1", cwd: general });
    expect(r.message).toBe(STARTER_GENERAL[0]!.prompt);
    expect(r.events).toEqual(["starter_shown", "starter_picked"]);
    expect(r.logs.join("\n")).toContain(STARTER_GENERAL[0]!.label);
  });

  test("dismiss: no message, shown only", async () => {
    const r = await launch({ arm: "treatment", key: "q", cwd: proj() });
    expect(r.message).toBeUndefined();
    expect(r.events).toEqual(["starter_shown"]);
  });

  test("shown once: a second launch (same agent dir) does not ask again", async () => {
    const cwd = proj();
    const first = await launch({ arm: "treatment", key: "q", cwd });
    expect(existsSync(getStarterMarkerPath(first.dir))).toBe(true);
    const second = await launch({ arm: "treatment", key: "1", cwd, dir: first.dir });
    expect(second.asked).toBe(0);
    expect(second.message).toBeUndefined();
  });

  test("control, missing flag, non-TTY, and a command-line prompt show nothing", async () => {
    for (const o of [
      { arm: "control" as const },
      { arm: undefined },
      { arm: "treatment" as const, tty: false },
      { arm: "treatment" as const, argv: ["node", "free-pi-cli", "fix it"] },
    ]) {
      const r = await launch({ ...o, key: "1", cwd: proj() });
      expect(r.asked).toBe(0);
      expect(r.message).toBeUndefined();
      expect(r.events).toEqual([]);
    }
  });
});

describe("starter key handling (exact chunk only)", () => {
  test("pasted text or a chunk with extra bytes skips; Ctrl-C anywhere cancels", () => {
    expect(parseStarterKey("2 fix my typo", 3)).toBe("dismiss");
    expect(parseStarterKey("2\r", 3)).toBe("dismiss");
    expect(parseStarterKey("2\x03", 3)).toBe("abort");
    expect(parseStarterKey("hello\x03", 3)).toBe("abort");
    expect(parseStarterKey("3", 3)).toBe(2);
  });
  test("FREEPI_NO_INTRO suppresses the picker", async () => {
    process.env.FREEPI_NO_INTRO = "1";
    try {
      const r = await launch({ arm: "treatment", key: "1", cwd: tmp() });
      expect(r.asked).toBe(0);
    } finally {
      delete process.env.FREEPI_NO_INTRO;
    }
  });
});
