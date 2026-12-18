// TUI idle CPU and spinner-frame render optimizations (#1932, #2283):
// 1. Keep chatContainer clean across StatusIndicator-only spinner ticks (80ms) and working-message
//    updates (1s) so spinner animation never walks or re-renders unchanged transcript rows.
// 2. Unref Loader animation intervals and stop orphaned working spinners / terminal progress timers
//    when a turn settles.
// 3. Disable pi FooterDataProvider's polling watchFile / infinite fs.watch retry loops (which spin
//    or wake the event loop while idle on Termux/Android/WSL); refresh branch on turn_end instead.
import { Loader, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import type { RetryCollapseHandle } from "./retry-failed-line";

const LOADER_PATCHED = Symbol.for("free-pi.loader-perf");
const TUI_PATCHED = Symbol.for("free-pi.tui-perf");

let statusOnlyDepth = 0;
const dirtyListeners = new WeakMap<object, Set<() => void>>();

function registerDirtyListener(tui: object | undefined, markDirty: () => void): void {
  if (!tui || typeof tui !== "object") return;
  let set = dirtyListeners.get(tui);
  if (!set) {
    set = new Set();
    dirtyListeners.set(tui, set);
  }
  set.add(markDirty);
}

function notifyDirty(tui: object | undefined): void {
  if (!tui || typeof tui !== "object") return;
  const set = dirtyListeners.get(tui);
  if (!set) return;
  for (const fn of set) fn();
}

function patchLoaderPrototype(): void {
  const proto = Loader.prototype as unknown as Record<symbol, boolean> & {
    restartAnimation?: () => void;
    updateDisplay?: () => void;
    intervalId?: { unref?: () => void } | null;
  };
  if (proto[LOADER_PATCHED]) return;
  proto[LOADER_PATCHED] = true;

  const origRestart = proto.restartAnimation;
  if (typeof origRestart === "function") {
    proto.restartAnimation = function (this: typeof proto) {
      origRestart.call(this);
      this.intervalId?.unref?.();
    };
  }

  const origUpdate = proto.updateDisplay;
  if (typeof origUpdate === "function") {
    proto.updateDisplay = function (this: object) {
      // StatusIndicator (border/status spinner) never lives inside chatContainer; BashExecutionComponent's
      // plain Loader does, so only StatusIndicator updates skip marking the transcript dirty.
      const isStatusIndicator = typeof (this as { renderInBorder?: unknown }).renderInBorder === "function";
      if (!isStatusIndicator) return origUpdate.call(this);
      statusOnlyDepth++;
      try {
        return origUpdate.call(this);
      } finally {
        statusOnlyDepth--;
      }
    };
  }
}

function patchTuiBasePrototypes(): void {
  const candidates = new Set<object>();
  for (const cls of [TuiAltScreen, TuiMainScreen]) {
    const base = Object.getPrototypeOf(cls.prototype) as object | null;
    if (base && base !== Object.prototype) candidates.add(base);
    candidates.add(cls.prototype);
  }
  for (const proto of candidates) {
    const p = proto as Record<symbol, boolean> & {
      requestRender?: (force?: boolean) => void;
      requestImmediateRender?: () => void;
      renderNow?: (force?: boolean) => void;
    };
    if (p[TUI_PATCHED]) continue;
    if (typeof p.requestRender !== "function") continue;
    p[TUI_PATCHED] = true;

    const origRequestRender = p.requestRender;
    p.requestRender = function (this: object, force = false) {
      if (force || statusOnlyDepth === 0) notifyDirty(this);
      return origRequestRender.call(this, force);
    };

    if (typeof p.requestImmediateRender === "function") {
      const origImmediate = p.requestImmediateRender;
      p.requestImmediateRender = function (this: object) {
        if (statusOnlyDepth === 0) notifyDirty(this);
        return origImmediate.call(this);
      };
    }

    if (typeof p.renderNow === "function") {
      const origRenderNow = p.renderNow;
      p.renderNow = function (this: object, force = false) {
        if (force || statusOnlyDepth === 0) notifyDirty(this);
        return origRenderNow.call(this, force);
      };
    }
  }
}

interface ModePerfShape {
  renderer?: object;
  switchTuiMode?: (...args: unknown[]) => unknown;
  footerDataProvider?: {
    clearGitWatchers?: () => void;
    setupGitWatcher?: () => void;
    refreshGitBranchAsync?: () => Promise<void> | void;
  };
  handleEvent?: (event: { type?: string }) => Promise<unknown> | unknown;
  session?: { isStreaming?: boolean; isCompacting?: boolean };
  activeStatusIndicator?: { kind?: string };
  clearStatusIndicator?: (kind?: string) => void;
  ui?: { terminal?: { clearProgressInterval?: () => boolean } };
}

/**
 * Installs spinner dirty-rect isolation and idle CPU/watcher guards on an InteractiveMode instance.
 * Safe no-op when optional SDK fields are absent (e.g. minimal unit-test stubs).
 */
export function installTuiPerfGuards(mode: object, collapse?: RetryCollapseHandle): void {
  patchLoaderPrototype();
  patchTuiBasePrototypes();

  const m = mode as ModePerfShape;
  if (collapse && m.renderer) {
    registerDirtyListener(m.renderer, collapse.markDirty);
    collapse.enableCleanTracking();
    if (typeof m.switchTuiMode === "function") {
      const origSwitch = m.switchTuiMode.bind(mode);
      m.switchTuiMode = (...args: unknown[]) => {
        const res = origSwitch(...args);
        collapse.markDirty();
        registerDirtyListener(m.renderer, collapse.markDirty);
        return res;
      };
    }
  }

  // Stop FooterDataProvider's watchFile stat-polling (250ms/1000ms) and infinite 5s fs.watch error retries;
  // refresh git branch on turn_end instead (matching header.ts).
  const fdp = m.footerDataProvider;
  if (fdp) {
    fdp.clearGitWatchers?.();
    if (typeof fdp.setupGitWatcher === "function") {
      fdp.setupGitWatcher = () => {};
    }
  }

  if (typeof m.handleEvent === "function") {
    const origHandleEvent = m.handleEvent.bind(mode);
    m.handleEvent = async (event: { type?: string }) => {
      const res = await origHandleEvent(event);
      if (event?.type === "turn_end") {
        void Promise.resolve(fdp?.refreshGitBranchAsync?.()).catch(() => {});
      } else if (event?.type === "agent_end" || event?.type === "agent_settled") {
        if (!m.session?.isStreaming && !m.session?.isCompacting) {
          if (m.activeStatusIndicator?.kind === "working") {
            m.clearStatusIndicator?.("working");
          }
          m.ui?.terminal?.clearProgressInterval?.();
        }
      }
      return res;
    };
  }
}

/** Test seam: exposes whether a StatusIndicator-only update is currently suppressing transcript invalidation. */
export function isStatusOnlyRenderActive(): boolean {
  return statusOnlyDepth > 0;
}
