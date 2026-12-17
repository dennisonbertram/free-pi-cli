// The /model picker (pi's ModelSelectorComponent), reworked for free-pi: free-allowance models on top with a fire emoji, a
// divider, then everything else; rows show the display name and an access label instead of the catalog id and provider tag.
// The server decides which model is free (`access` on each /client-version model); nothing here names a model.
// pi 1.2.0 (pinned) gives no hook for this, so the three methods below are wrapped on the prototype, like footer-align.ts does.
import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent";

export type Access = "free_unlimited" | "free" | "premium_only";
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

/** True for the models that sit above the divider. */
export const isTopGroup = (e: PickerEntry | undefined): boolean => e?.access === "free_unlimited" || e?.access === "free";

/** Top group first (default model, then alphabetical by shown name), then the rest alphabetical by shown name. */
export function orderPicker<T>(items: T[], entryOf: (t: T) => PickerEntry | undefined, defaultId: string | undefined): T[] {
  const nameOf = (t: T) => entryOf(t)?.display_name ?? entryOf(t)?.id ?? "";
  const alpha = (a: T, b: T) => nameOf(a).localeCompare(nameOf(b));
  const top = items.filter((t) => isTopGroup(entryOf(t))).sort((a, b) => Number(entryOf(b)?.id === defaultId) - Number(entryOf(a)?.id === defaultId) || alpha(a, b));
  const rest = items.filter((t) => !isTopGroup(entryOf(t))).sort(alpha);
  return [...top, ...rest];
}

// The server can send "<0.001"; anything that is not a plain number is shown as sent.
const num = (x: string) => (Number.isFinite(Number(x)) ? String(Number(x)) : x);

/** The detail-line sentence for the multiplier; undefined when the server sent none. */
export function usageSentence(e: PickerEntry): string | undefined {
  if (e.access === "free_unlimited") return "Free; keeps working on spare capacity after your daily credits run out";
  const x = e.usage_x == null ? NaN : Number(e.usage_x);
  if (!Number.isFinite(x) || x <= 0) return e.usage_x?.startsWith("<") ? `Uses ${e.usage_x}x the credits, so your credits last longer` : undefined;
  if (x >= 0.95 && x <= 1.05) return "Uses the standard amount of credits";
  return x < 1 ? `Uses ${num(e.usage_x!)}x the credits, so your credits last longer` : `Uses ${num(e.usage_x!)}x the credits, so it costs more`;
}

const LABEL: Record<Access, [string, string]> = {
  free_unlimited: ["Free Unlimited - limited time", "warning"],
  free: ["Free", "success"],
  premium_only: ["Premium Credits Only", "dim"],
};

const identityStyle = (_c: string, t: string) => t;

/** Formats one row of the /model picker, preserving identical output when `checkpoint` is absent. */
export function formatPickerRow(
  e: PickerEntry,
  opts: { selected: boolean; current: boolean; style?: (c: string, t: string) => string },
): string {
  const style = opts.style ?? identityStyle;
  const name = `${isTopGroup(e) ? "🔥 " : ""}${e.display_name ?? e.id}`;
  const cp = e.checkpoint?.trim();
  const checkpoint = cp ? ` ${style("muted", `(${cp})`)}` : "";
  const [label, color] = e.access ? LABEL[e.access] : ["", "dim"];
  const x = e.access !== "free_unlimited" && e.usage_x ? ` ${e.usage_x.startsWith("<") ? "" : "~"}${num(e.usage_x)}x` : "";
  const tag = e.access ? ` ${style(color, `[${label}]${x}`)}` : "";
  const defense = e.defense ? ` ${style("muted", "[defense]")}` : "";
  return `${opts.selected ? style("accent", "→ ") : "  "}${opts.current ? style("accent", "✓ ") : "  "}${opts.selected ? style("accent", name) : name}${checkpoint}${tag}${defense}`;
}

/** Formats the `Model Name:` detail line; returns undefined when neither usage sentence nor checkpoint is present. */
export function formatPickerDetail(
  e: PickerEntry,
  style: (c: string, t: string) => string = identityStyle,
): string | undefined {
  const s = usageSentence(e);
  const cp = e.checkpoint?.trim();
  if (!s && !cp) return undefined;
  const base = `${e.display_name ?? e.id}${cp ? ` (${cp})` : ""}`;
  return style("muted", s ? `  Model Name: ${base} · ${s}` : `  Model Name: ${base}`);
}

type Item = { provider: string; id: string; model: { name?: string } };
type Sel = {
  filteredModels: Item[];
  selectedIndex: number;
  listContainer: { children: Array<{ text?: string; setText?(t: string): void }> };
  updateList(): void;
  filterModels(q: string): void;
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

  P.filterModels = function (this: Sel, q: string) {
    origFilter.call(this, q);
    // Same grouping among matches: stable partition keeps pi's match ranking inside each group.
    const top = (i: Item) => isTopGroup(registry.get(keyOf(i.provider, i.id)));
    this.filteredModels = [...this.filteredModels.filter(top), ...this.filteredModels.filter((i) => !top(i))];
    this.updateList();
  };

  P.updateList = function (this: Sel) {
    origUpdate.call(this);
    const items = this.filteredModels;
    const kids = this.listContainer.children;
    if (items.some((i) => registry.get(keyOf(i.provider, i.id))?.access)) {
      const maxVisible = 10;
      const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), items.length - maxVisible));
      const end = Math.min(start + maxVisible, items.length);
      for (let i = start; i < end; i++) {
        const item = items[i]!;
        const e = registry.get(keyOf(item.provider, item.id));
        const k = kids[i - start];
        if (!e || !k?.setText) continue;
        const selected = i === this.selectedIndex;
        const current = this.currentModel?.provider === item.provider && this.currentModel.id === item.id;
        k.setText(formatPickerRow(e, { selected, current, style }));
      }
      // Divider where the top group ends. It is drawn, not a row of the list, so arrow keys never land on it.
      const b = items.findIndex((i) => !isTopGroup(registry.get(keyOf(i.provider, i.id))));
      if (b > 0 && b >= start && b < end) {
        const divider = new (kids[0]!.constructor as new (t: string, x: number, y: number) => object)(style("dim", "  ──────────"), 0, 0);
        kids.splice(b - start, 0, divider as never);
      }
      // Detail line: the plain-words usage sentence (and optional checkpoint) after the model name.
      const sel = items[this.selectedIndex];
      const e = sel && registry.get(keyOf(sel.provider, sel.id));
      const detailText = e && formatPickerDetail(e, style);
      const detail = kids.find((c) => c.text?.includes("Model Name:"));
      if (detailText && detail?.setText) detail.setText(detailText);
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
