// Models sometimes call bash with `cmd` or read with `file`/`file_path`, which
// pi rejects as a validation error and costs a wasted turn. Re-register those
// two built-ins (same definitions, same names) with a prepareArguments that
// renames the alias when the real key is missing. Nothing else changes.
//
// cwd: the built-in tools run in `ctx.cwd || cwd` (pi bash.js:174, read.js:73),
// so the session's cwd wins; the process cwd is only pi's own fallback.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  createLocalPowerShellOperations,
  createReadToolDefinition,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import type { ShellSandbox } from "./shell-sandbox";
import { detectShell, type ShellKind } from "./windows-shell";

/** Rename the first present alias to `key`, only when `key` is absent. */
export function aliasArgs(input: unknown, key: string, aliases: string[]): unknown {
  if (!input || typeof input !== "object" || key in input) return input;
  const args = input as Record<string, unknown>;
  const alias = aliases.find((a) => a in args);
  if (!alias) return input;
  const { [alias]: value, ...rest } = args;
  return { ...rest, [key]: value };
}

/**
 * pi normalizes shellPath with normalizePath/normalizeWindowsShellPath
 * (pi-coding-agent dist/utils/paths.js, via SettingsManager.getShellPath).
 * They are not exported, so this repeats the behavior pi applies to shellPath:
 * Git Bash/MSYS/Cygwin/WSL drive paths on win32, ~ and ~/ (~\ on win32),
 * and file:// URLs. Pinned to pi 1.2.0.
 */
export function normalizeShellPath(
  input: string,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  let p = input;
  if (platform === "win32" && p.startsWith("/") && !p.startsWith("//") && !p.includes("\\")) {
    const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (m) p = `${m[1]!.toUpperCase()}:\\${m[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (p === "~") return home;
  if (p.startsWith("~/") || (platform === "win32" && p.startsWith("~\\"))) return join(home, p.slice(2));
  if (/^file:\/\//.test(p)) return fileURLToPath(p);
  return p;
}

/**
 * `sandbox` is shared with the hive extension (pi-launch builds one). While it is enabled (the session is
 * guest-tainted) a bash call runs only with the mode the host picked in the hive dialog: inside the sandbox,
 * plainly when the host chose "outside", and not at all when no choice was recorded (fail closed).
 */
export function createToolAliasesExtension(opts: { sandbox?: ShellSandbox; shell?: ShellKind } = {}): InlineExtension {
  const { sandbox } = opts;
  // Windows without bash: run the same "bash" tool through PowerShell (see windows-shell.ts). An explicit
  // settings shellPath still wins, and the hive sandbox is untouched.
  // ponytail: detected once at load, so installing Git Bash needs a restart.
  const powershell = (opts.shell ?? detectShell()) === "powershell";
  const psOps = powershell ? createLocalPowerShellOperations() : undefined;
  return {
    name: "free-pi-tool-aliases",
    factory: (pi: ExtensionAPI) => {
      const cwd = process.cwd();
      // The user's `!command` prompt input bypasses the bash tool and goes straight to
      // session.executeBash -> createLocalBashOperations, which throws "No bash shell found"
      // on the same Windows-without-bash machines where the model's bash tool already runs
      // PowerShell. Give `!` the same routing; an explicit settings shellPath still wins.
      pi.on("user_bash", () => (psOps && !pi.getSettings().shellPath ? { operations: psOps } : undefined));
      const bash = createBashToolDefinition(cwd);
      const read = createReadToolDefinition(cwd);
      // pi builds its own bash/read from session settings (agent-session.js
      // _buildRuntime). Settings are not readable while a factory loads
      // (getSettings throws until the runner binds it), so build the real tool
      // inside execute, from the settings at that moment.
      pi.registerTool({
        ...bash,
        ...(powershell
          ? {
              description: bash.description.replaceAll("bash", "PowerShell"),
              promptSnippet: bash.promptSnippet?.replaceAll("bash", "PowerShell"),
            }
          : {}),
        prepareArguments: (a) => aliasArgs(bash.prepareArguments ? bash.prepareArguments(a) : a, "command", ["cmd"]) as never,
        execute: async (id, params, signal, onUpdate, ctx) => {
          const s = pi.getSettings();
          const shellPath = s.shellPath ? normalizeShellPath(s.shellPath) : s.shellPath;
          const taken = sandbox?.enabled ? sandbox.take(id) : ({ mode: "unsandboxed" } as const);
          if (taken.mode === "none") throw new Error("Hive: no approval was recorded for this shell command, so it did not run.");
          if (taken.mode === "unsandboxed") {
            const operations = powershell && !shellPath ? psOps : undefined;
            return createBashToolDefinition(cwd, { commandPrefix: s.shellCommandPrefix, shellPath, operations }).execute(id, params, signal, onUpdate, ctx);
          }
          // pi throws on abort, timeout and spawn errors, so the scratch dir and descendants are cleaned up in a finally.
          try {
            return await createBashToolDefinition(cwd, { commandPrefix: s.shellCommandPrefix, shellPath: taken.shell, spawnHook: taken.hook }).execute(
              id, params, signal, onUpdate, ctx,
            );
          } finally {
            taken.finish();
          }
        },
      });
      pi.registerTool({
        ...read,
        prepareArguments: (a) =>
          aliasArgs(read.prepareArguments ? read.prepareArguments(a) : a, "path", ["file", "file_path"]) as never,
        execute: (...args) =>
          createReadToolDefinition(cwd, { autoResizeImages: pi.getSettings().images?.autoResize ?? true }).execute(...args),
      });
    },
  };
}
