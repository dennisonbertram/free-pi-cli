import { describe, expect, test } from "bun:test";
import { createToolAliasesExtension } from "../src/tool-aliases";
import { activeShellPromptLine, detectActiveShell, detectShell, shellPromptLine } from "../src/windows-shell";

const yes = () => true;
const no = () => false;

describe("detectShell", () => {
  test("non-Windows is posix and adds no prompt text", () => {
    for (const platform of ["darwin", "linux"]) {
      const k = detectShell({ platform, hasBash: no, hasPowerShell: yes });
      expect(k).toBe("posix");
      expect(shellPromptLine(k)).toBeUndefined();
    }
  });
  test("Windows with bash keeps bash and says Git Bash", () => {
    const k = detectShell({ platform: "win32", hasBash: yes, hasPowerShell: yes });
    expect(k).toBe("bash");
    const line = shellPromptLine(k)!;
    expect(line).toMatch(/Windows.*Git Bash.*\/c\/Users/);
    expect(line).toContain("Never write PowerShell or cmd syntax");
    expect(line).toContain("powershell.exe -Command");
  });
  test("Windows without bash uses PowerShell and says so", () => {
    const k = detectShell({ platform: "win32", hasBash: no, hasPowerShell: yes });
    expect(k).toBe("powershell");
    expect(shellPromptLine(k)).toMatch(/PowerShell/);
    expect(shellPromptLine(k)).toContain("never POSIX shell syntax");
  });
  test("Windows with neither leaves pi's own error alone", () => {
    const k = detectShell({ platform: "win32", hasBash: no, hasPowerShell: no });
    expect(k).toBe("none");
    expect(shellPromptLine(k)).toBeUndefined();
  });
});

describe("bash tool description", () => {
  const desc = (shell: "posix" | "powershell") => {
    const tools: Record<string, { description: string; promptSnippet?: string }> = {};
    (createToolAliasesExtension({ shell }) as { factory: (p: never) => void }).factory({
      registerTool: (t: { name: string; description: string }) => (tools[t.name] = t),
      getSettings: () => ({}),
      on: () => {},
    } as never);
    return `${tools.bash!.description} ${tools.bash!.promptSnippet}`;
  };
  test("says PowerShell only when running through PowerShell", () => {
    expect(desc("powershell")).toContain("PowerShell command");
    expect(desc("powershell")).not.toContain("bash");
    expect(desc("posix")).toContain("bash command");
  });
});

describe("detectActiveShell & activeShellPromptLine", () => {
  test("Windows PowerShell 5.1 forbids &&/|| and requires ; or -and", () => {
    const active = detectActiveShell({
      platform: "win32",
      bashPath: () => undefined,
      powerShellPath: () => "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    });
    expect(active).toEqual({
      kind: "powershell",
      variant: "powershell-5.1",
      executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    });
    const line = activeShellPromptLine(active)!;
    expect(line).toContain("Windows PowerShell 5.1");
    expect(line).toContain("NEVER use && or ||");
    expect(line).toContain(";");
    expect(line).toContain("-and");
    expect(line).toContain("never POSIX shell syntax");
  });

  test("Windows PowerShell 7 (pwsh) identifies pwsh 7 and notes &&/|| support", () => {
    const active = detectActiveShell({
      platform: "win32",
      bashPath: () => undefined,
      powerShellPath: () => "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    });
    expect(active).toEqual({
      kind: "powershell",
      variant: "pwsh-7",
      executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    });
    const line = activeShellPromptLine(active)!;
    expect(line).toContain("PowerShell 7 (pwsh)");
    expect(line).toContain("&&/|| work in pwsh 7");
    expect(line).toContain("never POSIX shell syntax");
  });

  test("Windows with Git Bash identifies git-bash", () => {
    const active = detectActiveShell({
      platform: "win32",
      bashPath: () => "C:\\Program Files\\Git\\bin\\bash.exe",
      powerShellPath: () => "powershell.exe",
    });
    expect(active).toEqual({
      kind: "bash",
      variant: "git-bash",
      executable: "C:\\Program Files\\Git\\bin\\bash.exe",
    });
    expect(activeShellPromptLine(active)).toContain("Git Bash");
  });

  test("Windows legacy System32 bash.exe identifies WSL bash", () => {
    const active = detectActiveShell({
      platform: "win32",
      bashPath: () => "C:\\Windows\\System32\\bash.exe",
    });
    expect(active.kind).toBe("bash");
    expect(active.variant).toBe("wsl");
    expect(activeShellPromptLine(active)).toContain("WSL bash");
  });

  test("Linux under WSL identifies wsl via env vars", () => {
    const active = detectActiveShell({
      platform: "linux",
      env: { WSL_DISTRO_NAME: "Ubuntu", SHELL: "/bin/bash" },
      bashPath: () => "/bin/bash",
    });
    expect(active).toEqual({ kind: "posix", variant: "wsl", executable: "/bin/bash" });
    const line = activeShellPromptLine(active)!;
    expect(line).toContain("Linux (WSL)");
    expect(line).toContain("/mnt/c/");
  });

  test("macOS with zsh user shell and bash tool picks bash variant and notes user shell", () => {
    const active = detectActiveShell({
      platform: "darwin",
      env: { SHELL: "/bin/zsh" },
      bashPath: () => "/bin/bash",
    });
    expect(active).toEqual({ kind: "posix", variant: "bash", executable: "/bin/bash", userShell: "zsh" });
    const line = activeShellPromptLine(active)!;
    expect(line).toContain("POSIX (bash; user shell zsh)");
    expect(line).toContain("The bash tool runs bash syntax");
    expect(line).not.toContain("runs zsh syntax");
    expect(line).toContain("&&/||");
  });

  test("mismatched zsh variant with non-zsh executable never claims bash tool runs zsh", () => {
    const line = activeShellPromptLine({ kind: "posix", variant: "zsh", executable: "/bin/bash" })!;
    expect(line).toContain("POSIX (bash; user shell zsh)");
    expect(line).toContain("The bash tool runs bash syntax");
    expect(line).not.toContain("runs zsh syntax");
  });

  test("explicit zsh shellPath identifies pure zsh", () => {
    const active = detectActiveShell({
      platform: "darwin",
      env: { SHELL: "/bin/zsh" },
      shellPath: "/bin/zsh",
    });
    expect(active).toEqual({ kind: "posix", variant: "zsh", executable: "/bin/zsh" });
    expect(activeShellPromptLine(active)).toContain("POSIX (zsh)");
  });

  test("Linux with bash identifies bash", () => {
    const active = detectActiveShell({
      platform: "linux",
      env: { SHELL: "/bin/bash" },
      bashPath: () => "/bin/bash",
    });
    expect(active).toEqual({ kind: "posix", variant: "bash", executable: "/bin/bash" });
    expect(activeShellPromptLine(active)).toContain("POSIX (bash)");
  });

  test("Windows with neither shell returns none and undefined prompt", () => {
    const active = detectActiveShell({
      platform: "win32",
      bashPath: () => undefined,
      powerShellPath: () => undefined,
    });
    expect(active).toEqual({ kind: "none", variant: "none" });
    expect(activeShellPromptLine(active)).toBeUndefined();
  });
});
