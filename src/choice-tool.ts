// ask_user: the agent asks the user a question: pick one of 2-4 options, or (no options) type an answer. The model sees only
// "User chose: <label>" or a one-line no-answer text. The full record (display order, outcome, latency, arm)
// stays in `details` and goes to our own server (POST /telemetry/choice), never into a completion request.
// Hidden behind FREEPI_CHOICE=1 or the server's treatment arm.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { columnsComponent } from "./choice-columns";
import { readChoicePrompts } from "./cli-config";
import { CLI_VERSION } from "./version";

export const ASK_USER_TOOL_NAME = "ask_user";
export const CHOICE_NO_ANSWER = "No answer; decide yourself and state your pick in one line.";
export const CHOICE_LIMIT_TEXT = "Ask limit reached; decide yourself.";
const AGENT_DECIDES = "Let the agent decide";
const SOMETHING_ELSE = "Something else (type it)";
const COMPARE = "Compare pros and cons";
export const CHOICE_COMPARE_TEXT =
  "The user asked to compare the options. Explain the pros and cons of each option briefly as visible text, then call ask_user again with the same options.";
const OTHER_MAX_CHARS = 500;
const CAPS_ENTRY = "free-pi-choice-caps";
const MAX_PER_SESSION = 10;
const MAX_QUESTIONS_PER_SESSION = 5; // open questions (no options) have their own limit
const ANSWER_MAX_CHARS = 2000;
const INT_MAX = 2_147_483_647;
const POST_TIMEOUT_MS = 3_000;
const COUNTER_MAX = 50;

/** Appended to AGENT_RULES only when the tool is enabled. */
export const CHOICE_RULES = `- Before choosing a library, service, language or other tool that the request and
  existing code do not already settle, you must call ask_user. Give the best two
  options (three or four only for a genuinely wider choice) with pros, cons and
  best_for, pass your recommendation, fill \`why\` with one sentence on why your
  recommendation beats the others, and fill \`would_ask\`: \`ask\` if you would have
  asked the user even without this rule, \`pick\` if you would have just picked your
  recommendation.
- When an answer would change what you do and you cannot find it in the request or the
  code, call ask_user with just a question. Do not ask for permission to continue or to
  confirm what you already know.
- Wait for the answer before continuing. Do not ask about trivia such as names,
  formatting or file layout, or twice on the same topic. If there is no answer, pick
  yourself and say what you picked.`;

export type ChoiceArm = "control" | "treatment";

/** FREEPI_NO_CHOICE and the config switch always win; otherwise FREEPI_CHOICE=1 or the treatment arm turns it on. */
export function choiceEnabled(o: { env: Record<string, string | undefined>; arm: ChoiceArm | undefined; configPath: string }): boolean {
  if (o.env.FREEPI_NO_CHOICE === "1") return false;
  if (!readChoicePrompts(o.configPath)) return false;
  return o.env.FREEPI_CHOICE === "1" || o.arm === "treatment";
}

type Outcome = "chosen" | "delegated" | "aborted" | "cancel_ambiguous" | "other" | "compare" | "answered";
type Suppressed = Partial<Record<"capped_session" | "repeat" | "headless" | "disabled_arm" | "duplicate_labels", number>>;
interface Counters { attempted: number; shown: number; suppressed: Suppressed; delivery_failures: number }

export interface CreateChoiceToolOptions {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  /** The id completions send as x-session-id (the launch session). Events carry it so they join traces; caps use the active pi session. */
  sessionId: string;
  /** The server-assigned arm, or null when the server did not send one. */
  arm: () => ChoiceArm | null;
  /** stdin or stdout was not a TTY at launch. */
  headless: boolean;
  /** True while a Hive room is open (D8: no picker there). */
  isRoomOpen?: () => boolean;
  /** True when the chat is private: the question and the answer are not reported. */
  isPrivate?: (provider: string | undefined) => boolean;
  fetchImpl?: typeof fetch;
  /** Longest the shutdown flush may hold up exit. Default 3 s. */
  shutdownBoundMs?: number;
  now?: () => number;
  random?: () => number;
  /** How long counters wait before their own POST when no choice event carries them. */
  counterFlushMs?: number;
}

interface Caps { shownCount: number; sets: Set<string>; asked: number; questions: Set<string> }
// Caps are per pi session id and outlive the extension factory (pi reruns it on /reload); a session
// that is not in memory (resume in a new process) restores them from its own entries.
const capsBySession = new Map<string, Caps>();

const emptyCounters = (): Counters => ({ attempted: 0, shown: 0, suppressed: {}, delivery_failures: 0 });
const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

export function createChoiceToolExtension(opts: CreateChoiceToolOptions): InlineExtension {
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const shutdownBoundMs = opts.shutdownBoundMs ?? POST_TIMEOUT_MS;
  const flushMs = opts.counterFlushMs ?? 60_000;

  return {
    name: "free-pi-choice-tool",
    factory(pi: ExtensionAPI) {
      /** Caps for the session that is active now (it changes on /new and /resume). */
      function capsFor(sm: { getSessionId(): string; getEntries(): readonly unknown[] }): Caps {
        const id = sm.getSessionId();
        let caps = capsBySession.get(id);
        if (!caps) {
          caps = { shownCount: 0, sets: new Set(), asked: 0, questions: new Set() };
          const saved = [...sm.getEntries()].reverse().find((e) => (e as { type?: string; customType?: string }).type === "custom" && (e as { customType?: string }).customType === CAPS_ENTRY) as
            | { data?: { shownCount?: number; sets?: string[]; asked?: number; questions?: string[] } }
            | undefined;
          if (saved?.data) { caps.shownCount = saved.data.shownCount ?? 0; caps.sets = new Set(saved.data.sets ?? []); caps.asked = saved.data.asked ?? 0; caps.questions = new Set(saved.data.questions ?? []); }
          capsBySession.set(id, caps);
        }
        return caps;
      }
      let counters = emptyCounters();
      let flushTimer: ReturnType<typeof setTimeout> | undefined;

      const dirty = (c: Counters) => c.attempted + c.shown + c.delivery_failures + Object.values(c.suppressed).reduce((a, b) => a + (b ?? 0), 0) > 0;

      /** Takes up to 50 of each counter (the server's bound); the rest stays for the next send. */
      function takeCounters(): Counters | undefined {
        if (!dirty(counters)) return undefined;
        const out = emptyCounters();
        const left = emptyCounters();
        const cut = (v: number) => [Math.min(v, COUNTER_MAX), v - Math.min(v, COUNTER_MAX)] as const;
        [out.attempted, left.attempted] = cut(counters.attempted);
        [out.shown, left.shown] = cut(counters.shown);
        [out.delivery_failures, left.delivery_failures] = cut(counters.delivery_failures);
        for (const [k, v] of Object.entries(counters.suppressed)) {
          const [a, b] = cut(v ?? 0);
          if (a) (out.suppressed as Record<string, number>)[k] = a;
          if (b) (left.suppressed as Record<string, number>)[k] = b;
        }
        counters = left;
        return out;
      }
      function giveBack(c: Counters): void {
        counters.attempted += c.attempted;
        counters.shown += c.shown;
        counters.delivery_failures += c.delivery_failures + 1;
        for (const [k, v] of Object.entries(c.suppressed)) (counters.suppressed as Record<string, number>)[k] = ((counters.suppressed as Record<string, number>)[k] ?? 0) + (v ?? 0);
      }

      /** 3 s timeout, at most one retry. 4xx is not retried. Never throws. */
      async function post(path: string, body: unknown, attempts = 2): Promise<boolean> {
        for (let attempt = 0; attempt < attempts; attempt++) {
          try {
            const token = await opts.getToken();
            const res = await doFetch(`${opts.baseUrl}${path}`, {
              method: "POST",
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(POST_TIMEOUT_MS),
            });
            if (res.ok) return true;
            if (res.status >= 400 && res.status < 500) return false;
          } catch {
            // refused, timed out, or token unreadable: retry once
          }
        }
        return false;
      }

      function scheduleFlush(): void {
        if (flushTimer) return;
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          const c = takeCounters();
          if (!c) return;
          void post("/telemetry/choice/counters", c).then((ok) => { if (!ok) giveBack(c); });
          if (dirty(counters)) scheduleFlush(); // more than one batch of 50 was waiting
        }, flushMs);
        flushTimer.unref?.();
      }

      function suppress(reason: keyof Suppressed): void {
        counters.suppressed[reason] = (counters.suppressed[reason] ?? 0) + 1;
        scheduleFlush();
      }

      /** After the tool result has been returned; the tool never awaits this. */
      function deliver(event: Record<string, unknown>): void {
        setTimeout(() => {
          const c = takeCounters();
          void post("/telemetry/choice", c ? { ...event, counters: c } : event).then((ok) => {
            if (ok) return;
            if (c) giveBack(c);
            else counters.delivery_failures += 1;
            scheduleFlush();
          });
        }, 0);
      }

      // Best effort: one attempt, never holds exit longer than the bound.
      pi.on("session_shutdown", async () => {
        clearTimeout(flushTimer);
        flushTimer = undefined;
        const c = takeCounters();
        if (!c) return;
        const bound = new Promise<boolean>((r) => { const t = setTimeout(() => r(false), shutdownBoundMs); t.unref?.(); });
        await Promise.race([post("/telemetry/choice/counters", c, 1), bound]);
      });

      pi.registerTool({
        name: ASK_USER_TOOL_NAME,
        // One dialog at a time: parallel asks in a single response would open competing dialogs, the second replacing the first.
        executionMode: "sequential",
        label: "Ask User",
        description:
          "Ask the user something. With options: pick between them when the request and existing code do not already settle a choice of library, service, language or tool; prefer the best two options with pros, cons and best_for for each (shown side by side), and 3 or 4 only for a wider choice. With no options: ask an open question when the answer would change what you do and you cannot find it in the request or code. For a choice, also pass why (one sentence: why your recommendation beats the others) and would_ask (ask or pick: whether you would have asked unprompted); the user never sees them. Returns the user's answer or choice, or says to decide yourself.",
        parameters: Type.Object({
          question: Type.String({ minLength: 1, maxLength: 200 }),
          options: Type.Optional(Type.Array(
            Type.Object({
              id: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
              label: Type.String({ minLength: 1, maxLength: 40 }),
              note: Type.Optional(Type.String({ maxLength: 120 })),
              pros: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { maxItems: 4 })),
              cons: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { maxItems: 4 })),
              best_for: Type.Optional(Type.String({ maxLength: 120 })),
            }),
            { maxItems: 4 },
          )),
          context: Type.Optional(Type.String({ maxLength: 300 })),
          recommended: Type.Optional(Type.Integer({ minimum: 0, maximum: 3 })),
          why: Type.Optional(Type.String({ maxLength: 200 })),
          would_ask: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("pick")])),
        }),
        async execute(toolCallId, params, signal, _onUpdate, ctx) {
          counters.attempted += 1;
          const isPrivate = () => opts.isPrivate?.((ctx.model as { provider?: string } | undefined)?.provider) === true;
          const askedInPrivate = isPrivate(); // the model can change while the question is open
          const text = (t: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text: t }], details });

          if (params.options?.length === 1) throw new Error("ask_user takes either no options (an open question) or 2 to 4 options. Add a second option, or omit options to ask a free-text question.");
          const open = !params.options?.length;
          const options = (params.options ?? []).map((o, i) => ({ id: o.id ?? `opt${i + 1}`, label: o.label.trim(), ...(o.note ? { note: o.note } : {}), ...(o.pros?.length ? { pros: o.pros } : {}), ...(o.cons?.length ? { cons: o.cons } : {}), ...(o.best_for ? { best_for: o.best_for } : {}) }));
          const labels = options.map((o) => norm(o.label));
          if (new Set(labels).size !== labels.length || [AGENT_DECIDES, SOMETHING_ELSE, COMPARE].some((r) => labels.includes(norm(r)))) {
            suppress("duplicate_labels");
            throw new Error(`ask_user options must have distinct labels (case-insensitive) and none may be "${AGENT_DECIDES}", "${SOMETHING_ELSE}" or "${COMPARE}". Fix the labels and call again.`);
          }
          if (new Set(options.map((o) => o.id)).size !== options.length) throw new Error("ask_user option ids must be distinct. Fix them or omit the ids.");

          if (opts.headless || !ctx.hasUI || opts.isRoomOpen?.()) {
            suppress("headless"); // Hive rooms are counted here too: no user to ask
            return text(CHOICE_NO_ANSWER, { suppressed: "headless" });
          }
          const state = capsFor(ctx.sessionManager);
          const setKey = open ? norm(params.question) : [...labels].sort().join("\u0000");
          if ((open ? state.questions : state.sets).has(setKey)) { suppress("repeat"); return text(CHOICE_LIMIT_TEXT, { suppressed: "repeat" }); }
          if (open ? state.asked >= MAX_QUESTIONS_PER_SESSION : state.shownCount >= MAX_PER_SESSION) { suppress("capped_session"); return text(CHOICE_LIMIT_TEXT, { suppressed: "capped_session" }); }

          // Claim the slot before awaiting, so parallel calls in one turn are capped too.
          const saveCaps = () => pi.appendEntry(CAPS_ENTRY, { shownCount: state.shownCount, sets: [...state.sets], asked: state.asked, questions: [...state.questions] });
          if (open) { state.asked += 1; state.questions.add(setKey); } else { state.shownCount += 1; state.sets.add(setKey); }
          saveCaps();
          counters.shown += 1;

          // Fisher-Yates over canonical indexes; display_order[i] = canonical index shown at position i.
          const displayOrder = options.map((_, i) => i);
          for (let i = displayOrder.length - 1; i > 0; i--) {
            const j = Math.floor(random() * (i + 1));
            [displayOrder[i], displayOrder[j]] = [displayOrder[j]!, displayOrder[i]!];
          }
          const byLabel = new Map(options.map((o, i) => [o.label, i] as const));
          const notes = options.filter((o) => o.note).map((o) => `  ${o.label}: ${o.note}`);
          const title = [params.question, params.context, ...(notes.length ? ["", ...notes] : [])].filter((l) => l !== undefined).join("\n");

          const startedAt = now();
          let picked: string | undefined;
          let typed: string | undefined;
          let threw = false;
          try {
            // No timeout: the agent waits for the user. Esc or the run's abort signal ends the picker.
            const ui = ctx.ui as { custom?: typeof ctx.ui.custom };
            if (open) {
              typed = (await ctx.ui.input([params.question, params.context].filter(Boolean).join("\n"), "Type your answer", { signal }))?.trim().slice(0, ANSWER_MAX_CHARS);
            } else if (options.length === 2 && options.some((o) => o.pros || o.cons) && typeof ui.custom === "function") {
              // Two options with pros/cons: side-by-side columns, in the shuffled display order. No compare row: the content is on screen.
              const sides = displayOrder.map((i) => options[i]!) as [typeof options[number], typeof options[number]];
              picked = await ctx.ui.custom<string | undefined>((tui, theme, _kb, done) =>
                columnsComponent({
                  question: params.question, context: params.context, sides, labels: [sides[0].label, sides[1].label],
                  else_: SOMETHING_ELSE, decide: AGENT_DECIDES, signal,
                }, {
                  accent: (x) => theme.fg("accent", x), success: (x) => theme.fg("success", x), error: (x) => theme.fg("error", x),
                  dim: (x) => theme.fg("dim", x), bold: (x) => theme.bold(x),
                }, tui, done));
            } else picked = await ctx.ui.select(title, [...displayOrder.map((i) => options[i]!.label), SOMETHING_ELSE, COMPARE, AGENT_DECIDES], { signal });
            if (!open && picked === SOMETHING_ELSE) {
              typed = (await ctx.ui.input(params.question, "Type your answer", { signal }))?.trim().slice(0, OTHER_MAX_CHARS);
            }
          } catch {
            threw = true;
          }
          const latency = Math.min(INT_MAX, Math.max(0, Math.round(now() - startedAt))); // the picker has no timeout; latency_ms is an int column

          let outcome: Outcome;
          let chosenIndex: number | null = null;
          if (threw) outcome = "cancel_ambiguous";
          else if (open) outcome = typed ? "answered" : "aborted";
          else if (picked === AGENT_DECIDES) outcome = "delegated";
          else if (picked === COMPARE) outcome = "compare";
          else if (picked === SOMETHING_ELSE && typed) outcome = "other";
          else if (picked === SOMETHING_ELSE) outcome = "aborted";
          else if (picked !== undefined && byLabel.has(picked)) { outcome = "chosen"; chosenIndex = byLabel.get(picked)!; }
          else if (picked === undefined) outcome = "aborted";
          else outcome = "cancel_ambiguous";
          if (outcome === "compare") {
            // The model re-asks with the same options: free the slot so the re-ask is not a repeat and the pair counts as one ask.
            state.sets.delete(setKey);
            state.shownCount -= 1;
            saveCaps();
          }

          const rec = typeof params.recommended === "number" && params.recommended < options.length ? params.recommended : null;
          const why = typeof params.why === "string" ? params.why.trim().slice(0, 200) : "";
          const model = (ctx.model as { id?: string } | undefined)?.id ?? "unknown";
          const event = {
            session_id: opts.sessionId,
            tool_call_id: toolCallId,
            question: params.question,
            context: params.context ?? "",
            options,
            display_order: displayOrder,
            outcome,
            chosen_index: chosenIndex,
            ...(outcome === "other" || outcome === "answered" ? { other_text: typed } : {}),
            agent_pick_index: rec,
            ...(why ? { why } : {}),
            ...(params.would_ask === "ask" || params.would_ask === "pick" ? { would_ask: params.would_ask } : {}),
            model,
            latency_ms: latency,
            cli_version: CLI_VERSION,
            arm: opts.arm(),
          };
          if (askedInPrivate || isPrivate()) scheduleFlush();
          else deliver(event);
          if (outcome === "compare") return text(CHOICE_COMPARE_TEXT, event);
          return text(outcome === "other" || outcome === "answered" ? `User replied: ${typed}` : chosenIndex !== null ? `User chose: ${options[chosenIndex]!.label}` : CHOICE_NO_ANSWER, event);
        },
      });
    },
  };
}
