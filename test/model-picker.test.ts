import { describe, expect, test } from "bun:test";
import { isTopGroup, orderPicker, usageSentence, type PickerEntry } from "../src/model-picker";

const E = (id: string, display_name: string, access?: PickerEntry["access"], usage_x?: string | null): PickerEntry => ({ id, display_name, access, usage_x });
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
