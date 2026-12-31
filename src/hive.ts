// Hive mode, host side.
// `/hive` opens a room on the server relay and prints a link. Guests watch a
// mirrored transcript and, when the host approves, drive this session.
//
// Trust boundaries kept here:
//  - Chat never reaches the model. Only an accepted guest `prompt` frame does,
//    and its text goes to sendUserMessage verbatim, with no attribution.
//  - Once a guest prompt has been accepted the session is tainted for life
//    (persisted with appendEntry): every later tool call, host-typed turns
//    included, passes through hive-guard.ts.
//  - The mirror carries prompts, assistant text, and tool name + outcome only.
//    Tool arguments and results never leave the laptop.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, InlineExtension, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import {
  HIVE_MAX_ASSISTANT_CHARS,
  HIVE_MAX_PROMPT_CHARS,
  HiveServerToHostSchema,
  type HiveEntry,
  type HiveMember,
  type HiveServerToHost,
} from "@freepi/shared";
import { createClassifier, decideToolCall } from "./hive-guard";
import type { PrivateGate } from "./private-mode-guard";
import { isPrivateProvider } from "./provider";
import type { ShellSandbox } from "./shell-sandbox";

const HIVE_ERRORS = new Map<string, string>(Object.entries({
  rate_limited: "Hive: slow down, too many messages in a short time.",
  pending: "Hive: another request is still waiting for an answer.",
  not_driver: "Hive: only the person driving the room can do that.",
  already_driver: "Hive: you are already driving the room.",
  unknown_conn: "Hive: that person has left the room.",
  unknown_prompt: "Hive: that prompt is no longer waiting.",
  unknown_request: "Hive: that request is no longer waiting.",
  bad_frame: "Hive: the room got a message it could not read. Try again.",
  internal: "Hive: something went wrong on the server. Try again.",
}));
const HIVE_CLOSED = new Map<string, string>(Object.entries({
  replaced: "Hive room closed: you opened a newer room.",
  host_left: "Hive room closed: the host left.",
  ended: "Hive room closed: the host ended it.",
  expired: "Hive room closed: it expired.",
  kicked: "Hive room closed: you were removed from it.",
  shutdown: "Hive room closed: the server is restarting.",
  no_room: "Hive room closed: the room no longer exists.",
  unauthorized: "Hive room closed: you are not signed in.",
  auth_timeout: "Hive room closed: sign-in took too long.",
  busy: "Hive room closed: the server is busy. Try again soon.",
  overloaded: "Hive room closed: the server is busy. Try again soon.",
  slow: "Hive room closed: the connection was too slow.",
}));
/** Plain sentence for a server error code; the raw code is the fallback for unknown ones. */
export const hiveErrorText = (code: string): string => HIVE_ERRORS.get(code) ?? `Hive: ${code}`;
export const hiveClosedText = (reason: string): string => HIVE_CLOSED.get(reason) ?? `Hive room closed (${reason}).`;

export interface CreateHiveOptions {
  /** In a private chat tool arguments are never sent to the classifier: the host is asked instead. */
  privateGate?: PrivateGate;
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  /** Every tool name the distro ships (pi-launch's ALLOWED_TOOL_NAMES). */
  knownTools: readonly string[];
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  /**
   * Shared with free-pi-tool-aliases, which runs the bash call. When present, a guest bash ask is a
   * three-way choice (sandbox, outside, deny) and the sandbox follows the session taint. Absent: yes/no.
   */
  sandbox?: ShellSandbox;
  /** Defaults to process.platform; tests inject one for the /hive start line. */
  platform?: string;
  /** Runs git for the end-of-room file list. Defaults to execFileSync; tests inject a fake. */
  execGit?: typeof execFileSync;
  /** Shared flag: `open` is true while a room is connected. ask_user reads it (off in Hive rooms). */
  roomState?: { open: boolean };
  /** True while the Telegram remote is attached; a room is not opened then (the two approval paths would conflict). */
  isRemoteAttached?: () => boolean;
}

const RUN_IN_SANDBOX = "Run in sandbox";
const RUN_OUTSIDE = "Run outside the sandbox";
const DENY = "Deny";
const MACOS_RESIDUAL = "a sandboxed command can read other programs' startup environment on macOS — don't keep secrets exported in your shell";

const CONTROL_DIALOG_MS = 30_000;
const ACTION_DIALOG_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const TAINT_ENTRY = "hive_tainted";
const OPEN = 1;
const INJECT_GRACE_MS = 2_000;

const CHANGED_LIST_MAX = 20;
const HASH_MAX_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 5_000;
const GIT_TIMED_OUT = "git timed out";

interface GitEnv {
  cwd: string;
  exec: typeof execFileSync;
}

interface Snapshot {
  /** path -> "<porcelain status>:<fingerprint>" for every file git reports as modified or untracked. */
  files: Map<string, string>;
  head?: string;
}

/** Content fingerprint that never reads a non-regular file, follows a symlink, or reads a big file. */
function fingerprint(path: string): string {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return `link:${readlinkSync(path)}`;
    if (!st.isFile()) return "";
    if (st.size > HASH_MAX_BYTES) return `${st.size}:${st.mtimeMs}`;
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return ""; // deleted: the status alone identifies it
  }
}

const timedOut = (e: unknown) => (e as { code?: string }).code === "ETIMEDOUT";

/** Runs git; returns undefined when git fails (not a repo), throws GIT_TIMED_OUT when it hangs. */
function runGit(g: GitEnv, ...args: string[]): string | undefined {
  try {
    return g.exec("git", args, { cwd: g.cwd, timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, windowsHide: true }).toString();
  } catch (e) {
    if (timedOut(e)) throw new Error(GIT_TIMED_OUT);
    return undefined;
  }
}

/** Undefined outside a git repo; GIT_TIMED_OUT when git hangs. */
function worktreeSnapshot(g: GitEnv): Snapshot | typeof GIT_TIMED_OUT | undefined {
  try {
    const top = runGit(g, "rev-parse", "--show-toplevel");
    if (top === undefined) return undefined;
    const root = top.replace(/\n$/, "");
    const fields = (runGit(g, "status", "--porcelain", "-z", "-uall") ?? "").split("\0");
    const files = new Map<string, string>();
    for (let i = 0; i < fields.length; i++) {
      const entry = fields[i]!;
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      if (status[0] === "R" || status[0] === "C") i++; // the next field is the rename source
      files.set(entry.slice(3), `${status}:${fingerprint(join(root, entry.slice(3)))}`);
    }
    return { files, head: runGit(g, "rev-parse", "HEAD")?.trim() };
  } catch (e) {
    if ((e as Error).message === GIT_TIMED_OUT) return GIT_TIMED_OUT;
    return undefined;
  }
}

/** A path as shown to the host: quoted when it holds control characters, so one path stays one line. */
const showPath = (path: string) => (/[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path);

function changedSummary(before: Snapshot | typeof GIT_TIMED_OUT, g: GitEnv): string | undefined {
  const after = worktreeSnapshot(g);
  if (after === undefined) return undefined;
  if (before === GIT_TIMED_OUT || after === GIT_TIMED_OUT) return "Couldn't list changed files (git timed out)";
  const changed = new Set([...before.files.keys(), ...after.files.keys()].filter((path) => before.files.get(path) !== after.files.get(path)));
  if (before.head && after.head && before.head !== after.head) {
    try {
      // Edits that were committed during the room are clean in both status snapshots.
      const committed = runGit(g, "diff", "--name-only", "-z", before.head, after.head);
      for (const path of (committed ?? "").split("\0")) if (path) changed.add(path);
    } catch {
      return "Couldn't list changed files (git timed out)";
    }
  }
  if (changed.size === 0) return undefined;
  const sorted = [...changed].sort();
  const lines = sorted.slice(0, CHANGED_LIST_MAX).map((path) => `- ${showPath(path)}`);
  if (sorted.length > CHANGED_LIST_MAX) lines.push(`and ${sorted.length - CHANGED_LIST_MAX} more`);
  return `Files changed during this hive session — review before running them outside hive:\n${lines.join("\n")}`;
}

function wsUrl(baseUrl: string): string {
  const url = new URL("/hive/ws", baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

const localApproval = async () => ({ decision: "ask" as const, reason: "private chat, so only you can approve this" });

export function createHiveExtension(opts: CreateHiveOptions): InlineExtension {
  const { sandbox } = opts;
  return {
    name: "free-pi-hive",
    factory(pi: ExtensionAPI) {
      const classify = createClassifier({ baseUrl: opts.baseUrl, getToken: opts.getToken, fetchImpl: opts.fetchImpl });

      let ws: WebSocket | undefined;
      let starting = false;
      let roomUrl: string | undefined;
      let roomCwd = "";
      // Working tree as it was when the room opened; undefined outside a git repo.
      let startSnapshot: Snapshot | typeof GIT_TIMED_OUT | undefined;
      let revision = 0;
      let driver = "host";
      let members: HiveMember[] = [];
      let settled = true;
      let tainted = false;
      // Modes the host picked that no execute has consumed yet. pi approves every call of a parallel batch before
      // running any, so a mode recorded under an older driver must not survive a driver change.
      const recorded = new Set<string>();
      function dropRecorded(): void {
        for (const id of recorded) sandbox?.discard(id);
        recorded.clear();
      }
      /** The sandbox is on exactly while the session is tainted. */
      function setTainted(value: boolean): void {
        tainted = value;
        if (sandbox) sandbox.enabled = value;
      }
      // Prompts forwarded before a revocation reached us must not run: /hive take and /hive kick cut them off locally, at once.
      let revokedUpTo = -1;
      const kicked = new Set<string>();
      let compacting = false;
      // When an accepted guest prompt was handed to pi and no agent_start has followed yet.
      let injectedAt: number | undefined;
      let ctxRef: ExtensionContext | undefined;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let roomWaiter: (() => void) | undefined;
      const dialogs = new Set<AbortController>();

      const notify = (message: string, type: "info" | "warning" | "error" = "info") => ctxRef?.ui.notify(message, type);

      function send(frame: Record<string, unknown>): void {
        if (ws && ws.readyState === OPEN) ws.send(JSON.stringify(frame));
      }
      const sendEntry = (entry: HiveEntry) => send({ type: "entry", entry });

      function abortDialogs(): void {
        for (const controller of dialogs) controller.abort();
      }

      function updateStatus(): void {
        if (!ws || !roomUrl) return ctxRef?.ui.setStatus("hive", undefined);
        const who = driver === "host" ? "you" : `@${members.find((m) => m.conn_id === driver)?.handle ?? "guest"}`;
        ctxRef?.ui.setStatus("hive", `hive: ${members.length} guest${members.length === 1 ? "" : "s"} · driving: ${who}`);
      }

      function setSettled(next: boolean): void {
        if (settled === next) return;
        settled = next;
        send({ type: "busy", settled });
      }

      /** Leaves the room. `sendEnd` tells the server to close it for everyone rather than just dropping. */
      function endRoom(notice?: string, sendEnd = false): void {
        const socket = ws;
        if (!socket) return;
        if (sendEnd) send({ type: "end" });
        const changes = startSnapshot && changedSummary(startSnapshot, { cwd: roomCwd, exec: opts.execGit ?? execFileSync });
        startSnapshot = undefined;
        ws = undefined;
        if (opts.roomState) opts.roomState.open = false;
        roomUrl = undefined;
        members = [];
        driver = "host";
        clearTimeout(connectTimer);
        abortDialogs();
        dropRecorded();
        try {
          socket.close();
        } catch {
          // already closed
        }
        ctxRef?.ui.setStatus("hive", undefined);
        // One notice: the TUI replaces a status line with the next one that follows it directly.
        const message = [notice, changes].filter(Boolean).join("\n");
        if (message) notify(message, "info");
        roomWaiter?.();
        roomWaiter = undefined;
      }

      // ---- /hive ----------------------------------------------------------

      async function start(ctx: ExtensionContext): Promise<void> {
        if (opts.isRemoteAttached?.()) {
          notify("Hive: turn the Telegram remote off first (/remote off).");
          return;
        }
        if (ws || starting) {
          notify(roomUrl ? `Hive room: ${roomUrl}` : "Hive: still connecting...");
          return;
        }
        starting = true;
        let token: string;
        try {
          token = await opts.getToken();
        } catch {
          starting = false;
          notify("Hive: couldn't read your Freepi login. Try again after signing in.", "error");
          return;
        }
        starting = false;
        const Impl = opts.WebSocketImpl ?? WebSocket;
        const socket = new Impl(wsUrl(opts.baseUrl));
        ws = socket;
        if (opts.roomState) opts.roomState.open = true;
        roomCwd = ctx.cwd;
        revision = 0;
        driver = "host";
        members = [];
        revokedUpTo = -1;
        kicked.clear();
        injectedAt = undefined;
        settled = ctx.isIdle();

        const failed = () => {
          if (ws === socket && !roomUrl) {
            endRoom("Hive: couldn't open a room. Check your connection and run /hive again.");
          }
        };
        socket.onopen = () => socket.send(JSON.stringify({ type: "auth", token }));
        socket.onerror = failed;
        socket.onclose = (event?: { reason?: string }) => {
          if (ws !== socket) return;
          // The server states why in the WebSocket close reason; only reasons we know get a sentence.
          const known = event?.reason ? HIVE_CLOSED.get(event.reason) : undefined;
          if (known) endRoom(known);
          else if (!roomUrl) failed();
          else endRoom("Hive room closed.");
        };
        socket.onmessage = (event: MessageEvent) => {
          if (ws !== socket || typeof event.data !== "string") return;
          let json: unknown;
          try {
            json = JSON.parse(event.data);
          } catch {
            return;
          }
          const parsed = HiveServerToHostSchema.safeParse(json);
          if (parsed.success) handle(parsed.data);
        };
        connectTimer = setTimeout(failed, CONNECT_TIMEOUT_MS);
        connectTimer.unref?.();
        await new Promise<void>((resolve) => (roomWaiter = resolve));
      }

      /** What the host should know about shell sandboxing on this machine, appended to the room-open notice. */
      function sandboxLine(): string {
        if (!sandbox) return "";
        const cap = sandbox.capability();
        if (!cap.supported) {
          return `\nSandboxing is not available on this machine (${cap.reason}): a guest's shell command runs unsandboxed if you approve it.`;
        }
        const mac = (opts.platform ?? process.platform) === "darwin" ? ` Note: ${MACOS_RESIDUAL}.` : "";
        return `\nSandboxing is available: when you approve a guest's shell command you can run it in a sandbox (no network, no home folder, no writes outside the project).${mac}`;
      }

      function handle(frame: HiveServerToHost): void {
        switch (frame.type) {
          case "room":
            roomUrl = frame.url;
            startSnapshot = worktreeSnapshot({ cwd: roomCwd, exec: opts.execGit ?? execFileSync });
            clearTimeout(connectTimer);
            if (!settled) send({ type: "busy", settled: false });
            notify(
              `Hive room open: ${frame.url}\nGuests sign in with GitHub to watch and chat. They can ask to drive; you approve each request, and risky actions still ask you.${sandboxLine()}`,
            );
            updateStatus();
            roomWaiter?.();
            roomWaiter = undefined;
            break;
          case "state":
            driver = frame.driver;
            revision = frame.revision;
            members = frame.members;
            dropRecorded();
            updateStatus();
            break;
          case "driver":
            driver = frame.driver;
            revision = frame.revision;
            // Anything the host was being asked was asked at an older revision.
            abortDialogs();
            dropRecorded();
            updateStatus();
            break;
          case "members":
            members = frame.members;
            updateStatus();
            break;
          case "prompt":
            onPrompt(frame);
            break;
          case "control_requested":
            void onControlRequest(frame);
            break;
          case "error":
            if (frame.code !== "stale") notify(hiveErrorText(frame.code), "warning");
            break;
          case "closed":
            endRoom(hiveClosedText(frame.reason));
            break;
        }
      }

      function writeTaintMarker(): void {
        if (tainted) pi.appendEntry(TAINT_ENTRY, { at: Date.now() });
      }

      function onPrompt(frame: Extract<HiveServerToHost, { type: "prompt" }>): void {
        const reply = (accepted: boolean, reason?: string) =>
          send({ type: "prompt_result", prompt_id: frame.prompt_id, revision: frame.revision, accepted, ...(reason ? { reason } : {}) });
        // Revoked between the server forwarding it and now.
        if (frame.revision !== revision || frame.revision <= revokedUpTo || kicked.has(frame.provider_id)) return reply(false, "stale");
        // pi can drop an injected prompt without telling us (sendUserMessage returns void): if it never started, recover.
        if (!settled && !compacting && injectedAt !== undefined && Date.now() - injectedAt > INJECT_GRACE_MS && ctxRef?.isIdle() !== false) {
          injectedAt = undefined;
          setSettled(true);
        }
        if (!settled) return reply(false, "busy");
        try {
          if (!tainted) {
            setTainted(true);
            writeTaintMarker();
          }
          setSettled(false);
          injectedAt = Date.now();
          // expandPromptTemplates is already false by default; stated so a guest's `/new` or `/skill:x` stays literal text.
          Promise.resolve(pi.sendUserMessage(frame.text, { expandPromptTemplates: false })).catch(() => setSettled(true));
          reply(true);
        } catch {
          setSettled(true);
          reply(false, "error");
        }
      }

      /** One yes/no dialog that /hive take, a driver change, or ending the room can cancel. Anything but a clear yes is a no. */
      async function ask(ctx: ExtensionContext, title: string, message: string, timeout: number): Promise<{ yes: boolean; revision: number }> {
        const seen = revision;
        if (!ctx.hasUI) return { yes: false, revision: seen };
        const controller = new AbortController();
        dialogs.add(controller);
        try {
          const yes = (await ctx.ui.confirm(title, message, { timeout, signal: controller.signal })) === true;
          return { yes: yes && !controller.signal.aborted, revision: seen };
        } catch {
          return { yes: false, revision: seen };
        } finally {
          dialogs.delete(controller);
        }
      }

      /** The three-way choice for a guest bash call. Anything but a clear choice is a no; a driver change cancels it. */
      async function chooseBashMode(
        ctx: ExtensionContext,
        title: string,
        options: string[],
        timeout: number,
      ): Promise<{ choice: string | undefined; revision: number }> {
        const seen = revision;
        const controller = new AbortController();
        dialogs.add(controller);
        try {
          const choice = await ctx.ui.select(title, options, { timeout, signal: controller.signal });
          return { choice: controller.signal.aborted ? undefined : choice, revision: seen };
        } catch {
          return { choice: undefined, revision: seen };
        } finally {
          dialogs.delete(controller);
        }
      }

      async function onControlRequest(frame: Extract<HiveServerToHost, { type: "control_requested" }>): Promise<void> {
        const answer = ctxRef
          ? await ask(ctxRef, `Hive: @${frame.handle} wants to drive`, "They could send prompts to your agent. Risky actions will still ask you.", CONTROL_DIALOG_MS)
          : { yes: false };
        send({ type: "control_result", request_id: frame.request_id, revision: frame.revision, granted: answer.yes });
      }

      // ---- the gate -------------------------------------------------------

      function block(name: string, reason: string): ToolCallEventResult {
        sendEntry({ kind: "blocked", name, reason });
        return { block: true, reason: `Hive: ${reason}` };
      }

      pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
        if (!tainted) return undefined;
        ctxRef = ctx;
        const decision = await decideToolCall(
          { toolName: event.toolName, input: event.input as Record<string, unknown>, parentToolCallId: event.parentToolCallId },
          {
            cwd: ctx.cwd,
            knownTools: opts.knownTools,
            classify: isPrivateProvider(ctx.model?.provider) || opts.privateGate?.refusal(ctx.model?.provider) ? localApproval : classify,
          },
        );
        if (decision.action === "allow") return undefined;
        if (decision.action === "deny") return block(event.toolName, decision.reason);
        if (!ctx.hasUI) return block(event.toolName, "needs the host's approval, and there is no screen to ask on");
        if (event.toolName === "bash" && sandbox) {
          const prepared = sandbox.prepare(event.toolCallId, ctx.cwd);
          const options = prepared.ready
            ? [RUN_IN_SANDBOX, RUN_OUTSIDE, DENY]
            : [`${RUN_OUTSIDE} (sandbox unavailable: ${prepared.reason})`, DENY];
          const picked = await chooseBashMode(ctx, `Hive: approve guest action?\n${decision.summary}\n${decision.reason}`, options, ACTION_DIALOG_MS);
          // Escape, timeout, Deny, an abort, or a driver change since the dialog opened: nothing runs and the preparation goes away.
          if (picked.choice === undefined || picked.choice === DENY || !options.includes(picked.choice) || picked.revision !== revision) {
            sandbox.discard(event.toolCallId);
            return block(event.toolName, picked.revision !== revision ? "the driver changed while waiting for approval" : "the host did not approve this action");
          }
          sandbox.mark(event.toolCallId, picked.choice === RUN_IN_SANDBOX ? "sandboxed" : "unsandboxed");
          recorded.add(event.toolCallId);
          return undefined;
        }
        const answer = await ask(ctx, "Hive: approve guest action?", `${decision.summary}\n${decision.reason}`, ACTION_DIALOG_MS);
        if (!answer.yes) return block(event.toolName, "the host did not approve this action");
        // A yes given before the driver changed must not run for the new driver.
        if (answer.revision !== revision) return block(event.toolName, "the driver changed while waiting for approval");
        return undefined;
      });

      // ---- busy / idle, taint, session lifecycle --------------------------

      pi.on("agent_start", () => {
        injectedAt = undefined;
        setSettled(false);
      });
      pi.on("agent_settled", () => {
        dropRecorded();
        injectedAt = undefined;
        setSettled(true);
        sendEntry({ kind: "settled" });
      });

      // pi refuses a prompt while it compacts, so compaction counts as busy until it ends or fails.
      pi.on("session_before_compact", (_event, ctx) => {
        ctxRef = ctx;
        compacting = true;
        setSettled(false);
      });
      const compactionEnded = (_event: unknown, ctx: ExtensionContext) => {
        ctxRef = ctx;
        compacting = false;
        if (ctx.isIdle()) setSettled(true); // mid-run (automatic compaction) agent_settled will do it
      };
      pi.on("session_compact", (e, ctx) => {
        compactionEnded(e, ctx);
        writeTaintMarker();
      });
      pi.on("session_compact_failed", compactionEnded);
      // Navigating the tree with a summary can attach guest-derived text to an earlier node and leave the old
      // marker on the abandoned branch; a fork then copies the summary without it. Re-mark the branch we are on.
      pi.on("session_tree", () => writeTaintMarker());

      pi.on("session_start", (event, ctx) => {
        ctxRef = ctx;
        if (event.reason === "new") setTainted(false);
        else if (ctx.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === TAINT_ENTRY)) setTainted(true);
        // An audience must not follow the host into another project.
        if (ws && ctx.cwd !== roomCwd) endRoom("Hive room ended: you changed folders.", true);
      });
      pi.on("session_before_switch", () => {
        endRoom("Hive room ended: you switched sessions.", true);
      });
      pi.on("session_shutdown", () => {
        endRoom(undefined, true);
      });

      // ---- transcript mirror ----------------------------------------------

      pi.on("input", (event) => {
        if (event.source !== "extension") sendEntry({ kind: "prompt", text: event.text.slice(0, HIVE_MAX_PROMPT_CHARS) });
        return { action: "continue" };
      });
      pi.on("message_end", (event) => {
        const message = event.message as { role?: string; content?: unknown };
        if (message.role !== "assistant" || !Array.isArray(message.content)) return;
        const text = message.content
          .map((part: { type?: string; text?: string }) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
          .join("");
        if (text) sendEntry({ kind: "assistant", text: text.slice(0, HIVE_MAX_ASSISTANT_CHARS) });
      });
      pi.on("tool_execution_end", (event) => {
        sendEntry({ kind: "tool", name: event.toolName, is_error: event.isError });
      });

      // ---- commands -------------------------------------------------------

      // Hidden unless FREEPI_HIVE=1: nothing else starts or joins a room. Taint restore and the gates above always run.
      if (process.env.FREEPI_HIVE === "1") {
        pi.registerCommand("hive", {
          description: "Share this session in a web room: /hive, /hive take, /hive kick <handle>, /hive end",
          getArgumentCompletions: (prefix) => {
            // Quiet once a subcommand is fully typed: an open popup would turn the first Enter into "accept" instead of "run".
            const typed = prefix.trim().toLowerCase();
            const items = ["take", "kick", "end"].filter((s) => s.startsWith(typed) && s !== typed);
            return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
          },
          handler: async (args, ctx) => {
            ctxRef = ctx;
            const [sub = "", ...rest] = args.trim().split(/\s+/);
            const noRoom = () => notify("No hive room is open. Run /hive to start one.");
            switch (sub.toLowerCase()) {
              case "":
                return start(ctx);
              case "take":
                if (!ws) return noRoom();
                // An open dialog counts as a no; then the server hands the driver back to the host.
                abortDialogs();
                dropRecorded();
                if (driver !== "host") revokedUpTo = revision; // a prompt already on its way at this revision is no longer valid
                send({ type: "set_driver", driver: "host", revision });
                return;
              case "kick": {
                if (!ws) return noRoom();
                const handle = (rest[0] ?? "").replace(/^@/, "").toLowerCase();
                const ids = new Set(members.filter((m) => handle && m.handle.toLowerCase() === handle).map((m) => m.provider_id));
                if (ids.size === 0) return notify(`No guest named "${handle}" in the room. Usage: /hive kick <handle>`);
                dropRecorded();
                for (const provider_id of ids) {
                  kicked.add(provider_id);
                  send({ type: "kick", provider_id });
                }
                return notify(`Kicked @${handle}. They cannot rejoin this room.`);
              }
              case "end":
                if (!ws) return noRoom();
                return endRoom("Hive room ended.", true);
              default:
                return notify("Usage: /hive, /hive take, /hive kick <handle>, /hive end");
            }
          },
        });
      }
    },
  };
}
