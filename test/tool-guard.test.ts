// Unit test for the tool-guard extension's handler. Same
// fake-ExtensionAPI technique (a Proxy recording `.on()` registrations) —
// this file only needs the "tool_call" hook.
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDriveKey } from "@dennisonbertram/agent-drive";
import { encodeRecoveryBundle } from "../src/agent-drive-tool";
import { createToolGuardExtension, credentialAccessReason } from "../src/tool-guard";

type Handler = (event: ToolCallEvent) => ToolCallEventResult | undefined | Promise<ToolCallEventResult | undefined>;

function createFakePi(): { pi: ExtensionAPI; handlers: Map<string, Handler[]> } {
  const handlers = new Map<string, Handler[]>();
  const pi = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "on") {
          return (event: string, handler: Handler) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          };
        }
        return () => undefined;
      },
    },
  ) as unknown as ExtensionAPI;
  return { pi, handlers };
}

function toolCallEvent(toolName: string): ToolCallEvent {
  return { type: "tool_call", toolCallId: "call-1", toolName, input: {} } as unknown as ToolCallEvent;
}

describe("createToolGuardExtension", () => {
  test("registers only a tool_call handler", () => {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash", "read"],
    }) as { name: string; factory: (pi: ExtensionAPI) => void };

    expect(ext.name).toBe("free-pi-tool-guard");
    ext.factory(pi);
    expect([...handlers.keys()]).toEqual(["tool_call"]);
  });

  test("a call for an allowed tool name passes through untouched (no report)", async () => {
    const { pi, handlers } = createFakePi();
    let reported = false;
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash", "read"],
      fetchImpl: (async () => {
        reported = true;
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("bash"));
    expect(result).toBeUndefined();
    expect(reported).toBe(false);
  });

  test("a call for a name outside allowedTools is blocked and reported exactly once", async () => {
    const { pi, handlers } = createFakePi();
    const reportedCalls: Array<{ url: string; body: unknown }> = [];
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt-abc",
      allowedTools: ["bash", "read"],
      fetchImpl: (async (url: string, init?: RequestInit) => {
        reportedCalls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("subagent"));
    // block, but NOT terminate — refuse the single rogue call, keep the session
    // alive (avoids a false-positive session-kill if the SDK ever emits a legit
    // tool under an unlisted name).
    expect(result).toEqual({
      block: true,
      reason: "tool not permitted in the Freepi distro",
    });

    // Reporting is fire-and-forget (void), so give the microtask queue a turn.
    await Promise.resolve();
    await Promise.resolve();
    expect(reportedCalls).toHaveLength(1);
    expect(reportedCalls[0]!.url).toBe("https://api.test/telemetry/tool-guard");
    expect(reportedCalls[0]!.body).toEqual({ tool_name: "subagent" });
  });

  test("a reporting failure never throws out of the handler (best-effort)", async () => {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash"],
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("subagent"));
    expect(result?.block).toBe(true);
  });
});

describe("createToolGuardExtension — MCP names (2026-10-13)", () => {
  async function run(toolName: string) {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash"],
      fetchImpl: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
    }) as { factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);
    return handlers.get("tool_call")![0]!(toolCallEvent(toolName));
  }

  test.each(["mcp__stub__echo", "mcp__a_b__c", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"])(
    "%s is admitted",
    async (name) => {
      expect(await run(name)).toBeUndefined();
    },
  );

  test.each(["subagent", "mcp_stub_echo", "xmcp__stub__echo", "read_mcp_resources", "list_mcp"])(
    "%s is still blocked",
    async (name) => {
      expect((await run(name))?.block).toBe(true);
    },
  );
});

describe("create_artifact / create_website / manage_websites allowlist", () => {
  test("all three are allowlisted at launch and pass the guard; free_pi_sites is gone", async () => {
    const { ALLOWED_TOOL_NAMES } = await import("../src/pi-launch");
    const { ARTIFACT_TOOL_NAME } = await import("../src/artifact-tool");
    const { CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME } = await import("../src/sites-tool");
    expect(ARTIFACT_TOOL_NAME).toBe("create_artifact");
    expect(CREATE_WEBSITE_TOOL_NAME).toBe("create_website");
    expect(MANAGE_WEBSITES_TOOL_NAME).toBe("manage_websites");
    for (const n of [ARTIFACT_TOOL_NAME, CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME]) expect(ALLOWED_TOOL_NAMES).toContain(n);
    expect(ALLOWED_TOOL_NAMES).not.toContain("free_pi_sites");
    const { pi, handlers } = createFakePi();
    let reported = false;
    (createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: [...ALLOWED_TOOL_NAMES],
      fetchImpl: (async () => { reported = true; return new Response(null, { status: 200 }); }) as unknown as typeof fetch,
    }) as { factory: (pi: ExtensionAPI) => void }).factory(pi);
    for (const name of [ARTIFACT_TOOL_NAME, CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME]) {
      const result = await handlers.get("tool_call")![0]!(toolCallEvent(name));
      expect(result).toBeUndefined();
    }
    expect(reported).toBe(false);
  });
});

// An Agent Drive recovery file (/drive backup) holds the drive key and the Agent Drive API key. The model must never see it in any
// encoding: a read of the file is refused, and a recovery bundle (or its decoded JSON) in any tool's output is redacted.
describe("Agent Drive recovery files", () => {
  const posixOnly = process.platform === "win32" ? test.skip : test;
  const driveKey = generateDriveKey();
  const apiKey = "adk_live_0123456789abcdefABCDEF";
  const bundle = encodeRecoveryBundle({
    api_url: "https://agentdrive.example/api",
    api_key: apiKey,
    account_id: "acc-1",
    drive_id: "22222222-2222-4222-8222-222222222222",
    drive_key: driveKey,
    created_at: "2026-12-07T00:00:00.000Z",
    freepi_user_id: "uid-1",
  });
  function layout() {
    const home = mkdtempSync(join(tmpdir(), "guard-adcred-"));
    const agentDir = join(home, ".free-pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    const proj = join(home, "proj");
    mkdirSync(proj);
    writeFileSync(join(home, "agent-drive-recovery.txt"), `${bundle}\n`, { mode: 0o600 });
    writeFileSync(join(proj, "env.sh"), `export AGENT_DRIVE_CREDENTIALS="${bundle}"\n`);
    writeFileSync(join(proj, "notes.txt"), "adcred1 is the bundle format name; this file holds no key\n");
    symlinkSync(join(home, "agent-drive-recovery.txt"), join(proj, "innocent.txt"));
    writeFileSync(join(proj, "my backup.txt"), `${bundle}\n`);
    // A copy of agent-drive.json (a key set aside after a lost claim lands in the agent folder under another name).
    writeFileSync(join(agentDir, ".agent-drive.json.unclaimed-1"), JSON.stringify({ api_key: apiKey, drive_key: driveKey }, null, 2));
    return { home, agentDir, proj };
  }
  const denied = (l: ReturnType<typeof layout>, tool: string, input: Record<string, unknown>) =>
    credentialAccessReason(l.agentDir, tool, input, { cwd: l.proj, home: l.home }) !== undefined;

  posixOnly("reading a recovery file is refused, by path or through bash, wherever it is and whatever it is called", () => {
    const l = layout();
    for (const path of ["~/agent-drive-recovery.txt", join(l.home, "agent-drive-recovery.txt"), "../agent-drive-recovery.txt", "innocent.txt", "@env.sh", "my backup.txt", join(l.agentDir, ".agent-drive.json.unclaimed-1")]) {
      for (const tool of ["read", "edit", "grep", "look_at_image"]) expect([tool, path, denied(l, tool, { path })]).toEqual([tool, path, true]);
    }
    for (const command of ["cat ~/agent-drive-recovery.txt", "base64 -d < ../agent-drive-recovery.txt", "xxd innocent.txt | head", "cp ~/agent-drive-recovery.txt /tmp/x", "cd ~ && cat agent-drive-recovery.txt", "source env.sh && env", 'base64 "my backup.txt"', 'cp "my backup.txt" out.txt', "cat ~/.free-pi/agent/.agent-drive.json.unclaimed-1"]) {
      expect([command, denied(l, "bash", { command })]).toEqual([command, true]);
    }
    for (const command of ["cat notes.txt", "ls -la ~", "rg adcred1 .", "git status"]) expect([command, denied(l, "bash", { command })]).toEqual([command, false]);
    expect(denied(l, "read", { path: "notes.txt" })).toBe(false);
  });

  test("a recovery bundle, or the JSON inside it, is redacted from every tool's output", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "guard-adcred-out-")); // no agent-drive.json here: redaction must not depend on it
    const { pi, handlers } = createFakePi();
    (createToolGuardExtension({ baseUrl: "https://api.test", getToken: () => "jwt", allowedTools: ["bash"], agentDir }) as { factory: (pi: ExtensionAPI) => void }).factory(pi);
    const onResult = handlers.get("tool_result")![0]! as unknown as (e: unknown) => Promise<{ content: Array<{ text: string }> } | undefined>;
    const decoded = Buffer.from(bundle.slice("adcred1.".length), "base64url").toString("utf8");
    for (const [toolName, text] of [
      ["bash", `found: ${bundle}\n`],
      ["grep", `env.sh:1:export AGENT_DRIVE_CREDENTIALS="${bundle}"`],
      ["read", bundle],
      ["codemode", `{"out":"${bundle}"}`],
      ["mcp__fs__read_file", bundle],
      ["bash", decoded],
      ["bash", JSON.stringify(JSON.parse(decoded), null, 2)],
      ["codemode", JSON.stringify({ out: decoded })], // the decoded JSON escaped inside another JSON string
      ["bash", JSON.stringify({ api_key: apiKey, drive_key: driveKey }, null, 2)], // an agent-drive.json copy
    ] as Array<[string, string]>) {
      const r = await onResult({ type: "tool_result", toolName, content: [{ type: "text", text }] });
      const out = r?.content[0]?.text ?? text;
      expect([toolName, out.includes(driveKey) || out.includes(apiKey) || out.includes(bundle.slice(8, 40))]).toEqual([toolName, false]);
    }
    expect(await onResult({ type: "tool_result", toolName: "bash", content: [{ type: "text", text: "adcred1 format notes" }] })).toBeUndefined();
    // Unrelated JSON keeps its values: an apiKey without an Agent Drive driveKeys object next to it is not rewritten.
    expect(await onResult({ type: "tool_result", toolName: "read", content: [{ type: "text", text: '{"apiKey": "fixture-value", "driveKeys": {}}' }] })).toBeUndefined();
    // bash's structuredContent holds the FULL output (codemode scripts get it) while the shown text is only the tail: both are cleaned.
    const r = (await onResult({ type: "tool_result", toolName: "bash", content: [{ type: "text", text: "tail only" }], structuredContent: { output: `head ${bundle}\ntail only`, exit_code: 0 } })) as unknown as Record<string, unknown>;
    expect(r).toEqual({ content: [{ type: "text", text: "tail only" }] }); // structuredContent dropped: scripts get the cleaned text
    const decodedObj = JSON.parse(decoded);
    const r2 = (await onResult({ type: "tool_result", toolName: "mcp__x__y", content: [{ type: "text", text: "ok" }], structuredContent: decodedObj })) as unknown as Record<string, unknown>;
    expect(r2).toEqual({ content: [{ type: "text", text: "ok" }] });
    // Clean structured output is kept untouched.
    expect(await onResult({ type: "tool_result", toolName: "bash", content: [{ type: "text", text: "ok" }], structuredContent: { output: "ok", exit_code: 0 } })).toBeUndefined();
    // A drive key in one block and the API key in another: both redacted.
    const r3 = await onResult({ type: "tool_result", toolName: "codemode", content: [{ type: "text", text: JSON.stringify({ driveKeys: decodedObj.driveKeys }) }, { type: "text", text: JSON.stringify({ apiKey }) }] });
    expect(JSON.stringify(r3)).not.toContain(apiKey);
    expect(JSON.stringify(r3)).not.toContain(driveKey);
  });

  test("per-account agent-drive-<hash>.json files are protected from read, write, bash, and output leaks", async () => {
    const l = layout();
    const perAccountPath = join(l.agentDir, "agent-drive-0123456789abcdef.json");
    writeFileSync(perAccountPath, JSON.stringify({ api_key: apiKey, drive_key: driveKey }), { mode: 0o600 });
    for (const tool of ["read", "write", "edit"]) {
      expect([tool, denied(l, tool, { path: perAccountPath })]).toEqual([tool, true]);
    }
    expect(denied(l, "bash", { command: `cat ${perAccountPath}` })).toBe(true);
    expect(denied(l, "bash", { command: `echo x > ${perAccountPath}` })).toBe(true);
    // Even a not-yet-created per-account key path in agentDir cannot be written to.
    const futurePath = join(l.agentDir, "agent-drive-fedcba9876543210.json");
    expect(denied(l, "write", { path: futurePath })).toBe(true);
    expect(denied(l, "bash", { command: `echo x > ${futurePath}` })).toBe(true);
  });

  test("expands Windows PowerShell and cmd env vars ($env:USERPROFILE, $env:HOME, %USERPROFILE%, %HOME%) in bash checks", () => {
    const place = { cwd: "C:\\work\\app", home: "C:\\Users\\alice", platform: "win32" as const };
    const agentDir = "C:\\Users\\alice\\.free-pi\\agent";
    for (const command of [
      "Get-Content $env:USERPROFILE\\.free-pi\\agent\\credentials.json",
      "Get-Content ${env:USERPROFILE}\\.free-pi\\agent\\auth.json",
      "Get-Content $env:HOME/.free-pi/agent/credentials.json",
      "type %USERPROFILE%\\.free-pi\\agent\\credentials.json",
      "type %HOME%\\.free-pi\\agent\\agent-drive.json",
      "cd %USERPROFILE% && type .free-pi\\agent\\credentials.json",
      "cd $env:USERPROFILE; Get-Content .free-pi\\agent\\auth.json",
    ]) {
      expect([command, credentialAccessReason(agentDir, "bash", { command }, place) !== undefined]).toEqual([command, true]);
    }
    expect(credentialAccessReason(agentDir, "bash", { command: "Get-Content $env:USERPROFILE\\notes.txt" }, place)).toBeUndefined();
  });
});
