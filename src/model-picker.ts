// The /model picker: pi's ModelSelectorComponent with Freepi's own layout. Models sit in groups by what pays for them, cheapest
// first, with your balances on top and a plain explanation of the highlighted model beside the list (below it in a narrow terminal).
// The server decides what each model needs (`access`, `promo_until` on each /client-version model); nothing here names a model's price.
// Design: docs/artifacts/2026-12-model-picker/round-2.html.
// pi 1.2.0 (pinned) gives no hook for this, so the methods below are wrapped on the prototype, like footer-align.ts does.
import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import { getKeybindings, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isByoProvider } from "@freepi/pi-ads";
import { getAllowanceCache, type AllowanceSnapshot } from "./allowance-counter";
import { cachedModelHealth } from "./model-health-cache";

export type Access = "free_unlimited" | "free" | "premium_only";
export type PickerGroup = "free_unlimited" | "promo" | "free" | "private" | "credit_only" | "timp" | "other";
export interface PickerEntry {
  /** Catalog id. */
  id: string;
  display_name?: string;
  access?: Access;
  /** Server multiplier text, e.g. "0.2" or "8.5". */
  usage_x?: string | null;
  /** A promo makes the model free until this time (ISO); then it goes back to `promo_then`. */
  promo_until?: string;
  promo_then?: Access;
  defense?: boolean;
  /** Confidential model (encrypted to secure hardware). */
  private?: boolean;
  /** Direct trustless TIMP (Base USDC wallet, hardware-verified TEE). */
  timp?: boolean;
  /** Optional model checkpoint / snapshot label (e.g. "1214"). */
  checkpoint?: string;
  /** Cached route health. false = no healthy route right now. Absent = unknown. */
  healthy?: boolean;
  /** Listed, but the server refuses every request for it. */
  unavailable?: boolean;
  maker?: string;
  intelligence?: number;
  vision?: boolean;
  context_window?: number;
}

/** What the person can spend now. Undefined = not known (signed out, or the server has not answered): then no model is shown as locked. */
export interface PickerBalances {
  free: number;
  premium: number;
  refillAt?: Date;
  /** Owner accounts: nothing is billed, so nothing is locked. */
  unlimited?: boolean;
  /** Credits locked to one model, by model id. */
  models?: Record<string, number>;
}

export const CACHED_LIST_PICKER_NOTICE = "Using cached model list (server unreachable); prices may have changed.";

const registry = new Map<string, PickerEntry>();
const keyOf = (provider: string, id: string) => `${provider}\0${id}`;
let usingCachedList: (() => boolean) | undefined;
let defaultModelId: string | undefined;
let openBuyPage: (() => void) | undefined;
let refreshBalances: (() => Promise<void>) | undefined;
let refreshHealth: (() => Promise<void>) | undefined;

/** Registers the catalog rows the picker may show. Called at launch with each row's provider name. */
export function setPickerEntries(rows: Array<PickerEntry & { provider: string }>, opts?: { usingCachedList?: () => boolean; defaultId?: string }): void {
  registry.clear();
  for (const r of rows) registry.set(keyOf(r.provider, r.id), r);
  usingCachedList = opts?.usingCachedList;
  defaultModelId = opts?.defaultId;
}

/** What Enter does on a model you cannot use yet, and on the "Buy premium credits" row. */
export function setPickerBuyAction(open: () => void): void {
  openBuyPage = open;
}

/** Reads the balances again when the picker opens: they change outside a turn (a purchase in the browser, the daily refill). */
export function setPickerBalanceRefresh(refresh: () => Promise<void>): void {
  refreshBalances = refresh;
}

/** Refreshes cached route health when the picker opens: "no route" marks come from /client-version, which is otherwise only read at launch. */
export function setPickerHealthRefresh(refresh: () => Promise<void>): void {
  refreshHealth = refresh;
}

/** The registered catalog row for a model, if the server sent one. */
export const pickerEntry = (provider: string, id: string): PickerEntry | undefined => registry.get(keyOf(provider, id));

/** When the model's promo ends, while it runs. A list read before the end stops counting as a promo once the end has passed. */
export function promoEnd(e: Pick<PickerEntry, "promo_until"> | undefined, now = Date.now()): Date | undefined {
  const t = e?.promo_until ? Date.parse(e.promo_until) : NaN;
  return t > now ? new Date(t) : undefined;
}
/** What the model needs now. The list is read once per launch, so a promo in it can end while the session is open. */
export const accessNow = (e: Pick<PickerEntry, "access" | "promo_until" | "promo_then">, now = Date.now()): Access | undefined => (e.promo_until && !promoEnd(e, now) ? (e.promo_then ?? "premium_only") : e.access);

export function pickerGroupOf(e: PickerEntry | undefined, now = Date.now()): PickerGroup {
  if (!e) return "other";
  if (e.timp) return "timp";
  if (e.private) return "private";
  if (promoEnd(e, now)) return "promo";
  const access = accessNow(e, now);
  return access === "premium_only" ? "credit_only" : (access ?? "other");
}

const GROUPS: PickerGroup[] = ["free_unlimited", "promo", "free", "private", "credit_only", "timp", "other"];

// The server can send "<0.001"; it sorts and reads as the cheapest.
const costOf = (e: PickerEntry | undefined): number => {
  const x = Number(e?.usage_x?.replace(/^</, "") ?? NaN);
  return Number.isFinite(x) ? x : 0;
};

/** Groups by what pays, then cheapest first; at the same cost the default model first, then by name. */
export function orderPicker<T>(items: T[], entryOf: (t: T) => PickerEntry | undefined, defaultId: string | undefined): T[] {
  const now = Date.now();
  return items
    .map((item) => ({ item, e: entryOf(item) }))
    .sort(
      (a, b) =>
        GROUPS.indexOf(pickerGroupOf(a.e, now)) - GROUPS.indexOf(pickerGroupOf(b.e, now)) ||
        costOf(a.e) - costOf(b.e) ||
        Number(b.e?.id === defaultId) - Number(a.e?.id === defaultId) ||
        (a.e ? nameOf(a.e) : "").localeCompare(b.e ? nameOf(b.e) : ""),
    )
    .map((x) => x.item);
}

const LIMITED = " (limited capacity)";
/** The shown name without the parts the picker says elsewhere: the capacity note, a repeated maker, a leading emoji. */
function nameOf(e: PickerEntry): string {
  const cp = e.checkpoint?.trim();
  const base = (e.display_name ?? e.id).replace(LIMITED, "").replace(e.maker ? ` (${e.maker})` : LIMITED, "").replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, "");
  return cp && !base.includes(cp) ? `${base} (${cp})` : base;
}

/** How fast a model spends credits, in a word. Free and unlimited models spend none. */
export function spendSpeed(e: PickerEntry): "slowly" | "medium" | "fast" | undefined {
  if (!e.usage_x) return undefined;
  const x = costOf(e);
  return x <= 1 ? "slowly" : x <= 6 ? "medium" : "fast";
}

export function balancesFrom(s: AllowanceSnapshot | undefined): PickerBalances | undefined {
  if (!s || s.guest) return undefined;
  return {
    free: s.remaining + (s.regularWallet ?? 0),
    // Without credit tiers, bonus_credits is the whole wallet, purchased credit included.
    premium: s.premium ?? s.bonusCredits ?? s.boughtCredits ?? 0,
    ...(s.refillAt ? { refillAt: s.refillAt } : {}),
    ...(s.ownerUnlimited ? { unlimited: true } : {}),
    ...(s.modelCredits ? { models: s.modelCredits } : {}),
  };
}

export function canUse(e: PickerEntry | undefined, b: PickerBalances | undefined, now = Date.now()): boolean {
  if (e?.unavailable) return false;
  if (!b || b.unlimited || (e && (b.models?.[e.id] ?? 0) > 0)) return true;
  const g = pickerGroupOf(e, now);
  if (g === "free") return b.free > 0 || b.premium > 0;
  return g === "credit_only" || g === "private" ? b.premium > 0 : true;
}

// ---- drawing ----------------------------------------------------------------

const THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
type Theme = { fg(c: string, t: string): string; bg(c: string, t: string): string };
const theme = () => (globalThis as Record<symbol, Theme | undefined>)[THEME];
const fg = (c: string, t: string) => theme()?.fg(c, t) ?? t;
const italic = (t: string) => `\x1b[3m${t}\x1b[23m`;
const locked = (t: string) => fg("dim", italic(t));

const ORANGE = "warning";
const PINK = "thinkingXhigh";
const GREEN = "success";
const TEAL = "syntaxVariable";
const PURPLE = "customMessageLabel";
const LOOK: Record<PickerGroup, { color: string; icon?: string }> = {
  free_unlimited: { color: ORANGE, icon: "🔥" },
  promo: { color: PINK, icon: "🎁" },
  free: { color: GREEN },
  private: { color: TEAL, icon: "🔒" },
  credit_only: { color: PURPLE },
  timp: { color: "accent" },
  other: { color: "muted" },
};

const n = (x: number) => Math.floor(x).toLocaleString("en-US");
const clock = (d: Date) => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(d);
/** "Jan 3", or the time when it is less than a day away. */
const until = (d: Date, now: number) => (d.getTime() - now < 86_400_000 ? clock(d) : new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(d));
const backAt = (b: PickerBalances) => (b.refillAt ? clock(b.refillAt) : "midnight UTC");

export function groupHeading(g: PickerGroup, b: PickerBalances | undefined): string {
  const line = (color: string, t: string) => fg(color, `  ── ${t} ──`);
  const premium = b && !b.unlimited ? `, you have ${n(b.premium)}` : "";
  const has = !b || b.unlimited === true || b.premium > 0;
  switch (g) {
    case "free_unlimited":
      return line(ORANGE, "Free Unlimited · no credits needed");
    case "promo":
      return line(PINK, "Promo · free for a few days, no credits needed");
    case "free":
      if (!b || b.unlimited) return line(GREEN, "Free credits");
      return b.free > 0 ? line(GREEN, `Free credits · you have ${n(b.free)} today`) : line("dim", `Free credits · none left, back at ${backAt(b)}`);
    case "private":
      return line(has ? TEAL : "dim", `Private · needs premium credits${premium}`);
    case "credit_only":
      return line(has ? PURPLE : "dim", `Premium credits${premium.replace(",", " ·")}`);
    case "timp":
      return line("accent", "Direct TIMP · paid from your own USDC wallet");
    default:
      return line("dim", "Other models");
  }
}

function paidWith(e: PickerEntry | undefined, g: PickerGroup, b: PickerBalances | undefined, now: number): { text: string; color: string } {
  const color = LOOK[g].color;
  if (e?.unavailable) return { text: "Not available", color };
  if (g === "free_unlimited") return { text: "Free Unlimited", color };
  if (g === "promo") return { text: `Free until ${until(promoEnd(e, now)!, now)}`, color };
  if (g === "free") return b && !b.unlimited && b.free <= 0 && b.premium > 0 ? { text: "Premium credits", color: PURPLE } : { text: "Free credits", color };
  if (g === "private" || g === "credit_only") return { text: "Premium credits", color };
  return { text: g === "timp" ? "Your USDC wallet" : "", color };
}

export interface PickerCard {
  title: string;
  status: string;
  usable: boolean;
  body: string[];
  enter?: string;
}

const SPENDS = { slowly: " Spends them slowly.", medium: " Spends them at a medium rate.", fast: " Spends them fast." } as const;
const BUY_ENTER = "Enter: buy premium credits";

/** The explanation of one model: what it is, how good it is, what pays for it, and what Enter does. */
export function pickerCard(e: PickerEntry | undefined, b: PickerBalances | undefined, o: { name?: string; byo?: boolean; best?: number; isDefault?: boolean; now?: number } = {}): PickerCard {
  const now = o.now ?? Date.now();
  const usable = canUse(e, b, now);
  if (!e) return { title: o.name ?? "", status: "You can use this now", usable, body: [o.byo ? "Runs on your own key. Freepi does not charge for it." : ""].filter(Boolean), enter: "Enter: use this model" };
  const g = pickerGroupOf(e, now);
  const about = [
    g === "private"
      ? "Encrypted from your computer to secure hardware. No ads, no saved chats, no training on them. Replies arrive all at once."
      : g === "timp"
        ? "Runs on confidential hardware that your computer checks. Set up with /private-setup."
        : o.isDefault
          ? "The default model in Freepi."
          : e.defense
            ? "For security work, such as auditing your own code."
            : e.maker
              ? `Made by ${e.maker}.`
              : "",
    e.vision ? "Can look at images." : "",
    e.context_window ? `Holds ${e.context_window >= 1_000_000 ? `${Math.floor(e.context_window / 1_000_000)}M` : `${Math.round(e.context_window / 1000)}K`} tokens of your project at once.` : "",
  ].filter(Boolean).join(" ");
  const speed = spendSpeed(e);
  const spends = speed ? SPENDS[speed] : "";
  const busy = e.healthy === false || cachedModelHealth(e.id) === false ? " Not answering right now, so try again later." : e.display_name?.includes(LIMITED) ? " May be busy." : "";
  const wallet = b && !b.unlimited ? b : undefined;
  const pays = (() => {
    if (e.unavailable) return "Not available right now.";
    switch (g) {
      case "free_unlimited":
        return `Free with no daily limit, for a limited time.${busy}`;
      case "promo":
        return `Free until ${until(promoEnd(e, now)!, now)}.${e.promo_then === "free" ? " After that it uses your free credits." : e.promo_then === "premium_only" ? " After that it uses premium credits." : ""}${busy}`;
      case "free":
        if (wallet && wallet.free <= 0) return wallet.premium > 0 ? `Your free credits are used up, so this uses your premium credits.${spends}${busy}` : `Your free credits are used up. They come back at ${backAt(wallet)}.`;
        return `Uses your free credits.${spends}${busy}`;
      case "private":
      case "credit_only":
        if (wallet?.models?.[e.id]) return `Uses your ${n(wallet.models[e.id]!)} credits for this model first.${spends}${busy}`;
        return wallet && wallet.premium <= 0 ? `Needs premium credits. You have ${n(wallet.premium)}.` : `Uses your premium credits.${spends}${busy}`;
      default:
        return "";
    }
  })();
  return {
    title: nameOf(e),
    usable,
    status: usable ? "You can use this now" : e.unavailable ? "Not available right now" : g === "free" && b ? `Not until ${backAt(b)}` : "You need premium credits",
    body: [about, e.intelligence !== undefined && o.best !== undefined ? `Intelligence score: ${e.intelligence}. The best here is ${o.best}.` : "", pays].filter(Boolean),
    ...(usable ? { enter: "Enter: use this model" } : e.unavailable ? {} : { enter: BUY_ENTER }),
  };
}

const BUY_CARD: PickerCard = {
  title: "Premium credits",
  status: "You need premium credits",
  usable: false,
  body: ["These models only run on premium credits. Your free credits do not work on them."],
  enter: BUY_ENTER,
};

function wrap(text: string, width: number): string[] {
  const lines = [""];
  for (const word of text.split(" ")) {
    const last = lines[lines.length - 1]!;
    if (last && visibleWidth(`${last} ${word}`) > width) lines.push(word);
    else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines;
}

const fit = (t: string, w: number) => {
  const cut = visibleWidth(t) > w ? truncateToWidth(t, w, "…") : t;
  return cut + " ".repeat(Math.max(0, w - visibleWidth(cut)));
};

export interface PickerItem {
  provider: string;
  id: string;
  model: { provider?: string; id?: string; name?: string };
}
const BUY_PROVIDER = "\0buy";
// The model repeats provider and id because pi compares them with the default model.
const BUY_ITEM: PickerItem = { provider: BUY_PROVIDER, id: "buy", model: { provider: BUY_PROVIDER, id: "buy", name: "Buy premium credits" } };
const isBuy = (i: PickerItem | undefined) => i?.provider === BUY_PROVIDER;
const entryOfItem = (i: PickerItem) => registry.get(keyOf(i.provider, i.id));

export interface PickerView {
  items: PickerItem[];
  selected: number;
  balances?: PickerBalances;
  isCurrent(i: PickerItem): boolean;
  /** Drawn by pi's own input (cursor, editing). */
  searchLine: string;
  /** Rows of the terminal; the list gets shorter when they are few. */
  rows?: number;
  notices?: string[];
  /** ctrl+s is wired. */
  canSaveDefault?: boolean;
  /** Tab switches between this list and every model. */
  canSwitchScope?: boolean;
  now?: number;
}

const LIST_COLS = 65;
/** From this width on, the explanation has its own column. */
export const WIDE_COLS = 100;

/** The whole picker as terminal lines, none wider than `width`. */
export function renderPicker(v: PickerView, width: number): string[] {
  const now = v.now ?? Date.now();
  const b = v.balances;
  const wide = width >= WIDE_COLS;
  const max = wide ? 16 : 12;
  // Everything around the list: rules, balances, search, columns, footer and headings, and the explanation when it sits below.
  const visible = Math.max(5, Math.min(max, (v.rows ?? 60) - (wide ? 19 : 26)));
  const start = Math.max(0, Math.min(v.selected - Math.floor(visible / 2), v.items.length - visible));
  const end = Math.min(start + visible, v.items.length);
  const nameCols = Math.max(12, Math.min(28, width - 31));
  const groupAt = (i: number) => (isBuy(v.items[i]) ? "credit_only" : pickerGroupOf(entryOfItem(v.items[i]!), now));

  const list: Array<{ text: string; selected?: boolean }> = [{ text: fg("dim", `    ${"Model".padEnd(nameCols + 1)}${"Paid with".padEnd(17)}Spends credits`) }];
  for (let i = start; i < end; i++) {
    const item = v.items[i]!;
    const g = groupAt(i);
    if (i === start || groupAt(i - 1) !== g) list.push({ text: groupHeading(g, b) });
    const selected = i === v.selected;
    const cursor = selected ? fg("accent", "→ ") : "  ";
    if (isBuy(item)) {
      list.push({ text: `${cursor}  ${fg(selected ? "accent" : ORANGE, "+ Buy premium credits to use these")}`, selected });
      continue;
    }
    const e = entryOfItem(item);
    const ok = canUse(e, b, now);
    const icon = LOOK[g].icon;
    const name = fit(e ? nameOf(e) : (item.model.name ?? item.id), icon ? nameCols - 3 : nameCols);
    const pay = paidWith(e, g, b, now);
    const speed = g === "promo" || g === "free_unlimited" || !e || e.unavailable ? "" : (spendSpeed(e) ?? "");
    const cells = ok ? `${selected ? fg("accent", name) : name} ${fg(pay.color, pay.text.padEnd(17))}${fg("muted", speed)}` : locked(`${name} ${pay.text.padEnd(17)}${speed}`);
    list.push({ text: `${cursor}${v.isCurrent(item) ? fg("accent", "✓ ") : "  "}${icon ? `${icon} ` : ""}${cells}`, selected });
  }
  if (v.items.length === 0) list.push({ text: fg("muted", "  No matching models") });
  if (v.items.length > visible) list.push({ text: fg("dim", `  ${v.selected + 1} / ${v.items.length}`) });

  const scores = [...registry.values()].flatMap((e) => (e.intelligence === undefined ? [] : [e.intelligence]));
  const item = v.items[v.selected];
  const card = !item
    ? undefined
    : isBuy(item)
      ? BUY_CARD
      : pickerCard(entryOfItem(item), b, { name: item.model.name ?? item.id, byo: isByoProvider(item.provider), best: scores.length ? Math.max(...scores) : undefined, isDefault: item.id === defaultModelId, now });

  const body: string[] = [];
  if (wide) {
    const cols = Math.min(width - LIST_COLS - 2, 60);
    const side = card
      ? [
          fg(card.usable ? "text" : "dim", card.title),
          fg(card.usable ? GREEN : ORANGE, card.status),
          "",
          ...card.body.flatMap((p) => [...wrap(p, cols).map((l) => fg("muted", l)), ""]),
          ...(card.enter ? [fg("accent", card.enter)] : []),
        ]
      : [];
    // A steady height, so the picker does not jump as headings scroll in and out.
    for (let i = 0; i < Math.max(list.length, side.length, visible + 6); i++) {
      const left = fit(list[i]?.text ?? "", LIST_COLS);
      body.push(`${list[i]?.selected ? (theme()?.bg("selectedBg", left) ?? left) : left}${fg("dim", "│ ")}${side[i] ?? ""}`);
    }
  } else {
    for (const l of list) {
      const text = fit(l.text, width);
      body.push(l.selected ? (theme()?.bg("selectedBg", text) ?? text) : text);
    }
    if (card) {
      body.push("", `  ${fg(card.usable ? "text" : "dim", card.title)}`);
      body.push(...card.body.flatMap((p) => wrap(p, width - 4)).map((l) => `  ${fg("muted", l)}`));
      if (card.enter) body.push(`  ${fg("accent", card.enter)}`);
    }
  }

  const rule = fg("dim", "─".repeat(width));
  const top = balanceLine(b, width, [...registry.values()].some((e) => pickerGroupOf(e, now) === "free_unlimited"));
  const footer = `  ↑↓ move · enter choose${v.canSaveDefault ? " · ctrl+s set as default" : ""}${v.canSwitchScope ? " · tab all models" : ""} · esc cancel`;
  return [rule, ...(top ? [top, rule] : []), v.searchLine, "", ...body, "", ...(v.notices ?? []).map((t) => `  ${t}`), fg("dim", footer), rule].map((l) =>
    visibleWidth(l) > width ? truncateToWidth(l, width, "…") : l,
  );
}

function balanceLine(b: PickerBalances | undefined, width: number, unlimitedOn: boolean): string {
  const build = (freeLabel: string, premiumLabel: string, sep: string) =>
    `  ${[
      ...(unlimitedOn ? [`🔥 ${fg(ORANGE, "Free Unlimited: on")}`] : []),
      ...(b && !b.unlimited
        ? [`${fg("muted", freeLabel)}${fg(b.free > 0 ? GREEN : ORANGE, n(b.free))}`, `${fg("muted", premiumLabel)}${fg(b.premium > 0 ? PURPLE : "muted", n(b.premium))}`]
        : []),
    ].join(fg("dim", sep))}`;
  if (!unlimitedOn && (!b || b.unlimited)) return "";
  const full = build("Free credits today: ", "Premium credits: ", width >= WIDE_COLS ? "   │   " : " │ ");
  return visibleWidth(full) <= width ? full : build("Free: ", "Premium: ", " │ ");
}

// ---- pi wiring --------------------------------------------------------------

type Sel = {
  filteredModels: PickerItem[];
  activeModels: PickerItem[];
  allModels: PickerItem[];
  scopedModelItems: PickerItem[];
  selectedIndex: number;
  errorMessage?: string;
  searchInput: { getValue(): string; render(w: number): string[] };
  tui?: { terminal?: { rows?: number }; requestRender?(): void };
  currentModel?: { provider: string; id: string };
  onSelectAsDefaultCallback?: unknown;
  onCancelCallback(): void;
  dispose(): void;
  updateList(): void;
  filterModels(q: string): void;
  handleInput(key: string): void;
  render(width: number): string[];
};

/** The list order this picker last built, its search text, and the highlighted row: pi rebuilds the list after a refresh and forgets both. */
const arranged = new WeakMap<Sel, { list: PickerItem[]; query: string; key?: string }>();
const itemKey = (i: PickerItem | undefined) => i && keyOf(i.provider, i.id);
const ours = (s: Sel) => s.activeModels.some((i) => entryOfItem(i)?.access);

function arrange(s: Sel): void {
  const query = s.searchInput.getValue().trim();
  const last = arranged.get(s);
  const keep = query ? (last?.query === query ? last.key : undefined) : (last?.key ?? itemKey(s.filteredModels[s.selectedIndex]));
  const found = s.filteredModels.filter((i) => !isBuy(i));
  // Without a search: cheapest first. With one: pi's match order, and the group with the best match first, because pi also returns loose matches.
  const groupOf = (i: PickerItem) => pickerGroupOf(entryOfItem(i));
  const sorted = query ? [...new Set(found.map(groupOf))].flatMap((g) => found.filter((i) => groupOf(i) === g)) : orderPicker(found, entryOfItem, defaultModelId);
  const b = balancesFrom(getAllowanceCache());
  const at = sorted.findIndex((i) => pickerGroupOf(entryOfItem(i)) === "credit_only");
  const list = at >= 0 && b && !b.unlimited && b.premium <= 0 ? [...sorted.slice(0, at), BUY_ITEM, ...sorted.slice(at)] : sorted;
  const kept = keep === undefined ? -1 : list.findIndex((i) => itemKey(i) === keep);
  s.filteredModels = list;
  s.selectedIndex = kept >= 0 ? kept : Math.max(0, list.findIndex((i) => !isBuy(i)));
  arranged.set(s, { list, query, key: itemKey(list[s.selectedIndex]) });
}

let wrapped: Sel["updateList"] | undefined;
/** Wraps pi's picker once. With no `access` values from the server (older server) it stays pi's own. */
export function installModelPicker(): void {
  const P = ModelSelectorComponent.prototype as unknown as Sel;
  if (wrapped && P.updateList === wrapped) return;
  const origUpdate = P.updateList;
  const origFilter = P.filterModels;
  const origInput = P.handleInput;
  const origRender = P.render;

  P.filterModels = function (this: Sel, q: string) {
    origFilter.call(this, q);
    const query = q.trim().toLowerCase();
    if (!query || !ours(this)) return;
    // "google" finds Google's models: pi searches ids and names only.
    const made = this.activeModels.filter((i) => entryOfItem(i)?.maker?.toLowerCase().includes(query) && !this.filteredModels.includes(i));
    if (made.length === 0) return;
    this.filteredModels = [...this.filteredModels, ...made];
    this.updateList();
  };

  P.updateList = wrapped = function (this: Sel) {
    if (ours(this)) {
      const last = arranged.get(this);
      if (last?.list === this.filteredModels) last.key = itemKey(this.filteredModels[this.selectedIndex]);
      else arrange(this);
      if (!last) {
        void Promise.allSettled([refreshBalances?.(), refreshHealth?.()]).then(() => {
          const state = arranged.get(this);
          if (!state) return;
          state.list = []; // new balances/health: rebuild (the buy row comes or goes, route marks update) on the same highlighted row
          this.updateList();
          this.tui?.requestRender?.();
        });
      }
    }
    origUpdate.call(this);
  };

  P.handleInput = function (this: Sel, key: string) {
    const kb = getKeybindings();
    const item = this.filteredModels[this.selectedIndex];
    if (item && ours(this) && (kb.matches(key, "tui.select.confirm") || kb.matches(key, "app.models.save" as never))) {
      const e = entryOfItem(item);
      if (e?.unavailable) return;
      if (isBuy(item) || !canUse(e, balancesFrom(getAllowanceCache()))) {
        this.dispose();
        this.onCancelCallback();
        openBuyPage?.();
        return;
      }
    }
    origInput.call(this, key);
  };

  P.render = function (this: Sel, width: number) {
    if (!ours(this)) return origRender.call(this, width);
    let cached = false;
    try {
      cached = usingCachedList?.() === true;
    } catch {
      // A failed check only drops the notice.
    }
    const typed = this.searchInput.render(width)[0] ?? "";
    return renderPicker(
      {
        items: this.filteredModels,
        selected: this.selectedIndex,
        balances: balancesFrom(getAllowanceCache()),
        isCurrent: (i) => this.currentModel?.provider === i.provider && this.currentModel.id === i.id,
        searchLine: this.searchInput.getValue() ? typed : `${typed.trimEnd()}${fg("dim", "type to search")}`,
        rows: this.tui?.terminal?.rows,
        notices: [...(this.errorMessage ? this.errorMessage.split("\n").map((l) => fg("error", l)) : []), ...(cached ? [fg("dim", CACHED_LIST_PICKER_NOTICE)] : [])],
        canSaveDefault: Boolean(this.onSelectAsDefaultCallback),
        canSwitchScope: this.scopedModelItems.length > 0 && this.activeModels === this.scopedModelItems && this.allModels.length > this.scopedModelItems.length,
      },
      width,
    );
  };
}
