// Which shell the bash tool really runs. pi's bash tool needs a bash.exe on Windows and throws
// "No bash shell found" without one; this picks PowerShell instead so the tool still works, and
// gives the model one line saying which OS and shell it is writing for. macOS/Linux: nothing changes.
import { getPowerShellConfig, getShellConfig } from "@earendil-works/pi-coding-agent";

/** posix: not Windows. bash: Windows with a bash. powershell: Windows without bash. none: Windows with neither (pi's own error shows). */
export type ShellKind = "posix" | "bash" | "powershell" | "none";

export interface ShellProbe {
  platform?: string;
  hasBash?: () => boolean;
  hasPowerShell?: () => boolean;
}

const works = (f: () => unknown) => () => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};
const defaultHasBash = works(() => getShellConfig());
const defaultHasPowerShell = works(() => getPowerShellConfig());

export function detectShell(p: ShellProbe = {}): ShellKind {
  if ((p.platform ?? process.platform) !== "win32") return "posix";
  if ((p.hasBash ?? defaultHasBash)()) return "bash";
  return (p.hasPowerShell ?? defaultHasPowerShell)() ? "powershell" : "none";
}

/** The one system-prompt line for this shell, or undefined when nothing needs saying. */
export function shellPromptLine(kind: ShellKind): string | undefined {
  if (kind === "bash") {
    return "Environment: Windows with a bash shell (usually Git Bash). The bash tool runs POSIX shell syntax with forward slashes; Git Bash writes drive paths as /c/Users/... Never write PowerShell or cmd syntax; to run a PowerShell command call powershell.exe -Command explicitly.";
  }
  if (kind === "powershell") {
    return "Environment: Windows without bash. The bash tool runs its command in PowerShell, so write PowerShell syntax (Get-ChildItem, $env:VAR, ;) and Windows paths like C:\\Users\\..., never POSIX shell syntax.";
  }
  return undefined;
}
