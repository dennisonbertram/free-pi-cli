// Compact accessibility / UI hierarchy parsers for iOS (AXe JSON) and Android (uiautomator XML).
// Prunes non-interactive layout wrappers and assigns 1-based numeric refs + center coordinates
// so models can tap/inspect elements by ref, id, or label instead of guessing pixel coordinates.

export interface UiElement {
  ref: number;
  role: string;
  label?: string;
  id?: string;
  value?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  interactive: boolean;
}

const MAX_ELEMENTS = 120;

const IOS_INTERACTIVE_ROLES = new Set([
  "AXButton",
  "AXTextField",
  "AXSecureTextField",
  "AXTextArea",
  "AXLink",
  "AXSwitch",
  "AXCheckBox",
  "AXRadioButton",
  "AXSlider",
  "AXTab",
  "AXCell",
  "AXMenuItem",
  "AXSegmentedControl",
  "AXSearchField",
  "AXStepper",
  "AXPopUpButton",
  "Button",
  "TextField",
  "SecureTextField",
  "Link",
  "Switch",
  "Cell",
  "Tab",
]);

function shortIosRole(raw: string): string {
  return raw.startsWith("AX") ? raw.slice(2) : raw;
}

function cleanStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\s+/g, " ").trim();
  return s ? s.slice(0, 100) : undefined;
}

interface AxeNode {
  type?: unknown;
  role?: unknown;
  AXLabel?: unknown;
  label?: unknown;
  title?: unknown;
  AXValue?: unknown;
  value?: unknown;
  AXUniqueId?: unknown;
  identifier?: unknown;
  frame?: { x?: number; y?: number; width?: number; height?: number };
  children?: AxeNode[];
}

/** Parses `axe describe-ui` JSON (root object or array of nodes) into compact `UiElement[]`. */
export function parseAxeUiTree(rawJson: string): UiElement[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const elements: UiElement[] = [];

  const visit = (node: AxeNode | null | undefined) => {
    if (!node || typeof node !== "object" || elements.length >= MAX_ELEMENTS) return;
    const rawRole = cleanStr(node.type) ?? cleanStr(node.role) ?? "Element";
    const label = cleanStr(node.AXLabel) ?? cleanStr(node.label) ?? cleanStr(node.title);
    const id = cleanStr(node.AXUniqueId) ?? cleanStr(node.identifier);
    const value = cleanStr(node.AXValue) ?? cleanStr(node.value);
    const frame = node.frame;
    const interactive = IOS_INTERACTIVE_ROLES.has(rawRole);

    if (
      frame &&
      typeof frame.x === "number" &&
      typeof frame.y === "number" &&
      typeof frame.width === "number" &&
      typeof frame.height === "number" &&
      frame.width > 0 &&
      frame.height > 0 &&
      (interactive || Boolean(label) || Boolean(id))
    ) {
      elements.push({
        ref: elements.length + 1,
        role: shortIosRole(rawRole),
        ...(label ? { label } : {}),
        ...(id ? { id } : {}),
        ...(value && value !== label ? { value } : {}),
        x: Math.round(frame.x + frame.width / 2),
        y: Math.round(frame.y + frame.height / 2),
        width: Math.round(frame.width),
        height: Math.round(frame.height),
        interactive,
      });
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };

  if (Array.isArray(parsed)) {
    for (const n of parsed) visit(n as AxeNode);
  } else {
    visit(parsed as AxeNode);
  }
  return elements;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function shortAndroidClass(cls: string): string {
  const parts = cls.split(".");
  return parts[parts.length - 1] || "View";
}

const NODE_TAG_RE = /<node\b([^>]+?)\/?>/g;
const ATTR_RE = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
const BOUNDS_RE = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/;

/** Parses `adb exec-out uiautomator dump /dev/stdout` XML into compact `UiElement[]`. */
export function parseAndroidUiTree(rawXml: string): UiElement[] {
  const endIdx = rawXml.indexOf("</hierarchy>");
  const xml = endIdx >= 0 ? rawXml.slice(0, endIdx + "</hierarchy>".length) : rawXml;
  const elements: UiElement[] = [];

  NODE_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NODE_TAG_RE.exec(xml)) !== null && elements.length < MAX_ELEMENTS) {
    const attrs: Record<string, string> = {};
    ATTR_RE.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = ATTR_RE.exec(m[1]!)) !== null) {
      attrs[am[1]!] = unescapeXml(am[2]!);
    }

    const bounds = attrs.bounds ? BOUNDS_RE.exec(attrs.bounds) : null;
    if (!bounds) continue;
    const x1 = Number(bounds[1]);
    const y1 = Number(bounds[2]);
    const x2 = Number(bounds[3]);
    const y2 = Number(bounds[4]);
    const width = x2 - x1;
    const height = y2 - y1;
    if (width <= 0 || height <= 0) continue;

    const text = cleanStr(attrs.text);
    const desc = cleanStr(attrs["content-desc"]);
    const label = text ?? desc;
    const rawId = cleanStr(attrs["resource-id"]);
    const id = rawId?.includes(":id/") ? rawId.split(":id/")[1] : rawId;
    const interactive =
      attrs.clickable === "true" ||
      attrs.focusable === "true" ||
      attrs.scrollable === "true" ||
      attrs.checkable === "true";

    if (!interactive && !label && !id) continue;

    elements.push({
      ref: elements.length + 1,
      role: shortAndroidClass(attrs.class ?? "View"),
      ...(label ? { label } : {}),
      ...(id ? { id } : {}),
      ...(desc && text && desc !== text ? { value: desc } : {}),
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
      width,
      height,
      interactive,
    });
  }
  return elements;
}

/** Formats elements as compact numbered lines for LLM context. */
export function formatUiTree(elements: readonly UiElement[]): string {
  if (elements.length === 0) return "(no visible interactive or labeled UI elements found)";
  return elements
    .map((el) => {
      const parts = [`[${el.ref}]`, el.role];
      if (el.label) parts.push(JSON.stringify(el.label));
      if (el.id) parts.push(`id=${JSON.stringify(el.id)}`);
      if (el.value) parts.push(`val=${JSON.stringify(el.value)}`);
      parts.push(`@(${el.x}, ${el.y})`);
      return parts.join(" ");
    })
    .join("\n");
}

/** Resolves a tap target by 1-based `ref`, exact `id`, or case-insensitive `label` match. */
export function resolveUiTarget(
  elements: readonly UiElement[],
  target: { ref?: number; id?: string; label?: string },
): UiElement | undefined {
  if (typeof target.ref === "number") {
    return elements.find((e) => e.ref === target.ref);
  }
  if (target.id) {
    const q = target.id.toLowerCase();
    const exact = elements.find((e) => e.id?.toLowerCase() === q);
    if (exact) return exact;
  }
  if (target.label) {
    const q = target.label.trim().toLowerCase();
    const exact = elements.find((e) => e.label?.toLowerCase() === q);
    if (exact) return exact;
    return elements.find((e) => e.label?.toLowerCase().includes(q));
  }
  return undefined;
}
