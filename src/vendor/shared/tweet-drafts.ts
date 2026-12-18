import type { ToolTweetDraft } from "./api";

/** Formats ranked tweet drafts into concise, readable text for MCP clients and CLI agents. */
export function formatTweetDraftsText(drafts: ToolTweetDraft[]): string {
  return drafts
    .map((d, i) => {
      const pct = Math.round(d.human_score * 100);
      const gate = d.gate_score >= 1.0 ? "clean" : `warn(${d.violations.join(", ") || "soft"})`;
      const logic =
        d.logic_ok === null
          ? "unchecked"
          : d.logic_ok && d.logic_faithful
            ? "ok"
            : "flagged";
      return `Option ${i + 1} (human: ${pct}%, gate: ${gate}, logic: ${logic}):\n${d.text}`;
    })
    .join("\n\n---\n\n");
}
