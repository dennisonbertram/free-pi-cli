import { spawn } from "node:child_process";

// pi prints its own resume hint immediately before process.exit(0) when an
// interactive session ends:
//
//   To resume this session: pi --session <id>
//
// That names `pi`, a binary free-pi-cli users do not have — they installed
// free-pi-cli (usually via npx). pi builds the command from APP_NAME, which
// only a rebranded *pi* package.json (piConfig.name) can change, and the line
// is written straight to stdout with no env-var escape hatch. It also exits
// the process immediately after, so run.ts's own correctly-branded closing
// line can be cut off before it prints.
//
// So we rewrite that one line on its way to the terminal, and leave every
// other byte untouched.

/** The literal prefix pi writes (chalk.dim wraps it, so match on the text, not the bytes). */
const RESUME_LABEL = "To resume this session:";

/**
 * The label, then any mix of ANSI escapes and whitespace (chalk closes its
 * dim styling with `[22m` between the label and the command), then the
 * `pi` command word — bounded by whitespace so a later "pi" in prose is never
 * touched.
 */
const RESUME_COMMAND_RE = /(To resume this session:(?:\u001b\[[0-9;]*m|\s)*)pi(?=\s)( --session-dir (?:'(?:[^']|'\\'')*'|\S+))?/g;

/**
 * Rewrites pi's `pi --session <id>` resume command into free-pi-cli's
 * equivalent. The command word is replaced and pi's `--session-dir <path>`
 * argument is removed: free-pi-cli rejects that flag and always derives the
 * session dir from the cwd, which is the dir pi printed. pi quotes the path
 * with single quotes (embedded `'` as `'\''`) unless it is only
 * [a-zA-Z0-9_\-./~:@] (quoteIfNeeded in pi-coding-agent's
 * dist/modes/interactive/interactive-mode.js).
 *
 * Returns the chunk unchanged when it carries no resume line, which is the
 * overwhelmingly common case (every other write passes through untouched).
 */
export function rewriteResumeLine(chunk: string): string {
  if (!chunk.includes(RESUME_LABEL)) return chunk;
  return chunk.replace(RESUME_COMMAND_RE, "$1npx -y free-pi-cli@latest");
}

/**
 * pi titles the terminal `\x1b]0;π - <cwd>\x07` (APP_TITLE is "π" unless a
 * rebranded package.json sets piConfig.name). Terminal multiplexers such as
 * herdr label the pane from that title, so rewrite the leading name.
 */
export function rewriteTerminalTitle(chunk: string): string {
  return chunk.includes("\u001b]0;π - ") ? chunk.replaceAll("\u001b]0;π - ", "\u001b]0;Freepi - ") : chunk;
}

/** The same command inside a pi notice, in backticks: "Restart with `pi --session <id>` to continue this session." */
export function rewriteResumeCommand(text: string): string {
  return text.replace(/`pi( --session-dir (?:'(?:[^']|'\\'')*'|\S+))?(?= --session )/, "`npx -y free-pi-cli@latest");
}

/** Names this process "free-pi" for `ps`, `top` and tools that read the process title. */
export function brandProcessTitle(proc: { title: string } = process): void {
  proc.title = "free-pi";
}

/**
 * herdr names a pane's agent from the foreground process, not from anything pi
 * prints (it ignores OSC 7501 `app=`; checked against herdr 0.8.2 in a real
 * pane), so a free-pi session shows as "pi". herdr's documented way to change
 * the visible name is display-only pane metadata, which does not touch the
 * pane's state or restore behaviour. No-op outside herdr; failures are ignored.
 */
export function reportHerdrDisplayName(
  env: Record<string, string | undefined> = process.env,
  run: (bin: string, args: string[]) => void = (bin, args) => {
    const child = spawn(bin, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  },
): void {
  const { HERDR_ENV, HERDR_PANE_ID, HERDR_BIN_PATH } = env;
  if (HERDR_ENV !== "1" || !HERDR_PANE_ID || !HERDR_BIN_PATH) return;
  try {
    run(HERDR_BIN_PATH, ["pane", "report-metadata", HERDR_PANE_ID, "--source", "free-pi", "--display-agent", "Freepi"]);
  } catch {}
}

/** Minimal structural slice of the stream this patches — keeps it testable without a real TTY. */
export interface WritableLike {
  write(chunk: string | Uint8Array, ...rest: unknown[]): boolean;
}

/**
 * Wraps `stream.write` so pi's resume line, and terminal title
 * are rebranded on the way out. Non-string chunks (Buffers) and every
 * chunk without one of those markers pass straight through to the original
 * write, so this cannot alter the TUI's own byte stream. Returns a function
 * that restores the original write.
 */
export function patchResumeLine(stream: WritableLike): () => void {
  const original = stream.write.bind(stream);
  stream.write = (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    if (typeof chunk !== "string") return original(chunk, ...rest);
    return original(rewriteTerminalTitle(rewriteResumeLine(chunk)).replace(/^(Launching external editor: [^\n]*\n)Pi will resume/, "$1Freepi will resume").replace(/^pi exiting due to uncaughtException:/, "Freepi exiting due to uncaughtException:"), ...rest);
  };
  return () => {
    stream.write = original;
  };
}
