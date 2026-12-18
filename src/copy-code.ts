// #1958: /copy-code & one-keystroke shortcut — copy a fenced code block's exact contents to the clipboard.
// The text comes from the raw message on the session branch, not the rendered
// transcript, so no borders, padding, ANSI codes or wrapped lines leak into the copy.
// Named copy-code because /copy is a pi built-in (copies the whole last message).
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { Marked } from "@earendil-works/pi-tui";

export interface CopyCodeContext {
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    select?(title: string, options: string[]): Promise<string | undefined>;
  };
  sessionManager: { getBranch(): unknown[] };
  isIdle(): boolean;
}

export interface CodeBlockInfo {
  code: string;
  lang: string;
  lineCount: number;
  preview: string;
}

const marked = new Marked();

function summarizePreview(code: string): string {
  const first = code
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!first) return "(empty)";
  return first.length > 48 ? `${first.slice(0, 45)}...` : first;
}

/** Fenced code blocks with language, line count, and first-line preview, oldest first. */
export function extractCodeBlocksWithMeta(branch: readonly unknown[]): CodeBlockInfo[] {
  const blocks: CodeBlockInfo[] = [];
  for (const entry of branch) {
    const e = entry as { type?: string; message?: { role?: string; content?: unknown } };
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    for (const text of textParts(e.message.content)) {
      blocks.push(...fencedBlocks(text));
    }
  }
  return blocks;
}

/** Contents of every fenced code block in assistant text, oldest first. */
export function extractCodeBlocks(branch: readonly unknown[]): string[] {
  return extractCodeBlocksWithMeta(branch).map((b) => b.code);
}

function textParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const p = part as { type?: string; text?: unknown } | null;
    return p && p.type === "text" && typeof p.text === "string" ? [p.text] : [];
  });
}

interface MarkedToken {
  type: string;
  raw?: string;
  text?: string;
  lang?: string;
  tokens?: MarkedToken[];
  items?: { tokens?: MarkedToken[] }[];
}

// CommonMark fences allow up to three leading spaces; an indented code block's
// raw starts with four, so this check also keeps those out.
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/** Fenced code blocks in one message, via marked — the lexer pi-tui renders with. */
function fencedBlocks(text: string): CodeBlockInfo[] {
  const blocks: CodeBlockInfo[] = [];
  const visit = (token: MarkedToken): void => {
    if (token.type === "code") {
      if (token.raw !== undefined && FENCE_RE.test(token.raw) && token.text !== undefined) {
        const code = token.text;
        const lang = (token.lang ?? "").trim().split(/\s+/)[0] ?? "";
        const lineCount = code === "" ? 0 : code.split("\n").length;
        blocks.push({ code, lang, lineCount, preview: summarizePreview(code) });
      }
      return;
    }
    if (Array.isArray(token.tokens)) token.tokens.forEach(visit);
    if (Array.isArray(token.items)) for (const item of token.items) (item.tokens ?? []).forEach(visit);
  };
  (marked.lexer(text.replace(/\r\n?/g, "\n")) as MarkedToken[]).forEach(visit);
  return blocks;
}

/** Formats one picker row for a fenced code block (1 = newest). */
export function formatCodeBlockOption(block: CodeBlockInfo, indexFromNewest: number): string {
  const linesLabel = block.lineCount === 1 ? "1 line" : `${block.lineCount} lines`;
  const tag = block.lang ? `${block.lang} (${linesLabel})` : linesLabel;
  return `#${indexFromNewest} · ${tag} — ${block.preview}`;
}

/** /copy-code [N|pick]: N counts back from the newest block (1 = most recent); `pick` opens a selector. Never throws. */
export async function copyCode(
  args: string,
  ctx: CopyCodeContext,
  copy: (text: string) => Promise<void> = copyToClipboard,
): Promise<void> {
  if (!ctx.isIdle()) {
    ctx.ui.notify("Wait for the reply to finish, then run /copy-code again.", "info");
    return;
  }
  const blocks = extractCodeBlocksWithMeta(ctx.sessionManager.getBranch());
  if (blocks.length === 0) {
    ctx.ui.notify("No code blocks in this conversation yet.", "info");
    return;
  }
  const arg = args.trim();
  const low = arg.toLowerCase();
  let chosenNumber: number | undefined;
  let index = blocks.length - 1;

  if (low === "pick" || low === "list") {
    if (blocks.length === 1) {
      index = 0;
    } else if (typeof ctx.ui.select === "function") {
      const options = blocks
        .slice()
        .reverse()
        .map((block, i) => formatCodeBlockOption(block, i + 1));
      const picked = await ctx.ui.select("Copy fenced code block", options);
      if (!picked) return;
      const match = /^#(\d+)\b/.exec(picked);
      const n = match ? Number(match[1]) : 1;
      if (!Number.isInteger(n) || n < 1 || n > blocks.length) return;
      chosenNumber = n;
      index = blocks.length - n;
    } else {
      const previewList = blocks
        .slice()
        .reverse()
        .slice(0, 10)
        .map((block, i) => formatCodeBlockOption(block, i + 1))
        .join("\n");
      ctx.ui.notify(`${previewList}\nRun /copy-code N (1–${blocks.length}) to copy one.`, "info");
      return;
    }
  } else if (arg) {
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > blocks.length) {
      ctx.ui.notify(`Usage: /copy-code [N|pick] — N picks the block, counting back from the newest (1–${blocks.length}).`, "info");
      return;
    }
    chosenNumber = n;
    index = blocks.length - n;
  }

  const chosen = blocks[index]!;
  try {
    await copy(chosen.code);
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim() || "unknown error";
    ctx.ui.notify(`Couldn't copy to the clipboard: ${reason}`, "error");
    return;
  }
  const linesLabel = chosen.lineCount === 1 ? "1 line" : `${chosen.lineCount} lines`;
  const detail = [chosen.lang || undefined, linesLabel].filter(Boolean).join(", ");
  const targetLabel = chosenNumber !== undefined ? `code block ${chosenNumber}` : "the latest code block";
  ctx.ui.notify(`Copied ${targetLabel} (${detail}) to the clipboard.`, "info");
}
