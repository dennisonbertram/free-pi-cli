// Contract test for every monkey-patch free-pi installs on @earendil-works/pi-coding-agent
// and @earendil-works/pi-tui internals. Unit tests like footer-align.test.ts use fake objects;
// this file constructs a REAL InteractiveMode and ModelSelectorComponent (without calling
// mode.run(), so no TTY is needed) and verifies every patched field/method still exists on
// the real SDK classes and renders cleanly.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentSession,
  AssistantMessageComponent,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  InteractiveMode,
  ModelSelectorComponent,
  SessionManager,
  ToolExecutionComponent,
  UserMessageComponent,
  type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CACHED_LIST_PICKER_NOTICE, installModelPicker, setPickerEntries } from "../src/model-picker";
import { buildRuntimeOptions, installPiPatches, type LaunchOptions } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";
import { createSessionAuth } from "../src/session-auth";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const origAgentDir = process.env.PI_CODING_AGENT_DIR;
const origUserMsgRender = (UserMessageComponent.prototype as unknown as { render: unknown }).render;
const origToolExecRender = (ToolExecutionComponent.prototype as unknown as { render: unknown }).render;
const origFilterModels = (ModelSelectorComponent.prototype as unknown as { filterModels: unknown }).filterModels;
const origUpdateList = (ModelSelectorComponent.prototype as unknown as { updateList: unknown }).updateList;

afterAll(() => {
  if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = origAgentDir;
  (UserMessageComponent.prototype as unknown as { render: unknown }).render = origUserMsgRender;
  (ToolExecutionComponent.prototype as unknown as { render: unknown }).render = origToolExecRender;
  (ModelSelectorComponent.prototype as unknown as { filterModels: unknown }).filterModels = origFilterModels;
  (ModelSelectorComponent.prototype as unknown as { updateList: unknown }).updateList = origUpdateList;
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

async function createRealInteractiveMode() {
  const cwd = tempDir("freepi-patch-cwd-");
  const agentDir = tempDir("freepi-patch-agent-");
  const opts: LaunchOptions = {
    baseUrl: "http://127.0.0.1:1",
    jwt: "test-jwt",
    agentDir,
    model: "deepseek-v4-flash",
    models: [
      {
        id: "deepseek-v4-flash",
        name: "DeepSeek V4 Flash · 🔥 Free Unlimited: limited time",
        display_name: "DeepSeek V4 Flash",
        access: "free_unlimited",
      },
      {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        display_name: "Claude Haiku 5.5",
        access: "premium_only",
        usage_x: "2.0",
      },
    ],
    projectTrusted: false,
  };
  const sm = SessionManager.inMemory(cwd);
  const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, sm.getSessionId());
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: rtCwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd: rtCwd,
      agentDir,
      settingsManager,
      resourceLoaderOptions,
    });
    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        tools: [...tools],
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };
  const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: sm });
  const mode = new InteractiveMode(runtime, { initialImages: [], initialMessages: [] });
  return { mode, runtime, opts, agentDir, cwd };
}

describe("pi-coding-agent / pi-tui monkey-patch contract", () => {
  test("SDK prototypes expose every method patched by free-pi", () => {
    const proto = InteractiveMode.prototype as unknown as Record<string, unknown>;
    for (const method of [
      "handleBugCommand",
      "handleLoginCommand",
      "handleImportCommand",
      "handleModelCommand",
      "handleClearCommand",
      "cycleThinkingLevel",
      "selectThinkingLevel",
      "cycleModel",
      "bindCurrentSessionExtensions",
      "showOAuthSelector",
      "showStatus",
      "showError",
      "showWarning",
      "renderProjectTrustWarningIfNeeded",
      "suggestBugReport",
      // byo.ts DIALOGS hold hooks
      "showExtensionSelector",
      "showExtensionConfirm",
      "showExtensionInput",
      "showExtensionEditor",
      "showExtensionCustom",
    ]) {
      expect(typeof proto[method]).toBe("function");
    }
    expect(typeof (UserMessageComponent.prototype as unknown as { render?: unknown }).render).toBe("function");
    expect(typeof (ToolExecutionComponent.prototype as unknown as { render?: unknown }).render).toBe("function");
    expect(typeof (AssistantMessageComponent.prototype as unknown as { render?: unknown }).render).toBe("function");
    expect(typeof (AssistantMessageComponent.prototype as unknown as { setHideThinkingBlock?: unknown }).setHideThinkingBlock).toBe("function");
    expect(typeof (ModelSelectorComponent.prototype as unknown as { filterModels?: unknown }).filterModels).toBe("function");
    expect(typeof (ModelSelectorComponent.prototype as unknown as { updateList?: unknown }).updateList).toBe("function");
    expect(typeof (AgentSession.prototype as unknown as { _runDefaultCompaction?: unknown })._runDefaultCompaction).toBe("function");
    expect(typeof (AgentSession.prototype as unknown as { _getSummarizationRequestAuth?: unknown })._getSummarizationRequestAuth).toBe("function");
  });

  test("real InteractiveMode instance exposes all patched containers, footer, editor, safeUrlOpen, and renders within width", async () => {
    const { mode, runtime, opts, cwd } = await createRealInteractiveMode();
    const m = mode as unknown as Record<string, unknown>;
    const origRowsDesc = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    try {
      // Footer internals used by installFooterRightAlign
      const footer = m.footer as {
        render?: unknown;
        dispose?: () => void;
        getSessionStats?: unknown;
        footerData?: { getExtensionStatuses?: unknown };
      };
      expect(footer).toBeDefined();
      expect(typeof footer.render).toBe("function");
      expect(typeof footer.getSessionStats).toBe("function");
      expect(typeof footer.footerData?.getExtensionStatuses).toBe("function");

      // Editor internals used by installEditorPlaceholder
      const editor = m.defaultEditor as { render?: unknown; getText?: unknown };
      expect(editor).toBeDefined();
      expect(typeof editor.render).toBe("function");
      expect(typeof editor.getText).toBe("function");

      // All 9 layout containers used by installBottomPin, installWidthGuard, and installRetryErrorCollapse
      const doc = m.documentContainer as { children?: unknown };
      expect(Array.isArray(doc?.children)).toBe(true);
      const containerKeys = [
        "headerContainer",
        "loadedResourcesContainer",
        "chatContainer",
        "pendingMessagesContainer",
        "statusContainer",
        "widgetContainerAbove",
        "editorContainer",
        "widgetContainerBelow",
        "footerContainer",
      ] as const;
      for (const key of containerKeys) {
        const container = m[key] as { render?: unknown } | undefined;
        expect(container).toBeDefined();
        expect(typeof container?.render).toBe("function");
      }

      // Install every patch through the exact production installer used by launchPi()
      installModelPicker();
      const openedUrls: string[] = [];
      const auth = createSessionAuth({ jwt: opts.jwt, guest: false });
      const { modelAllowanceInstalled } = installPiPatches(mode, {
        opts,
        auth,
        cwd,
        runtime: runtime as { session?: { model?: { id?: string; name?: string; provider?: string } } },
        onLogin: () => {},
        getCredentialIssuer: () => undefined,
        openUrl: (url) => openedUrls.push(url),
        bottomPin: true,
      });
      expect(modelAllowanceInstalled).toBe(true);

      // Verify installSafeUrlOpen intercepts openUrl when InteractiveMode swaps in a fullscreen renderer
      const fakeRenderer = { openUrl: (_u: string) => {} };
      (mode as unknown as { renderer: typeof fakeRenderer }).renderer = fakeRenderer;
      fakeRenderer.openUrl("https://freepi.ai/docs");
      fakeRenderer.openUrl("javascript:alert(1)");
      fakeRenderer.openUrl("file:///etc/passwd");
      expect(openedUrls).toEqual(["https://freepi.ai/docs"]);

      // Populate chatContainer with a real UserMessageComponent so compact-user-messages + width-guard run on real output
      const chat = m.chatContainer as { addChild?: (c: unknown) => void };
      chat.addChild?.(new UserMessageComponent("Explain how packages/cli boots and renders its footer."));

      // Set process.stdout.rows and a minimal terminal size on mode.ui (normally set by mode.init() on a TTY)
      // so installBottomPin and editorContainer actually render and measure rows.
      const uiObj = m.ui as { terminal?: { rows: number; columns: number }; hideOverlay?: () => void } | undefined;
      if (uiObj && !uiObj.terminal) uiObj.terminal = { rows: 24, columns: 80 };
      Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });

      for (const width of [40, 80, 120]) {
        for (const renderable of [
          footer as { render(w: number): string[] },
          editor as { render(w: number): string[] },
          ...containerKeys.map((k) => m[k] as { render(w: number): string[] }),
        ]) {
          const lines = renderable.render(width);
          expect(Array.isArray(lines)).toBe(true);
          for (const line of lines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width);
          }
        }
        // Bottom-pin should pad the header when total height < 24 rows
        const headerLines = (m.headerContainer as { render(w: number): string[] }).render(width);
        expect(headerLines.length).toBeGreaterThan(0);
      }

      // Real InteractiveMode + AgentSession updates the footer reasoning label immediately on level/model change
      const uiWithRender = m.ui as { requestRender?: () => void } | undefined;
      if (uiWithRender && typeof uiWithRender.requestRender !== "function") uiWithRender.requestRender = () => {};
      const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
      const renderFooter120 = () => stripAnsi((footer as { render(w: number): string[] }).render(120).join("\n"));
      expect(renderFooter120()).toContain("thinking: medium");
      runtime.session.setThinkingLevel("high");
      expect(renderFooter120()).toContain("thinking: high");
      (mode as unknown as { cycleThinkingLevel(): void }).cycleThinkingLevel();
      expect(renderFooter120()).toContain("thinking: off");
      const currentModel = runtime.session.model!;
      (runtime.session as unknown as { agent: { state: { model: unknown } } }).agent.state.model = {
        ...currentModel,
        reasoning: false,
      };
      expect(renderFooter120()).toContain("thinking: n/a");
    } finally {
      if (origRowsDesc) Object.defineProperty(process.stdout, "rows", origRowsDesc);
      else delete (process.stdout as { rows?: number }).rows;
      try {
        (m.footer as { dispose?: () => void } | undefined)?.dispose?.();
      } catch {}
      try {
        (m.footerDataProvider as { dispose?: () => void } | undefined)?.dispose?.();
      } catch {}
      // InteractiveMode.init() was not called (no TTY), so ui.hideOverlay may be absent during runtime.dispose().
      const ui = m.ui as { hideOverlay?: () => void } | undefined;
      if (ui && typeof ui.hideOverlay !== "function") ui.hideOverlay = () => {};
      await runtime.dispose().catch(() => {});
    }
  });

  test("real ModelSelectorComponent + installModelPicker keeps free models on top and filters cleanly", async () => {
    const { runtime } = await createRealInteractiveMode();
    let selector: ModelSelectorComponent | undefined;
    try {
      setPickerEntries([
        { provider: PROVIDER_NAME, id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash", access: "free_unlimited" },
        { provider: PROVIDER_NAME, id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", access: "premium_only", usage_x: "2.0" },
      ]);
      installModelPicker();
      const fakeTui = { requestRender() {} } as unknown as ConstructorParameters<typeof ModelSelectorComponent>[0];
      const session = runtime.session;
      const modelRuntime = (runtime.services as { modelRuntime: ConstructorParameters<typeof ModelSelectorComponent>[2] }).modelRuntime;
      selector = new ModelSelectorComponent(
        fakeTui,
        session.model,
        modelRuntime,
        [],
        () => {},
        () => {},
      );
      const sel = selector as unknown as {
        filteredModels: Array<{ provider: string; id: string }>;
        filterModels(q: string): void;
      };
      sel.filterModels("");
      const flashIdx = sel.filteredModels.findIndex((i) => i.id === "deepseek-v4-flash");
      const haikuIdx = sel.filteredModels.findIndex((i) => i.id === "claude-haiku-5-5");
      expect(flashIdx).toBeGreaterThanOrEqual(0);
      if (haikuIdx >= 0) expect(flashIdx).toBeLessThan(haikuIdx);

      sel.filterModels("flash");
      expect(sel.filteredModels.some((i) => i.id === "deepseek-v4-flash")).toBe(true);
      expect(sel.filteredModels.some((i) => i.id === "claude-haiku-5-5")).toBe(false);
    } finally {
      try {
        (selector as unknown as { dispose?: () => void } | undefined)?.dispose?.();
      } catch {}
      await runtime.dispose();
    }
  });

  test("real ModelSelectorComponent renders optional checkpoint and subtle cached-list notice", async () => {
    const { runtime } = await createRealInteractiveMode();
    let selector: ModelSelectorComponent | undefined;
    try {
      setPickerEntries(
        [
          { provider: PROVIDER_NAME, id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash", access: "free_unlimited", checkpoint: "1214" },
          { provider: PROVIDER_NAME, id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", access: "premium_only", usage_x: "2.0" },
        ],
        { usingCachedList: () => true },
      );
      installModelPicker();
      const fakeTui = { requestRender() {} } as unknown as ConstructorParameters<typeof ModelSelectorComponent>[0];
      const session = runtime.session;
      const modelRuntime = (runtime.services as { modelRuntime: ConstructorParameters<typeof ModelSelectorComponent>[2] }).modelRuntime;
      selector = new ModelSelectorComponent(
        fakeTui,
        session.model,
        modelRuntime,
        [],
        () => {},
        () => {},
      );
      const sel = selector as unknown as {
        listContainer: { children: Array<{ text?: string }> };
        filterModels(q: string): void;
      };
      sel.filterModels("");
      const texts = sel.listContainer.children.map((c) => c.text ?? "").join("\n");
      expect(texts).toContain("(1214)");
      expect(texts).toContain(CACHED_LIST_PICKER_NOTICE);
      expect(texts).toContain("Free Unlimited");
      expect(texts).toContain("Credit-only");
    } finally {
      setPickerEntries([]);
      try {
        (selector as unknown as { dispose?: () => void } | undefined)?.dispose?.();
      } catch {}
      await runtime.dispose();
    }
  });
});
