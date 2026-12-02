import { describe, expect, test } from "bun:test";
import { createToolAliasesExtension } from "../src/tool-aliases";
import { detectShell, shellPromptLine } from "../src/windows-shell";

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
    expect(shellPromptLine(k)).toMatch(/Windows.*Git Bash.*\/c\/Users/);
  });
  test("Windows without bash uses PowerShell and says so", () => {
    const k = detectShell({ platform: "win32", hasBash: no, hasPowerShell: yes });
    expect(k).toBe("powershell");
    expect(shellPromptLine(k)).toMatch(/PowerShell/);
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
