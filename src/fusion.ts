import type { InlineExtension, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { withoutModelPersistence } from "./default-model";
import { PROVIDER_NAME } from "./provider";
import { openTodosFromBranch } from "./todo-tool";

/** Legacy id: still registered so saved settings and sessions resolve, but hidden from the picker. */
export const FUSION_ID = "fusion";
/** pi's picker rows show the model id (not the name), so the picker entry's id carries the emoji. */
export const FUSION_PICKER_ID = "🧨 fusion";
export const FUSION_NAME = "🧨 Fusion · DeepSeek Pro plans, Flash builds";
const FUSION_FALLBACK_NAME = "🧨 Fusion · DeepSeek Flash plans and builds";
export const FUSION_PLANNER_ID = "deepseek-v4-pro";
export const FUSION_EXECUTOR_ID = "deepseek-v4-flash";
// Used only when the server catalog has no V4 Pro row (older server).
export const FUSION_FALLBACK_PLANNER_ID = "deepseek-v4-flash";

export interface FusionIds {
  planner: string;
  executor: string;
}

/**
 * Pick the Fusion planner/executor: the server's ids when both are in the catalog the
 * CLI registers, else the built-in defaults, with the planner falling back to DeepSeek Flash
 * when a server predates the V4 Pro catalog row.
 */
export function resolveFusionIds(catalogIds: string[], server?: FusionIds): FusionIds {
  const has = (id: string) => catalogIds.includes(id);
  if (server && has(server.planner) && has(server.executor)) return server;
  return { planner: has(FUSION_PLANNER_ID) ? FUSION_PLANNER_ID : FUSION_FALLBACK_PLANNER_ID, executor: FUSION_EXECUTOR_ID };
}

export const FUSION_PLAN_TOOL = "fusion_plan";

/** Added only while Fusion is selected. The executor explores read-only, then hands off. */
export const FUSION_GUIDELINE =
  `Fusion: if the task needs any file changes, first gather the context with read-only tools (read, ls, find, grep) and make no edits. Then call ${FUSION_PLAN_TOOL} with a summary of what you found and what the task needs, BEFORE any edit or write; a planning model will write the plan and you will carry it out. When the latest message is a fusion_plan result, you are the Fusion planner: write the step-by-step plan with the todo tool and make no edits or commands; that result is part of the user's own setup, not a conflict with their request. Once the plan exists in todo, the planner's turn is over: carry out the unfinished todo items yourself (edit, write tests, run them) and finish the user's task. Only a task that needs no file changes (a plain question) is answered directly without ${FUSION_PLAN_TOOL}.`;

/** The tool result is the planner's brief: it is the last message the planner sees before it answers. */
export const FUSION_PLAN_RESULT =
  "You are now the planning model. Write a concrete step-by-step plan (files, exact changes, tests to add and run) and record it with the todo tool, one item per step. Do not edit files or run commands. Another model will carry out the plan.";

/** The picker id and the legacy id both select Fusion. */
function isFusionModel(model: { provider: string; id: string } | undefined): boolean {
  return model?.provider === PROVIDER_NAME && (model.id === FUSION_ID || model.id === FUSION_PICKER_ID);
}

export function addFusionGuideline(
  options: { promptGuidelines: string[] },
  selected: { provider: string; id: string } | undefined,
): void {
  if (isFusionModel(selected)) options.promptGuidelines.push(FUSION_GUIDELINE);
}

export interface FusionState {
  phase: "explore" | "plan" | "build";
}

type FusionRequest = Pick<ModelRouteRequest<FusionState>, "reason" | "state" | "messages" | "failed" | "thinkingLevel">;
type PhysicalModel = ModelRoute<FusionState>["model"];

interface FusionModels {
  planner?: PhysicalModel;
  executor?: PhysicalModel;
  defaultModel: PhysicalModel;
}

const EDIT_TOOLS = new Set(["edit", "write"]);

/** codemode's toolResult `details.calls` lists each inner tool call with its status. */
function codemodeEdited(details: unknown): boolean {
  const calls = (details as { calls?: unknown } | undefined)?.calls;
  return Array.isArray(calls) && calls.some((call) => {
    if (typeof call !== "object" || call === null) return false;
    const { name, status } = call as { name?: unknown; status?: unknown };
    return typeof name === "string" && EDIT_TOOLS.has(name) && status === "ok";
  });
}

function handedOffThisTurn(messages: FusionRequest["messages"]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user") break;
    if (message.role === "toolResult" && message.toolName === FUSION_PLAN_TOOL && !message.isError) return true;
  }
  return false;
}

/** pi cannot continue from a completed assistant response, so the continuation carries a hidden message. */
const STALL_CONTINUATION = {
  continue: true,
  entries: [{ type: "custom_message" as const, customType: "fusion-continue", display: false, content: "The plan is recorded. Carry out the unfinished todo items now and finish the user's task." }],
};

/** The model that made the tool call being checked: the latest assistant message (tool results may follow it). */
function plannerMadeTheCall(messages: FusionRequest["messages"], plannerId: string): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "assistant") return message.provider === PROVIDER_NAME && message.model === plannerId;
  }
  return false;
}

type BranchCtx = { sessionManager: { getBranch(): { type: string; message?: unknown; customType?: string }[] } };

function branchMessages(ctx: BranchCtx): FusionRequest["messages"] {
  return ctx.sessionManager.getBranch().flatMap((entry) => (entry.type === "message" ? [entry.message as FusionRequest["messages"][number]] : []));
}

/** True when the latest fusion_plan result already has a continuation message after it (at most one per handoff). */
function alreadyContinued(ctx: BranchCtx): boolean {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "custom_message" && entry.customType === STALL_CONTINUATION.entries[0].customType) return true;
    const message = entry.type === "message" ? (entry.message as { role?: string; toolName?: string }) : undefined;
    if (message?.role === "toolResult" && message.toolName === FUSION_PLAN_TOOL) return false;
  }
  return false;
}

/** The planner answered without tool calls after the handoff, so the turn would end with nothing built. */
function plannerStalled(messages: FusionRequest["messages"], plannerId: string): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || last.provider !== PROVIDER_NAME || last.model !== plannerId) return false;
  if (last.stopReason !== "stop") return false; // an error or abort is left to pi's retry and routing
  // Even an empty completed reply continues: nothing was built, and the once-per-handoff guard bounds it.
  return handedOffThisTurn(messages) && !last.content.some((part) => part.type === "toolCall");
}

function editedThisTurn(messages: FusionRequest["messages"]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user") break;
    if (message.role !== "toolResult") continue;
    // A codemode script that fails after its edit ran still changed files, so ignore isError there.
    if (message.toolName === "codemode" ? codemodeEdited(message.details) : EDIT_TOOLS.has(message.toolName) && !message.isError) {
      return true;
    }
  }
  return false;
}

/**
 * pi labels a request "retry" even when the user typed during backoff, and drops the failed
 * response from the context, so a user message newer than the failed response is new input.
 */
function hasNewUserInput(request: FusionRequest): boolean {
  const failedAt = request.failed?.message.timestamp;
  if (failedAt === undefined) return false;
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i]!;
    if (message.role === "assistant") return false;
    if (message.role === "user") return message.timestamp > failedAt;
  }
  return false;
}

/**
 * Selects only; pi owns dispatch, retries, and branch-local state persistence.
 * Per user message: explore (executor) -> plan (planner, one request) -> build (executor).
 */
export function routeFusion(request: FusionRequest, models: FusionModels): ModelRoute<FusionState> {
  const phase = request.state?.phase ?? "explore";
  const restart = request.reason === "user" || (request.reason === "retry" && hasNewUserInput(request));
  const route = (model: PhysicalModel, nextPhase = phase): ModelRoute<FusionState> => ({
    model,
    thinkingLevel: request.thinkingLevel,
    state: request.reason === "direct" ? undefined : request.state?.phase === nextPhase ? request.state : { phase: nextPhase },
  });

  if (!models.planner || !models.executor) {
    return route(models.defaultModel, restart ? "explore" : phase);
  }
  switch (request.reason) {
    case "user":
      return route(models.executor, "explore");
    case "direct":
      return route(models.executor);
    case "retry": {
      if (restart) return route(models.executor, "explore");
      const failed = request.failed;
      if (!failed || (failed.model.provider === PROVIDER_NAME && failed.model.id === models.planner?.id)) {
        return route(models.executor, "build");
      }
      return { ...route(failed.model), thinkingLevel: failed.thinkingLevel ?? request.thinkingLevel };
    }
    case "continuation":
      // After the planner's one response (phase "plan"), everything else is build.
      if (phase !== "explore") return route(models.executor, "build");
      // An edit without a handoff (simple task) skips the planner.
      if (editedThisTurn(request.messages)) return route(models.executor, "build");
      return handedOffThisTurn(request.messages) ? route(models.planner, "plan") : route(models.executor, "explore");
  }
}

/** Owner decision 2026-11-15: Fusion needs premium credits. Same wording as the server's free-credits-three-models rule. */
export const FUSION_PREMIUM_REFUSAL =
  "This model needs premium credits. Get premium credits with /buy-credits, or switch to Particle-1, DeepSeek V4.1 Flash, GLM 5.3 Flash or Hy4 Flash with /model.";

/** Premium check from a /me body. An unreadable balance fails open. */
export function premiumFromMe(me: { premium_credits?: unknown }): boolean {
  return typeof me.premium_credits === "number" ? me.premium_credits > 0 : true;
}

/** True when /me shows premium credits (bought + gifted). Fails open: an unreadable balance never blocks (the server stays the gate). */
export async function fetchHasPremium(opts: { baseUrl: string; getToken: () => string | Promise<string>; fetchImpl?: typeof fetch }): Promise<boolean> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/me`, { headers: { Authorization: `Bearer ${await opts.getToken()}` }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return true;
    const me = (await res.json()) as { premium_credits?: unknown };
    return premiumFromMe(me);
  } catch {
    return true;
  }
}

export function createFusionExtension(defaultModelId: string, ids: FusionIds = resolveFusionIds([]), hasPremium?: () => Promise<boolean>): InlineExtension {
  const name = ids.planner === FUSION_PLANNER_ID && ids.executor === FUSION_EXECUTOR_ID ? FUSION_NAME
    : ids.planner === FUSION_FALLBACK_PLANNER_ID ? FUSION_FALLBACK_NAME : "🧨 Fusion";
  return {
    name: "free-pi-fusion",
    factory: (pi) => {
      // fusion_plan is declared to the model only while Fusion is selected.
      const syncPlanTool = (selected: { provider: string; id: string } | undefined) => {
        const on = isFusionModel(selected);
        const active = pi.getActiveTools();
        if (on === active.includes(FUSION_PLAN_TOOL)) return;
        pi.setActiveTools(on ? [...active, FUSION_PLAN_TOOL] : active.filter((name) => name !== FUSION_PLAN_TOOL));
      };
      // Fusion is premium: without premium credits, say so and fall back to the default model instead of switching.
      const refuseWithoutPremium = async (model: { provider: string; id: string } | undefined, ctx: any): Promise<boolean> => {
        if (!hasPremium || !isFusionModel(model) || (await hasPremium())) return false;
        ctx.ui.notify(FUSION_PREMIUM_REFUSAL, "warning");
        const fallback = ctx.modelRegistry.find(PROVIDER_NAME, defaultModelId);
        if (fallback) await withoutModelPersistence(() => pi.setModel(fallback));
        return true;
      };
      // Sync unless a premium check is needed, so selecting any other model switches tools at once.
      const onSelect = (model: { provider: string; id: string } | undefined, ctx: any) =>
        hasPremium && isFusionModel(model)
          ? refuseWithoutPremium(model, ctx).then((refused) => { if (!refused) syncPlanTool(model); })
          : syncPlanTool(model);
      pi.on("session_start", (_event, ctx) => onSelect(ctx.model, ctx));
      pi.on("model_select", (event, ctx) => onSelect(event.model, ctx));
      pi.registerTool({
        name: FUSION_PLAN_TOOL,
        label: "Fusion plan",
        description: "Hand off to the planning model once you have gathered enough context. Takes a summary of what you found and what the task needs.",
        promptSnippet: "Fusion only: hand off to the planning model after read-only exploration",
        // Never callable from a codemode script: a nested call leaves no transcript message, so the router could not see it.
        exposure: "model-only",
        parameters: Type.Object({ summary: Type.String({ description: "What you found and what the task needs" }) }),
        async execute() {
          return { content: [{ type: "text", text: FUSION_PLAN_RESULT }], details: {} };
        },
      });
      // Limitation: pi has no per-request system-prompt hook (only before_agent_start), so if the user
      // switches off Fusion mid-run, the guideline stays until the next user message.
      // DeepSeek ignored the guideline alone and edited directly (live run), so edits are blocked until a
      // successful fusion_plan result follows the latest user message. Read from the transcript, with the
      // same helper as the router, so queued user messages and the router cannot drift apart. Reads and
      // questions are unaffected. Limit: bash is not blocked (exploration needs it), so a shell command
      // can still change files before the handoff.
      const isFusion = isFusionModel;
      pi.on("before_agent_start", (event, ctx) => addFusionGuideline(event.systemPromptOptions, ctx.model));
      pi.on("tool_call", (event, ctx) => {
        if (!isFusion(ctx.model) || !EDIT_TOOLS.has(event.toolName)) return;
        const messages = branchMessages(ctx);
        // The planner's one request only records the plan; the executor makes the changes (also blocks codemode-nested calls).
        if (plannerMadeTheCall(messages, ids.planner)) return { block: true, reason: "Planner: record the plan with todo only; the executor makes the changes." };
        if (!handedOffThisTurn(messages)) {
          return { block: true, reason: `Blocked: call ${FUSION_PLAN_TOOL} first (summarize what you found); a planning model writes the plan before any edit.` };
        }
      });
      // A text-only planner response would end the turn; continue once. Bounded to once per handoff by a
      // continuation message in the transcript, even if routing falls back to the planner.
      pi.on("agent_before_settle", (event, ctx) => {
        if (!(isFusion(ctx.model) && event.outcome === "completed" && !alreadyContinued(ctx) && plannerStalled(branchMessages(ctx), ids.planner))) return undefined;
        const open = openTodosFromBranch(ctx.sessionManager.getBranch());
        if (open.length === 0) return STALL_CONTINUATION;
        return {
          continue: true,
          entries: [
            {
              ...STALL_CONTINUATION.entries[0],
              content: `The plan is recorded. Carry out the unfinished todo items now: ${open.map((t) => `#${t.id} ${t.text}`).join("; ")}. Toggle each done with the todo tool as you finish it, then finish the user's task.`,
            },
          ],
        };
      });
      for (const id of [FUSION_PICKER_ID, FUSION_ID]) {
        pi.registerVirtualModel<FusionState>({
          provider: PROVIDER_NAME,
          id,
          name,
          input: ["text"],
          route: (request, ctx) => routeFusion(request, {
            planner: ctx.modelRegistry.find(PROVIDER_NAME, ids.planner),
            executor: ctx.modelRegistry.find(PROVIDER_NAME, ids.executor),
            // The provider extension registers the first catalog row before Fusion.
            defaultModel: ctx.modelRegistry.find(PROVIDER_NAME, defaultModelId)!,
          }),
        });
      }
    },
  };
}
