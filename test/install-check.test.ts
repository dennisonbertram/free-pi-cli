import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findBrokenSdkEntry,
  formatBrokenInstallError,
  missingModuleDetail,
  verifySdkInstall,
} from "../src/install-check";
import { EXACT_SEMVER } from "../src/npm-cli";

const PKG_DIR = join(import.meta.dir, "..");
const REPO_ROOT = join(PKG_DIR, "..", "..");
const tmpDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function writeFixtureFile(root: string, rel: string, content = "{}"): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function createIntactSdkFixture(): { root: string; entryDir: string } {
  const root = tempDir("freepi-install-ok-");
  const entryDir = join(root, "dist");
  mkdirSync(entryDir, { recursive: true });

  writeFixtureFile(root, "node_modules/@earendil-works/pi-coding-agent/package.json", '{"name":"@earendil-works/pi-coding-agent"}');
  writeFixtureFile(root, "node_modules/@earendil-works/pi-coding-agent/dist/index.js", "export {};");

  writeFixtureFile(root, "node_modules/@earendil-works/pi-tui/package.json", '{"name":"@earendil-works/pi-tui"}');
  writeFixtureFile(root, "node_modules/@earendil-works/pi-tui/dist/index.js", "export {};");

  writeFixtureFile(root, "node_modules/@earendil-works/pi-ai/package.json", '{"name":"@earendil-works/pi-ai"}');
  writeFixtureFile(root, "node_modules/@earendil-works/pi-ai/dist/index.js", "export {};");
  writeFixtureFile(root, "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js", 'import OpenAI from "openai";');
  writeFixtureFile(root, "node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js", 'import OpenAI from "openai";');

  writeFixtureFile(root, "node_modules/openai/package.json", '{"name":"openai","version":"7.19.0"}');
  writeFixtureFile(
    root,
    "node_modules/openai/index.mjs",
    'export { OpenAI } from "./client.mjs";\nexport { APIError } from "./core/error.mjs";\n',
  );
  writeFixtureFile(root, "node_modules/openai/core/error.mjs", "export class APIError extends Error {}");
  writeFixtureFile(
    root,
    "node_modules/openai/client.mjs",
    [
      'import { WorkloadIdentityAuth } from "./auth/workload-identity-auth.mjs";',
      'import { X509_API_BASE_URL } from "./internal/auth/x509-api-origin.mjs";',
      'import { X509WorkloadIdentityAuth } from "./internal/auth/x509-workload-identity-auth.mjs";',
      'import { normalizeX509CredentialOptions } from "./internal/auth/x509-credential-options.mjs";',
      'import { isTransientX509ConnectionError } from "./internal/auth/x509-transport-state.mjs";',
    ].join("\n"),
  );
  writeFixtureFile(root, "node_modules/openai/auth/workload-identity-auth.mjs", "export class WorkloadIdentityAuth {}");
  writeFixtureFile(root, "node_modules/openai/internal/auth/x509-api-origin.mjs", "export const X509_API_BASE_URL = '';");
  writeFixtureFile(root, "node_modules/openai/internal/auth/x509-workload-identity-auth.mjs", "export class X509WorkloadIdentityAuth {}");
  writeFixtureFile(root, "node_modules/openai/internal/auth/x509-credential-options.mjs", "export function normalizeX509CredentialOptions() {}");
  writeFixtureFile(root, "node_modules/openai/internal/auth/x509-transport-state.mjs", "export function isTransientX509ConnectionError() {}");

  return { root, entryDir };
}

describe("SDK & openai install integrity preflight (#2770, #2240, #1957)", () => {
  test("passes when all externalized pi-* and openai modules exist", () => {
    const { entryDir } = createIntactSdkFixture();
    expect(findBrokenSdkEntry({ entryDir })).toBeNull();
    expect(verifySdkInstall({ entryDir })).toBeNull();
  });

  test("real workspace node_modules passes verifySdkInstall when installed", () => {
    const hasWorkspaceModules =
      existsSync(join(PKG_DIR, "node_modules/@earendil-works/pi-ai/package.json")) ||
      existsSync(join(REPO_ROOT, "node_modules/@earendil-works/pi-ai/package.json"));
    if (!hasWorkspaceModules) return;
    expect(findBrokenSdkEntry({ entryDir: join(PKG_DIR, "src") })).toBeNull();
  });

  test("detects missing openai/index.mjs and formats Windows npx cache-clear guidance", () => {
    const { root, entryDir } = createIntactSdkFixture();
    rmSync(join(root, "node_modules/openai/index.mjs"));
    const msg = verifySdkInstall({
      entryDir,
      env: { npm_lifecycle_event: "npx" },
      platform: "win32",
    });
    expect(msg).not.toBeNull();
    expect(msg).toContain("missing openai/index.mjs");
    expect(msg).toContain("npm cache clean --force");
    expect(msg).toContain("npm-cache\\_npx");
    expect(msg).toContain("npx --yes free-pi-cli@latest");
  });

  test("detects missing openai/internal/auth module and formats POSIX cache-clear guidance", () => {
    const { root, entryDir } = createIntactSdkFixture();
    rmSync(join(root, "node_modules/openai/internal/auth/x509-workload-identity-auth.mjs"));
    const msg = verifySdkInstall({
      entryDir,
      env: { npm_command: "exec" },
      platform: "darwin",
    });
    expect(msg).not.toBeNull();
    expect(msg).toContain("missing openai/internal/auth/x509-workload-identity-auth.mjs");
    expect(msg).toContain("rm -rf ~/.npm/_npx && npm cache clean --force && npx --yes free-pi-cli@latest");
  });

  test("detects missing @earendil-works/pi-coding-agent or pi-ai entrypoint", () => {
    const { root, entryDir } = createIntactSdkFixture();
    rmSync(join(root, "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js"));
    expect(findBrokenSdkEntry({ entryDir })).toBe("missing @earendil-works/pi-ai/dist/api/openai-completions.js");

    rmSync(join(root, "node_modules/@earendil-works/pi-coding-agent/dist/index.js"));
    expect(findBrokenSdkEntry({ entryDir })).toBe("missing @earendil-works/pi-coding-agent/dist/index.js");
  });

  test("missingModuleDetail parses Node ERR_MODULE_NOT_FOUND errors cleanly", () => {
    const err = Object.assign(
      new Error("Cannot find module 'C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\openai\\index.mjs' imported from C:\\..."),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    expect(missingModuleDetail(err)).toBe("missing openai/index.mjs");
    const msg = formatBrokenInstallError("missing openai/index.mjs", { env: {}, platform: "win32" });
    expect(msg).toContain("npx --yes free-pi-cli@latest");
    expect(msg).toContain("npm i -g free-pi-cli@latest");
    expect(missingModuleDetail(new Error("boom"))).toBeNull();
  });
});

describe("CLI packaging & dependency pin invariants", () => {
  test("package.json runtime dependencies are exact pinned semver versions (no ^ or ~ ranges)", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).length).toBeGreaterThan(0);
    for (const [name, spec] of Object.entries(pkg.dependencies)) {
      expect({ name, exact: EXACT_SEMVER.test(spec) }).toEqual({ name, exact: true });
    }
    expect(pkg.dependencies["@earendil-works/pi-ai"]).toBeDefined();
    expect(pkg.dependencies["@earendil-works/pi-coding-agent"]).toBeDefined();
    expect(pkg.dependencies["@earendil-works/pi-tui"]).toBeDefined();
  });

  test("build script and shrinkwrap pin all externalized pi-* packages and openai", () => {
    const buildSrc = readFileSync(join(PKG_DIR, "scripts/build.ts"), "utf8");
    for (const ext of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "@earendil-works/pi-ai"]) {
      expect(buildSrc).toContain(`"${ext}"`);
    }

    const sw = JSON.parse(readFileSync(join(PKG_DIR, "npm-shrinkwrap.json"), "utf8")) as {
      packages: Record<string, { version?: string; integrity?: string }>;
    };
    for (const modPath of [
      "node_modules/@earendil-works/pi-coding-agent",
      "node_modules/@earendil-works/pi-tui",
      "node_modules/@earendil-works/pi-ai",
      "node_modules/openai",
    ]) {
      expect(sw.packages[modPath]?.version).toMatch(EXACT_SEMVER);
      expect(sw.packages[modPath]?.integrity).toMatch(/^sha(1|256|384|512)-/);
    }

    const syncScript = join(REPO_ROOT, "scripts/sync-public-cli.ts");
    if (existsSync(syncScript)) {
      const syncSrc = readFileSync(syncScript, "utf8");
      for (const ext of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "@earendil-works/pi-ai"]) {
        expect(syncSrc).toContain(`"${ext}"`);
      }
    }
  });
});
