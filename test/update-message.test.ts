import { describe, expect, test } from "bun:test";
import { blockUpdateMessage, brokenInstallMessage, cacheClearUpdateLines, detectInstallMethod } from "../src/update-message";

describe("detectInstallMethod", () => {
  test("npm_command=exec means an npx/npm exec run", () => {
    expect(detectInstallMethod({ npm_command: "exec" }, "")).toBe("npx");
  });

  test("a user agent alone (npm run script, local bin) is ambiguous, so unknown", () => {
    expect(detectInstallMethod({ npm_config_user_agent: "npm/10.9.0 node/v22.0.0", npm_command: "run-script" }, "")).toBe("unknown");
  });

  test("a project-local node_modules install is ambiguous, so unknown", () => {
    expect(detectInstallMethod({}, "/repo/node_modules/free-pi-cli/dist/index.js")).toBe("unknown");
  });

  test("npm_lifecycle_event === npx means an npx run", () => {
    expect(detectInstallMethod({ npm_lifecycle_event: "npx" }, "")).toBe("npx");
  });

  test("a script inside npm's _npx cache directory is detected as npx even without env markers", () => {
    expect(detectInstallMethod({}, "/Users/u/.npm/_npx/deadbeef/node_modules/free-pi-cli/dist/index.js")).toBe("npx");
    expect(detectInstallMethod({}, "C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\deadbeef\\node_modules\\free-pi-cli\\dist\\index.js")).toBe("npx");
  });

  test("a script inside node_modules/free-pi-cli is a package install", () => {
    expect(detectInstallMethod({}, "/usr/local/lib/node_modules/free-pi-cli/dist/index.js")).toBe("global");
    expect(detectInstallMethod({}, "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\free-pi-cli\\dist\\index.js")).toBe("global");
    expect(detectInstallMethod({}, "C:\\Program Files\\nodejs\\node_modules\\free-pi-cli\\dist\\index.js")).toBe("global");
    expect(detectInstallMethod({}, "C:\\Users\\u\\AppData\\Roaming\\nvm\\v22.19.0\\node_modules\\free-pi-cli\\dist\\index.js")).toBe("global");
    expect(detectInstallMethod({}, "/home/u/.bun/install/global/node_modules/free-pi-cli/dist/index.js")).toBe("global");
  });

  test("the env markers win over the path (a local install run through npx)", () => {
    expect(detectInstallMethod({ npm_lifecycle_event: "npx" }, "/repo/node_modules/free-pi-cli/dist/index.js")).toBe("npx");
  });

  test("no markers and no package path is unknown", () => {
    expect(detectInstallMethod({}, "")).toBe("unknown");
    expect(detectInstallMethod({}, "/home/u/develop/free-pi/packages/cli/dist/main.js")).toBe("unknown");
  });
});

describe("blockUpdateMessage", () => {
  const base = { running: "0.6.20", required: "0.6.21", latest: "0.6.26" };

  test("npx installs get the npx command plus a stale-cache hint", () => {
    const msg = blockUpdateMessage({ ...base, method: "npx" });
    expect(msg).toContain("free-pi-cli 0.6.20 is below the required minimum (0.6.21).");
    expect(msg).toContain("npx --yes free-pi-cli@latest");
    expect(msg).toContain("npm cache clean --force");
    expect(msg).not.toContain("clear-npx-cache");
    expect(msg).not.toContain("npm i -g");
  });

  test("global installs get the npm i -g command (which clears the gate)", () => {
    const msg = blockUpdateMessage({ ...base, method: "global" });
    expect(msg).toContain("free-pi-cli 0.6.20 is below the required minimum (0.6.21).");
    expect(msg).toContain("npm i -g free-pi-cli@latest");
    expect(msg).not.toContain("npx --yes");
  });

  test("unknown installs get both commands", () => {
    const msg = blockUpdateMessage({ ...base, method: "unknown" });
    expect(msg).toContain("npx --yes free-pi-cli@latest");
    expect(msg).toContain("npm i -g free-pi-cli@latest");
  });

  test("a missing minimum falls back to latest; neither drops the parenthetical", () => {
    expect(blockUpdateMessage({ running: "0.6.20", latest: "0.6.26", method: "npx" })).toContain(
      "required minimum (0.6.26)",
    );
    expect(blockUpdateMessage({ running: "0.6.20", method: "npx" })).toContain(
      "free-pi-cli 0.6.20 is below the required minimum.",
    );
  });

  test("a failed automatic update is called out", () => {
    const msg = blockUpdateMessage({ ...base, method: "npx", autoUpdatedTo: "0.6.26" });
    expect(msg).toContain("The automatic update to 0.6.26 did not take.");
  });

  test("uses cd %USERPROFILE% on win32 and cd ~ on POSIX", () => {
    expect(blockUpdateMessage({ ...base, method: "global", platform: "win32" })).toContain("cd %USERPROFILE%");
    expect(blockUpdateMessage({ ...base, method: "global", platform: "darwin" })).toContain("cd ~");
  });

  test("npx and unknown include platform-specific cache-clearing commands", () => {
    const winNpx = blockUpdateMessage({ ...base, method: "npx", platform: "win32" });
    expect(winNpx).toContain("npm cache clean --force");
    expect(winNpx).toContain("npm-cache\\_npx");
    expect(winNpx).toContain("npx --yes free-pi-cli@latest");

    const posixUnknown = blockUpdateMessage({ ...base, method: "unknown", platform: "linux" });
    expect(posixUnknown).toContain("rm -rf ~/.npm/_npx && npm cache clean --force && npx --yes free-pi-cli@latest");
    expect(posixUnknown).toContain("npm i -g free-pi-cli@latest");

    const globalFailed = blockUpdateMessage({ ...base, method: "global", autoUpdatedTo: "0.6.26", platform: "win32" });
    expect(globalFailed).toContain("npm cache clean --force && npm i -g free-pi-cli@latest");
  });
});

describe("cacheClearUpdateLines / brokenInstallMessage", () => {
  test("brokenInstallMessage formats actionable recovery for Windows and POSIX", () => {
    const win = brokenInstallMessage("missing openai/index.mjs", "npx", "win32");
    expect(win).toContain("missing openai/index.mjs");
    expect(win).toContain("cd %USERPROFILE%");
    expect(win).toContain("npm cache clean --force");
    expect(win).toContain("npm-cache\\_npx");

    const posixGlobal = brokenInstallMessage("missing openai/internal/auth/x509.mjs", "global", "darwin");
    expect(posixGlobal).toContain("cd ~");
    expect(posixGlobal).toContain("npm i -g free-pi-cli@latest");
    expect(posixGlobal).toContain("npm cache clean --force && npm i -g free-pi-cli@latest");
    expect(cacheClearUpdateLines("npx", "darwin").join("\n")).toContain("~/.npm/_npx");
  });
});
