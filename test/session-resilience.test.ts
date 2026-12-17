import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionRunner, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createResilienceNotifier,
  isCloneOrMemoryError,
  patchExtensionRunnerPrototype,
  patchSessionManagerPrototype,
} from "../src/session-resilience";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("session transcript resilience (#2683)", () => {
  test("recreates missing session directory before first flush and persists valid JSONL", () => {
    const notifier = createResilienceNotifier();
    const notices: string[] = [];
    notifier.setNoticeSink((m) => notices.push(m));
    patchSessionManagerPrototype(SessionManager.prototype, notifier);

    const cwd = tempDir("freepi-res-cwd-");
    const sessionDir = join(tempDir("freepi-res-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    const sessionFile = sm.getSessionFile()!;

    // Delete the session directory before any conversation message is flushed.
    rmSync(sessionDir, { recursive: true, force: true });
    expect(existsSync(sessionDir)).toBe(false);

    sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });
    expect(existsSync(sessionFile)).toBe(true);
    expect(notices).toEqual([]);

    const reopened = SessionManager.open(sessionFile, sessionDir);
    expect(reopened.getSessionId()).toBe(sm.getSessionId());
    expect(reopened.getEntries()).toHaveLength(1);
  });

  test("recreates missing transcript file and directory mid-session with header + full history", () => {
    const notifier = createResilienceNotifier();
    const notices: string[] = [];
    notifier.setNoticeSink((m) => notices.push(m));
    patchSessionManagerPrototype(SessionManager.prototype, notifier);

    const cwd = tempDir("freepi-res-cwd-");
    const sessionDir = join(tempDir("freepi-res-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    const sessionFile = sm.getSessionFile()!;

    sm.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "first reply" }],
      api: "openai-completions",
      provider: "free-pi",
      model: "deepseek-v4-flash",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2,
    });
    expect(existsSync(sessionFile)).toBe(true);

    // Simulate deleting the entire session folder mid-session.
    rmSync(sessionDir, { recursive: true, force: true });
    expect(existsSync(sessionFile)).toBe(false);

    sm.appendMessage({ role: "user", content: "second prompt after delete", timestamp: 3 });
    expect(existsSync(sessionFile)).toBe(true);
    expect(notices).toEqual([]);

    // File must start with the session header and preserve all 3 messages for resume.
    const lines = readFileSync(sessionFile, "utf8").trim().split("\n");
    expect(JSON.parse(lines[0]!).type).toBe("session");
    const reopened = SessionManager.open(sessionFile, sessionDir);
    expect(reopened.getSessionId()).toBe(sm.getSessionId());
    expect(reopened.getEntries()).toHaveLength(3);
  });

  test("emits a single non-repeating notice and keeps conversation working when disk is unwritable", () => {
    const notifier = createResilienceNotifier();
    const notices: string[] = [];
    notifier.setNoticeSink((m) => notices.push(m));

    let persistAttempts = 0;
    const fakeProto = {
      _persist() {
        persistAttempts++;
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
      _rewriteFile() {
        const err = new Error("EROFS: read-only file system") as NodeJS.ErrnoException;
        err.code = "EROFS";
        throw err;
      },
    };
    patchSessionManagerPrototype(fakeProto, notifier);

    const blockingFile = join(tempDir("freepi-res-block-"), "not-a-dir");
    writeFileSync(blockingFile, "x");
    const sm = Object.assign(Object.create(fakeProto), {
      persist: true,
      flushed: true,
      sessionId: "sess-ro",
      sessionFile: join(blockingFile, "nested", "sess-ro.jsonl"),
      fileEntries: [{ type: "session", id: "sess-ro" }],
      _hasConversation: () => true,
    });

    // Multiple appends and rewrites must not throw and must only emit one notice.
    sm._persist({ type: "message", message: { role: "user", content: "a" } });
    sm._persist({ type: "message", message: { role: "user", content: "b" } });
    sm._rewriteFile();

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Continuing in memory");
    expect(persistAttempts).toBe(0); // skipped origPersist because file did not exist; recovery failed cleanly
  });
});

describe("ExtensionRunner clone/OOM resilience (#2499)", () => {
  test("skips structuredClone when no context or context_with_system handlers are registered", async () => {
    const notifier = createResilienceNotifier();
    const notices: string[] = [];
    notifier.setNoticeSink((m) => notices.push(m));

    let origCalled = 0;
    const fakeRunnerProto = {
      hasHandlers: () => false,
      async emitContext(messages: unknown[]) {
        origCalled++;
        return structuredClone(messages);
      },
    };
    patchExtensionRunnerPrototype(fakeRunnerProto, notifier);

    // Function inside message would throw DataCloneError if structuredClone were called.
    const messages = [{ role: "user", content: "hi", nonCloneable: () => {} }];
    const out = await fakeRunnerProto.emitContext(messages);
    expect(out).toBe(messages);
    expect(origCalled).toBe(0);
    expect(notices).toEqual([]);
  });

  test("catches DataCloneError/OOM when context handlers exist, emits once, and keeps session resumable", async () => {
    const notifier = createResilienceNotifier();
    const notices: string[] = [];
    notifier.setNoticeSink((m) => notices.push(m));

    const fakeRunnerProto = {
      hasHandlers: (event: string) => event === "context",
      async emitContext(_messages: unknown[]): Promise<unknown[]> {
        throw new DOMException("Data cannot be cloned, out of memory.", "DataCloneError");
      },
    };
    patchExtensionRunnerPrototype(fakeRunnerProto, notifier);

    const messages = [{ role: "user", content: "large transcript" }];
    const out1 = await fakeRunnerProto.emitContext(messages);
    const out2 = await fakeRunnerProto.emitContext(messages);
    expect(out1).toBe(messages);
    expect(out2).toBe(messages);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("too large to clone");
    expect(notices[0]).toContain("/compact");
  });

  test("real ExtensionRunner.prototype works cleanly with zero handlers", async () => {
    patchExtensionRunnerPrototype(ExtensionRunner.prototype);
    const fakeInstance = Object.assign(Object.create(ExtensionRunner.prototype), {
      extensions: [],
    }) as { emitContext(msgs: unknown[]): Promise<unknown[]> };
    const messages = [{ role: "user", content: "test", uncloneable: () => 1 }];
    const result = await fakeInstance.emitContext(messages);
    expect(result).toBe(messages);
  });

  test("isCloneOrMemoryError detects DataCloneError, ERR_OUT_OF_MEMORY, and OOM RangeErrors", () => {
    expect(isCloneOrMemoryError(new DOMException("Data cannot be cloned, out of memory.", "DataCloneError"))).toBe(true);
    expect(isCloneOrMemoryError(Object.assign(new Error("heap"), { code: "ERR_OUT_OF_MEMORY" }))).toBe(true);
    expect(isCloneOrMemoryError(new RangeError("Invalid array length"))).toBe(true);
    expect(isCloneOrMemoryError(new TypeError("cannot read property"))).toBe(false);
  });

  test("notifier queues early warnings until UI sink attaches and deduplicates across calls", () => {
    const notifier = createResilienceNotifier();
    notifier.notifyOnce("k1", "first warning");
    notifier.notifyOnce("k1", "first warning duplicate");
    const received: string[] = [];
    notifier.setNoticeSink((m) => received.push(m));
    notifier.notifyOnce("k1", "first warning after attach");
    notifier.notifyOnce("k2", "second warning");
    expect(received).toEqual(["first warning", "second warning"]);
  });
});
