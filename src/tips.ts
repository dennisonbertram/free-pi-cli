// One dimmed "Tip: ..." line before the TUI, on about one launch in three. The last tip shown is
// remembered in the agent dir so the same tip never appears twice in a row. Best-effort: a missing,
// corrupt or unwritable state file never blocks a launch (same posture as whats-new.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getLastTipPath } from "./paths";

export interface Tip {
  text: string;
  /** Only worth showing when a Claude Code or Codex session exists for this folder. */
  needsImportSession?: boolean;
  /** Bring your own key is hidden unless FREEPI_BYO=1: its tip shows only then. */
  needsByo?: boolean;
}

// Every command and flag named here exists: /usage, /invite, /todos, /close-other-session, /buy-credits,
// /feedback and /import are free-pi's (commands.ts, todo-tool.ts, import-handoff.ts); /model, /compact and
// /resume are pi's built-ins; -c / --continue is parsed in resume-on-launch.ts; `mcp add` in mcp-command.ts.
export const TIPS: readonly Tip[] = [
  { text: "/import brings over your Claude Code or Codex session.", needsImportSession: true },
  { text: "Resume your last session here with npx -y free-pi-cli@latest --continue." },
  { text: "/model switches models; premium ones use your allowance faster." },
  { text: "Subagents work in parallel on premium credits or an unlimited free model; /tasks shows each one live." },
  { text: "/usage shows credits left and when they refill." },
  { text: "/invite gives you and a friend +5k credits a day." },
  { text: "/todos shows the task list the agent keeps." },
  { text: "/close-other-session frees a stuck session on another machine." },
  { text: "/compact shrinks a long conversation so you can keep going." },
  { text: "/resume reopens an earlier session." },
  { text: "Start a message with ! to run a shell command right here — try !git status." },
  { text: "/buy-credits tops up when you run out for the day." },
  { text: "/feedback sends us a note about what worked and what didn't." },
  { text: "npx -y free-pi-cli mcp add connects your own MCP servers." },
  { text: "Have your own model API key? /connect lets Freepi use it.", needsByo: true },
];

const IMPORT_TIP = TIPS.findIndex((t) => t.needsImportSession);
const SHOW_ONE_IN = 3;

export function formatTip(text: string, color: boolean): string {
  const line = `Tip: ${text}`;
  return color ? `\x1b[2m${line}\x1b[0m` : line;
}

function readLast(path: string): number | undefined {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!/^\d+$/.test(raw)) return undefined;
    const n = Number(raw);
    return n < TIPS.length ? n : undefined;
  } catch {
    return undefined;
  }
}

export function maybeTip(o: {
  agentDir: string;
  /** A Claude Code or Codex session exists for this folder. */
  importAvailable: boolean;
  /** Unreviewed sessions in this folder eligible for a /dream nudge (0 or undefined = not due). */
  dreamSessionsDue?: number;
  /** Called when the dynamic /dream nudge is chosen so the caller can record the nudge timestamp. */
  onDreamNudgeShown?: () => void;
  env?: Record<string, string | undefined>;
  /** Test seam; default Math.random. */
  random?: () => number;
  color?: boolean;
}): string | undefined {
  const env = o.env ?? process.env;
  if (env.FREEPI_NO_TIPS && env.FREEPI_NO_TIPS !== "0") return undefined;
  const random = o.random ?? Math.random;
  const color = !env.NO_COLOR && (o.color ?? process.stdout.isTTY === true);

  // When this folder has enough unreviewed sessions for /dream, offer a targeted nudge
  // directly (still bounded by the caller's cooldown/backoff in dream-state.ts).
  if ((o.dreamSessionsDue ?? 0) > 0) {
    o.onDreamNudgeShown?.();
    return formatTip(
      `${o.dreamSessionsDue} sessions in this folder since last review — run /dream to tighten AGENTS.md, global memory, and skills.`,
      color,
    );
  }

  if (random() >= 1 / SHOW_ONE_IN) return undefined;

  const path = getLastTipPath(o.agentDir);
  const last = readLast(path);
  let pick: number;
  if (o.importAvailable && last !== IMPORT_TIP && random() < 0.5) {
    pick = IMPORT_TIP;
  } else {
    const pool = TIPS.map((_, i) => i).filter((i) => i !== IMPORT_TIP && i !== last && (!TIPS[i]!.needsByo || env.FREEPI_BYO === "1"));
    pick = pool[Math.floor(random() * pool.length)]!;
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(pick), "utf8");
  } catch {
    // not remembered; the worst case is a repeat
  }
  return formatTip(TIPS[pick]!.text, color);
}
