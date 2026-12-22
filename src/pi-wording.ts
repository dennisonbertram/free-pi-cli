// The pi SDK prints its own name, docs links and commands ("Restart pi", "run `pi -r`", pi.dev links). Freepi users have
// no `pi` binary and only know Freepi, so those texts are reworded here. Only pi's own sentences are matched, never model,
// project or provider text, which may mention pi legitimately.
import { basename } from "node:path";
import { rewriteResumeCommand } from "./resume-line";

const REWORDS: [RegExp, string][] = [
  [/^pi crashed on /, "Freepi crashed on "],
  [/^pi was updated to \S+ while this session was running \([^)]*\)/, "Freepi was updated while this session was running"],
  [/^The pi installation this session/, "The Freepi installation this session"],
  [/\b([Rr])estart pi(?=\.| for this to take effect)/, "$1estart Freepi"],
  [/\bPi works best with csi-u\b/, "Freepi works best with csi-u"],
  [/looks like a pi bug/, "looks like a Freepi bug"],
  [/instead of Pi's drawn cursor/, "instead of Freepi's drawn cursor"],
  // The preview is a pi.dev page; the gist line under it is the user's own link.
  [/^Share URL: [^\n]*pi\.dev\/session\/[^\n]*\n/, ""],
];

export function rewordPiText(text: string): string {
  return rewriteResumeCommand(REWORDS.reduce((t, [from, to]) => t.replace(from, to), text));
}

type SettingItem = { description?: string };
type Mode = {
  showWarning?: (msg: string) => void;
  showStatus?: (msg: string) => void;
  crashReportInstructions?: () => string;
  getCrashExtensionHint?: (error: unknown) => string | undefined;
  handleChangelogCommand?: () => void;
  handleExportCommand?: (text: string) => Promise<void>;
  showSettingsSelector?: () => void;
  editorContainer?: { children?: { getSettingsList?: () => { items?: SettingItem[] } }[] };
  session?: { sessionFile?: string; prompt(text: string): Promise<void> };
};

export function installPiWording(mode: object): void {
  const m = mode as Mode;
  for (const name of ["showWarning", "showStatus"] as const) {
    const orig = m[name]?.bind(m);
    if (orig) m[name] = (msg) => orig(typeof msg === "string" ? rewordPiText(msg) : msg);
  }
  // pi's text names `pi -r`, `pi -ne` and `pi config`; Freepi has none of them.
  m.crashReportInstructions = () => "To report this crash: run `npx -y free-pi-cli@latest --continue`, then /bug. The crash details are attached automatically.";
  const hint = m.getCrashExtensionHint?.bind(m);
  if (hint) m.getCrashExtensionHint = (error) => hint(error)?.replace(/ Try disabling .*$/s, "");
  // pi's /changelog lists pi's own releases; ours is /whats-new.
  m.handleChangelogCommand = () => void m.session?.prompt("/whats-new");
  const exportSession = m.handleExportCommand?.bind(m);
  if (exportSession) {
    m.handleExportCommand = (text) => {
      const file = m.session?.sessionFile;
      return exportSession(text.trim() === "/export" && file ? `/export "freepi-session-${basename(file, ".jsonl")}.html"` : text);
    };
  }
  const settings = m.showSettingsSelector?.bind(m);
  if (settings) {
    m.showSettingsSelector = () => {
      settings();
      for (const child of m.editorContainer?.children ?? []) {
        for (const item of child.getSettingsList?.().items ?? []) if (item.description) item.description = rewordPiText(item.description);
      }
    };
  }
}
