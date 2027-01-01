// A todo list the model keeps for itself, plus a `/todos` command, a live
// widget above the input box, and a progress line in the conversation.
// Ported from pi's examples/extensions/todo.ts. State lives in custom session
// entries and tool result details (not a file), so the list follows session
// branches and is rebuilt on resume. Own module (not packages/pi-ads), like
// usage-tool.ts.
//
// The widget and the progress line are UI-only and are built from the state,
// never from tool result `content`, so they cannot reach the model.
//
// Differences from pi's example: typebox literals instead of pi-ai's
// StringEnum, and plain objects implementing pi-tui's Component interface
// (render/invalidate) instead of importing pi-tui, so the CLI needs no new
// dependency.
import type { ExtensionAPI, ExtensionContext, InlineExtension, Theme } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { resultLines, widgetLines, type Todo, type TodoDetails, type TodoStyle } from "./todo-view";

export const TODO_TOOL_NAME = "todo";
export const TODO_WIDGET_ID = "freepi-todo";
export type { Todo };

/** Custom session entry type holding a snapshot after every mutation (see appendEntry below). */
export const TODO_ENTRY_TYPE = "free-pi-todo";

/** How long a finished list stays on screen before the widget clears. */
export const ALL_DONE_LINGER_MS = 3000;

export interface TodoTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(handle: unknown): void;
}

const realTimers: TodoTimers = {
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const PARAMS = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("add"), Type.Literal("toggle"), Type.Literal("clear")]),
  text: Type.Optional(Type.String({ description: "Todo text (for add)" })),
  id: Type.Optional(Type.Number({ description: "Todo ID (for toggle)" })),
  done: Type.Optional(Type.Boolean({ description: "Set the done state for toggle (true=complete, false=reopen); omit to flip" })),
});

/** A usable snapshot has an array of todos and a numeric nextId; pi writes `details: {}` for failed calls. */
function asSnapshot(value: unknown): { todos: Todo[]; nextId: number } | undefined {
  const v = value as { todos?: unknown; nextId?: unknown } | undefined | null;
  if (!v || !Array.isArray(v.todos) || typeof v.nextId !== "number") return undefined;
  return { todos: v.todos as Todo[], nextId: v.nextId };
}

/** Model-facing nudge (guidance only; it triggers no turn) so a finished list does not carry into later turns. */
const ALL_DONE_HINT = ". All todos are done; call the todo tool with action clear so this list does not carry into later turns.";

/** Non-todo tool results to let pass before reminding the model about open todos (then the counter restarts). */
const REMINDER_AFTER = 3;

type BranchEntryLike = {
  type?: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; toolName?: string; details?: unknown };
};

/**
 * Open todos from a session branch (last valid snapshot wins). Used by Goal Mode and Fusion
 * continuations so they can name the items still open instead of referring to them generically.
 */
export function openTodosFromBranch(entries: readonly BranchEntryLike[]): Todo[] {
  let snap: ReturnType<typeof asSnapshot>;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === TODO_ENTRY_TYPE) snap = asSnapshot(entry.data);
    else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === TODO_TOOL_NAME)
      snap = asSnapshot(entry.message.details);
  }
  return (snap?.todos ?? []).filter((t) => !t.done);
}

export function formatTodos(todos: readonly Todo[]): string {
  return todos.length ? todos.map((t) => `[${t.done ? "x" : " "}] #${t.id}: ${t.text}`).join("\n") : "No todos";
}

function styleFrom(theme: Theme): TodoStyle {
  return {
    bold: (s) => theme.bold(s),
    dim: (s) => theme.fg("dim", s),
    accent: (s) => theme.fg("accent", s),
    error: (s) => theme.fg("error", s),
  };
}

export function createTodoToolExtension(options: { timers?: TodoTimers } = {}): InlineExtension {
  const timers = options.timers ?? realTimers;
  return {
    name: "free-pi-todo",
    factory(pi: ExtensionAPI) {
      let todos: Todo[] = [];
      let nextId = 1;
      /** Non-todo tool results since the last todo call; drives the open-todos reminder below. */
      let nonTodoSinceTodo = 0;

      // --- live widget above the input box --------------------------------
      let widgetCtx: ExtensionContext | undefined;
      let lingerTimer: unknown;

      const stopTimers = () => {
        if (lingerTimer !== undefined) timers.clearTimeout(lingerTimer);
        lingerTimer = undefined;
      };
      const hideWidget = () => {
        stopTimers();
        try {
          widgetCtx?.ui.setWidget(TODO_WIDGET_ID, undefined);
        } catch {
          // the UI may already be gone at shutdown
        }
      };
      const showWidget = () => {
        try {
          widgetCtx?.ui.setWidget(TODO_WIDGET_ID, (_tui, theme) => {
            const style = styleFrom(theme);
            return {
              // pi pads string widgets by one column; do the same.
              render: (width: number) => widgetLines(todos, Math.max(1, width - 2), style).map((l) => ` ${l}`),
              invalidate() {},
            };
          });
        } catch {
          // best effort: never let a UI error fail a todo call
        }
      };
      /** Reassert widget ordering below the ad banner when an ad update could move freepi-ad to the end. */
      const reassertOrderIfOpen = () => {
        if (widgetCtx && todos.some((t) => !t.done)) showWidget();
      };
      /** Sync the widget with `todos`. `replay`: state was just rebuilt from the session, so a finished list is not shown. */
      const refreshWidget = (ctx: ExtensionContext, replay = false) => {
        if (ctx?.mode !== "tui") return;
        widgetCtx = ctx;
        const hasOpen = todos.some((t) => !t.done);
        if (todos.length === 0 || (!hasOpen && replay)) {
          hideWidget();
          return;
        }
        if (lingerTimer !== undefined) {
          timers.clearTimeout(lingerTimer);
          lingerTimer = undefined;
        }
        showWidget();
        if (!hasOpen) {
          lingerTimer = timers.setTimeout(() => {
            lingerTimer = undefined;
            // A finished list does not carry into later turns: clear the state itself when the
            // linger expires, instead of hiding a zombie list the next add would resurrect.
            if (todos.length > 0 && todos.every((t) => t.done)) {
              todos = [];
              nextId = 1;
              try {
                pi.appendEntry(TODO_ENTRY_TYPE, { todos: [], nextId: 1 });
              } catch {
                // best effort: the in-memory state is already cleared
              }
            }
            hideWidget();
          }, ALL_DONE_LINGER_MS);
        }
      };

      // Replay this branch; the last valid snapshot wins. Snapshots come from
      // custom entries (written on every mutation, so they survive calls made
      // through codemode, whose nested tool results pi does not store) and from
      // top-level todo tool results.
      const reconstructState = (ctx: ExtensionContext) => {
        todos = [];
        nextId = 1;
        for (const entry of ctx.sessionManager.getBranch()) {
          let snap: ReturnType<typeof asSnapshot>;
          if (entry.type === "custom" && entry.customType === TODO_ENTRY_TYPE) snap = asSnapshot(entry.data);
          else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === TODO_TOOL_NAME)
            snap = asSnapshot(entry.message.details);
          if (snap) {
            todos = snap.todos.map((t) => ({ ...t }));
            nextId = snap.nextId;
          }
        }
        // A finished list is not carried into a resumed/new branch: the next add starts clean.
        if (todos.length > 0 && todos.every((t) => t.done)) {
          todos = [];
          nextId = 1;
        }
        nonTodoSinceTodo = 0;
        refreshWidget(ctx, true);
      };
      pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
      pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));
      // After compaction the model has lost the todo ids from its context: restart the reminder
      // cadence so the open list is named again within a few tool results.
      pi.on("session_compact", async () => {
        nonTodoSinceTodo = 0;
      });
      pi.on("tool_result", (event) => {
        if (event.toolName === TODO_TOOL_NAME) {
          nonTodoSinceTodo = 0;
          return;
        }
        const open = todos.filter((t) => !t.done);
        if (open.length === 0) return;
        nonTodoSinceTodo += 1;
        if (nonTodoSinceTodo < REMINDER_AFTER) return;
        nonTodoSinceTodo = 0;
        const reminder = `\n\n[Reminder: ${open.length} todo ${open.length === 1 ? "item" : "items"} still open — ${open
          .map((t) => `#${t.id} ${t.text}`)
          .join("; ")}. Toggle each done with the todo tool as you finish it.]`;
        const content = event.content ?? [];
        if (content.some((b) => b.type === "text" && b.text.includes("[Reminder:"))) return;
        return { content: [...content, { type: "text" as const, text: reminder }] };
      });
      pi.on("agent_start", async () => reassertOrderIfOpen());
      pi.on("turn_end", async () => reassertOrderIfOpen());
      pi.on("agent_end", async () => reassertOrderIfOpen());
      pi.on("session_shutdown", async () => {
        stopTimers();
        widgetCtx = undefined;
      });

      const result = (ctx: ExtensionContext, text: string, action: TodoDetails["action"], error?: string, item?: Todo) => {
        const snapshot = { todos: todos.map((t) => ({ ...t })), nextId };
        if (action !== "list" && !error) pi.appendEntry(TODO_ENTRY_TYPE, snapshot);
        if (action !== "list" && !error) refreshWidget(ctx);
        return {
          content: [{ type: "text" as const, text }],
          ...(error ? { isError: true } : {}),
          details: { action, ...snapshot, ...(item ? { item: { ...item } } : {}), ...(error ? { error } : {}) } as TodoDetails,
        };
      };

      /** Runs a mutation's result, rolling the in-memory state back if saving the snapshot fails. */
      const commit = (
        ctx: ExtensionContext,
        prev: { todos: Todo[]; nextId: number },
        action: TodoDetails["action"],
        text: string,
        item?: Todo,
      ) => {
        nonTodoSinceTodo = 0;
        try {
          return result(ctx, text, action, undefined, item);
        } catch {
          todos = prev.todos;
          nextId = prev.nextId;
          try {
            refreshWidget(ctx);
          } catch {}
          return result(ctx, "Error: could not save the todo list", action, "save failed", item);
        }
      };

      pi.registerTool({
        name: TODO_TOOL_NAME,
        label: "Todo",
        description:
          "Manage a todo list. Actions: list, add (text), toggle (id), clear. Toggle each item done as soon as its work is finished, and before you end a turn reconcile the list: mark finished items done, and clear the list once every item is done.",
        promptSnippet:
          "Track your own multi-step work in a todo list: add items, toggle each one done as you finish it, and clear the list when all are done, before ending your turn",
        parameters: PARAMS,
        // Nested calls leave no transcript row; keep todo on the top-level tool surface only.
        exposure: "model-only",
        prepareArguments: (args) => {
          const a = { ...(args as Record<string, unknown>) };
          if (a.action === "complete" || a.action === "done") {
            a.action = "toggle";
            if (a.done === undefined) a.done = true;
          }
          if (typeof a.id === "string") {
            const m = /^#?(\d+)$/.exec(a.id.trim());
            if (m) a.id = Number(m[1]);
          }
          return a as never;
        },
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          const prev = { todos: todos.map((t) => ({ ...t })), nextId };
          switch (params.action) {
            case "list":
              nonTodoSinceTodo = 0;
              return result(ctx, formatTodos(todos) + (todos.length && todos.every((t) => t.done) ? `\n${ALL_DONE_HINT.slice(2)}` : ""), "list");
            case "add": {
              if (!params.text) return result(ctx, "Error: text required for add", "add", "text required");
              const todo: Todo = { id: nextId++, text: params.text, done: false };
              todos.push(todo);
              const open = todos.filter((t) => !t.done).length;
              return commit(ctx, prev, "add", `Added todo #${todo.id}: ${todo.text} (${open} open — toggle each done as you finish it)`, todo);
            }
            case "toggle": {
              if (params.id === undefined) return result(ctx, "Error: id required for toggle", "toggle", "id required");
              const todo = todos.find((t) => t.id === params.id);
              if (!todo) return result(ctx, `Todo #${params.id} not found`, "toggle", `#${params.id} not found`);
              const desired = typeof params.done === "boolean" ? params.done : undefined;
              const already = desired !== undefined && todo.done === desired;
              todo.done = desired ?? !todo.done;
              const allDone = todos.every((t) => t.done);
              const next = todos.find((t) => !t.done);
              const suffix = allDone ? ALL_DONE_HINT : next && next.id !== todo.id ? ` Next: #${next.id}: ${next.text}` : "";
              return commit(ctx, prev, "toggle", `Todo #${todo.id} ${todo.done ? "completed" : "uncompleted"}${already ? " (already)" : ""}${suffix}`, todo);
            }
            case "clear": {
              const count = todos.length;
              todos = [];
              nextId = 1;
              return commit(ctx, prev, "clear", `Cleared ${count} todos`);
            }
            default:
              return result(ctx, `Unknown action: ${String(params.action)}`, "list", "unknown action");
          }
        },

        // Conversation rendering only; the model sees `content` above, unchanged.
        // Calls made from a codemode script are nested, which pi does not render.
        renderCall() {
          return { render: () => [], invalidate() {} };
        },
        renderResult(res, _opts, theme) {
          const details = res.details as TodoDetails | undefined;
          const text = res.content[0]?.type === "text" ? res.content[0].text : "";
          return {
            render: (width: number) => (details?.action ? resultLines(details, styleFrom(theme), width) : [truncateToWidth(text, width, "…")]),
            invalidate() {},
          };
        },
      });

      pi.registerCommand("todos", {
        description: "Show or manage todos on the current branch: /todos [add <text> | toggle <id> | clear]",
        handler: async (args, ctx) => {
          const text = (args ?? "").trim();
          const notifyList = () => ctx.ui.notify(formatTodos(todos), "info");
          const save = () => {
            try {
              pi.appendEntry(TODO_ENTRY_TYPE, { todos: todos.map((t) => ({ ...t })), nextId });
            } catch {}
            refreshWidget(ctx);
          };
          if (!text) return notifyList();
          if (/^clear$/i.test(text)) {
            const count = todos.length;
            todos = [];
            nextId = 1;
            save();
            ctx.ui.notify(`Cleared ${count} todos`, "info");
            return;
          }
          const toggleMatch = /^toggle\s+#?(\d+)$/i.exec(text);
          if (toggleMatch) {
            const id = Number(toggleMatch[1]);
            const todo = todos.find((t) => t.id === id);
            if (!todo) {
              ctx.ui.notify(`Todo #${id} not found`, "warning");
              return;
            }
            todo.done = !todo.done;
            save();
            return notifyList();
          }
          const addMatch = /^add\s+(.+)$/is.exec(text);
          if (addMatch) {
            todos.push({ id: nextId++, text: addMatch[1]!.trim(), done: false });
            save();
            return notifyList();
          }
          ctx.ui.notify("Usage: /todos | /todos add <text> | /todos toggle <id> | /todos clear", "info");
        },
      });
    },
  };
}
