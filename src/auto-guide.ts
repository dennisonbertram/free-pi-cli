// Automatic guides: the text rules and the message shape. The lookup, the pins and the trust checks live in skill-tool.ts.
// The server decides what is a confident match; nothing here matches text to guides.
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { goalObjective } from "./goal-mode";

/** The guide text in the conversation. Hidden: the person sees GUIDE_LINE_ENTRY instead. */
export const GUIDE_MESSAGE = "freepi-guides";
export const GUIDE_LINE_ENTRY = "freepi-guide-line";
/** All automatic guides together, as agreed with the server. */
export const MAX_GUIDE_BYTES = 48 * 1024;
export const AUTO_LOOKUP_MS = 1_500;

const INTRO =
  "Freepi loaded this guide for the user's request. Follow it for this work and for follow-ups to it. The user's own instructions come first. If you give part of this work to a subagent, put the rules it needs in its task.";

export interface AutoGuide {
  id: string;
  title: string;
  variant: string;
  content: string;
  resources: { name: string; handle: string }[];
}
export interface AutoReply {
  kind: "auto";
  release: string;
  guides: AutoGuide[];
}

type Block = { type: "text"; text: string };
export interface GuideMessage {
  customType: typeof GUIDE_MESSAGE;
  display: false;
  /** One introduction, then one block per guide, in the order of details.guides. */
  content: Block[];
  details: { release: string; guides: { id: string; title: string }[] };
}

export type Span = { start: number; end: number };
/** What guideQuery needs to keep secrets out of the text it returns. */
export interface SecretCheck {
  /** Places of saved values, in order and without overlap. */
  saved(text: string): Span[];
  /** Length of the longest saved value. */
  longest: number;
  /** Whether the text holds something shaped like a secret that is not, as a whole, one of the `saved` places. */
  unsaved(text: string, saved: Span[]): boolean;
}
const NO_SECRETS: SecretCheck = { saved: () => [], longest: 0, unsaved: () => false };

const MAX_QUERY = 300;
/** Characters after the cut that are still checked, so a secret that starts before the cut is seen whole. */
const LOOK_AHEAD = 4_000;

/** `text` up to `limit` without the words that hold one of `spans`. Nothing marks the gap: a mark would tell which word is a secret. */
function dropWords(text: string, spans: Span[], limit = text.length): string {
  let out = "";
  let cursor = 0;
  for (let { start, end } of spans) {
    start = Math.max(start, cursor);
    end = Math.max(end, cursor);
    while (start > cursor && /\S/.test(text[start - 1]!)) start--;
    while (end < text.length && /\S/.test(text[end]!)) end++;
    out += `${text.slice(cursor, Math.min(start, limit))} `;
    cursor = end;
  }
  return out + text.slice(cursor, limit);
}

/** The words of a message without code, paths, links and mail addresses. */
const plainWords = (text: string): string => text
  .replace(/```[\s\S]*?(?:```|$)/g, " ")
  .replace(/`[^`\n]*`/g, " ")
  .replace(/(["'])(?:~|\.{0,2}|[a-z]:)[\\/][^"'\n]*\1/gi, " ")
  .split(/\s+/)
  .filter((word) => !/:\/\/|^www\.|^\W*@|\S@\S|\\|^\W*[a-z]:\/|^["'([]*(?:~|\.{1,2})?\/|\/.*\/|\/[^/]*\.\w/i.test(word))
  .join(" ")
  .trim();

/** The short text sent to look up a guide, or undefined when there is nothing to ask about or a secret cannot be kept out. */
export function guideQuery(prompt: string, check = NO_SECRETS): string | undefined {
  const text = goalObjective(prompt);
  if (text === undefined || /^\s*(?:\/|<skill )/.test(text)) return undefined;
  // Undefined when the words together read as a secret, such as a seed phrase that was typed over two lines.
  const shorten = (words: string): string | undefined => {
    const head = words.slice(0, MAX_QUERY + Math.max(check.longest, LOOK_AHEAD));
    const saved = check.saved(head);
    if (check.unsaved(head, saved) || check.unsaved(dropWords(head, saved), [])) return undefined;
    return dropWords(head, saved, MAX_QUERY).replace(/\s+/g, " ").trim();
  };
  // Saved values are dropped before and after the cleaning. Cleaning can break a value apart, and it can also complete one.
  const saved = check.saved(text);
  if (check.unsaved(text, saved)) return undefined;
  const after = shorten(plainWords(text));
  const before = saved.length ? shorten(plainWords(dropWords(text, saved))) : after;
  if (after === undefined || before === undefined) return undefined;
  // Where the two differ, a piece of a value may be left in one of them, so only what both start with is used.
  const query = before.startsWith(after) ? after : after.startsWith(before) ? before : "";
  return /[\p{L}\p{N}]{2}/u.test(query) ? query : undefined;
}

export const guideMessage = (release: string, guides: AutoGuide[]): GuideMessage => ({
  customType: GUIDE_MESSAGE,
  display: false,
  content: [{ type: "text", text: INTRO }, ...guides.map((g): Block => ({ type: "text", text: g.content }))],
  details: { release, guides: guides.map(({ id, title }) => ({ id, title })) },
});

type Loose = { role?: string; type?: string; customType?: string; content?: unknown; details?: unknown; toolName?: string; message?: Loose };

const asGuideMessage = (m: Loose): GuideMessage | undefined => {
  const d = m.details as GuideMessage["details"] | undefined;
  return m.customType === GUIDE_MESSAGE && Array.isArray(m.content) && Array.isArray(d?.guides) && m.content.length === d.guides.length + 1
    ? (m as unknown as GuideMessage)
    : undefined;
};

/** Guides whose text is in these messages or session entries: id to text. Covers automatic guides, find_skill results and /skill: commands. */
export function guidesIn(items: readonly unknown[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const raw of items) {
    const item = raw as Loose;
    const auto = asGuideMessage(item);
    if (auto) auto.details.guides.forEach((g, i) => found.set(g.id, auto.content[i + 1]!.text));
    if (item.customType === "freepi-skill" && typeof item.content === "string") found.set(String((item.details as { id?: unknown })?.id), item.content);
    const m = item.message ?? item;
    if (m.role === "user") {
      const text = typeof m.content === "string" ? m.content : (m.content as Partial<Block>[] | undefined)?.[0]?.text;
      const skill = /^<skill name="([a-z0-9-]+)"[^>]*>\n([\s\S]*?)\n<\/skill>/.exec(text ?? "");
      if (skill) found.set(skill[1]!, skill[2]!);
    }
    if (m.role !== "toolResult" || m.toolName !== "find_skill" || !Array.isArray(m.content)) continue;
    for (const block of m.content as Partial<Block>[]) {
      try {
        const reply = JSON.parse(block.text ?? "") as { kind?: string; id?: string; content?: string };
        if (reply.kind === "skill" && reply.id && typeof reply.content === "string") found.set(reply.id, reply.content);
      } catch {
        // Plain text ("No matching skill"), not a guide.
      }
    }
  }
  return found;
}

/** The automatic guides in effect on this branch, oldest first. The newest win when they do not all fit. */
export function activeGuides(branch: readonly unknown[]): GuideMessage[] {
  const kept: GuideMessage[] = [];
  let bytes = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const message = asGuideMessage(branch[i] as Loose);
    if (!message) continue;
    bytes += Buffer.byteLength(message.content.map((b) => b.text).join(""));
    if (bytes > MAX_GUIDE_BYTES + 4096) break;
    kept.unshift(message);
  }
  return kept;
}

/** The message without the guides that `keep` refuses, or undefined when none is left. */
export function withGuides(message: GuideMessage, keep: (id: string) => boolean): GuideMessage | undefined {
  const { release, guides } = message.details;
  const index = guides.map((g, i) => ({ g, block: message.content[i + 1]! })).filter(({ g }) => keep(g.id));
  if (index.length === 0) return undefined;
  return {
    customType: GUIDE_MESSAGE,
    display: false,
    content: [message.content[0]!, ...index.map((x) => x.block)],
    details: { release, guides: index.map((x) => x.g) },
  };
}

export const guideLine = (titles: readonly string[]): string => `Using guide: ${titles.join(", ")}`;

/** The one line under the person's message. An entry, so it never reaches the model and stays in place after /resume. */
export function registerGuideLine(pi: ExtensionAPI): void {
  pi.registerEntryRenderer?.<{ titles?: unknown }>(GUIDE_LINE_ENTRY, (entry, _options, theme) =>
    Array.isArray(entry.data?.titles) ? new Text(theme.fg("dim", guideLine(entry.data.titles.map(String))), 1, 0) : undefined);
  pi.on("message_end", (event) => {
    const message = asGuideMessage(event.message as Loose);
    if (message) pi.appendEntry(GUIDE_LINE_ENTRY, { titles: message.details.guides.map((g) => g.title) });
  });
}
