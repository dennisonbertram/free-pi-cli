// The /model picker (pi's ModelSelectorComponent), reworked for free-pi: free-allowance models on top with a fire emoji,
// a labeled divider, then premium models; rows are column-aligned (name | access badge | credit multiplier) for fast scanning.
// The server decides which model is free (`access` on each /client-version model); nothing here names a model.
// pi 1.2.0 (pinned) gives no hook for this, so the methods below are wrapped on the prototype, like footer-align.ts does.
import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { cachedModelHealth } from "./model-health-cache";

export type Access = "free_unlimited" | "free" | "premium_only";
export type PickerGroup = "free_unlimited" | "free" | "credit_only" | "other";
export interface PickerEntry {
  /** Catalog id. */
  id: string;
  display_name?: string;
  access?: Access;
  /** Server multiplier text, e.g. "0.2" or "8.5". */
  usage_x?: string | null;
  defense?: boolean;
  /** Optional model checkpoint / snapshot label (e.g. "1214"). */
  checkpoint?: string;
  /** Cached route health. false = no healthy route right now. Absent = unknown. */
  healthy?: boolean;
}

export const CACHED_LIST_PICKER_NOTICE = "Using cached model list (server unreachable); prices may have changed.";

const THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
const registry = new Map<string, PickerEntry>();
const keyOf = (provider: string, id: string) => `${provider}\0${id}`;
let usingCachedList: (() => boolean) | undefined;

/** Registers the catalog rows the picker may show. Called at launch with each row's provider name. */
export function setPickerEntries(
  rows: Array<PickerEntry & { provider: string }>,
  opts?: { usingCachedList?: () => boolean },
): void {
  registry.clear();
  for (const r of rows) registry.set(keyOf(r.provider, r.id), r);
  usingCachedList = opts?.usingCachedList;
}

/** The registered catalog row for a model, if the server sent one. */
export const pickerEntry = (provider: string, id: string): PickerEntry | undefined => registry.get(keyOf(provider, id));

/** True for the models that sit above Credit-only models (Free Unlimited and Free Daily Allowance). */
export const isTopGroup = (e: PickerEntry | undefined): boolean => e?.access === "free_unlimited" || e?.access === "free";

/** Resolves the display group for a picker entry: Free Unlimited, Free Daily Allowance, Credit-only, or other (BYO). */
export function pickerGroupOf(e: PickerEntry | undefined): PickerGroup {
  if (e?.access === "free_unlimited") return "free_unlimited";
  if (e?.access === "free") return "free";
  if (e?.access === "premium_only") return "credit_only";
  return "other";
}

const GROUP_RANK: Record<PickerGroup, number> = {
  free_unlimited: 0,
  free: 1,
  credit_only: 2,
  other: 3,
};

const GROUP_HEADER: Record<PickerGroup, [string, string]> = {
  free_unlimited: ["  ── Free Unlimited ──", "warning"],
  free: ["  ── Free Daily Allowance ──", "success"],
  credit_only: ["  ── Credit-only (requires credits) ──", "dim"],
  other: ["  ──────────", "dim"],
};

/** Renders the non-selectable section header for a picker group. */
export function pickerGroupHeader(group: PickerGroup, style: (c: string, t: string) => string = identityStyle): string {
  const [text, color] = GROUP_HEADER[group];
  return style(color, text);
}

/** Groups by access tier (Free Unlimited, then Free Daily Allowance, then Credit-only), with default first inside each tier, then alphabetical by shown name. */
export function orderPicker<T>(items: T[], entryOf: (t: T) => PickerEntry | undefined, defaultId: string | undefined): T[] {
  const nameOf = (t: T) => entryOf(t)?.display_name ?? entryOf(t)?.id ?? "";
  return [...items].sort((a, b) => {
    const ea = entryOf(a);
    const eb = entryOf(b);
    const rankDiff = GROUP_RANK[pickerGroupOf(ea)] - GROUP_RANK[pickerGroupOf(eb)];
    if (rankDiff !== 0) return rankDiff;
    const defDiff = Number(eb?.id === defaultId) - Number(ea?.id === defaultId);
    if (defDiff !== 0) return defDiff;
    return nameOf(a).localeCompare(nameOf(b));
  });
}

// The server can send "<0.001"; anything that is not a plain number is shown as sent.
const num = (x: string) => (Number.isFinite(Number(x)) ? String(Number(x)) : x);

/** The detail-line sentence for the multiplier; undefined when the server sent none. */
export function usageSentence(e: PickerEntry): string | undefined {
  if (e.access === "free_unlimited") return "Free; keeps working on spare capacity after your daily credits run out";
  const x = e.usage_x == null ? NaN : Number(e.usage_x);
  if (!Number.isFinite(x) || x <= 0) {
    if (e.usage_x?.startsWith("<")) return `Uses ${e.usage_x}x the credits, so your credits last longer`;
    return e.access === "premium_only" ? "Requires purchased or bonus credits (not covered by free daily allowance)" : undefined;
  }
  if (x >= 0.95 && x <= 1.05) return "Uses the standard amount of credits";
  return x < 1 ? `Uses ${num(e.usage_x!)}x the credits, so your credits last longer` : `Uses ${num(e.usage_x!)}x the credits, so it costs more`;
}

const LABEL: Record<Access, [string, string]> = {
  free_unlimited: ["Free Unlimited - limited time", "warning"],
  free: ["Free Daily Allowance", "success"],
  premium_only: ["Credit-only", "dim"],
};

const identityStyle = (_c: string, t: string) => t;

const LABEL_COMPACT: Record<Access, [string, string]> = {
  free_unlimited: ["Free Unlimited · limited time", "warning"],
  free: ["Free Daily Allowance", "success"],
  premium_only: ["Credit-only", "dim"],
};

function padRight(text: string, targetCols: number): string {
  const w = visibleWidth(text);
  if (w >= targetCols) return text;
  return `${text}${" ".repeat(targetCols - w)}`;
}

/** Formats one row of the /model picker. Passing `nameColWidth` enables column-aligned layout (name | badge | multiplier). */
export function formatPickerRow(
  e: PickerEntry,
  opts: { selected: boolean; current: boolean; style?: (c: string, t: string) => string; nameColWidth?: number; badgeColWidth?: number },
): string {
  const style = opts.style ?? identityStyle;
  const knownUnhealthy = e.healthy === false || cachedModelHealth(e.id) === false;
  const name = `${e.access === "free_unlimited" ? "🔥 " : ""}${e.display_name ?? e.id}`;
  const cp = e.checkpoint?.trim();
  const cursor = opts.selected ? style("accent", "→ ") : "  ";
  const check = opts.current ? style("accent", "✓ ") : "  ";

  if (typeof opts.nameColWidth === "number" && opts.nameColWidth > 0) {
    const rawName = cp ? `${name} (${cp})` : name;
    const trimmed = truncateToWidth(rawName, opts.nameColWidth, "…").replace(/\x1b\[0m/g, "");
    const paddedName = padRight(trimmed, opts.nameColWidth);
    const styledName = opts.selected ? style("accent", paddedName) : paddedName;
    if (!e.access) {
      const defense = e.defense ? `  ${style("muted", "defense")}` : "";
      return `${cursor}${check}${styledName}${defense}`;
    }
    const [label, color] = LABEL_COMPACT[e.access];
    const hasMult = e.access !== "free_unlimited" && Boolean(e.usage_x);
    const badgeW = opts.badgeColWidth ?? 20;
    const paddedLabel = hasMult ? padRight(label, badgeW) : label;
    const mult = hasMult ? `  ${style("muted", `${e.usage_x!.startsWith("<") ? "" : "~"}${num(e.usage_x!)}x`)}` : "";
    const defense = e.defense ? `  ${style("muted", "defense")}` : "";
    const route = knownUnhealthy ? `  ${style("dim", "no route")}` : "";
    const shownName = knownUnhealthy ? style("dim", paddedName) : styledName;
    return `${cursor}${check}${shownName}  ${style(color, paddedLabel)}${mult}${defense}${route}`;
  }

  const checkpoint = cp ? ` ${style("muted", `(${cp})`)}` : "";
  const [label, color] = e.access ? LABEL[e.access] : ["", "dim"];
  const x = e.access !== "free_unlimited" && e.usage_x ? ` ${e.usage_x.startsWith("<") ? "" : "~"}${num(e.usage_x)}x` : "";
  const tag = e.access ? ` ${style(color, `[${label}]${x}`)}` : "";
  const defense = e.defense ? ` ${style("muted", "[defense]")}` : "";
  const route = knownUnhealthy ? ` ${style("dim", "[no route]")}` : "";
  const shownName = knownUnhealthy ? style("dim", name) : opts.selected ? style("accent", name) : name;
  return `${cursor}${check}${shownName}${checkpoint}${tag}${defense}${route}`;
}

/** Formats the `Model Name:` detail line; returns undefined when neither usage sentence nor checkpoint is present. */
export function formatPickerDetail(
  e: PickerEntry,
  style: (c: string, t: string) => string = identityStyle,
): string | undefined {
  const rawSentence = usageSentence(e);
  const s =
    e.access === "premium_only" && rawSentence && !rawSentence.startsWith("Requires ")
      ? `Requires credits · ${rawSentence}`
      : rawSentence;
  const cp = e.checkpoint?.trim();
  if (!s && !cp) return undefined;
  const base = `${e.display_name ?? e.id}${cp ? ` (${cp})` : ""}`;
  return style("muted", s ? `  Model Name: ${base} · ${s}` : `  Model Name: ${base}`);
}

type Item = { provider: string; id: string; model: { name?: string } };
type Sel = {
  scope?: string;
  filteredModels: Item[];
  selectedIndex: number;
  refreshStatusMessage?: string;
  refreshStatusSuccess?: boolean;
  listContainer: { children: Array<{ text?: string; setText?(t: string): void }> };
  updateList(): void;
  filterModels(q: string): void;
  getScopeText?(): string;
  getScopeHintText?(): string;
  currentModel?: { provider: string; id: string };
};

let installed = false;
/** Wraps pi's picker once. With no `access` values from the server (older server) every row renders as pi's own. */
export function installModelPicker(): void {
  if (installed) return;
  installed = true;
  const P = ModelSelectorComponent.prototype as unknown as Sel;
  const origUpdate = P.updateList;
  const origFilter = P.filterModels;
  const style = (c: string, t: string) => ((globalThis as Record<symbol, { fg(c: string, t: string): string } | undefined>)[THEME]?.fg(c, t)) ?? t;
  const groupOfItem = (i: Item | undefined) => pickerGroupOf(i ? registry.get(keyOf(i.provider, i.id)) : undefined);

  // Compact single-line scope header instead of two stacked lines.
  P.getScopeText = function (this: Sel) {
    const allText = this.scope === "all" ? style("accent", "all") : style("muted", "all");
    const scopedText = this.scope === "scoped" ? style("accent", "scoped") : style("muted", "scoped");
    return `  ${style("muted", "Scope:")} ${allText} ${style("dim", "|")} ${scopedText}  ${style("dim", "· Tab to switch")}`;
  };
  P.getScopeHintText = function () {
    return "";
  };

  P.filterModels = function (this: Sel, q: string) {
    origFilter.call(this, q);
    // Same three-tier grouping among matches: stable partition keeps pi's match ranking inside each tier.
    const groups: Record<PickerGroup, Item[]> = { free_unlimited: [], free: [], credit_only: [], other: [] };
    for (const item of this.filteredModels) groups[groupOfItem(item)].push(item);
    this.filteredModels = [...groups.free_unlimited, ...groups.free, ...groups.credit_only, ...groups.other];
    this.updateList();
  };

  P.updateList = function (this: Sel) {
    // Suppress noisy green "Model catalogs refreshed." once refresh succeeds; keep errors/active refresh visible.
    if (this.refreshStatusSuccess) this.refreshStatusMessage = "";
    origUpdate.call(this);
    const items = this.filteredModels;
    const kids = this.listContainer.children;
    if (items.some((i) => registry.get(keyOf(i.provider, i.id))?.access)) {
      const maxVisible = 10;
      const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), items.length - maxVisible));
      const end = Math.min(start + maxVisible, items.length);

      // Compute uniform name column width across visible rows so badges and multipliers form crisp columns.
      let nameColWidth = 20;
      for (let i = start; i < end; i++) {
        const item = items[i]!;
        const e = registry.get(keyOf(item.provider, item.id));
        if (!e) continue;
        const cp = e.checkpoint?.trim();
        const w = visibleWidth(`${e.access === "free_unlimited" ? "🔥 " : ""}${e.display_name ?? e.id}${cp ? ` (${cp})` : ""}`);
        if (w > nameColWidth) nameColWidth = w;
      }
      nameColWidth = Math.min(32, nameColWidth);

      for (let i = start; i < end; i++) {
        const item = items[i]!;
        const e = registry.get(keyOf(item.provider, item.id));
        const k = kids[i - start];
        if (!e || !k?.setText) continue;
        const selected = i === this.selectedIndex;
        const current = this.currentModel?.provider === item.provider && this.currentModel.id === item.id;
        k.setText(formatPickerRow(e, { selected, current, style, nameColWidth }));
      }
      // Section headers above each visible group boundary (reverse order keeps earlier splice indices stable).
      const TextCtor = kids[0]?.constructor as (new (t: string, x: number, y: number) => object) | undefined;
      if (TextCtor) {
        for (let i = end - 1; i >= start; i--) {
          const curr = groupOfItem(items[i]);
          const prev = i > 0 ? groupOfItem(items[i - 1]) : undefined;
          if (prev === curr) continue;
          if (curr === "other" && i === 0) continue;
          kids.splice(i - start, 0, new TextCtor(pickerGroupHeader(curr, style), 0, 0) as never);
        }
      }
      // Align scroll counter and drop redundant "Model Name:" prefix on the detail line.
      const counter = kids.find((c) => typeof c.text === "string" && /^\s*\(\d+\/\d+\)\s*$/.test(c.text.replace(/\x1b\[[0-9;]*m/g, "")));
      if (counter?.setText) {
        counter.setText(style("dim", `  ${this.selectedIndex + 1} / ${items.length}`));
      }
      const sel = items[this.selectedIndex];
      const e = sel && registry.get(keyOf(sel.provider, sel.id));
      const detail = kids.find((c) => c.text?.includes("Model Name:"));
      if (e && detail?.setText) {
        const rawSentence = usageSentence(e);
        const s =
          e.access === "premium_only" && rawSentence && !rawSentence.startsWith("Requires ")
            ? `Requires credits · ${rawSentence}`
            : rawSentence;
        const cp = e.checkpoint?.trim();
        const base = `${e.display_name ?? e.id}${cp ? ` (${cp})` : ""}`;
        detail.setText(s ? `  ${style("accent", base)} ${style("muted", `· ${s}`)}` : `  ${style("muted", base)}`);
      }
    }
    let cached = false;
    try {
      cached = usingCachedList?.() === true;
    } catch {
      cached = false;
    }
    if (cached) {
      const notice = style("dim", `  ${CACHED_LIST_PICKER_NOTICE}`);
      const statusChild = kids.find(
        (c) => typeof c.text === "string" && (c.text.includes("Model catalogs refreshed.") || c.text.includes("Refreshing model catalogs")),
      );
      if (statusChild?.setText) {
        statusChild.setText(notice);
      } else if (!kids.some((c) => typeof c.text === "string" && c.text.includes(CACHED_LIST_PICKER_NOTICE))) {
        const TextCtor = kids.find((c) => typeof c.setText === "function")?.constructor as
          | (new (t: string, x: number, y: number) => { text?: string; setText?(t: string): void })
          | undefined;
        if (TextCtor) kids.push(new TextCtor(notice, 0, 0));
      }
    }
  };
}
