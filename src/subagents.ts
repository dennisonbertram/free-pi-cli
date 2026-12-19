// In-process subagents (2026-11-05). The lead model calls `subagent` to run scout / planner / worker / reviewer
// agents, each its own in-memory pi AgentSession against the free-pi provider (so the server meters and gates
// every request: header x-freepi-subagent: 1, session id <parent>~sub-<n>). Modes are adapted from pi's example
// subagent extension (single, parallel, chain) plus `workflow` (planner -> parallel workers -> reviewer).
//
// Gating: the tool is offered only when the user has premium credit (the server bills subagents from credit_usd only,
// and refuses with 403 subagents_unavailable otherwise; its message is shown as the tool result).
// Subagents get no ads, header, commands, hive or buy/usage tools, cannot start subagents themselves, and
// agent definitions are bundled here: project-local .pi/agents are never loaded (untrusted repos).
import { createNoRetryLimitExtension, friendlyError, isFreePiProvider, NO_RETRY_LIMIT_EXTENSION_NAME, rawErrorMessage } from "./error-notice";
import { createLoopGuardExtension, LOOP_GUARD_EXTENSION_NAME } from "./loop-guard";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type InlineExtension,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { FUSION_ID, FUSION_PICKER_ID, type FusionIds } from "./fusion";
import { PROVIDER_NAME } from "./provider";
import {
  createSubagentCardComponent,
  createSubagentLaunchComponent,
  isSubagentToolDetails,
  type SubagentRunEntry,
  type SubagentToolDetails,
} from "./subagent-card";
import { ULTRAFAST_CATALOG_ID, ULTRAFAST_PICKER_ID } from "./ultrafast";

export const SUBAGENT_TOOL = "subagent";
export const SEND_MESSAGE_TOOL = "send_message";
export const SUBMIT_PLAN_TOOL = "submit_plan";
export const MAX_PARALLEL = 8;
/** One subagent's reply into the lead is byte-capped — a parallel call can return MAX_PARALLEL of them (issue #1211). */
export const SUBAGENT_RESULT_MAX_BYTES = 16 * 1024;
const PARTICLE_ID = "particle"; // same id as header.ts PARTICLE_ID; not imported to keep the TUI header out of this module

export const REFUSAL_FALLBACK = "Subagents need credits. Run /buy-credits.";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Planner -> planning model for paying users; Particle stays on Particle; Fusion (virtual) -> its executor. */
export function subagentModelId(agent: string, parentModelId: string, ids: FusionIds): string {
  if (parentModelId === PARTICLE_ID) return PARTICLE_ID;
  if (agent === "planner") return ids.planner;
  if (parentModelId === ULTRAFAST_PICKER_ID) return ULTRAFAST_CATALOG_ID;
  return parentModelId === FUSION_ID || parentModelId === FUSION_PICKER_ID ? ids.executor : parentModelId;
}

/** Credit only: the CLI cannot know whether Particle is free right now, and a free-Particle server also accepts a credit holder. */
/** A finished child may be resumed only on the model it was created on: same id AND same provider (a BYO model can share an id with ours). */
export function canResumeOn(
  target: { agent: string; modelId: string; provider: string },
  current: { id: string; provider?: string },
  ids: FusionIds,
): boolean {
  const nextId = subagentModelId(target.agent, current.id, ids);
  const nextProvider = nextId === current.id ? current.provider : PROVIDER_NAME;
  return nextId === target.modelId && (nextProvider === undefined || nextProvider === target.provider);
}

export function subagentsAvailable(_modelId: string | undefined, hasCredit: boolean, isFreeUnlimited = false): boolean {
  return hasCredit || isFreeUnlimited;
}

/** The server admits up to 4 parallel subagents of one parent session on premium credit. */
export const SUBAGENT_CONCURRENCY = 4;
export function subagentConcurrency(_modelId: string | undefined): number {
  return SUBAGENT_CONCURRENCY;
}

export function substitutePrevious(task: string, previous: string): string {
  return task.split("{previous}").join(previous);
}

export type PlanTask = { title: string; task: string };
export type PlanResult = { ok: true; tasks: PlanTask[] } | { ok: false; error: string };

export function parsePlan(input: unknown): PlanResult {
  const tasks = (input as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return { ok: false, error: "submit_plan needs a non-empty tasks array" };
  if (tasks.length > MAX_PARALLEL) return { ok: false, error: `A plan has at most ${MAX_PARALLEL} tasks; merge some (got ${tasks.length})` };
  const out: PlanTask[] = [];
  for (const [i, t] of tasks.entries()) {
    const { title, task } = (t ?? {}) as { title?: unknown; task?: unknown };
    if (typeof title !== "string" || !title.trim() || typeof task !== "string" || !task.trim()) {
      return { ok: false, error: `Task ${i + 1} needs a non-empty title and task` };
    }
    out.push({ title: title.trim(), task: task.trim() });
  }
  return { ok: true, tasks: out };
}

// ---------------------------------------------------------------------------
// Bundled agent definitions (adapted from pi's examples/extensions/subagent/agents/*.md)
// ---------------------------------------------------------------------------

const READ_ONLY = ["read", "grep", "find", "ls"] as const;

const AGENTS = {
  scout: {
    tools: [...READ_ONLY, "bash"],
    prompt: `You are a scout. Quickly investigate a codebase and return structured findings that another agent can use without re-reading everything. Your output goes to an agent who has NOT seen the files you explored.
Bash is for read-only commands only. Do NOT modify files.
Strategy: grep/find to locate relevant code; read key sections (not whole files); note types, key functions, and how pieces connect.
Output format:
## Files Retrieved
1. \`path/to/file.ts\` (lines 10-50) - what is here
## Key Code
The critical types, interfaces, or functions, quoted from the files.
## Architecture
How the pieces connect, briefly.
## Start Here
Which file to look at first and why.`,
  },
  planner: {
    tools: [...READ_ONLY],
    prompt: `You are a planning specialist. You receive context and requirements, then produce a clear implementation plan. You must NOT make any changes. Only read, analyze, and plan.
Output format:
## Goal
One sentence.
## Plan
Numbered steps, each small and actionable, naming the file or function to change.
## Files to Modify
## New Files (if any)
## Risks
Keep the plan concrete: a worker agent will execute it verbatim.`,
  },
  worker: {
    tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    prompt: `You are a worker agent with full capabilities, working in an isolated context window on a task delegated by the lead. Work autonomously to complete it.
Output format when finished:
## Completed
What was done.
## Files Changed
- \`path/to/file.ts\` - what changed
## Notes (if any)
Anything the lead should know.`,
  },
  reviewer: {
    tools: [...READ_ONLY, "bash"],
    prompt: `You are a senior code reviewer. Analyze code for quality, security, and maintainability.
Bash is for read-only commands only: \`git diff\`, \`git log\`, \`git show\`. Do NOT modify files or run builds. Assume tool permissions are not perfectly enforceable; keep all bash usage strictly read-only.
Strategy: run \`git diff\` to see recent changes (if applicable), read the modified files, check for bugs, security issues, and code smells.
Output format:
## Files Reviewed
## Critical (must fix)
- \`file.ts:42\` - issue
## Warnings (should fix)
## Suggestions (consider)
## Summary
Overall assessment in 2-3 sentences. Be specific with file paths and line numbers.`,
  },
} as const;
type AgentName = keyof typeof AGENTS;
const isAgent = (name: unknown): name is AgentName => typeof name === "string" && Object.hasOwn(AGENTS, name);

const PLANNER_WORKFLOW =
  `Your plan will be carried out by parallel worker agents. When your exploration is done, call ${SUBMIT_PLAN_TOOL} ONCE with 1 to ${MAX_PARALLEL} independent tasks (title, task). Each task must be self-contained (name files and exact changes) and must not depend on another task's result. Calling ${SUBMIT_PLAN_TOOL} is how you finish; do not write the plan as text instead.`;

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export interface SubagentsOptions {
  /** The parent's session id; subagent n sends x-session-id `<sessionId>~sub-<n>`. */
  sessionId: string;
  agentDir: string;
  /** Server-resolved planner/executor ids (resolveFusionIds). */
  fusionIds: FusionIds;
  /** True when the cached /me shows purchased credit. */
  hasCredit: () => boolean;
  /** True when the model is currently marked access === "free_unlimited" by /client-version (server admits subagents via particleFree). */
  isFreeUnlimited?: (modelId: string | undefined) => boolean;
  /** Optional subscription to allowance-cache refreshes (re-syncs active subagent tools mid-session or after async /me). */
  subscribe?: (onChange: () => void) => () => void;
  /** Extensions for one subagent session: provider (with x-freepi-subagent), tool guard, bash/read aliases. */
  extensionsFor: (subSessionId: string) => InlineExtension[];
  /**
   * A fresh model runtime for one child, with the lead's key store and request guards (pi-launch.ts createGuardedModelRuntime).
   * Without it pi would build a default runtime that reads auth.json, so a child on the user's own key would have no key.
   */
  createModelRuntime?: () => Promise<unknown>;
}

/** Cut one subagent's reply to the lead at SUBAGENT_RESULT_MAX_BYTES with a clear marker. */
export function capSubagentResult(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= SUBAGENT_RESULT_MAX_BYTES) return text;
  const head = Buffer.from(text, "utf8").subarray(0, SUBAGENT_RESULT_MAX_BYTES).toString("utf8");
  return `${head}\n\n[truncated — the reply was longer than ${SUBAGENT_RESULT_MAX_BYTES / 1024} KB]`;
}

interface Sub {
  name: string;
  agent: AgentName;
  session: AgentSession;
  /** The model id this child was created on; a resume must still match the parent's current model. */
  modelId: string;
  /** The provider of that model: the same id under another provider is a different model. */
  provider: string;
  running: boolean;
  /** False until its first prompt starts; a sibling's message before that is queued, not lost. */
  started: boolean;
  /** Messages from siblings that arrived while this agent was not running; delivered with its next prompt. */
  pending: string[];
  progress?: () => void;
  last: string;
}

interface Run {
  name: string;
  agent: string;
  text: string;
  error?: string;
  modelId?: string;
  elapsedMs?: number;
}

interface Env {
  cwd: string;
  trusted: boolean;
  model: { provider: string; id: string };
  signal?: AbortSignal;
  /** Called when any running subagent starts a tool call. */
  progress?: () => void;
}

const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

function lastAssistant(session: AgentSession): { text: string; error?: string } {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i] as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
    if (m.role !== "assistant") continue;
    const text = Array.isArray(m.content)
      ? (m.content as { type: string; text?: string }[]).filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n").trim()
      : "";
    if (m.stopReason === "error") {
      const raw = rawErrorMessage(m);
      // refusalMessage reads the raw subagents_unavailable body, so leave that one untranslated.
      return { text, error: (raw && isFreePiProvider((m as { provider?: unknown }).provider) && !raw.includes("subagents_unavailable") ? friendlyError(raw) : undefined) ?? (raw || "the model request failed") };
    }
    if (m.stopReason === "aborted") return { text, error: "aborted" };
    return { text };
  }
  return { text: "" };
}

/** The server's 403 body carries the user-facing message; pull it out of the SDK error text. */
function refusalMessage(error: string): string | undefined {
  if (!error.includes("subagents_unavailable")) return undefined;
  const m = error.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  try {
    return m ? (JSON.parse(`"${m[1]}"`) as string) : REFUSAL_FALLBACK;
  } catch {
    return REFUSAL_FALLBACK;
  }
}

function formatRun(r: Run): string {
  const body = r.error ? `${r.error}${r.text ? `\n${r.text}` : ""}` : r.text || "(no output)";
  return `## ${r.name} (${r.agent})${r.error ? " - failed" : ""}\n${capSubagentResult(body)}`;
}

export function createSubagentsExtension(opts: SubagentsOptions): InlineExtension & { subs?: Map<string, Sub> } {
  const ext = {
    name: "free-pi-subagents",
    /** Test seam: the live subagent registry, set when the factory binds (a child's session is observable through it). */
    subs: undefined as Map<string, Sub> | undefined,
    factory: (pi: ExtensionAPI) => {
      const subs = new Map<string, Sub>();
      ext.subs = subs;
      const leadInbox: { from: string; message: string }[] = [];
      let counter = 0;

      // One limiter per parent session: every child prompt run takes a slot, so parallel `subagent`
      // calls and lead resumes share the limit. The limit follows the parent's current model.
      let parentModelId: string | undefined;
      let parentProvider: string | undefined;
      let active = 0;
      let waiters: (() => void)[] = [];
      const acquire = async () => {
        while (active >= subagentConcurrency(parentModelId)) await new Promise<void>((r) => waiters.push(r));
        active++;
      };
      const release = () => {
        active--;
        const w = waiters;
        waiters = [];
        for (const r of w) r();
      };

      const alloc = (agent: string) => {
        const n = ++counter;
        return { n, name: `${agent}-${n}` };
      };

      // ---- gating (fusion's syncPlanTool pattern) ----
      let latestModel: { id: string; provider?: string } | undefined;
      const syncTools = (model: { id: string; provider?: string } | undefined) => {
        latestModel = model;
        parentModelId = model?.id;
        parentProvider = model?.provider;
        const on = subagentsAvailable(model?.id, opts.hasCredit(), opts.isFreeUnlimited?.(model?.id) ?? false);
        const active = pi.getActiveTools();
        if (on === active.includes(SUBAGENT_TOOL)) return;
        const names = [SUBAGENT_TOOL, SEND_MESSAGE_TOOL];
        pi.setActiveTools(on ? [...active, ...names.filter((n) => !active.includes(n))] : active.filter((n) => !names.includes(n)));
      };
      const unsubscribe = opts.subscribe?.(() => syncTools(latestModel));
      pi.on("session_start", (_e, ctx) => syncTools(ctx.model));
      pi.on("model_select", (e) => syncTools(e.model));
      // Credit can be bought mid-session; the cached /me refreshes after each turn.
      pi.on("before_agent_start", (_e, ctx) => syncTools(ctx.model));
      pi.on("turn_end", (_e, ctx) => {
        if (ctx?.model) syncTools(ctx.model);
      });
      pi.on("session_shutdown", () => {
        unsubscribe?.();
        for (const s of subs.values()) s.session.dispose();
        subs.clear();
      });

      // ---- subagent sessions ----
      const sendParams = Type.Object({
        to: Type.String({ description: 'A subagent name such as "worker-2", or "lead"' }),
        message: Type.String({ description: "The message" }),
      });
      const sendMessageTool = (from: string): ToolDefinition<typeof sendParams> => ({
        name: SEND_MESSAGE_TOOL,
        label: "Send message",
        description:
          'Send a short message to another subagent by name, or to "lead". A running agent receives it after its current turn. A finished agent cannot; the lead can resume it by messaging it.',
        promptSnippet: "Send a message to a subagent or the lead",
        exposure: "model-only",
        parameters: sendParams,
        async execute(_id, p, signal) {
          return textResult(await deliver(from, p.to, p.message, { signal }));
        },
      });

      const createSub = async (agent: AgentName, alloced: { n: number; name: string }, siblings: string[], env: Env, workflowPlan?: (tasks: PlanTask[]) => void): Promise<Sub> => {
        const def = AGENTS[agent];
        const subSessionId = `${opts.sessionId}~sub-${alloced.n}`;
        const freeUnlimitedParent = !opts.hasCredit() && (opts.isFreeUnlimited?.(env.model.id) ?? false);
        const modelId = freeUnlimitedParent ? env.model.id : subagentModelId(agent, env.model.id, opts.fusionIds);
        const provider = modelId === env.model.id ? env.model.provider : PROVIDER_NAME;
        const settingsManager = SettingsManager.inMemory(
          {
            defaultProvider: provider,
            defaultModel: modelId,
            defaultTools: [...def.tools],
            packages: [],
            quietStartup: true,
            defaultThinkingLevel: "off",
            enableInstallTelemetry: false,
            // The default re-sends a request to keep the cache warm while streaming; a parked subagent must never do that.
            cacheWarming: "off",
          },
          { projectTrusted: env.trusted },
        );
        const others = siblings.filter((s) => s !== alloced.name);
        const prompt = [
          `You are ${alloced.name}, a ${agent} subagent working for the lead agent.`,
          def.prompt,
          workflowPlan ? PLANNER_WORKFLOW : "",
          others.length > 0 ? `Other subagents running alongside you: ${others.join(", ")}.` : "",
          `Use ${SEND_MESSAGE_TOOL} ({to, message}) to send a short note to a sibling by name or to "lead", only when it helps (a finding another agent needs, a conflict). A sibling gets it after its current turn. Your final reply goes to the lead automatically.`,
        ].filter(Boolean).join("\n\n");
        const providedExtensions = opts.extensionsFor(subSessionId);
        const hasExt = (name: string) =>
          providedExtensions.some((e) => typeof e === "object" && e !== null && "name" in e && e.name === name);
        const subExtensions: InlineExtension[] = [
          ...providedExtensions,
          ...(hasExt(NO_RETRY_LIMIT_EXTENSION_NAME) ? [] : [createNoRetryLimitExtension()]),
          ...(hasExt(LOOP_GUARD_EXTENSION_NAME) ? [] : [createLoopGuardExtension({ subagent: true, terminal: false })]),
        ];
        const services = await createAgentSessionServices({
          cwd: env.cwd,
          agentDir: opts.agentDir,
          ...(opts.createModelRuntime ? { modelRuntime: (await opts.createModelRuntime()) as never } : {}),
          settingsManager,
          resourceLoaderOptions: {
            extensionFactories: subExtensions,
            noExtensions: true,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            appendSystemPrompt: [prompt],
          },
        });
        const customTools: ToolDefinition<any>[] = [sendMessageTool(alloced.name)];
        if (workflowPlan) {
          customTools.push({
            name: SUBMIT_PLAN_TOOL,
            label: "Submit plan",
            description: `Submit the plan as 1 to ${MAX_PARALLEL} independent tasks for parallel workers. Call once, when done.`,
            parameters: Type.Object({
              tasks: Type.Array(Type.Object({ title: Type.String(), task: Type.String() }), { minItems: 1, maxItems: MAX_PARALLEL }),
            }),
            async execute(_id, p) {
              const r = parsePlan(p);
              if (!r.ok) throw new Error(r.error);
              workflowPlan(r.tasks);
              return textResult(`Plan recorded (${r.tasks.length} tasks). Finish with a one-line summary.`);
            },
          });
        }
        const { session } = await createAgentSessionFromServices({
          services,
          sessionManager: SessionManager.inMemory(env.cwd),
          tools: [...def.tools, SEND_MESSAGE_TOOL, ...(workflowPlan ? [SUBMIT_PLAN_TOOL] : [])],
          customTools,
        });
        await session.bindExtensions({});
        // pi falls back to another available model when the requested one has no key (for example a BYO key removed meanwhile):
        // a child must run on exactly the model asked for, or not at all. Record what it actually runs on.
        const actual = session.model;
        if (!actual || actual.provider !== provider || actual.id !== modelId) {
          session.dispose();
          throw new Error(`could not start on ${provider}/${modelId}${actual ? ` (pi chose ${actual.provider}/${actual.id})` : ""}; no subagent was started`);
        }
        const sub: Sub = { name: alloced.name, agent, session, modelId: actual.id, provider: actual.provider, running: false, started: false, pending: [], last: "starting" };
        session.subscribe((e) => {
          if (e.type !== "tool_execution_start") return;
          const arg = (e.args?.command ?? e.args?.path ?? e.args?.file_path ?? e.args?.pattern ?? "") as string;
          sub.last = `${e.toolName}${arg ? ` ${String(arg).slice(0, 60)}` : ""}`;
          sub.progress?.();
        });
        subs.set(sub.name, sub);
        return sub;
      };

      const runPrompt = async (sub: Sub, text: string, ctx: { signal?: AbortSignal; progress?: () => void }): Promise<Run> => {
        const base = { name: sub.name, agent: sub.agent };
        if (ctx.signal?.aborted) return { ...base, text: "", error: "aborted" };
        await acquire();
        try {
          return await runPromptHeld(sub, text, ctx);
        } finally {
          release();
        }
      };
      const runPromptHeld = async (sub: Sub, text: string, ctx: { signal?: AbortSignal; progress?: () => void }): Promise<Run> => {
        const base = { name: sub.name, agent: sub.agent, modelId: sub.modelId };
        const t0 = Date.now();
        if (ctx.signal?.aborted) return { ...base, text: "", error: "aborted", elapsedMs: 0 };
        const onAbort = () => void sub.session.abort();
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
        sub.progress = ctx.progress;
        sub.started = true;
        sub.running = true;
        sub.last = "thinking";
        ctx.progress?.();
        try {
          const queued = sub.pending.splice(0);
          await sub.session.prompt(queued.length > 0 ? `${queued.join("\n")}\n\n${text}` : text);
        } catch (e) {
          return { ...base, text: "", error: e instanceof Error ? e.message : String(e), elapsedMs: Date.now() - t0 };
        } finally {
          sub.running = false;
          sub.last = "done";
          sub.progress = undefined;
          ctx.signal?.removeEventListener("abort", onAbort);
        }
        return { ...base, ...lastAssistant(sub.session), elapsedMs: Date.now() - t0 };
      };

      /** Create the session now (so siblings can message it by name); a failure becomes a failed Run. */
      const prepare = async (agent: AgentName, alloced: { n: number; name: string }, siblings: string[], env: Env): Promise<Sub | Run> => {
        try {
          return await createSub(agent, alloced, siblings, env);
        } catch (e) {
          return { name: alloced.name, agent, text: "", error: e instanceof Error ? e.message : String(e) };
        }
      };
      const runPrepared = (p: Sub | Run, task: string, env: Env): Promise<Run> => ("session" in p ? runPrompt(p, task, env) : Promise.resolve(p));
      const runNew = async (agent: AgentName, alloced: { n: number; name: string }, task: string, siblings: string[], env: Env): Promise<Run> =>
        runPrepared(await prepare(agent, alloced, siblings, env), task, env);

      // ---- messaging (subagent -> sibling / lead, lead -> subagent) ----
      async function deliver(from: string, to: string, message: string, ctx: { signal?: AbortSignal; modelId?: string; modelProvider?: string }): Promise<string> {
        if (to === from) return "You cannot message yourself.";
        if (to === "lead") {
          if (from === "lead") return "You are the lead.";
          leadInbox.push({ from, message });
          return "Delivered to lead. It appears in the lead's subagent result.";
        }
        const target = subs.get(to);
        if (!target) return `No subagent named ${to}. Known: ${[...subs.keys()].join(", ") || "none"}.`;
        const note = `Message from ${from}: ${message}`;
        if (target.running) {
          await target.session.steer(note);
          return `Delivered to ${to}. It will see it after its current turn.`;
        }
        if (!target.started) {
          target.pending.push(note);
          return `${to} has not started yet. Your message is queued and arrives with its task.`;
        }
        if (from !== "lead") {
          target.pending.push(note);
          return `${to} has finished, so it cannot read messages now. Your message is queued; the lead can resume ${to}.`;
        }
        // Children keep the model they were created on; never resume one under a different parent model.
        const current = ctx.modelId ?? parentModelId;
        if (current && !canResumeOn(target, { id: current, provider: ctx.modelProvider ?? parentProvider }, opts.fusionIds)) {
          return `${to} ran on ${target.modelId}; start a new subagent on the current model.`;
        }
        return formatRun(await runPrompt(target, note, ctx));
      }

      const withInbox = (text: string): string => {
        if (leadInbox.length === 0) return text;
        // Each subagent's message is capped like a run result — an oversized
        // note must not bypass the result cap (issue #1211, Astra finding 8).
        const lines = leadInbox.splice(0).map((m) => `- from ${m.from}: ${capSubagentResult(m.message)}`);
        return `${text}\n\n## Messages to lead\n${lines.join("\n")}`;
      };

      // The lead's own send_message: same name as the subagents' tool, active together with `subagent`.
      pi.registerTool({
        ...sendMessageTool("lead"),
        async execute(_id, p, signal, _onUpdate, ctx) {
          if (ctx.model) {
            parentModelId = ctx.model.id;
            parentProvider = ctx.model.provider;
          }
          return textResult(withInbox(await deliver("lead", p.to, p.message, { signal, modelId: ctx.model?.id, modelProvider: ctx.model?.provider })));
        },
      });

      async function runWorkflow(goal: string, env: Env): Promise<{ runs: Run[]; preface: string }> {
        let plan: PlanTask[] | undefined;
        const plannerAlloc = alloc("planner");
        let plannerRun: Run;
        try {
          const planner = await createSub("planner", plannerAlloc, [], env, (t) => (plan = t));
          plannerRun = await runPrompt(planner, `Goal: ${goal}\n\nExplore the project as needed, then call ${SUBMIT_PLAN_TOOL}.`, env);
        } catch (e) {
          plannerRun = { name: plannerAlloc.name, agent: "planner", text: "", error: e instanceof Error ? e.message : String(e) };
        }
        if (plannerRun.error) return { runs: [plannerRun], preface: "" };
        const tasks = plan as PlanTask[] | undefined; // assigned by submit_plan during the run above
        if (!tasks) return { runs: [{ ...plannerRun, error: `The planner finished without calling ${SUBMIT_PLAN_TOOL}.` }], preface: "" };
        // The plan text goes to the reviewer and back into the lead's result;
        // cap it like any other subagent reply (issue #1211, Astra finding 8).
        const planText = capSubagentResult(tasks.map((t, i) => `${i + 1}. ${t.title}: ${t.task}`).join("\n"));
        const allocs = tasks.map(() => alloc("worker"));
        const names = allocs.map((a) => a.name);
        const prepared = await Promise.all(allocs.map((a) => prepare("worker", a, names, env)));
        const workers = await Promise.all(
          tasks.map((t, i) => runPrepared(prepared[i]!, `Overall goal: ${goal}\n\nYour part (${t.title}):\n${t.task}`, env)),
        );
        const results = workers.map((w, i) => capSubagentResult(`### ${tasks[i]!.title} (${w.name})\n${w.error ?? w.text}`)).join("\n\n");
        const reviewer = await runNew(
          "reviewer",
          alloc("reviewer"),
          `Review the work done toward this goal.\n\nGoal: ${goal}\n\nPlan:\n${planText}\n\nWorker results:\n${results}\n\nCheck the changes against the goal and report problems.`,
          [],
          env,
        );
        return { runs: [...workers, reviewer], preface: `## Plan (${plannerRun.name})\n${planText}\n\n` };
      }

      // ---- the subagent tool ----
      const TaskItem = Type.Object({
        agent: Type.String({ description: "scout | planner | worker | reviewer" }),
        task: Type.String({ description: "The task for that agent" }),
      });
      pi.registerTool({
        name: SUBAGENT_TOOL,
        label: "Subagent",
        description: [
          "Delegate work to built-in Freepi CLI subagents, each with its own context window (runs in-process on Freepi models/tools — never an external CLI harness). Agents: scout (read-only recon), planner (read-only plan), worker (full tools), reviewer (read-only review). Use exactly one mode:",
          "- single: {agent, task}",
          `- parallel: {tasks: [{agent, task}]} (max ${MAX_PARALLEL}); independent tasks run concurrently`,
          "- chain: {chain: [{agent, task}]}; {previous} in a task is replaced by the prior step's final text",
          "- workflow: {workflow: {goal}}; a planner splits the goal into independent tasks, workers run them in parallel, a reviewer checks the result",
          "Subagents can message each other and the lead with send_message. You (the lead) can message a finished subagent by name to resume it.",
        ].join("\n"),
        promptSnippet: "Delegate to built-in Freepi CLI scout/planner/worker/reviewer subagents (single, parallel, chain, workflow)",
        promptGuidelines: [
          "Always use this built-in subagent tool (Freepi CLI subagents) to fan out independent research or edits, or to keep a large exploration out of your own context. Never invoke delegate_external_agent unless the user explicitly names an external CLI. Do small tasks yourself.",
        ],
        // Never callable from a codemode script: scripts cannot start model calls.
        exposure: "model-only",
        parameters: Type.Object({
          agent: Type.Optional(Type.String({ description: "Single mode: agent name" })),
          task: Type.Optional(Type.String({ description: "Single mode: the task" })),
          tasks: Type.Optional(Type.Array(TaskItem, { maxItems: MAX_PARALLEL, description: "Parallel mode" })),
          chain: Type.Optional(Type.Array(TaskItem, { maxItems: MAX_PARALLEL, description: "Chain mode" })),
          workflow: Type.Optional(Type.Object({ goal: Type.String() }, { description: "Workflow mode" })),
        }),
        renderCall(args, theme) {
          return createSubagentLaunchComponent(args as Record<string, unknown>, theme);
        },
        renderResult(result, options, theme) {
          if (isSubagentToolDetails(result.details)) {
            return createSubagentCardComponent(result.details, options, theme);
          }
          return createSubagentCardComponent(
            {
              kind: "freepi_subagent",
              mode: "single",
              runs: [{ name: "subagent", agent: "worker", status: options.isPartial ? "running" : "completed", preview: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") }],
            },
            options,
            theme,
          );
        },
        async execute(_id, params, signal, onUpdate, ctx) {
          if (!ctx.model) throw new Error("No model selected.");
          const execT0 = Date.now();
          const mode: SubagentToolDetails["mode"] = params.tasks
            ? "parallel"
            : params.chain
              ? "chain"
              : params.workflow
                ? "workflow"
                : "single";
          const env: Env = {
            cwd: ctx.cwd,
            trusted: ctx.isProjectTrusted(),
            model: { provider: ctx.model.provider, id: ctx.model.id },
            signal,
            progress: () => {
              const activeSubs = [...subs.values()].filter((s) => s.running);
              const lines = activeSubs.map((s) => `${s.name}: ${s.last}`);
              const liveDetails: SubagentToolDetails = {
                kind: "freepi_subagent",
                mode,
                ...(params.workflow?.goal ? { goal: params.workflow.goal } : {}),
                elapsedMs: Date.now() - execT0,
                runs: activeSubs.map((s): SubagentRunEntry => ({
                  name: s.name,
                  agent: s.agent,
                  modelId: s.modelId,
                  status: "running",
                  lastActivity: s.last,
                })),
              };
              onUpdate?.({ content: [{ type: "text", text: lines.join("\n") || "subagents working" }], details: liveDetails });
            },
          };
          parentModelId = ctx.model.id;
          parentProvider = ctx.model.provider;
          const single = params.agent !== undefined || params.task !== undefined;
          if ([single, params.tasks, params.chain, params.workflow].filter(Boolean).length !== 1) {
            throw new Error("Use exactly one mode: {agent, task} | {tasks} | {chain} | {workflow}.");
          }
          const check = (items: { agent: string }[]) => {
            for (const i of items) if (!isAgent(i.agent)) throw new Error(`Unknown agent "${i.agent}". Use scout, planner, worker or reviewer.`);
          };

          let runs: Run[] = [];
          let preface = "";
          if (single) {
            if (!isAgent(params.agent) || !params.task) throw new Error("Single mode needs a valid agent and a task.");
            runs = [await runNew(params.agent, alloc(params.agent), params.task, [], env)];
          } else if (params.tasks) {
            check(params.tasks);
            const allocs = params.tasks.map((t) => alloc(t.agent));
            const names = allocs.map((a) => a.name);
            const prepared = await Promise.all(params.tasks.map((t, i) => prepare(t.agent as AgentName, allocs[i]!, names, env)));
            runs = await Promise.all(params.tasks.map((t, i) => runPrepared(prepared[i]!, t.task, env)));
          } else if (params.chain) {
            check(params.chain);
            let previous = "";
            for (const step of params.chain) {
              const r = await runNew(step.agent as AgentName, alloc(step.agent), substitutePrevious(step.task, previous), [], env);
              runs.push(r);
              if (r.error) break;
              previous = r.text;
            }
          } else if (params.workflow) {
            ({ runs, preface } = await runWorkflow(params.workflow.goal, env));
          }

          const refused = runs.map((r) => (r.error ? refusalMessage(r.error) : undefined)).find(Boolean);
          const text = withInbox(refused ?? `${preface}${runs.map(formatRun).join("\n\n")}`);
          // A thrown error becomes an isError tool result with this same text, so an all-failed call
          // shows ✗ and the model loses nothing. A workflow whose planner succeeded (preface holds the
          // plan) is not all-failed even when every worker and the reviewer failed.
          if (!preface && runs.length > 0 && runs.every((r) => r.error)) throw new Error(text);
          const finalDetails: SubagentToolDetails = {
            kind: "freepi_subagent",
            mode,
            ...(params.workflow?.goal ? { goal: params.workflow.goal } : {}),
            elapsedMs: Date.now() - execT0,
            runs: runs.map((r): SubagentRunEntry => ({
              name: r.name,
              agent: r.agent,
              modelId: r.modelId,
              status: r.error ? "failed" : "completed",
              elapsedMs: r.elapsedMs,
              ...(r.error ? { error: r.error } : { preview: r.text }),
            })),
          };
          return { content: [{ type: "text", text }], details: finalDetails };
        },
      });
    },
  };
  return ext;
}
