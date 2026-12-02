// #1958: /copy-code — copy a fenced code block's exact contents to the clipboard.
// The text comes from the raw message on the session branch, not the rendered
// transcript, so no borders, padding or wrapped lines leak into the copy.
// Named copy-code because /copy is a pi built-in (copies the whole last message).
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { Marked } from "@earendil-works/pi-tui";

export interface CopyCodeContext {
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
  sessionManager: { getBranch(): unknown[] };
  isIdle(): boolean;
}

const marked = new Marked();

/** Contents of every fenced code block in assistant text, oldest first. */
export function extractCodeBlocks(branch: readonly unknown[]): string[] {
  const blocks: string[] = [];
  for (const entry of branch) {
    const e = entry as { type?: string; message?: { role?: string; content?: unknown } };
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    for (const text of textParts(e.message.content)) {
      blocks.push(...fencedBlocks(text));
    }
  }
  return blocks;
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
  tokens?: MarkedToken[];
  items?: { tokens?: MarkedToken[] }[];
}

// CommonMark fences allow up to three leading spaces; an indented code block's
// raw starts with four, so this check also keeps those out.
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/** Fenced code blocks in one message, via marked — the lexer pi-tui renders with. */
function fencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const visit = (token: MarkedToken): void => {
    if (token.type === "code") {
      if (token.raw !== undefined && FENCE_RE.test(token.raw) && token.text !== undefined) blocks.push(token.text);
      return;
    }
    if (Array.isArray(token.tokens)) token.tokens.forEach(visit);
    if (Array.isArray(token.items)) for (const item of token.items) (item.tokens ?? []).forEach(visit);
  };
  (marked.lexer(text.replace(/\r\n?/g, "\n")) as MarkedToken[]).forEach(visit);
  return blocks;
}

/** /copy-code [N]: N counts back from the newest block (1 = most recent). Never throws. */
export async function copyCode(
  args: string,
  ctx: CopyCodeContext,
  copy: (text: string) => Promise<void> = copyToClipboard,
): Promise<void> {
  if (!ctx.isIdle()) {
    ctx.ui.notify("Wait for the reply to finish, then run /copy-code again.", "info");
    return;
  }
  const blocks = extractCodeBlocks(ctx.sessionManager.getBranch());
  if (blocks.length === 0) {
    ctx.ui.notify("No code blocks in this conversation yet.", "info");
    return;
  }
  const arg = args.trim();
  let index = blocks.length - 1;
  if (arg) {
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > blocks.length) {
      ctx.ui.notify(`Usage: /copy-code [N] — N picks the block, counting back from the newest (1–${blocks.length}).`, "info");
      return;
    }
    index = blocks.length - n;
  }
  try {
    await copy(blocks[index]!);
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim() || "unknown error";
    ctx.ui.notify(`Couldn't copy to the clipboard: ${reason}`, "error");
    return;
  }
  ctx.ui.notify(`Copied ${arg ? `code block ${arg}` : "the latest code block"} to the clipboard.`, "info");
}
