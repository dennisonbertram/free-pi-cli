// Mid-session transcript & clone resilience for pi-coding-agent:
//  - #2683: When a session's transcript file or directory is deleted mid-session,
//    recreate the directory and rewrite the in-memory transcript cleanly so
//    resuming keeps working; if disk writes still fail, emit a single
//    non-repeating warning and keep the conversation running in memory.
//  - #2499: ExtensionRunner.emitContext() deep-clones the entire message
//    transcript via structuredClone() on every request/retry even when no
//    extension handles "context" or "context_with_system", which can OOM with
//    DataCloneError on large sessions after a 503. Skip cloning when no
//    context handlers are registered, and catch clone/memory errors
//    gracefully when handlers are present so the session stays resumable.
import { ExtensionRunner, SessionManager } from "@earendil-works/pi-coding-agent";
import { closeSync, existsSync, mkdirSync, openSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SESSION_MANAGER_PATCHED = Symbol.for("free-pi.session-manager-resilience");
const EXTENSION_RUNNER_PATCHED = Symbol.for("free-pi.extension-runner-resilience");

type NoticeSink = (message: string) => void;

export interface SessionResilienceState {
  setNoticeSink(sink: NoticeSink | undefined): void;
  notifyOnce(key: string, message: string): void;
  reset(): void;
}

export function createResilienceNotifier(): SessionResilienceState {
  let sink: NoticeSink | undefined;
  const shown = new Set<string>();
  const pending: string[] = [];

  return {
    setNoticeSink(next) {
      sink = next;
      if (sink && pending.length > 0) {
        const queued = pending.splice(0);
        for (const msg of queued) sink(msg);
      }
    },
    notifyOnce(key, message) {
      if (shown.has(key)) return;
      shown.add(key);
      if (sink) sink(message);
      else pending.push(message);
    },
    reset() {
      shown.clear();
      pending.length = 0;
    },
  };
}

const defaultNotifier = createResilienceNotifier();

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
}

function errorLabel(err: unknown): string {
  const code = errorCode(err);
  if (code) return code;
  if (err instanceof Error && err.message) return err.message.slice(0, 120);
  return "write error";
}

export function isCloneOrMemoryError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name = "name" in err && typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : "";
  const code = errorCode(err) ?? "";
  const message = "message" in err && typeof (err as { message?: unknown }).message === "string" ? (err as { message: string }).message : "";
  if (name === "DataCloneError" || code === "ERR_OUT_OF_MEMORY") return true;
  if (err instanceof RangeError && /stack|allocation|memory|size|length|clone/i.test(message)) return true;
  return /cannot be cloned|data clone|out of memory|allocation failed|invalid array length|invalid string length/i.test(message);
}

export interface SessionManagerLike {
  persist?: boolean;
  sessionFile?: string;
  sessionId?: string;
  flushed?: boolean;
  fileEntries?: unknown[];
  _hasConversation?: () => boolean;
  _persist(entry: unknown): void;
  _rewriteFile(): void;
}

function writeEntriesAtomicallyTo(sessionFile: string, entries: unknown[]): void {
  mkdirSync(dirname(sessionFile), { recursive: true });
  const fd = openSync(sessionFile, "w");
  try {
    for (const entry of entries) {
      writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    }
  } finally {
    closeSync(fd);
  }
}

function noticeKeyFor(sm: SessionManagerLike): string {
  return `persist:${sm.sessionId ?? ""}:${sm.sessionFile ?? ""}`;
}

export function patchSessionManagerPrototype(
  proto: object,
  notifier: Pick<SessionResilienceState, "notifyOnce"> = defaultNotifier,
): void {
  const p = proto as Record<symbol, boolean> & SessionManagerLike;
  if (p[SESSION_MANAGER_PATCHED]) return;
  if (typeof p._persist !== "function" || typeof p._rewriteFile !== "function") return;
  p[SESSION_MANAGER_PATCHED] = true;

  const origPersist = p._persist;
  const origRewrite = p._rewriteFile;

  const notifyPersistFailure = (sm: SessionManagerLike, err: unknown) => {
    notifier.notifyOnce(
      noticeKeyFor(sm),
      `Could not save the session transcript to disk (${errorLabel(err)}). Continuing in memory for this session.`,
    );
  };

  p._rewriteFile = function (this: SessionManagerLike) {
    if (!this.persist || !this.sessionFile) return;
    try {
      mkdirSync(dirname(this.sessionFile), { recursive: true });
      origRewrite.call(this);
    } catch (err) {
      notifyPersistFailure(this, err);
    }
  };

  p._persist = function (this: SessionManagerLike, entry: unknown) {
    if (!this.persist || !this.sessionFile) return;
    const file = this.sessionFile;
    const entries = Array.isArray(this.fileEntries) && this.fileEntries.length > 0 ? this.fileEntries : [entry];

    try {
      if (!this.flushed) {
        if (typeof this._hasConversation === "function" && !this._hasConversation()) return;
        mkdirSync(dirname(file), { recursive: true });
        if (existsSync(file)) {
          // If an empty placeholder file exists before first flush, populate it cleanly rather than failing on O_EXCL ("wx").
          const size = statSync(file).size;
          if (size === 0) {
            writeEntriesAtomicallyTo(file, entries);
            this.flushed = true;
            return;
          }
        }
        origPersist.call(this, entry);
        return;
      }

      if (!existsSync(file)) {
        // Transcript file or directory was removed mid-session: recreate directory and full header+history cleanly.
        writeEntriesAtomicallyTo(file, entries);
        return;
      }

      origPersist.call(this, entry);
    } catch (err) {
      const code = errorCode(err);
      const canOverwriteEmpty = code === "EEXIST" && !this.flushed && (() => { try { return statSync(file).size === 0; } catch { return false; } })();
      if (code === "ENOENT" || canOverwriteEmpty) {
        try {
          writeEntriesAtomicallyTo(file, entries);
          this.flushed = true;
          return;
        } catch (recoveryErr) {
          notifyPersistFailure(this, recoveryErr);
          return;
        }
      }
      notifyPersistFailure(this, err);
    }
  };
}

export interface ExtensionRunnerLike {
  hasHandlers?: (eventType: string) => boolean;
  emitContext(messages: unknown[]): Promise<unknown[]>;
}

export function patchExtensionRunnerPrototype(
  proto: object,
  notifier: Pick<SessionResilienceState, "notifyOnce"> = defaultNotifier,
): void {
  const p = proto as Record<symbol, boolean> & ExtensionRunnerLike;
  if (p[EXTENSION_RUNNER_PATCHED]) return;
  if (typeof p.emitContext !== "function") return;
  p[EXTENSION_RUNNER_PATCHED] = true;

  const origEmitContext = p.emitContext;

  p.emitContext = async function (this: ExtensionRunnerLike, messages: unknown[]): Promise<unknown[]> {
    // pi's emitContext() unconditionally runs structuredClone(messages) even when no extension subscribes to
    // "context" or "context_with_system". Skipping the clone on large transcripts prevents OOM DataCloneErrors.
    if (typeof this.hasHandlers === "function" && !this.hasHandlers("context") && !this.hasHandlers("context_with_system")) {
      return messages;
    }
    try {
      return await origEmitContext.call(this, messages);
    } catch (err) {
      if (!isCloneOrMemoryError(err)) throw err;
      notifier.notifyOnce(
        "context-clone-oom",
        "Session transcript is too large to clone for extensions; skipping extension context transform so this session can continue. Consider /compact or /new.",
      );
      return messages;
    }
  };
}

export function installSessionResilience(opts?: { onNotice?: NoticeSink }): void {
  if (opts?.onNotice) {
    defaultNotifier.setNoticeSink(opts.onNotice);
  }
  patchSessionManagerPrototype(SessionManager.prototype, defaultNotifier);
  patchExtensionRunnerPrototype(ExtensionRunner.prototype, defaultNotifier);
}
