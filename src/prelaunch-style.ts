// Color for the plain pre-TUI prompts (terms, intro, folder trust).
// Same rule as login-ux.ts: color only on a TTY with NO_COLOR unset. The text itself never
// changes; these helpers only wrap it in ANSI codes.
export function colorOn(): boolean {
  return !process.env.NO_COLOR && process.stdout.isTTY === true;
}

const ACCENT = "96";
const sgr = (code: string, s: string, on: boolean) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);

export function styleHeader(on = colorOn()): string {
  return sgr(`1;${ACCENT}`, "›π free-pi", on);
}

/** "Accept? [y/N] " -> bold question, accent choices. Trailing space is kept. */
export function styleYesNo(prompt: string, on = colorOn()): string {
  return prompt.replace(/^(.*?)(\[y\/N\])(\s*)$/s, (_m, q: string, yn: string, sp: string) =>
    `${sgr("1", q, on)}${sgr(ACCENT, yn, on)}${sp}`);
}

/** Consent text, line by line. Words are untouched; with color off the output equals the input. */
export function styleConsent(text: string, on = colorOn()): string {
  if (!on) return text;
  const body = text
    .split("\n")
    .map((line, i) => {
      if (i === 0) return sgr("1", line, on);
      if (line.startsWith("Terms:")) return line.replace(/https:\/\/\S+/g, (u) => sgr(`4;${ACCENT}`, u, on));
      return sgr("2", line, on);
    })
    .join("\n");
  return `${styleHeader(on)}\n${body}`;
}

/** Intro as two lines so the command never wraps mid-word; text is the same after the break. */
export function styleIntro(text: string, on = colorOn()): string {
  const i = text.indexOf("npx ");
  if (i < 0) return text;
  return `${sgr("2", text.slice(0, i).trimEnd(), on)}\n  ${sgr(ACCENT, text.slice(i), on)}`;
}
