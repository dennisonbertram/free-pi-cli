// The render cache key of one chat child (#1908): every value its draw reads, so retry-failed-line.ts can reuse the last
// lines while the key is unchanged. Opt-in: only component classes whose render (pi 1.2.0, plus free-pi's own wrappers on
// them) is a function of their own fields, the width and the theme are keyed, down to every leaf. Anything else in the
// subtree (a Loader, an Input, a custom component, an Image, a timer) makes the whole child undefined: drawn every frame.
// Nothing is wrapped or replaced: the key is read off the fields each frame, so a change made any way (a method, a direct
// assignment, `children[i] = x`) shows on the next frame.
import { AssistantMessageComponent, DynamicBorder, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, MouseRegion, Spacer, Text } from "@earendil-works/pi-tui";
import { foldKey, openTurn } from "./thinking-fold";
import { ToolRows, type ToolRow } from "./tool-view";

// pi keeps the theme on globalThis and swaps the instance on every change (theme.js setGlobalTheme).
const THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
// A child first drawn while a turn runs stays uncached until that turn ends: it may still be streaming.
const bornIn = new WeakMap<object, object | null>();

type Node = Record<string, unknown>;

// Methods the allowlisted renders call on themselves. An instance that brings its own (a custom tool returning an exact
// Container with an instance `render`) draws something the key does not see.
const OWN_DRAW = ["render", "applyBg", "matchCache", "hasRendererDefinition", "getRenderShell"];
const ROW_COLORS = ["error", "dim", "success", "text"];

/** Pushes what `n`'s render reads; false when that is not provably all of it. */
function walk(n: unknown, out: unknown[]): boolean {
  if (!n || typeof n !== "object") return false;
  const o = n as Node;
  for (const m of OWN_DRAW) if (Object.hasOwn(o, m)) return false;
  out.push(o);
  switch (o.constructor) {
    case Spacer:
      out.push(o.lines);
      return true;
    case Text:
    case Markdown:
      // Both draw from their cache while text and width match; invalidate(), setText and setCustomBgFn drop cachedLines.
      out.push(o.text, o.cachedLines, o.cachedWidth, o.paddingX, o.paddingY);
      return true;
    case MouseRegion:
      return walk(o.child, out);
    case ToolRows: {
      // The fields each row's draw reads (not just the array), and a sample of the colors it paints with.
      const theme = o.theme as { fg(c: string, t: string): string };
      out.push(o.pad, ...ROW_COLORS.map((c) => theme.fg(c, "x")));
      for (const r of o.rows as ToolRow[]) out.push(r.text, r.error, r.raw, r.parts?.glyph, r.parts?.verb, r.parts?.rest, r.parts?.state);
      return true;
    }
    case Box: {
      // Box samples its background the same way to see a bgFn whose output changed.
      const bg = o.bgFn as ((s: string) => string) | undefined;
      out.push(o.paddingX, o.paddingY, bg, bg?.("test"));
      return kids(o, out);
    }
    case DynamicBorder: {
      const color = o.color as ((s: string) => string) | undefined;
      out.push(color, color?.("test"));
      return true;
    }
    case Container:
    case UserMessageComponent: // Container.render plus fixed OSC marks (and footer-align's trim, a pure function of the lines)
      return kids(o, out);
    case AssistantMessageComponent: {
      const fold = foldKey(o, "assistant");
      if (fold === undefined) return false;
      out.push(fold, o.hasToolCalls, o.hideThinkingBlock);
      return kids(o, out);
    }
    case ToolExecutionComponent: {
      // Finished rows only: a running one changes through its renderers' own callbacks.
      if (o.isPartial || !o.result || (o.imageComponents as unknown[]).length > 0) return false;
      const fold = foldKey(o, "tool");
      if (fold === undefined) return false;
      const self = (o.toolDefinition as { renderShell?: string } | undefined)?.renderShell === "self";
      out.push(fold, o.hideComponent, o.expanded, self);
      return self ? walk(o.selfRenderContainer, out) : kids(o, out);
    }
    default:
      return false;
  }
}

function kids(o: Node, out: unknown[]): boolean {
  const children = o.children as unknown[];
  out.push(children, children.length); // the array and each element: `children[i] = x` and clear() both show
  for (const c of children) if (!walk(c, out)) return false;
  return true;
}

/** The cache key of a top-level chat child, or undefined when it must be drawn every frame.
 * `width`, when given, is part of the key: lines drawn at another width can never be reused. */
export function chatCacheKey(child: object, width?: number): unknown[] | undefined {
  const ctor = child.constructor;
  // Static structural rows (spacers, user prompts, dividers) never stream or depend on thinking-fold state.
  if (ctor !== Spacer && ctor !== UserMessageComponent && ctor !== DynamicBorder) {
    if (!bornIn.has(child)) bornIn.set(child, openTurn() ?? null);
    const turn = bornIn.get(child) as { end?: number } | null;
    if (turn && turn.end === undefined) return undefined;
  }
  const out: unknown[] = [(globalThis as Record<symbol, unknown>)[THEME], width];
  return walk(child, out) ? out : undefined;
}

export const sameKey = (a: unknown[], b: unknown[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
