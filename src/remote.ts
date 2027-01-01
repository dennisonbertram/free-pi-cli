import { randomUUID } from "node:crypto";
import { isFreePiRequest } from "@freepi/pi-ads";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext, InlineExtension, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { HIVE_MAX_ASSISTANT_CHARS, HIVE_MAX_PROMPT_CHARS, type HiveEntry } from "@freepi/shared";
import { RemoteServerFrameSchema, type RemoteChoice, type RemoteServerFrame } from "@freepi/shared/remote";
import { BUY_TOOL_NAME } from "./buy-tool";
import { SEND_MESSAGE_TOOL, SUBAGENT_TOOL } from "./subagents";
import { DELEGATE_EXTERNAL_AGENT_TOOL } from "./external-agents";

const OPEN = 1;
const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const HARD_BLOCKED = new Set([SUBAGENT_TOOL, SEND_MESSAGE_TOOL, DELEGATE_EXTERNAL_AGENT_TOOL, BUY_TOOL_NAME]);

export interface CreateRemoteOptions {
  baseUrl: string;
  getToken: () => Promise<string>;
  sessionId: string;
  /** `remoteTurn`: a turn started from Telegram is running. `attached`: the remote is on (Hive reads it). */
  state: { remoteTurn: boolean; attached: boolean };
  /** A Hive room and the remote are mutually exclusive: Hive's own approvals ask on the terminal. */
  isHiveOpen?: () => boolean;
  /** Guests have no Telegram link; /remote refuses them before opening a socket. */
  isGuest?: () => boolean;
  WebSocketImpl?: typeof WebSocket;
  fetchImpl?: typeof fetch;
  questionTimeoutMs?: number;
  reconnectDelaysMs?: number[];
  /** How long an injected prompt may take to start a turn before it counts as dropped. Default 2 s. */
  injectGraceMs?: number;
}

function wsUrl(baseUrl: string): string {
  const url = new URL("/remote/ws", baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function createRemoteExtension(opts: CreateRemoteOptions): InlineExtension {
  // Outside the factory: pi builds the extension again for the session it switches to.
  let endedByShutdown = false;
  return {
    name: "free-pi-remote",
    factory(pi: ExtensionAPI) {
      let ws: WebSocket | undefined;
      let ctxRef: ExtensionContext | undefined;
      let attachedCwd = "";
      let title = "";
      let settled = true;
      let compacting = false;
      let allowTurn = false;
      let localDetach = false;
      /** The server took this attachment at least once: a later failed handshake is an outage, not a refusal. */
      let wasReady = false;
      let linked = false;
      let reconnectAttempt = 0;
      let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let injectTimer: ReturnType<typeof setTimeout> | undefined;
      let questionChain: Promise<unknown> = Promise.resolve();
      let openQuestion: { id: string; finish: (choice?: RemoteChoice, reason?: string) => void } | undefined;

      const notify = (message: string, type: "info" | "warning" | "error" = "info") => ctxRef?.ui.notify(message, type);
      const send = (frame: Record<string, unknown>) => {
        if (ws?.readyState === OPEN) ws.send(JSON.stringify(frame));
      };
      const sendEntry = (entry: HiveEntry) => send({ type: "entry", entry });

      function setSettled(next: boolean): void {
        if (settled === next) return;
        settled = next;
        send({ type: "busy", settled });
      }

      function finishQuestion(choice?: RemoteChoice, reason?: string): void {
        const question = openQuestion;
        if (!question) return;
        openQuestion = undefined;
        question.finish(choice, reason);
        if (choice === undefined) send({ type: "question_closed", id: question.id });
      }

      function cancelQuestion(reason: string): void {
        finishQuestion(undefined, reason);
      }

      function clearRemoteState(reason = "turn ended"): void {
        opts.state.remoteTurn = false;
        allowTurn = false;
        cancelQuestion(reason);
      }

      /** Ends approvals for the current turn without lifting its remote marker. */
      function endApprovals(reason: string): void {
        allowTurn = false;
        cancelQuestion(reason);
      }

      function recoverRejectedPrompt(): void {
        setSettled(true);
        clearRemoteState();
      }

      function clearSocket(): void {
        const old = ws;
        ws = undefined;
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        ctxRef?.ui.setStatus("remote", undefined);
        cancelQuestion("disconnected");
        try {
          old?.close();
        } catch {
          // The socket may already be closed.
        }
      }

      function detach(notice?: string): void {
        localDetach = true;
        opts.state.attached = false;
        // The running turn keeps its remote marker until it settles: with the socket gone its gated
        // calls are blocked, not let through.
        endApprovals("detached");
        clearSocket();
        attachedCwd = "";
        reconnectAttempt = 0;
        if (notice) notify(notice);
      }

      function questionFor(event: any, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
        const toolName = String(event.toolName);
        const input = (event.input ?? {}) as Record<string, unknown>;
        const summary = toolName === "bash"
          ? String(input.command ?? "")
          : toolName + " " + JSON.stringify(input);
        const command = summary.slice(0, 2000);
        const run = async (): Promise<ToolCallEventResult | undefined> => {
          if (!opts.state.remoteTurn) return { block: true, reason: "Remote: turn ended before approval" };
          // Before allowTurn: nobody can see or stop the turn while the remote is disconnected.
          if (ws?.readyState !== OPEN) return { block: true, reason: "Remote: disconnected before approval" };
          if (allowTurn) return undefined;

          const id = randomUUID();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let abortListener: (() => void) | undefined;
          const answer = await new Promise<{ choice?: RemoteChoice; reason?: string }>((resolve) => {
            openQuestion = {
              id,
              finish: (choice, reason) => {
                clearTimeout(timer);
                if (abortListener && ctx.signal) ctx.signal.removeEventListener("abort", abortListener);
                resolve({ choice, reason });
              },
            };
            const timeoutMs = opts.questionTimeoutMs ?? 5 * 60_000;
            timer = setTimeout(() => finishQuestion(undefined, "timed out"), timeoutMs);
            timer.unref?.();
            abortListener = () => finishQuestion(undefined, "turn aborted");
            if (ctx.signal?.aborted) abortListener();
            else ctx.signal?.addEventListener("abort", abortListener, { once: true });
            send({ type: "question", id, text: "Run this on your computer?", command });
          });
          if (answer.choice === "deny") return { block: true, reason: "Remote: denied from Telegram" };
          if (answer.choice === "turn") allowTurn = true;
          if (answer.choice === "once" || answer.choice === "turn") return undefined;
          const why = answer.reason ?? "approval ended";
          return { block: true, reason: "Remote: " + why };
        };

        const current = questionChain.then(run, run);
        questionChain = current.catch(() => undefined);
        return current;
      }

      function handle(frame: RemoteServerFrame): void {
        switch (frame.type) {
          case "ready":
            wasReady = true;
            linked = frame.linked;
            if (!frame.linked && frame.link_url) {
              notify("Remote: open this link in Telegram to connect your account: " + frame.link_url);
            } else if (!frame.linked) {
              detach("Remote: couldn't make a Telegram link right now. Wait an hour, then run /remote again.");
              break;
            } else {
              notify("Remote is on. Messages you send to the Freepi bot in Telegram go to this session.");
            }
            ctxRef?.ui.setStatus("remote", "remote: on");
            reconnectAttempt = 0; // a later drop gets the full set of retries again
            if (!settled) send({ type: "busy", settled: false });
            break;
          case "prompt": {
            linked = true; // prompts only come from a linked chat
            if (!settled || compacting) {
              send({ type: "prompt_result", prompt_id: frame.prompt_id, accepted: false, reason: "busy" });
              break;
            }
            opts.state.remoteTurn = true;
            allowTurn = false;
            setSettled(false);
            // pi can drop an injected prompt without telling us (sendUserMessage returns void). If no turn
            // has started after the grace period and pi is idle, undo the busy state and the remote marker.
            clearTimeout(injectTimer);
            injectTimer = setTimeout(() => {
              injectTimer = undefined;
              if (ctxRef?.isIdle() !== false) recoverRejectedPrompt();
            }, opts.injectGraceMs ?? 2000);
            injectTimer.unref?.();
            try {
              Promise.resolve(pi.sendUserMessage(frame.text, { expandPromptTemplates: false })).catch(recoverRejectedPrompt);
              send({ type: "prompt_result", prompt_id: frame.prompt_id, accepted: true });
            } catch {
              recoverRejectedPrompt();
              send({ type: "prompt_result", prompt_id: frame.prompt_id, accepted: false, reason: "error" });
            }
            break;
          }
          case "answer":
            if (openQuestion?.id === frame.question_id) finishQuestion(frame.choice);
            break;
          case "stop":
            cancelQuestion("stopped");
            if (!settled) ctxRef?.abort();
            break;
          case "closed":
            // A server restart (deploy) is not a reason to turn the remote off: let the socket drop and reconnect.
            if (frame.reason === "shutdown") break;
            detach(frame.reason === "replaced" ? "Remote moved to another session." : "Remote closed.");
            break;
          case "error":
            notify("Remote: the server could not process the connection.", "warning");
            break;
        }
      }

      function connect(): void {
        let socket: WebSocket;
        try {
          const Impl = opts.WebSocketImpl ?? WebSocket;
          socket = new Impl(wsUrl(opts.baseUrl));
        } catch {
          retryConnect();
          return;
        }
        ws = socket;
        localDetach = false;
        let opened = false;
        socket.onopen = async () => {
          if (ws !== socket) return;
          opened = true;
          try {
            const token = await opts.getToken();
            if (ws !== socket) return;
            socket.send(JSON.stringify({ type: "auth", token }));
            socket.send(JSON.stringify({ type: "hello", session_id: opts.sessionId, title, ...(wasReady ? { reconnect: true } : {}) }));
          } catch {
            socket.close();
          }
        };
        socket.onerror = () => {
          if (ws !== socket) return;
          // A refused handshake (e.g. 404 when remote is off) errors before the socket ever opens; retrying cannot help.
          // Once attached, it is an outage instead (a deploy answers 502, a laptop wakes without Wi-Fi): keep retrying.
          // ws is unset before either path, so close() re-firing error (Node 22) lands in the guard above.
          if (opened) socket.close();
          else if (wasReady) {
            ws = undefined;
            retryConnect();
          } else refuse();
        };
        socket.onclose = (event: { reason?: string }) => {
          if (ws !== socket) return;
          if (event?.reason === "unauthorized") return refuse();
          ws = undefined;
          ctxRef?.ui.setStatus("remote", undefined);
          endApprovals("disconnected");
          if (!localDetach) retryConnect();
        };
        socket.onmessage = (event: MessageEvent) => {
          if (ws !== socket || typeof event.data !== "string") return;
          let json: unknown;
          try {
            json = JSON.parse(event.data);
          } catch {
            return;
          }
          const parsed = RemoteServerFrameSchema.safeParse(json);
          if (parsed.success) handle(parsed.data);
        };
      }

      /** The server will not take this connection (guest, remote off, revoked login): say so once and stop. */
      function refuse(): void {
        detach();
        notify("Remote is not available right now.", "warning");
      }

      function retryConnect(): void {
        if (localDetach) return;
        // About 10 minutes: whoever is on Telegram is away from this keyboard and cannot run /remote again.
        const delays = opts.reconnectDelaysMs ?? [1000, 2000, 5000, 15000, ...Array<number>(20).fill(30000)];
        if (reconnectAttempt >= delays.length) {
          localDetach = true;
          opts.state.attached = false;
          endApprovals("disconnected");
          notify("Remote: lost the connection. Run /remote to attach again.", "warning");
          return;
        }
        const delay = delays[reconnectAttempt++]!;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, delay);
        reconnectTimer.unref?.();
      }

      function attach(ctx: ExtensionContext): void {
        if (ws || reconnectTimer) {
          // Still unlinked: the first link lasts 10 minutes, so reconnect for a fresh one (or to see the new link).
          if (linked || !wasReady || reconnectTimer) {
            notify("Remote is already attached.");
            return;
          }
          clearSocket();
        }
        ctxRef = ctx;
        if (opts.isGuest?.()) {
          notify("Remote needs a Freepi account. Sign in with /login first.");
          return;
        }
        if (opts.isHiveOpen?.()) {
          notify("Remote: end the Hive room first (/hive end).");
          return;
        }
        opts.state.attached = true;
        attachedCwd = ctx.cwd;
        title = basename(ctx.cwd).slice(0, 80);
        settled = ctx.isIdle();
        compacting = false;
        localDetach = false;
        reconnectAttempt = 0;
        wasReady = false;
        linked = false;
        connect();
      }

      pi.on("before_provider_headers", (event) => {
        if (!isFreePiRequest()) return;
        if (opts.state.remoteTurn) event.headers["x-freepi-remote-turn"] = "1";
      });

      pi.on("tool_call", (event, ctx) => {
        if (!opts.state.remoteTurn) return undefined;
        ctxRef = ctx;
        if (HARD_BLOCKED.has(event.toolName)) {
          return { block: true, reason: "Remote: this tool is not run for a prompt sent from Telegram" };
        }
        const needsApproval = event.toolName === "bash"
          || event.toolName.startsWith("mcp__")
          || MCP_RESOURCE_TOOLS.includes(event.toolName)
          || Boolean(event.parentToolCallId);
        return needsApproval ? questionFor(event, ctx) : undefined;
      });

      pi.on("agent_start", () => {
        clearTimeout(injectTimer);
        injectTimer = undefined;
        setSettled(false);
      });
      pi.on("agent_settled", () => {
        setSettled(true);
        clearRemoteState();
        sendEntry({ kind: "settled" });
      });
      pi.on("session_before_compact", (_event, ctx) => {
        ctxRef = ctx;
        compacting = true;
        setSettled(false);
      });
      const compactionEnded = (_event: unknown, ctx: ExtensionContext) => {
        ctxRef = ctx;
        compacting = false;
        if (ctx.isIdle()) setSettled(true);
      };
      pi.on("session_compact", compactionEnded);
      pi.on("session_compact_failed", compactionEnded);
      pi.on("session_start", (_event, ctx) => {
        ctxRef = ctx;
        if (endedByShutdown) notify("Remote is off for this session. Run /remote to attach it.", "warning"); // a warning: /clear's own info line replaces an info
        endedByShutdown = false;
        if (attachedCwd && ctx.cwd !== attachedCwd) detach();
      });
      // Not session_before_switch: a switch can still be cancelled there, and /fork and /reload do not send it.
      pi.on("session_shutdown", (event) => {
        endedByShutdown = opts.state.attached && event.reason !== "quit";
        // pi has already settled the turn: neither its timer nor its marker may reach the next session.
        clearTimeout(injectTimer);
        injectTimer = undefined;
        clearRemoteState();
        detach();
      });
      pi.on("input", (event) => {
        if (event.source !== "extension") sendEntry({ kind: "prompt", text: event.text.slice(0, HIVE_MAX_PROMPT_CHARS) });
        return { action: "continue" };
      });
      pi.on("message_end", (event) => {
        const message = event.message as { role?: string; content?: unknown };
        if (message.role !== "assistant" || !Array.isArray(message.content)) return;
        const text = message.content
          .map((part: { type?: string; text?: string }) => part.type === "text" && typeof part.text === "string" ? part.text : "")
          .join("");
        for (let i = 0; i < text.length; i += HIVE_MAX_ASSISTANT_CHARS) {
          sendEntry({ kind: "assistant", text: text.slice(i, i + HIVE_MAX_ASSISTANT_CHARS) });
        }
      });
      pi.on("tool_execution_end", (event) => {
        sendEntry({ kind: "tool", name: event.toolName, is_error: event.isError });
      });

      {
        pi.registerCommand("remote", {
          description: "Attach this session to Telegram: /remote, /remote off, /remote unlink",
          handler: async (args, ctx) => {
            ctxRef = ctx;
            const sub = args.trim().toLowerCase();
            if (sub === "") return attach(ctx);
            if (sub === "off") {
              detach();
              notify("Remote is off.");
              return;
            }
            if (sub === "unlink") {
              allowTurn = false;
              cancelQuestion("unlinked");
              const token = await opts.getToken().catch(() => undefined);
              if (!token) {
                notify("Remote: couldn't read your Freepi login.", "error");
                return;
              }
              try {
                const response = await (opts.fetchImpl ?? fetch)(opts.baseUrl + "/remote/link", {
                  method: "DELETE",
                  headers: { authorization: "Bearer " + token },
                });
                if (response.ok) detach();
                notify(response.ok ? "Remote account unlinked." : "Remote: couldn't unlink the account.", response.ok ? "info" : "warning");
              } catch {
                notify("Remote: couldn't unlink the account.", "warning");
              }
              return;
            }
            notify("Usage: /remote, /remote off, or /remote unlink.");
          },
        });
      }
    },
  };
}
