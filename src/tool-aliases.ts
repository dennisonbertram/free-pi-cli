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
  getPowerShellConfig,
  getShellConfig,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  applySpawnHook,
  BG_LIST_TOOL_NAME,
  BG_OUTPUT_TOOL_NAME,
  BG_STOP_TOOL_NAME,
  BgShellManager,
  buildShellEnv,
  registerBackgroundShellToolsAndCommands,
  type BgShellManagerOptions,
} from "./bg-shell";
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

const BASH_BG_PARAMS = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Run the command in the background and return a job_id immediately instead of waiting for exit. Inspect with bg_output or stop with bg_stop.",
    }),
  ),
});

export interface ToolAliasesOptions {
  sandbox?: ShellSandbox;
  shell?: ShellKind;
  /** Enable background shell support (bash `background: true`, bg_output/bg_stop/bg_list, /jobs). Default: true. */
  background?: boolean;
  /** Optional configuration/test overrides for BgShellManager. */
  bgOptions?: BgShellManagerOptions;
}

/**
 * `sandbox` is shared with the hive extension (pi-launch builds one). While it is enabled (the session is
 * guest-tainted) a bash call runs only with the mode the host picked in the hive dialog: inside the sandbox,
 * plainly when the host chose "outside", and not at all when no choice was recorded (fail closed).
 */
export function createToolAliasesExtension(opts: ToolAliasesOptions = {}): InlineExtension {
  const { sandbox } = opts;
  const backgroundEnabled = opts.background !== false;
  // Windows without bash: run the same "bash" tool through PowerShell (see windows-shell.ts). An explicit
  // settings shellPath still wins, and the hive sandbox is untouched.
  // ponytail: detected once at load, so installing Git Bash needs a restart.
  const powershell = (opts.shell ?? detectShell()) === "powershell";
  const psOps = powershell ? createLocalPowerShellOperations() : undefined;
  return {
    name: "free-pi-tool-aliases",
    factory: (pi: ExtensionAPI) => {
      const cwd = process.cwd();
      const bgManager = backgroundEnabled ? new BgShellManager(opts.bgOptions) : undefined;
      const bgUi = bgManager ? registerBackgroundShellToolsAndCommands(pi, bgManager) : undefined;
      // The user's `!command` prompt input bypasses the bash tool and goes straight to
      // session.executeBash -> createLocalBashOperations, which throws "No bash shell found"
      // on the same Windows-without-bash machines where the model's bash tool already runs
      // PowerShell. Give `!` the same routing; an explicit settings shellPath still wins.
      pi.on("user_bash", () => (psOps && !pi.getSettings().shellPath ? { operations: psOps } : undefined));
      const bash = createBashToolDefinition(cwd);
      const read = createReadToolDefinition(cwd);
      const baseDescription = powershell ? bash.description.replaceAll("bash", "PowerShell") : bash.description;
      const baseSnippet = powershell ? bash.promptSnippet?.replaceAll("bash", "PowerShell") : bash.promptSnippet;
      const bgDescription = backgroundEnabled
        ? `${baseDescription} Set background: true for long-running commands (servers, watchers) to return a job_id immediately instead of waiting.`
        : baseDescription;
      const bgGuidelines = backgroundEnabled
        ? [
            ...(bash.promptGuidelines ?? []),
            `For long-running servers or watchers that do not exit on their own, pass background: true instead of letting the command hang or time out; inspect output with ${BG_OUTPUT_TOOL_NAME} and stop with ${BG_STOP_TOOL_NAME}.`,
          ]
        : bash.promptGuidelines;
      // pi builds its own bash/read from session settings (agent-session.js
      // _buildRuntime). Settings are not readable while a factory loads
      // (getSettings throws until the runner binds it), so build the real tool
      // inside execute, from the settings at that moment.
      pi.registerTool({
        ...bash,
        description: bgDescription,
        promptSnippet: baseSnippet,
        promptGuidelines: bgGuidelines,
        ...(backgroundEnabled ? { parameters: BASH_BG_PARAMS } : {}),
        prepareArguments: (a) => aliasArgs(bash.prepareArguments ? bash.prepareArguments(a) : a, "command", ["cmd"]) as never,
        execute: async (id, params, signal, onUpdate, ctx) => {
          const s = pi.getSettings();
          const shellPath = s.shellPath ? normalizeShellPath(s.shellPath) : s.shellPath;
          const taken = sandbox?.enabled ? sandbox.take(id) : ({ mode: "unsandboxed" } as const);
          if (taken.mode === "none") throw new Error("Hive: no approval was recorded for this shell command, so it did not run.");
          const runInBackground = Boolean((params as { background?: unknown })?.background);
          if (runInBackground) {
            if (!bgManager) {
              if (taken.mode === "sandboxed") taken.finish();
              throw new Error("Background shell execution is not enabled in this session.");
            }
            if (signal?.aborted) {
              if (taken.mode === "sandboxed") taken.finish();
              throw new Error("aborted");
            }
            const resolvedCommand = s.shellCommandPrefix ? `${s.shellCommandPrefix}\n${params.command}` : params.command;
            const runCwd = ctx?.cwd || cwd;
            const baseEnv = buildShellEnv(ctx);
            try {
              const spawnCtx =
                taken.mode === "sandboxed"
                  ? applySpawnHook(resolvedCommand, runCwd, baseEnv, taken.hook)
                  : { command: resolvedCommand, cwd: runCwd, env: baseEnv };
              let executable: string;
              let args: string[];
              let stdinText: string | undefined;
              if (taken.mode === "sandboxed") {
                executable = taken.shell;
                args = ["-c", spawnCtx.command];
              } else if (powershell && !shellPath) {
                const psCfg = getPowerShellConfig();
                executable = psCfg.shell;
                args = [...psCfg.args, spawnCtx.command];
              } else {
                const shCfg = getShellConfig(shellPath) as { shell: string; args: string[]; commandTransport?: string };
                executable = shCfg.shell;
                if (shCfg.commandTransport === "stdin") {
                  args = shCfg.args;
                  stdinText = spawnCtx.command;
                } else {
                  args = [...shCfg.args, spawnCtx.command];
                }
              }
              if (ctx) bgUi?.setContext(ctx);
              const job = await bgManager.start({
                displayCommand: params.command,
                executable,
                args,
                stdinText,
                cwd: spawnCtx.cwd,
                env: spawnCtx.env,
                timeoutSeconds: params.timeout,
                onFinish: taken.mode === "sandboxed" ? taken.finish : undefined,
              });
              return {
                content: [
                  {
                    type: "text",
                    text: `Started background job ${job.id}${job.pid ? ` (pid ${job.pid})` : ""}: ${params.command}\nUse ${BG_OUTPUT_TOOL_NAME} with job_id "${job.id}" to read output, ${BG_STOP_TOOL_NAME} to stop it, or ${BG_LIST_TOOL_NAME} to list jobs.`,
                  },
                ],
                details: {
                  jobId: job.id,
                  pid: job.pid,
                  command: params.command,
                  status: job.status,
                  background: true,
                },
                structuredContent: {
                  job_id: job.id,
                  pid: job.pid ?? 0,
                  status: job.status,
                  command: params.command,
                },
              } as never;
            } catch (err) {
              if (taken.mode === "sandboxed") taken.finish();
              throw err;
            }
          }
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
        execute: async (...args) => {
          const result = await createReadToolDefinition(cwd, { autoResizeImages: pi.getSettings().images?.autoResize ?? true }).execute(...args);
          // pi's text-only note says the image will be omitted but not how to see it, so the model
          // stops there (#30). Name the fallback here, where the path is still in hand.
          const ctx = args[4] as { model?: { input?: readonly string[] } } | undefined;
          const content = (result as { content?: unknown })?.content;
          // Upstream sends no image block at all to a text-only model, only the omitted note.
          const omittedNote = Array.isArray(content) && content.some((b) => {
            const part = b as { type?: string; text?: string };
            return part?.type === "text" && typeof part.text === "string" && part.text.includes("does not support images");
          });
          if (
            Array.isArray(content) &&
            (omittedNote || content.some((b) => (b as { type?: string })?.type === "image")) &&
            Array.isArray(ctx?.model?.input) &&
            !ctx.model.input.includes("image")
          ) {
            const rawPath = (args[1] as { path?: unknown } | undefined)?.path;
            const hint = `\n[This model cannot read images directly. Call look_at_image with path "${typeof rawPath === "string" ? rawPath : ""}" to inspect it.]`;
            return { ...result, content: [...content, { type: "text" as const, text: hint }] };
          }
          return result;
        },
      });
    },
  };
}
