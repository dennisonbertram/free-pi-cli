// agent-drive-tool.ts against an in-memory Agent Drive (agent-drive-fake.ts) that also stands in for the FreePi server's
// POST /me/agent-drive. Real library crypto, real HTTP, real files in temp folders; nothing touches the user's home.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptFile, generateDriveKey } from "@dennisonbertram/agent-drive";
import {
  AGENT_DRIVE_TIP,
  agentDriveAccountStatePath,
  agentDriveStatePath,
  createAgentDriveToolExtension,
  decodeRecovery,
  driveCommand,
  driveErrorText,
  getFile,
  listFiles,
  readDriveState,
  saveFile,
  KEY_CHECK_PATH,
  OTHER_ACCOUNT_TEXT,
  otherAccountText,
  KEY_CONFLICT_TEXT,
  SECOND_MACHINE_TEXT,
  type AgentDriveOptions,
  NOT_SET_UP_TEXT,
  OFFER_DECLINED_TEXT,
  OFFER_TITLE,
  USE_TITLE,
  readOffer,
  writeOffer,
  DRIVE_DELETE_TEXT,
  DRIVE_DELETED_TEXT,
  DRIVE_DELETING_TEXT,
  DRIVE_OFF_TEXT,
} from "../src/agent-drive-tool";
import { startFakeAgentDrive, type FakeAgentDrive } from "./agent-drive-fake";

let fake: FakeAgentDrive;
let dirs: string[] = [];
const temp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
beforeEach(() => {
  fake = startFakeAgentDrive();
});
afterEach(() => {
  fake.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }>; details: unknown }> };
const jwtFor = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.sig`;
function machine(user = "uid-1", extra: Partial<AgentDriveOptions> | typeof fetch = {}) {
  const agentDir = temp("ad-agent-");
  const project = join(temp("ad-proj-"), "my-proj");
  mkdirSync(project);
  const more = typeof extra === "function" ? { fetchImpl: extra } : extra;
  const opts: AgentDriveOptions = { baseUrl: fake.url, getToken: () => jwtFor(user), agentDir, ...more };
  const tools = new Map<string, Tool>();
  const notices: string[] = [];
  const asked: string[] = [];
  const answer = { yes: true };
  const handlers: Record<string, (e: unknown, c: unknown) => void> = {};
  (createAgentDriveToolExtension({ ...opts, cwd: () => project }) as unknown as { factory: (pi: unknown) => void }).factory({
    registerTool: (t: Tool) => tools.set(t.name, t),
    on: (ev: string, fn: (e: unknown, c: unknown) => void) => (handlers[ev] = fn),
  } as never);
  const ui = {
    notify: (m: string) => notices.push(m),
    confirm: async (title: string) => (asked.push(title), answer.yes),
  };
  const ctx = { cwd: project, hasUI: true, mode: "tui", ui };
  const run = async (name: string, params: Record<string, unknown>, signal?: AbortSignal) => {
    const r = await tools.get(name)!.execute("id", params, signal, undefined, ctx);
    return r.content[0]!.text;
  };
  const start = async (c: Record<string, unknown> = {}) => {
    handlers.session_start?.({}, { ...ctx, ...c });
    await new Promise((r) => setTimeout(r, 300));
  };
  return { agentDir, project, opts, tools, notices, run, asked, answer, start };
}
/** Every secret this machine holds: no tool or command text may contain one. */
const secretsOf = (agentDir: string) => {
  const s = JSON.parse(readFileSync(agentDriveStatePath(agentDir), "utf8"));
  return [s.drive_key, s.api_key, ...fake.keys];
};
const expectNoSecrets = (text: string, agentDir: string) => {
  for (const s of secretsOf(agentDir)) expect(text).not.toContain(s);
  expect(text).not.toMatch(/adk_/);
};

describe("provisioning", () => {
  test("first tool call writes a 0600 state file with a locally generated key and shows the backup tip once", async () => {
    const m = machine();
    writeFileSync(join(m.project, "plan.md"), "# plan\n");
    const text = await m.run("agent_drive_save", { local_path: "plan.md" });
    expect(text).toContain("Saved plan.md to Agent Drive at /my-proj/plan.md");
    expect(text).toContain(AGENT_DRIVE_TIP);
    expect(m.notices).toEqual([AGENT_DRIVE_TIP]);
    const path = agentDriveStatePath(m.agentDir);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600); // Windows has no POSIX modes
    const state = (await readDriveState(path))!;
    expect(state.drive_id).toBe(fake.driveId);
    expect(state.drive_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The fake server never saw the drive key: it holds only ciphertext that the local key decrypts.
    const stored = fake.files.get("/my-proj/plan.md")!;
    expect(new TextDecoder().decode(stored.bytes)).not.toContain("# plan");
    expect(new TextDecoder().decode(await decryptFile(stored.bytes, stored.wrappedKey, state.drive_key))).toBe("# plan\n");
    expectNoSecrets(text, m.agentDir);
    // Second call: no tip, no new account call.
    const calls = fake.partnerCalls;
    expect(await m.run("agent_drive_list", {})).not.toContain(AGENT_DRIVE_TIP);
    expect(fake.partnerCalls).toBe(calls);
  });

  test("second machine: a drive with files and no local key asks for /drive import and writes nothing", async () => {
    const a = machine();
    writeFileSync(join(a.project, "notes.md"), "hello");
    await a.run("agent_drive_save", { local_path: "notes.md" });
    const b = machine();
    expect(await b.run("agent_drive_list", {})).toBe(SECOND_MACHINE_TEXT);
    expect(existsSync(agentDriveStatePath(b.agentDir))).toBe(false);
  });

  test("two computers on an empty drive: the first claims it, the second is sent to /drive import", async () => {
    const a = machine();
    expect((await driveCommand(a.opts, "")).text).toContain("Agent Drive (free plan)");
    expect(fake.files.has(KEY_CHECK_PATH)).toBe(true);
    expect(await a.run("agent_drive_list", {})).toBe("Agent Drive is empty.");
    const b = machine();
    expect((await driveCommand(b.opts, "")).text).toBe(SECOND_MACHINE_TEXT);
    expect(existsSync(agentDriveStatePath(b.agentDir))).toBe(false);
  });

  test("a claim that fails (not 409) is retried on the next call, never skipped, so a second computer cannot claim with another key", async () => {
    // The first claim write (the create-only key-check upload) dies on the network.
    let failClaim = true;
    const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
      if (failClaim && String(url).endsWith("/put") && String(init?.body ?? "").includes(KEY_CHECK_PATH)) {
        failClaim = false;
        throw new TypeError("fetch failed");
      }
      return fetch(url, init);
    }) as typeof fetch;
    const a = machine("uid-1", flaky);
    expect((await driveCommand(a.opts, "")).type).toBe("error");
    expect(fake.files.has(KEY_CHECK_PATH)).toBe(false);
    // Nothing reaches the drive with an unclaimed key: the next call claims first.
    fake.revokeAll(); // and a revoked Agent Drive key during the claim is refreshed, not a dead end
    writeFileSync(join(a.project, "a.txt"), "a");
    expect(await a.run("agent_drive_save", { local_path: "a.txt" })).toContain("Saved");
    expect(fake.files.has(KEY_CHECK_PATH)).toBe(true);
    expect((await readDriveState(agentDriveStatePath(a.agentDir)))!.claimed_at).toBeString();
  });

  test("an unclaimed key loses to a computer that claimed the drive in the meantime: never used, kept in place, backup still works", async () => {
    let failClaim = true;
    const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
      if (failClaim && String(url).endsWith("/put")) {
        failClaim = false;
        return Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 });
      }
      return fetch(url, init);
    }) as typeof fetch;
    const a = machine("uid-1", flaky);
    expect((await driveCommand(a.opts, "")).type).toBe("error");
    const b = machine();
    expect((await driveCommand(b.opts, "")).text).toContain("Agent Drive (free plan)"); // the drive was still empty: b claims it
    const bKey = (await readDriveState(agentDriveStatePath(b.agentDir)))!.drive_key;
    writeFileSync(join(a.project, "a.txt"), "a");
    const text = await a.run("agent_drive_save", { local_path: "a.txt" });
    expect(text).toBe(KEY_CONFLICT_TEXT);
    expect(fake.files.has("/my-proj/a.txt")).toBe(false);
    expect((await readDriveState(agentDriveStatePath(a.agentDir)))!.claimed_at).toBeUndefined(); // left in place, unclaimed
    const kc = fake.files.get(KEY_CHECK_PATH)!;
    expect(new TextDecoder().decode(await decryptFile(kc.bytes, kc.wrappedKey, bKey))).toContain("key check");
    // The advice in the message works: the key can be backed up without the drive.
    const home = temp("ad-home-");
    expect((await driveCommand(a.opts, "backup ~/old-key.txt", home)).type).toBe("info");
  });

  test("a key made in the same call that loses the claim race is never used and is left in place", async () => {
    const a = machine();
    await driveCommand(a.opts, "");
    // b's provisioning probe sees an empty drive (a's claim landed just after it), so b makes a key and then loses the claim.
    const blindList = (async (url: string | URL | Request, init?: RequestInit) =>
      new URL(String(url)).pathname.endsWith("/list") ? Response.json({ items: [], nextCursor: null }) : fetch(url, init)) as typeof fetch;
    const b = machine("uid-1", blindList);
    expect((await driveCommand(b.opts, "")).text).toBe(KEY_CONFLICT_TEXT);
    expect((await readDriveState(agentDriveStatePath(b.agentDir)))!.claimed_at).toBeUndefined();
    writeFileSync(join(b.project, "b.txt"), "b");
    expect(await b.run("agent_drive_save", { local_path: "b.txt" })).toBe(KEY_CONFLICT_TEXT);
    expect(fake.files.has("/my-proj/b.txt")).toBe(false);
  });

  test("a drive claimed before claimed_at existed (0.6.31) is recognised as this computer's, not lost", async () => {
    const a = machine();
    writeFileSync(join(a.project, "a.txt"), "a");
    await a.run("agent_drive_save", { local_path: "a.txt" });
    const path = agentDriveStatePath(a.agentDir);
    const { claimed_at: _c, ...old } = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify(old), { mode: 0o600 });
    expect(await a.run("agent_drive_list", {})).toContain("/my-proj/a.txt");
    expect((await readDriveState(path))!.claimed_at).toBeString();
  });

  test("a second Freepi account on the same computer gets its own drive file without touching the first account's key", async () => {
    const a = machine("uid-1");
    writeFileSync(join(a.project, "a.txt"), "a");
    await a.run("agent_drive_save", { local_path: "a.txt" });
    const firstPath = agentDriveStatePath(a.agentDir);
    const firstBefore = readFileSync(firstPath, "utf8");

    // Second account on the same computer has its own server-side drive and gets a separate per-account file,
    // never touching uid-1's key or seeing uid-1's files.
    const fake2 = startFakeAgentDrive();
    try {
      const other = { ...a.opts, baseUrl: fake2.url, getToken: () => jwtFor("uid-2") };
      const status2 = await driveCommand(other, "status");
      expect(status2.type).toBe("info");
      const secondPath = agentDriveAccountStatePath(a.agentDir, "uid-2");
      expect(existsSync(secondPath)).toBe(true);
      expect(status2.text).toContain(secondPath);
      expect(readFileSync(firstPath, "utf8")).toBe(firstBefore);

      // uid-1 switching back still reads its own files untouched.
      expect(await a.run("agent_drive_list", {})).toContain("/my-proj/a.txt");
      expect((await driveCommand(other, "ls")).text).not.toContain("/my-proj/a.txt");
    } finally {
      fake2.stop();
    }
  });

  test("a mismatched per-account state file names the owning account when account_label is stored", async () => {
    const a = machine("uid-1");
    writeFileSync(join(a.project, "a.txt"), "a");
    await a.run("agent_drive_save", { local_path: "a.txt" });
    const state = JSON.parse(readFileSync(agentDriveStatePath(a.agentDir), "utf8"));
    const badPath = agentDriveAccountStatePath(a.agentDir, "uid-2");
    writeFileSync(badPath, JSON.stringify({ ...state, freepi_user_id: "uid-1", account_label: "@alice" }), { mode: 0o600 });

    const other = { ...a.opts, getToken: () => jwtFor("uid-2") };
    expect((await driveCommand(other, "ls")).text).toBe(otherAccountText("@alice"));
    expect(otherAccountText("@alice")).toContain("(@alice)");
    expect(otherAccountText("@alice")).toContain("Freepi");
    expect(OTHER_ACCOUNT_TEXT).toContain("Freepi");
  });

  test("a revoked Agent Drive key is replaced once from FreePi, keeping the drive key", async () => {
    const m = machine();
    writeFileSync(join(m.project, "a.txt"), "a");
    await m.run("agent_drive_save", { local_path: "a.txt" });
    const before = (await readDriveState(agentDriveStatePath(m.agentDir)))!;
    fake.revokeAll();
    expect(await m.run("agent_drive_list", {})).toContain("/my-proj/a.txt");
    const after = (await readDriveState(agentDriveStatePath(m.agentDir)))!;
    expect(after.drive_key).toBe(before.drive_key);
    expect(after.api_key).not.toBe(before.api_key);
  });
});

describe("tools", () => {
  test("save then get round-trips the bytes; get refuses to overwrite without overwrite: true", async () => {
    const m = machine();
    const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
    mkdirSync(join(m.project, "out"));
    writeFileSync(join(m.project, "out", "img.bin"), data);
    expect(await m.run("agent_drive_save", { local_path: "out/img.bin", remote_path: "assets/img.bin" })).toContain("/assets/img.bin");
    expect(await m.run("agent_drive_get", { remote_path: "/assets/img.bin", local_path: "copy/img.bin" })).toContain("Downloaded /assets/img.bin");
    expect(readFileSync(join(m.project, "copy", "img.bin"))).toEqual(data);
    // A new download is private (0600) whatever the umask; a replaced file keeps its own mode.
    if (process.platform !== "win32") expect(statSync(join(m.project, "copy", "img.bin")).mode & 0o777).toBe(0o600);
    writeFileSync(join(m.project, "copy", "img.bin"), "local edits");
    expect(await m.run("agent_drive_get", { remote_path: "/assets/img.bin", local_path: "copy/img.bin" })).toContain("already exists");
    expect(readFileSync(join(m.project, "copy", "img.bin"), "utf8")).toBe("local edits");
    await m.run("agent_drive_get", { remote_path: "/assets/img.bin", local_path: "copy/img.bin", overwrite: true });
    expect(readFileSync(join(m.project, "copy", "img.bin"))).toEqual(data);
    // Saving the same path again replaces it (Agent Drive keeps versions).
    writeFileSync(join(m.project, "out", "img.bin"), "v2");
    expect(await m.run("agent_drive_save", { local_path: "out/img.bin", remote_path: "/assets/img.bin" })).toContain("Saved");
    const list = await m.run("agent_drive_list", { prefix: "/assets/" });
    expect(list).toContain("/assets/img.bin  2 B");
    expectNoSecrets(list, m.agentDir);
  });

  test("refuses secret-looking files unless allow_secret, and anything outside the project", async () => {
    const m = machine();
    for (const name of [".env", ".env.local", "server.pem", "id_ed25519", "aws-credentials.json"]) {
      writeFileSync(join(m.project, name), "SECRET=1");
      const text = await m.run("agent_drive_save", { local_path: name });
      expect(text).toContain("looks like a secret");
    }
    expect(fake.files.size).toBe(0);
    expect(await m.run("agent_drive_save", { local_path: ".env", allow_secret: true })).toContain("Saved");
    writeFileSync(join(m.project, "id_ed25519.pub"), "ssh-ed25519 AAAA");
    expect(await m.run("agent_drive_save", { local_path: "id_ed25519.pub" })).toContain("Saved");
    const outside = join(temp("ad-out-"), "x.txt");
    writeFileSync(outside, "x");
    expect(await m.run("agent_drive_save", { local_path: outside })).toContain("inside the project folder");
    symlinkSync(outside, join(m.project, "link.txt"));
    expect(await m.run("agent_drive_save", { local_path: "link.txt" })).toContain("inside the project folder");
    expect(await m.run("agent_drive_get", { remote_path: "/my-proj/.env", local_path: "../escape.txt" })).toContain("inside the project folder");
    // A symlinked folder pointing out of the project: refused before anything is created outside.
    const outDir = temp("ad-outdir-");
    symlinkSync(outDir, join(m.project, "out-link"));
    expect(await m.run("agent_drive_get", { remote_path: "/my-proj/.env", local_path: "out-link/new/x.txt" })).toContain("inside the project folder");
    expect(existsSync(join(outDir, "new"))).toBe(false);
    expect(await m.run("agent_drive_get", { remote_path: "/my-proj/.env", local_path: "agent-drive.json" })).toContain("never writes");
  });
});

test("agent_drive_save refuses the reserved /.freepi/ folder, so the key-check file cannot be replaced", async () => {
  const m = machine();
  await driveCommand(m.opts, "");
  const before = fake.files.get(KEY_CHECK_PATH)!.id;
  writeFileSync(join(m.project, "x.txt"), "x");
  for (const remote_path of [KEY_CHECK_PATH, ".freepi/key-check", "//.freepi/other", "/.FreePi/key-check"]) {
    expect([remote_path, await m.run("agent_drive_save", { local_path: "x.txt", remote_path })]).toEqual([remote_path, expect.stringContaining("reserved")]);
  }
  expect(fake.files.get(KEY_CHECK_PATH)!.id).toBe(before);
  expect([...fake.files.keys()].filter((k) => k.toLowerCase().startsWith("/.freepi/"))).toEqual([KEY_CHECK_PATH]);
});

describe("/drive", () => {
  test("status provisions on first use, then backup writes an adcred1 bundle (0600, no overwrite) and import restores it on a new machine", async () => {
    const a = machine();
    const home = temp("ad-home-");
    const status = await driveCommand(a.opts, "", home);
    expect(status.text).toContain(AGENT_DRIVE_TIP);
    expect(status.text).toContain("Agent Drive (free plan)");
    expect(status.text).toContain(`Drive: ${fake.driveId}`);
    expect(status.text).toContain("Backup: not made yet");
    expectNoSecrets(status.text, a.agentDir);

    const backup = await driveCommand(a.opts, "backup ~/recovery.txt", home);
    expect(backup.type).toBe("info");
    expectNoSecrets(backup.text, a.agentDir);
    const file = join(home, "recovery.txt");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600); // Windows has no POSIX modes
    const raw = readFileSync(file, "utf8");
    expect(raw.startsWith("adcred1.")).toBe(true);
    const bundle = JSON.parse(Buffer.from(raw.trim().slice(8), "base64url").toString());
    const state = (await readDriveState(agentDriveStatePath(a.agentDir)))!;
    expect(bundle).toMatchObject({ v: 1, apiUrl: `${fake.url}/api`, driveKeys: { [fake.driveId]: state.drive_key }, driveKeyOrigins: { [fake.driveId]: fake.url } });
    expect(state.backed_up_at).toBeString();
    expect((await driveCommand(a.opts, "backup ~/recovery.txt", home)).text).toContain("already exists");
    expect((await driveCommand(a.opts, "", home)).text).toContain("Backup: made");

    writeFileSync(join(a.project, "handoff.md"), "next: ship it");
    await a.run("agent_drive_save", { local_path: "handoff.md" });

    const b = machine();
    expect((await driveCommand(b.opts, "ls", home)).text).toBe(SECOND_MACHINE_TEXT);
    const imported = await driveCommand(b.opts, "import ~/recovery.txt", home);
    expect(imported.text).toContain("set up on this computer");
    expect(await b.run("agent_drive_get", { remote_path: "/my-proj/handoff.md", local_path: "handoff.md" })).toContain("Downloaded");
    expect(readFileSync(join(b.project, "handoff.md"), "utf8")).toBe("next: ship it");
    expect((await driveCommand(b.opts, "import ~/recovery.txt", home)).text).toContain("already has this Agent Drive key");
  });

  test("import refuses junk and a recovery file for another drive", async () => {
    const m = machine();
    const home = temp("ad-home-");
    writeFileSync(join(home, "junk.txt"), "not a bundle");
    expect((await driveCommand(m.opts, "import ~/junk.txt", home)).text).toContain("not an Agent Drive recovery file");
    const other = { v: 1, apiUrl: "https://agentdrive.xyz/api", apiKey: "adk_x", driveKeys: { "33333333-3333-4333-8333-333333333333": "A".repeat(43) }, driveKeyOrigins: {} };
    writeFileSync(join(home, "other.txt"), `adcred1.${Buffer.from(JSON.stringify(other)).toString("base64url")}`);
    expect((await driveCommand(m.opts, "import ~/other.txt", home)).text).toContain("different Agent Drive");
    // Pasted bundle contents are never echoed back.
    const pasted = await driveCommand(m.opts, `import adcred1.${Buffer.from("{}").toString("base64url")}`, home);
    expect(pasted.text).toBe("Give the path of the recovery file, not its contents: /drive import <recovery-file>");
    // Right drive id, wrong key: refused against the key-check file.
    const owner = machine();
    await driveCommand(owner.opts, "", home);
    const wrong = { v: 1, apiUrl: `${fake.url}/api`, apiKey: "x", driveKeys: { [fake.driveId]: generateDriveKey() }, driveKeyOrigins: {} };
    writeFileSync(join(home, "wrong.txt"), `adcred1.${Buffer.from(JSON.stringify(wrong)).toString("base64url")}`);
    expect((await driveCommand(m.opts, "import ~/wrong.txt", home)).text).toContain("does not open your Agent Drive");
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(false);
    const key = generateDriveKey();
    expect(decodeRecovery(JSON.stringify({ format: "agent-drive-key-v1", driveId: fake.driveId, key }))).toEqual({ [fake.driveId]: key });
  });

  test("help and unknown subcommands", async () => {
    const m = machine();
    expect((await driveCommand(m.opts, "help")).text).toContain("/drive backup <file>");
    expect((await driveCommand(m.opts, "frobnicate")).type).toBe("error");
    expect((await driveCommand(m.opts, "help")).text).toContain("/drive setup");
  });

  test("/drive delete only gives directions to the Agent Drive website; it calls nothing and changes nothing", async () => {
    const m = machine();
    const r = await driveCommand(m.opts, "delete");
    expect(r.text).toBe(DRIVE_DELETE_TEXT);
    expect(r.text).toContain("https://freepi.ai/dashboard");
    expect(r.text).toContain("Settings");
    expect(fake.meBodies).toHaveLength(0);
    expect(m.tools.has("agent_drive_delete")).toBe(false);
  });
});

describe("after deletion on the Agent Drive website", () => {
  const keptFiles = (agentDir: string) => readdirSync(agentDir).filter((f) => f.startsWith("agent-drive.json.deleted-"));
  async function withDriveSaved() {
    const m = machine();
    writeFileSync(join(m.project, "a.txt"), "a");
    expect(await m.run("agent_drive_save", { local_path: "a.txt" })).toContain("Saved a.txt");
    return m;
  }
  /** Said once, the key file renamed (never deleted), Agent Drive off; afterwards no question, no FreePi call, no new account. */
  async function expectTurnedOff(m: Awaited<ReturnType<typeof withDriveSaved>>, first: string) {
    // The user is told on screen; the model only learns that Agent Drive is off.
    expect(first).toBe(DRIVE_OFF_TEXT);
    expect(m.notices.filter((n) => n.includes(DRIVE_DELETED_TEXT))).toHaveLength(1);
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(false);
    expect(keptFiles(m.agentDir)).toHaveLength(1);
    expect(await readOffer(m.agentDir)).toBe("off");
    const calls = fake.meBodies.length;
    m.asked.length = 0;
    expect(await m.run("agent_drive_list", {})).toBe(DRIVE_OFF_TEXT);
    await m.start();
    expect((await driveCommand(m.opts, "")).text).toBe(DRIVE_OFF_TEXT);
    expect((await driveCommand(m.opts, "ls")).text).toBe(DRIVE_OFF_TEXT);
    expect((await driveCommand(m.opts, "backup ~/x.txt", temp("ad-home-"))).text).toBe(DRIVE_OFF_TEXT);
    expect(m.asked).toEqual([]);
    expect(fake.meBodies.length).toBe(calls);
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(false);
    expect(m.notices.filter((n) => n.includes(DRIVE_DELETED_TEXT))).toHaveLength(1); // said once
  }

  test("drive deleted (its key still works, the drive 404s): asks FreePi with the drive id, then turns Agent Drive off", async () => {
    const m = await withDriveSaved();
    const driveId = fake.driveId;
    fake.deleteDrive();
    const first = await m.run("agent_drive_list", {});
    expect(fake.meBodies.at(-1)).toEqual({ drive_id: driveId });
    await expectTurnedOff(m, first);
  });

  test("drive deleted while its key stays active (Agent Drive answers 403): asks FreePi with the drive id, then turns Agent Drive off", async () => {
    const m = await withDriveSaved();
    const driveId = fake.driveId;
    fake.forbidDrive("deleted");
    const first = await m.run("agent_drive_list", {});
    expect(fake.meBodies.at(-1)).toEqual({ drive_id: driveId });
    await expectTurnedOff(m, first);
  });

  test("a 403 that a fresh key does not fix is shown as an error after one refresh, never looped", async () => {
    const m = await withDriveSaved();
    fake.forbidDrive("stuck");
    const calls = fake.meBodies.length;
    const text = await m.run("agent_drive_list", {});
    expect(text).toContain("not authorized");
    expect(fake.meBodies.length).toBe(calls + 1);
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(true);
    expect(await readOffer(m.agentDir)).toBe("yes");
  });

  test("a missing file on a live drive is still just a missing file (no FreePi call)", async () => {
    const m = await withDriveSaved();
    const calls = fake.meBodies.length;
    expect(await m.run("agent_drive_get", { remote_path: "/nope.txt", local_path: "nope.txt" })).toContain("No file at /nope.txt");
    expect(fake.meBodies.length).toBe(calls);
  });

  test("whole account deleted and purged: the old key is never used to upload, kept aside, and no new drive is made", async () => {
    const m = await withDriveSaved();
    const old = readFileSync(agentDriveStatePath(m.agentDir), "utf8");
    fake.purgeAccount();
    writeFileSync(join(m.project, "b.txt"), "b");
    const first = await m.run("agent_drive_save", { local_path: "b.txt" });
    expect(fake.files.size).toBe(0);
    await expectTurnedOff(m, first);
    expect(readFileSync(join(m.agentDir, keptFiles(m.agentDir)[0]!), "utf8")).toBe(old);
  });

  test("an older Agent Drive that ignores drive_id hands back a different drive: treated as deleted, never adopted", async () => {
    const m = await withDriveSaved();
    fake.ignoreDriveId = true;
    fake.purgeAccount();
    await expectTurnedOff(m, await m.run("agent_drive_list", {}));
  });

  test("deletion pending: says so, keeps the key file and the answer, turns nothing off", async () => {
    const m = await withDriveSaved();
    const before = readFileSync(agentDriveStatePath(m.agentDir), "utf8");
    fake.setDeleting(true);
    expect(await m.run("agent_drive_list", {})).toBe(DRIVE_DELETING_TEXT);
    expect((await driveCommand(m.opts, "")).text).toBe(DRIVE_DELETING_TEXT);
    expect(readFileSync(agentDriveStatePath(m.agentDir), "utf8")).toBe(before);
    expect(await readOffer(m.agentDir)).toBe("yes");
  });

  test("/drive setup while deletion is still pending stays off", async () => {
    const m = await withDriveSaved();
    fake.purgeAccount();
    await m.run("agent_drive_list", {});
    fake.setDeleting(true);
    expect((await driveCommand(m.opts, "setup")).text).toBe(DRIVE_DELETING_TEXT);
    expect(await readOffer(m.agentDir)).toBe("off");
  });

  test("/drive import with a dead local key refuses without contacting FreePi", async () => {
    const m = await withDriveSaved();
    const home = temp("ad-home-");
    await driveCommand(m.opts, "backup ~/r.txt", home);
    fake.purgeAccount();
    const calls = fake.meBodies.length;
    const other = { v: 1, apiUrl: `${fake.url}/api`, apiKey: "x", driveKeys: { [fake.driveId]: generateDriveKey() }, driveKeyOrigins: {} };
    writeFileSync(join(home, "other.txt"), `adcred1.${Buffer.from(JSON.stringify(other)).toString("base64url")}`);
    expect((await driveCommand(m.opts, "import ~/other.txt", home)).text).toContain("already has a different Agent Drive key");
    expect((await driveCommand(m.opts, "import ~/r.txt", home)).text).toContain("already has this Agent Drive key");
    expect(fake.meBodies.length).toBe(calls);
  });

  test("the renamed key file is treated as a secret by agent_drive_save and never written by agent_drive_get", async () => {
    const m = machine();
    writeFileSync(join(m.project, "agent-drive.json.deleted-2026-12-08"), "{}");
    expect(await m.run("agent_drive_save", { local_path: "agent-drive.json.deleted-2026-12-08" })).toContain("looks like a secret");
    expect(await m.run("agent_drive_get", { remote_path: "/x", local_path: "agent-drive.json.deleted-2026-12-08" })).toContain("never writes");
  });

  test("/drive setup is the only way back on: it sets up a new drive without the old drive id", async () => {
    const m = await withDriveSaved();
    fake.purgeAccount();
    await m.run("agent_drive_list", {});
    expect(await readOffer(m.agentDir)).toBe("off");
    const r = await driveCommand(m.opts, "setup");
    expect(r.type).toBe("info");
    expect(r.text).toContain(AGENT_DRIVE_TIP);
    expect(fake.meBodies.at(-1)).toBeNull();
    expect((await readDriveState(agentDriveStatePath(m.agentDir)))!.drive_id).toBe(fake.driveId);
    expect(await readOffer(m.agentDir)).toBe("yes");
    expect(keptFiles(m.agentDir)).toHaveLength(1);
  });
});

describe("timeouts and cancel", () => {
  const pathOf = (input: unknown) => new URL(input instanceof Request ? input.url : String(input)).pathname;

  test("every request carries an abort signal: the FreePi account call, list, put, get, usage and storage", async () => {
    const seen: Array<[string, boolean]> = [];
    const fetchImpl = ((input: Request | string | URL, init?: RequestInit) => {
      seen.push([pathOf(input), init?.signal instanceof AbortSignal]);
      return fetch(input, init);
    }) as typeof fetch;
    const m = machine("uid-1", { fetchImpl });
    writeFileSync(join(m.project, "a.md"), "hello");
    expect((await saveFile(m.opts, m.project, { local_path: "a.md" })).ok).toBe(true);
    expect((await getFile(m.opts, m.project, { remote_path: "/my-proj/a.md", local_path: "b.md" })).ok).toBe(true);
    expect((await listFiles(m.opts)).ok).toBe(true);
    expect((await driveCommand(m.opts, "", temp("ad-home-"))).type).toBe("info");
    const paths = new Set(seen.map(([p]) => p));
    for (const p of ["/me/agent-drive", "/api/v1/usage"]) expect(paths.has(p)).toBe(true);
    expect([...paths].some((p) => p.startsWith("/storage/"))).toBe(true);
    expect(seen.filter(([, hasSignal]) => !hasSignal)).toEqual([]);
  });

  test("the tool's own abort signal cancels a call that hangs, with a plain message", async () => {
    let hang = false;
    const fetchImpl = ((input: Request | string | URL, init?: RequestInit) => {
      if (!hang || !pathOf(input).endsWith("/list")) return fetch(input, init);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as typeof fetch;
    const m = machine("uid-1", { fetchImpl });
    expect(await m.run("agent_drive_list", {})).toContain("Agent Drive is empty.");
    hang = true;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const text = await m.run("agent_drive_list", {}, controller.signal);
    expect(text).toBe("Agent Drive call cancelled.");
    expectNoSecrets(text, m.agentDir);
  });

  test("a timeout reads as a plain sentence", () => {
    expect(driveErrorText(new DOMException("The operation timed out.", "TimeoutError"))).toBe("Agent Drive did not respond in time. Try again.");
  });
});

describe("asking first (first-start offer and first tool use)", () => {
  test("first interactive start asks once; no records it, says Freepi will ask before using it, and creates nothing", async () => {
    const m = machine();
    m.answer.yes = false;
    await m.start();
    expect(m.asked).toEqual([OFFER_TITLE]);
    expect(await readOffer(m.agentDir)).toBe("no");
    expect(m.notices).toEqual([OFFER_DECLINED_TEXT]);
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(false);
    await m.start();
    expect(m.asked).toEqual([OFFER_TITLE]); // never asked again at startup
  });

  test("yes at startup sets up the drive and shows the backup tip", async () => {
    const m = machine();
    await m.start();
    expect(m.asked).toEqual([OFFER_TITLE]);
    expect(await readOffer(m.agentDir)).toBe("yes");
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(true);
    expect(m.notices).toEqual([AGENT_DRIVE_TIP]);
  });

  test("no offer for guests, print mode, or a computer that already has a drive", async () => {
    const guest = machine("uid-g", { isGuest: () => true });
    await guest.start();
    const print = machine("uid-p");
    await print.start({ mode: "print", hasUI: false });
    expect(guest.asked).toEqual([]);
    expect(print.asked).toEqual([]);
    const m = machine("uid-3");
    await m.run("agent_drive_list", {});
    m.asked.length = 0;
    await m.start();
    expect(m.asked).toEqual([]);
  });

  test("after a no, the model's first tool call asks again; a second no is final for the session", async () => {
    const m = machine();
    await writeOffer(m.agentDir, "no");
    m.answer.yes = false;
    expect(await m.run("agent_drive_list", {})).toBe(NOT_SET_UP_TEXT);
    expect(await m.run("agent_drive_list", {})).toBe(NOT_SET_UP_TEXT);
    expect(m.asked).toEqual([USE_TITLE]);
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(false);
  });

  test("a yes to the tool's question sets up the drive and runs the call", async () => {
    const m = machine();
    await writeOffer(m.agentDir, "no");
    writeFileSync(join(m.project, "plan.md"), "# plan\n");
    expect(await m.run("agent_drive_save", { local_path: "plan.md" })).toContain("Saved plan.md");
    expect(m.asked).toEqual([USE_TITLE]);
    expect(await readOffer(m.agentDir)).toBe("yes");
  });

  test("with no screen to ask on, a tool never creates the drive", async () => {
    const m = machine();
    const r = await m.tools.get("agent_drive_list")!.execute("id", {}, undefined, undefined, { cwd: m.project, hasUI: false });
    expect(r.content[0]!.text).toBe(NOT_SET_UP_TEXT);
    expect(existsSync(agentDriveStatePath(m.agentDir))).toBe(false);
  });

  test("typing /drive counts as a yes", async () => {
    const m = machine();
    await writeOffer(m.agentDir, "no");
    await driveCommand(m.opts, "");
    expect(await readOffer(m.agentDir)).toBe("yes");
  });
});
