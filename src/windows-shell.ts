// Which shell the bash tool really runs. pi's bash tool needs a bash.exe on Windows and throws
// "No bash shell found" without one; this picks PowerShell instead so the tool still works, and
// gives the model clear shell-specific syntax rules (Windows PowerShell 5.1 vs pwsh 7 vs Git Bash / WSL / zsh / bash).
import { readFileSync } from "node:fs";
import { getPowerShellConfig, getShellConfig } from "@earendil-works/pi-coding-agent";

/** posix: not Windows. bash: Windows with a bash. powershell: Windows without bash. none: Windows with neither (pi's own error shows). */
export type ShellKind = "posix" | "bash" | "powershell" | "none";

export type ActiveShellVariant =
  | "powershell-5.1"
  | "pwsh-7"
  | "git-bash"
  | "wsl"
  | "zsh"
  | "bash"
  | "posix"
  | "none";

export interface ActiveShell {
  kind: ShellKind;
  variant: ActiveShellVariant;
  executable?: string;
  userShell?: string;
}

export interface ShellProbe {
  platform?: string;
  hasBash?: () => boolean;
  hasPowerShell?: () => boolean;
}

export interface ActiveShellProbe extends ShellProbe {
  env?: Record<string, string | undefined>;
  shellPath?: string;
  bashPath?: () => string | undefined;
  powerShellPath?: () => string | undefined;
  isWsl?: () => boolean;
}

const works = (f: () => unknown) => () => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};
const tryGet = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch {
    return undefined;
  }
};
const defaultHasBash = works(() => getShellConfig());
const defaultHasPowerShell = works(() => getPowerShellConfig());
const defaultBashPath = (shellPath?: string) => tryGet(() => getShellConfig(shellPath).shell);
const defaultPowerShellPath = () => tryGet(() => getPowerShellConfig().shell);

function shellBasename(exe: string): string {
  const parts = exe.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? exe).toLowerCase();
}

function isLegacyWslWindowsBash(exe: string): boolean {
  const normalized = exe.replaceAll("/", "\\").toLowerCase();
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function checkIsWsl(platform: string, env: Record<string, string | undefined>, envWasProvided: boolean): boolean {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return true;
  if (platform !== "linux" || envWasProvided) return false;
  try {
    return /microsoft|wsl/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

export function detectShell(p: ShellProbe = {}): ShellKind {
  if ((p.platform ?? process.platform) !== "win32") return "posix";
  if ((p.hasBash ?? defaultHasBash)()) return "bash";
  return (p.hasPowerShell ?? defaultHasPowerShell)() ? "powershell" : "none";
}

/**
 * Detects the active shell with version/environment granularity so the system prompt
 * can enforce exact syntax rules (e.g. PowerShell 5.1 lacks `&&`/`||`, pwsh 7 supports them,
 * Git Bash vs WSL vs zsh/bash).
 */
export function detectActiveShell(p: ActiveShellProbe = {}): ActiveShell {
  const platform = p.platform ?? process.platform;
  const env = p.env ?? process.env;

  if (platform === "win32") {
    const hasBashOverride = p.hasBash ? p.hasBash() : undefined;
    const bashExe =
      hasBashOverride === false
        ? undefined
        : p.bashPath
          ? p.bashPath()
          : hasBashOverride === true
            ? defaultBashPath(p.shellPath) ?? "bash.exe"
            : defaultBashPath(p.shellPath);

    if (bashExe) {
      return {
        kind: "bash",
        variant: isLegacyWslWindowsBash(bashExe) ? "wsl" : "git-bash",
        executable: bashExe,
      };
    }

    const hasPsOverride = p.hasPowerShell ? p.hasPowerShell() : undefined;
    const psExe =
      hasPsOverride === false
        ? undefined
        : p.powerShellPath
          ? p.powerShellPath()
          : hasPsOverride === true
            ? defaultPowerShellPath() ?? "powershell.exe"
            : defaultPowerShellPath();

    if (psExe) {
      const base = shellBasename(psExe);
      const variant: ActiveShellVariant = base === "pwsh" || base === "pwsh.exe" ? "pwsh-7" : "powershell-5.1";
      return { kind: "powershell", variant, executable: psExe };
    }

    return { kind: "none", variant: "none" };
  }

  const toolExe = p.shellPath ?? (p.bashPath ? p.bashPath() : defaultBashPath(p.shellPath));
  const wsl = p.isWsl ? p.isWsl() : checkIsWsl(platform, env, p.env !== undefined);
  if (wsl) {
    return { kind: "posix", variant: "wsl", ...(toolExe ? { executable: toolExe } : {}) };
  }

  const toolBase = toolExe ? shellBasename(toolExe) : "";
  const userBase = env.SHELL ? shellBasename(env.SHELL) : "";
  const base = toolBase || userBase;
  const userShell = userBase && toolBase && userBase !== toolBase ? userBase : undefined;
  const extra = { ...(toolExe ? { executable: toolExe } : {}), ...(userShell ? { userShell } : {}) };
  if (base === "zsh") {
    return { kind: "posix", variant: "zsh", ...extra };
  }
  if (base === "bash") {
    return { kind: "posix", variant: "bash", ...extra };
  }
  return { kind: "posix", variant: "posix", ...extra };
}

/** Concise system-prompt rule for the detected active shell, or undefined when none. */
export function activeShellPromptLine(shell: ActiveShell): string | undefined {
  const userNote = shell.userShell ? `; user shell ${shell.userShell}` : "";
  switch (shell.variant) {
    case "powershell-5.1":
      return "Environment: Windows PowerShell 5.1. The bash tool runs Windows PowerShell 5.1 — NEVER use && or || (syntax error in 5.1; use ; for sequential commands, and -and / -or or if ($?) { ... } for conditionals). Use PowerShell syntax (Get-ChildItem, $env:VAR) and Windows paths like C:\\Users\\..., never POSIX shell syntax.";
    case "pwsh-7":
      return "Environment: Windows PowerShell 7 (pwsh). The bash tool runs PowerShell 7 (pwsh) — use PowerShell syntax (Get-ChildItem, $env:VAR, ;, &&/|| work in pwsh 7) and Windows paths like C:\\Users\\..., never POSIX shell syntax.";
    case "git-bash":
      return "Environment: Windows with a bash shell (usually Git Bash). The bash tool runs POSIX shell syntax with forward slashes; Git Bash writes drive paths as /c/Users/... Never write PowerShell or cmd syntax; to run a PowerShell command call powershell.exe -Command explicitly.";
    case "wsl":
      if (shell.kind === "bash") {
        return "Environment: Windows (WSL bash). The bash tool runs POSIX bash syntax with forward slashes and &&/|| chaining; Windows drives live at /mnt/c/... Never write PowerShell or cmd syntax unless invoking powershell.exe explicitly.";
      }
      return "Environment: Linux (WSL). The bash tool runs POSIX bash syntax with forward slashes and &&/|| chaining; Windows drives live at /mnt/c/... (use wslpath to convert). Never write PowerShell or cmd syntax unless invoking powershell.exe explicitly.";
    case "zsh":
      if (shell.executable && shellBasename(shell.executable) !== "zsh") {
        const toolName = shellBasename(shell.executable);
        return `Environment: POSIX (${toolName}; user shell zsh). The bash tool runs ${toolName} syntax with forward slashes and &&/|| chaining; never PowerShell or cmd syntax.`;
      }
      return "Environment: POSIX (zsh). The bash tool runs zsh syntax with forward slashes and &&/|| chaining; never PowerShell or cmd syntax.";
    case "bash":
      return `Environment: POSIX (bash${userNote}). The bash tool runs bash syntax with forward slashes and &&/|| chaining; never PowerShell or cmd syntax.`;
    case "posix":
      return `Environment: POSIX shell (sh${userNote}). Use POSIX syntax with forward slashes and &&/|| chaining; never PowerShell or cmd syntax.`;
    case "none":
      return undefined;
  }
}

/** The one system-prompt line for a coarse ShellKind, or undefined when nothing needs saying. */
export function shellPromptLine(kind: ShellKind): string | undefined {
  if (kind === "bash") return activeShellPromptLine({ kind: "bash", variant: "git-bash" });
  if (kind === "powershell") return activeShellPromptLine({ kind: "powershell", variant: "powershell-5.1" });
  return undefined;
}
