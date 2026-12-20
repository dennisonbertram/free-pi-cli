import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALWAYS_ON_MAX_CHARS,
  GLOBAL_SURFACE,
  PROJECT_SURFACE,
  isAllowedOnSurface,
  validateDreamTree,
} from "../src/dream-validate";
import { countUnreviewedSessions, parsePiSessionForDream, scanSessionsForDream } from "../src/dream-extract";
import {
  getRepoDreamState,
  markDreamCompleted,
  markDreamNudged,
  resetRepoDreamState,
  shouldNudgeDream,
} from "../src/dream-state";
import { readHarnessTree, saveHarnessChanges, treeChanges } from "../src/dream-files";
import { formatDreamPlan, parseDreamArgs, parseDreamProposal, resetDreamBackgroundForTests, runDreamCommand, waitForBackgroundDream } from "../src/dream";
import { maybeTip } from "../src/tips";

const dirs: string[] = [];
function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeSampleSession(sessionDir: string, name: string, opts: { id?: string; messages?: number; mtime?: Date } = {}): string {
  mkdirSync(sessionDir, { recursive: true });
  const filePath = join(sessionDir, `${name}.jsonl`);
  const id = opts.id ?? name;
  const count = opts.messages ?? 4;
  const lines: string[] = [
    JSON.stringify({ type: "session", id, timestamp: "2026-12-10T10:00:00Z", cwd: "/tmp/repo" }),
  ];
  for (let i = 0; i < count; i++) {
    if (i % 2 === 0) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `m${i}`,
          parentId: null,
          timestamp: "2026-12-10T10:01:00Z",
          message: { role: "user", content: `Please run bun test and fix auth bug ${i}` },
        }),
      );
    } else {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `m${i}`,
          parentId: null,
          timestamp: "2026-12-10T10:02:00Z",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", name: "bash", arguments: { command: "bun test packages/cli/test/auth.test.ts" } },
              { type: "text", text: "Checked auth tests and fixed the issue." },
            ],
          },
        }),
      );
    }
  }
  lines.push(
    JSON.stringify({
      type: "message",
      id: "err1",
      parentId: null,
      timestamp: "2026-12-10T10:02:30Z",
      message: { role: "toolResult", isError: true, toolName: "bash", content: "ENOENT: missing fixture" },
    }),
  );
  writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  if (opts.mtime) {
    utimesSync(filePath, opts.mtime, opts.mtime);
  }
  return filePath;
}

describe("dream-validate", () => {
  test("enforces editable surface paths for project and global scopes", () => {
    expect(isAllowedOnSurface(PROJECT_SURFACE, "AGENTS.md")).toBe(true);
    expect(isAllowedOnSurface(PROJECT_SURFACE, ".agents/skills/deploy-check/SKILL.md")).toBe(true);
    expect(isAllowedOnSurface(PROJECT_SURFACE, ".agents/skills/deploy-check/scripts/check.py")).toBe(true);
    expect(isAllowedOnSurface(PROJECT_SURFACE, "src/index.ts")).toBe(false);
    expect(isAllowedOnSurface(PROJECT_SURFACE, "../AGENTS.md")).toBe(false);

    expect(isAllowedOnSurface(GLOBAL_SURFACE, "AGENTS.md")).toBe(true);
    expect(isAllowedOnSurface(GLOBAL_SURFACE, "skills/concise-prs/SKILL.md")).toBe(true);
    expect(isAllowedOnSurface(GLOBAL_SURFACE, "credentials.json")).toBe(false);
  });

  test("auto-triggers a new skill in AGENTS.md and validates frontmatter & budget", () => {
    const before = { "AGENTS.md": "# Repo rules\n- Run bun test.\n" };
    const after: Record<string, string> = {
      "AGENTS.md": "# Repo rules\n- Run bun test.\n",
      ".agents/skills/db-migrate/SKILL.md": "---\nname: db-migrate\ndescription: running database migrations safely\n---\n# Steps\n1. Check migration order.\n",
    };
    const res = validateDreamTree(PROJECT_SURFACE, before, after);
    expect(res.ok).toBe(true);
    expect(res.autotriggered).toEqual(["db-migrate"]);
    expect(after["AGENTS.md"]).toContain("db-migrate");
  });

  test("rejects over-cap AGENTS.md, emptying existing AGENTS.md, and missing skill description", () => {
    const before = { "AGENTS.md": "Keep this." };
    const emptied = validateDreamTree(PROJECT_SURFACE, before, { "AGENTS.md": "   " });
    expect(emptied.ok).toBe(false);
    expect(emptied.errors.some((e) => e.includes("cannot be emptied"))).toBe(true);

    const overCap = validateDreamTree(PROJECT_SURFACE, before, {
      "AGENTS.md": "x".repeat(ALWAYS_ON_MAX_CHARS + 1),
    });
    expect(overCap.ok).toBe(false);
    expect(overCap.errors.some((e) => e.includes("over the"))).toBe(true);

    const badSkill = validateDreamTree(PROJECT_SURFACE, before, {
      "AGENTS.md": "Use foo-skill when needed.",
      ".agents/skills/foo-skill/SKILL.md": "# No frontmatter here",
    });
    expect(badSkill.ok).toBe(false);
    expect(badSkill.errors.some((e) => e.includes("description:"))).toBe(true);
  });
});

describe("dream-extract & dream-state", () => {
  test("extracts non-trivial sessions and ignores trivial ones", () => {
    const sdir = makeTemp("fp-dream-sess-");
    writeSampleSession(sdir, "tiny", { messages: 2, mtime: new Date("2026-12-11T10:00:00Z") });
    writeSampleSession(sdir, "real-1", { messages: 6, mtime: new Date("2026-12-12T10:00:00Z") });
    writeSampleSession(sdir, "real-2", { messages: 4, mtime: new Date("2026-12-13T10:00:00Z") });

    const digests = scanSessionsForDream({ sessionDir: sdir });
    expect(digests.map((d) => d.id)).toEqual(["real-1", "real-2"]);
    expect(digests[0]!.toolErrors).toBe(1);
    expect(digests[0]!.digest).toContain("bun test");
    expect(countUnreviewedSessions(sdir, "2026-12-12T12:00:00Z")).toBe(1);
  });

  test("redacts secrets in session digests", () => {
    const sdir = makeTemp("fp-dream-sec-");
    const fp = join(sdir, "sec.jsonl");
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const lines = [
      JSON.stringify({ type: "session", id: "sec", timestamp: "2026-12-10T10:00:00Z", cwd: "/tmp" }),
      JSON.stringify({ type: "message", id: "1", parentId: null, timestamp: "2026-12-10T10:01:00Z", message: { role: "user", content: `Use key ${secret}` } }),
      JSON.stringify({ type: "message", id: "2", parentId: null, timestamp: "2026-12-10T10:02:00Z", message: { role: "assistant", content: "ok" } }),
      JSON.stringify({ type: "message", id: "3", parentId: null, timestamp: "2026-12-10T10:03:00Z", message: { role: "user", content: "thanks" } }),
      JSON.stringify({ type: "message", id: "4", parentId: null, timestamp: "2026-12-10T10:04:00Z", message: { role: "assistant", content: "done" } }),
    ];
    writeFileSync(fp, lines.join("\n") + "\n", "utf8");
    const digest = parsePiSessionForDream(fp, new Date());
    expect(digest).toBeDefined();
    expect(digest!.digest).not.toContain(secret);
  });

  test("nudge eligibility respects session threshold, cooldown, and backoff", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    expect(shouldNudgeDream({ unreviewedSessions: 4, state: {}, now })).toBe(false);
    expect(shouldNudgeDream({ unreviewedSessions: 5, state: {}, now })).toBe(true);

    // 3 sessions + >= 7 days since lastDreamAt -> eligible
    expect(
      shouldNudgeDream({
        unreviewedSessions: 3,
        state: { lastDreamAt: "2026-12-01T00:00:00Z" },
        now,
      }),
    ).toBe(true);

    // Within 48h cooldown -> suppressed
    expect(
      shouldNudgeDream({
        unreviewedSessions: 6,
        state: { lastNudgedAt: "2026-12-17T12:00:00Z", nudgedSinceDream: 1 },
        now,
      }),
    ).toBe(false);

    // After 2 ignored nudges -> 7-day backoff
    expect(
      shouldNudgeDream({
        unreviewedSessions: 6,
        state: { lastNudgedAt: "2026-12-14T12:00:00Z", nudgedSinceDream: 2 },
        now,
      }),
    ).toBe(false);
  });

  test("maybeTip surfaces targeted /dream nudge when dreamSessionsDue > 0", () => {
    const agent = makeTemp("fp-dream-tip-");
    let nudged = 0;
    const tip = maybeTip({
      agentDir: agent,
      importAvailable: false,
      dreamSessionsDue: 6,
      onDreamNudgeShown: () => {
        nudged += 1;
      },
      random: () => 0.1,
      color: false,
    });
    expect(tip).toContain("6 sessions in this folder");
    expect(tip).toContain("/dream");
    expect(nudged).toBe(1);
  });
});

describe("runDreamCommand end-to-end", () => {
  test("explains project + global changes in plain English, asks yes/no, writes on yes, and warns if untrusted", async () => {
    const cwd = makeTemp("fp-dream-proj-");
    const agentDir = makeTemp("fp-dream-agent-");
    const sessionDir = join(agentDir, "sessions", "proj");
    writeSampleSession(sessionDir, "s1", { messages: 6 });

    const modelReply = JSON.stringify({
      keepBase: false,
      summary: "Captured the repo test command and your preference for concise answers.",
      changes: [
        {
          scope: "project",
          path: "AGENTS.md",
          action: "add",
          summary: "Document `bun test` as the repo test runner.",
          reason: "Session s1 ran `bun test` to verify auth fixes.",
        },
        {
          scope: "project",
          path: ".agents/skills/auth-debug/SKILL.md",
          action: "add",
          summary: "Add an on-demand workflow for debugging auth fixture failures.",
          reason: "Session s1 hit ENOENT on missing auth fixture.",
        },
        {
          scope: "global",
          path: "AGENTS.md",
          action: "add",
          summary: "Remember to keep explanations brief and direct.",
          reason: "Consistent user preference across sessions.",
        },
      ],
      edits: [
        {
          scope: "project",
          path: "AGENTS.md",
          action: "write",
          content: "# Project\n- Run `bun test` to verify changes.\n",
        },
        {
          scope: "project",
          path: ".agents/skills/auth-debug/SKILL.md",
          action: "write",
          content: "---\nname: auth-debug\ndescription: debugging auth fixture errors\n---\n# Auth debug\nCheck fixture paths first.\n",
        },
        {
          scope: "global",
          path: "AGENTS.md",
          action: "write",
          content: "# Global preferences\n- Keep explanations concise.\n",
        },
      ],
    });

    const notices: Array<{ msg: string; type?: string }> = [];
    const fetchMock = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: modelReply } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    await runDreamCommand(
      "",
      {
        cwd,
        isIdle: () => true,
        ui: {
          notify: (msg, type) => notices.push({ msg, type }),
          select: async () => "Yes — write these changes",
        },
      },
      {
        baseUrl: "https://api.freepi.ai",
        getToken: () => "test-jwt",
        agentDir,
        sessionDir,
        fetchImpl: fetchMock,
        isProjectTrusted: false,
      },
    );

    // Plain-English explanation shown (no unified diff markers like @@)
    const planNotice = notices.find((n) => n.msg.includes("Project (this repo):"));
    expect(planNotice).toBeDefined();
    expect(planNotice!.msg).toContain("Global (~/.free-pi/agent/):");
    expect(planNotice!.msg).not.toContain("@@");

    // Files written to both scopes + skill auto-triggered in project AGENTS.md
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(true);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain("auth-debug");
    expect(existsSync(join(cwd, ".agents/skills/auth-debug/SKILL.md"))).toBe(true);
    expect(readFileSync(join(agentDir, "AGENTS.md"), "utf8")).toContain("Keep explanations concise");

    // Watermark advanced & untrusted-folder warning shown
    expect(getRepoDreamState(agentDir, cwd).lastDreamAt).toBeDefined();
    expect(notices.some((n) => n.type === "warning" && n.msg.includes("/trust"))).toBe(true);

    // Reset clears watermark
    await runDreamCommand(
      "--reset",
      { cwd, ui: { notify: (msg, type) => notices.push({ msg, type }) } },
      { baseUrl: "https://api.freepi.ai", getToken: () => "t", agentDir, sessionDir },
    );
    expect(getRepoDreamState(agentDir, cwd).lastDreamAt).toBeUndefined();
  });

  test("discards cleanly when user answers No, and supports --dry-run", async () => {
    const cwd = makeTemp("fp-dream-no-");
    const agentDir = makeTemp("fp-dream-agent-no-");
    const sessionDir = join(agentDir, "sessions", "proj");
    writeSampleSession(sessionDir, "s1", { messages: 4 });

    const modelReply = JSON.stringify({
      keepBase: false,
      summary: "One small rule.",
      changes: [{ scope: "project", path: "AGENTS.md", action: "add", summary: "Add rule.", reason: "Session s1." }],
      edits: [{ scope: "project", path: "AGENTS.md", action: "write", content: "# Rules\n- One rule.\n" }],
    });
    const fetchMock = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: modelReply } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const notices: string[] = [];
    await runDreamCommand(
      "",
      {
        cwd,
        ui: {
          notify: (msg) => notices.push(msg),
          select: async () => "No — discard",
        },
      },
      { baseUrl: "https://api.freepi.ai", getToken: () => "t", agentDir, sessionDir, fetchImpl: fetchMock },
    );

    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
    expect(notices.some((m) => m.includes("Discarded"))).toBe(true);
    await runDreamCommand(
      "--dry-run",
      { cwd, ui: { notify: msg => notices.push(msg), select: async () => { throw new Error("unexpected prompt"); } } },
      { baseUrl: "https://example.test", getToken: () => "t", agentDir, sessionDir, fetchImpl: fetchMock },
    );
    expect(notices.at(-1)).toContain("Add rule.");
    expect(notices.at(-1)).toContain("Dry run");
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
    expect(getRepoDreamState(agentDir, cwd).lastDreamAt).toBeUndefined();
  });

  test("parseDreamArgs & parseDreamProposal handle edge cases", () => {
    expect(parseDreamArgs("").kind).toBe("run");
    expect(parseDreamArgs("--dry-run").kind).toBe("dry-run");
    expect(parseDreamArgs("--reset").kind).toBe("reset");
    expect(parseDreamArgs("--wat").kind).toBe("usage");
    expect(parseDreamProposal("```json\n{\"keepBase\": true, \"summary\": \"All clean\"}\n```")?.keepBase).toBe(true);
    expect(
      formatDreamPlan(
        { keepBase: false, summary: "Summary", changes: [], edits: [] },
        2,
        { project: [], global: [] },
      ),
    ).toContain("Reviewed 2 recent sessions.");
  });

  test("markDreamCompleted & markDreamNudged round-trip cleanly", () => {
    const agentDir = makeTemp("fp-dream-st-");
    const cwd = "/tmp/example-repo";
    markDreamNudged(agentDir, cwd, new Date("2026-12-18T10:00:00Z"));
    expect(getRepoDreamState(agentDir, cwd).nudgedSinceDream).toBe(1);
    markDreamCompleted(agentDir, cwd, new Date("2026-12-18T11:00:00Z"));
    expect(getRepoDreamState(agentDir, cwd).nudgedSinceDream).toBe(0);
    resetRepoDreamState(agentDir, cwd);
    expect(getRepoDreamState(agentDir, cwd)).toEqual({});
  });
});

test("only real YAML metadata counts, and triggers cannot mask deletions or missing helpers", () => {
  const skill = "skills/check/SKILL.md";
  const valid = '---\nname: "check"\ndescription: >\n  running checks\n---\n';
  for (const body of ["description: body text", "---\ndescription: [\n---", valid + "Run scripts/check.sh"]) {
    expect(validateDreamTree(GLOBAL_SURFACE, {}, { [skill]: body }).ok).toBe(false);
  }
  expect(validateDreamTree(GLOBAL_SURFACE, { "AGENTS.md": "Keep" }, { [skill]: valid }).ok).toBe(false);
  const result = validateDreamTree(GLOBAL_SURFACE, {}, { "AGENTS.md": "checklist", [skill]: valid });
  expect(result.ok).toBe(true);
  expect(result.autotriggered).toEqual(["check"]);
});

test("exclude private sessions, dream runs and the active session from nudges", () => {
  const dir = makeTemp("fp-dream-private-");
  writeSampleSession(dir, "active");
  const privateFile = writeSampleSession(dir, "private");
  const dreamFile = writeSampleSession(dir, "dream");
  writeFileSync(privateFile, readFileSync(privateFile, "utf8").replaceAll('"role":"assistant"', '"role":"assistant","provider":"openai"'));
  writeFileSync(dreamFile, readFileSync(dreamFile, "utf8") + JSON.stringify({ type: "message", message: { role: "user", content: "/dream" } }));
  expect(countUnreviewedSessions(dir, undefined, "active")).toBe(0);
  expect(shouldNudgeDream({ unreviewedSessions: 3, friction: true, state: {} })).toBe(true);
});

test("invalid replies retry once and only explicit KEEP_BASE advances the watermark", async () => {
  const cwd = makeTemp("fp-dream-retry-");
  const agentDir = makeTemp("fp-agent-");
  const sessionDir = join(agentDir, "sessions");
  writeSampleSession(sessionDir, "review");
  const requests: string[] = [];
  const invalid = {
    keepBase: false,
    edits: [{ scope: "global", action: "write", path: "AGENTS.md", content: "New rule" }],
    changes: [{ scope: "project", action: "add", path: "AGENTS.md", summary: "A rule", reason: "Session review" }],
  };
  let reply: object = invalid;
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    requests.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
  }) as typeof fetch;
  const opts = { agentDir, sessionDir, baseUrl: "https://example.test", getToken: () => "t", fetchImpl };
  const ctx = { cwd, ui: { notify() {}, select: async () => "Yes" } };
  await runDreamCommand("", ctx, opts);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain("global:AGENTS.md needs exactly one matching");
  expect(existsSync(join(agentDir, "AGENTS.md"))).toBe(false);
  expect(parseDreamProposal("{}")).toBeUndefined();
  reply = { keepBase: true, summary: "Already covered" };
  await runDreamCommand("--dry-run", ctx, opts);
  expect(getRepoDreamState(agentDir, cwd).lastDreamAt).toBeUndefined();
  await runDreamCommand("", ctx, opts);
  expect(getRepoDreamState(agentDir, cwd).lastDreamAt).toBeDefined();
});

test("concurrent edits abort both scopes and restore prior writes", () => {
  const root = makeTemp("fp-dream-rollback-");
  const agent = makeTemp("fp-agent-");
  const before = { "AGENTS.md": "original" };
  const after = { "AGENTS.md": "proposed" };
  writeFileSync(join(root, "AGENTS.md"), "original");
  writeFileSync(join(agent, "AGENTS.md"), "edited during review");
  expect(() => saveHarnessChanges(agent, [
    { changes: treeChanges(root, before, after) },
    { changes: treeChanges(agent, before, after), backup: "global" },
  ], new Date())).toThrow("changed during review");
  expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe("original");
  expect(readFileSync(join(agent, "AGENTS.md"), "utf8")).toBe("edited during review");
});

test("linked directories cannot redirect harness reads or writes", () => {
  const root = makeTemp("fp-dream-links-");
  const other = makeTemp("fp-dream-other-");
  symlinkSync(other, join(root, ".agents"), "junction");
  expect(() => readHarnessTree(root, PROJECT_SURFACE)).toThrow("link");
  const changes = treeChanges(root, {}, { ".agents/skills/check/SKILL.md": "skill" });
  expect(() => saveHarnessChanges(root, [{ changes }], new Date())).toThrow("link");
  expect(existsSync(join(other, "skills"))).toBe(false);
});

describe("background /dream mode", () => {
  test("returns immediately without blocking the prompt, prevents overlapping runs, and defers apply when busy", async () => {
    resetDreamBackgroundForTests();
    const cwd = makeTemp("fp-dream-bg-");
    const agentDir = makeTemp("fp-dream-bg-agent-");
    const sessionDir = join(agentDir, "sessions", "proj");
    writeSampleSession(sessionDir, "s1", { messages: 6 });

    const modelReply = JSON.stringify({
      keepBase: false,
      summary: "Captured build rule.",
      changes: [{ scope: "project", path: "AGENTS.md", action: "add", summary: "Add build rule.", reason: "Session s1." }],
      edits: [{ scope: "project", path: "AGENTS.md", action: "write", content: "# Project\n- Run build.\n" }],
    });

    let resolveFetch!: (res: Response) => void;
    const fetchMock = (() => new Promise<Response>((r) => { resolveFetch = r; })) as unknown as typeof fetch;

    const notices: string[] = [];
    let selectCalled = false;
    const ctx = {
      cwd,
      isIdle: () => false,
      ui: {
        notify: (msg: string) => notices.push(msg),
        select: async () => {
          selectCalled = true;
          return "Yes — write these changes";
        },
      },
    };
    const opts = {
      baseUrl: "https://api.freepi.ai",
      getToken: () => "test-jwt",
      agentDir,
      sessionDir,
      fetchImpl: fetchMock,
      background: true,
    };

    // 1. Starts in background and returns BEFORE fetch resolves
    await runDreamCommand("", ctx, opts);
    expect(notices.some((m) => m.includes("Dreaming in the background"))).toBe(true);

    // 2. Duplicate /dream while running is rejected cleanly; /dream status reports running
    await runDreamCommand("", ctx, opts);
    expect(notices.some((m) => m.includes("already running in the background"))).toBe(true);
    await runDreamCommand("status", ctx, opts);
    expect(notices.some((m) => m.includes("currently running in the background"))).toBe(true);

    // 3. Resolve model call while user is still busy — must NOT hijack prompt with select()
    resolveFetch(new Response(JSON.stringify({ choices: [{ message: { content: modelReply } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await waitForBackgroundDream(cwd);
    expect(selectCalled).toBe(false);
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
    expect(notices.some((m) => m.includes("/dream apply"))).toBe(true);

    // 4. /dream status reports ready; /dream apply writes files cleanly
    await runDreamCommand("status", ctx, opts);
    expect(notices.some((m) => m.includes("proposal is ready"))).toBe(true);

    await runDreamCommand("apply", ctx, opts);
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(true);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain("Run build.");
    resetDreamBackgroundForTests();
  });
});
