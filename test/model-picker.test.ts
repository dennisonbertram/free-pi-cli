import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatPickerDetail, formatPickerRow, isTopGroup, orderPicker, usageSentence, type PickerEntry } from "../src/model-picker";

const E = (id: string, display_name: string, access?: PickerEntry["access"], usage_x?: string | null, checkpoint?: string): PickerEntry => ({
  id,
  display_name,
  access,
  usage_x,
  ...(checkpoint !== undefined ? { checkpoint } : {}),
});
const rows = [E("z", "Zed", "premium_only"), E("b", "Beta", "free"), E("d", "Dflt", "free"), E("a", "Alpha", "premium_only"), E("p", "Part", "free_unlimited")];
const order = (r: PickerEntry[], def?: string) => orderPicker(r, (x) => x, def).map((x) => x.id);

describe("model picker order", () => {
  test("free kinds on top (default first, then alphabetical), rest alphabetical", () => {
    expect(order(rows, "d")).toEqual(["d", "b", "p", "a", "z"]);
    expect(isTopGroup(rows[0])).toBe(false);
  });
  test("sorts by shown name, not id", () => {
    expect(order([E("zz", "Apple", "premium_only"), E("aa", "Banana", "premium_only")])).toEqual(["zz", "aa"]);
  });
});

describe("usage sentence", () => {
  test("below, above, about 1, unlimited, unknown", () => {
    expect(usageSentence(E("a", "A", "free", "0.2"))).toBe("Uses 0.2x the credits, so your credits last longer");
    expect(usageSentence(E("a", "A", "premium_only", ".2"))).toBe("Uses 0.2x the credits, so your credits last longer");
    expect(usageSentence(E("a", "A", "premium_only", "8.5"))).toBe("Uses 8.5x the credits, so it costs more");
    expect(usageSentence(E("a", "A", "free", "1"))).toBe("Uses the standard amount of credits");
    expect(usageSentence(E("a", "A", "free_unlimited", null))).toBe("Free; keeps working on spare capacity after your daily credits run out");
    expect(usageSentence(E("a", "A", "free", null))).toBeUndefined();
  });
});

test("tiny multiplier from the server is shown as sent", () => {
  expect(usageSentence(E("a", "A", "premium_only", "<0.001"))).toBe("Uses <0.001x the credits, so your credits last longer");
});

describe("checkpoint label display (#2726)", () => {
  test("renders row and detail identically when checkpoint is absent or blank", () => {
    const plain = E("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "free_unlimited", null);
    const blank = E("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "free_unlimited", null, "  ");
    expect(formatPickerRow(plain, { selected: true, current: true })).toBe(
      "→ ✓ 🔥 DeepSeek V4.1 Flash [Free Unlimited - limited time]",
    );
    expect(formatPickerRow(blank, { selected: true, current: true })).toBe(
      formatPickerRow(plain, { selected: true, current: true }),
    );
    expect(formatPickerDetail(plain)).toBe(
      "  Model Name: DeepSeek V4.1 Flash · Free; keeps working on spare capacity after your daily credits run out",
    );
    expect(formatPickerDetail(blank)).toBe(formatPickerDetail(plain));
  });

  test("shows optional checkpoint label in row and detail when server sends it", () => {
    const withCp = E("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "free_unlimited", null, "1214");
    expect(formatPickerRow(withCp, { selected: false, current: false })).toBe(
      "    🔥 DeepSeek V4.1 Flash (1214) [Free Unlimited - limited time]",
    );
    expect(formatPickerDetail(withCp)).toBe(
      "  Model Name: DeepSeek V4.1 Flash (1214) · Free; keeps working on spare capacity after your daily credits run out",
    );
    const withoutUsage = E("custom", "Custom", "free", null, "2025-12-14");
    expect(formatPickerDetail(withoutUsage)).toBe("  Model Name: Custom (2025-12-14)");
  });
});

describe("column-aligned /model picker rows", () => {
  test("aligns access badges and multipliers into uniform columns across emoji and plain names", () => {
    const a = formatPickerRow(E("a", "DeepSeek V4.1 Flash", "free_unlimited", null), { selected: true, current: false, nameColWidth: 26 });
    const b = formatPickerRow(E("b", "Hy4 Flash", "free", "0.2"), { selected: false, current: true, nameColWidth: 26 });
    const c = formatPickerRow(E("c", "✨ Qwen 4 35B A3B", "premium_only", "0.3"), { selected: false, current: false, nameColWidth: 26 });
    expect(a).toContain("Free Unlimited · limited time");
    expect(b).toContain("Free");
    expect(b).toContain("~0.2x");
    expect(c).toContain("Premium");
    expect(c).toContain("~0.3x");
    // Multipliers align at the exact same visual terminal column between free (🔥) and premium (✨) rows
    expect(visibleWidth(b.slice(0, b.indexOf("~0.2x")))).toBe(visibleWidth(c.slice(0, c.indexOf("~0.3x"))));
  });
});
