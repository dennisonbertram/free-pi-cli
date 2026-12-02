// Guards the published dependency lock. The CLI externalizes
// @earendil-works/pi-coding-agent and @earendil-works/pi-tui, so their
// caret-ranged transitives would drift to whatever the registry serves on the
// day a user installs — unless the package ships npm-shrinkwrap.json. npm only
// packs that file when `files` opts it in, and only honors it because the
// registry stamps _hasShrinkwrap on the version manifest.
//
// The shrinkwrap is generated from the monorepo bun.lock by
// scripts/gen-shrinkwrap.ts (`bun run shrinkwrap:update`). These tests fail
// when it is missing or not a real regular file, when it omits part of the
// runtime graph, when a resolved entry carries a range instead of an exact
// pin, when its version/resolved/integrity drift from bun.lock, when runtime
// compatibility metadata (engines, install scripts) is dropped, or when the
// packed tarball would not actually contain it.
//
// The public mirror adds a development overlay for npm ci. It runs the
// structural, tarball and install-plan checks without a monorepo bun.lock.
import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  closureLockProblems,
  compatFields,
  edgesOf,
  installedManifestIndex,
  isPlainRegularFile,
  npmPath,
  parseBunLock,
  runtimeClosure,
  unresolvedLockEdges,
  type BunLock,
  type BunLockPackage,
} from "./shrinkwrap-graph";

const PKG_DIR = join(import.meta.dir, "..");
const SW_PATH = join(PKG_DIR, "npm-shrinkwrap.json");
// bun.lock only exists in the monorepo (packages/cli/../../bun.lock). In the
// public mirror the test sits at the repo root, so the same relative path
// lands outside the checkout — gate on the monorepo-only sibling workspace so
// a stray file at that path can never trigger the comparison.
const REPO_ROOT = join(PKG_DIR, "..", "..");
const BUN_LOCK = join(REPO_ROOT, "bun.lock");
const IN_MONOREPO = existsSync(BUN_LOCK) && existsSync(join(PKG_DIR, "..", "shared", "package.json"));
const WORKSPACE_KEY = relative(REPO_ROOT, PKG_DIR).split(sep).join("/");

const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
  name: string;
  version: string;
  files: string[];
  engines?: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies?: Record<string, string>;
};

interface LockEntry {
  version?: string;
  resolved?: string;
  integrity?: string;
  dev?: boolean;
  devOptional?: boolean;
  link?: boolean;
  os?: string | string[];
  cpu?: string | string[];
  bin?: Record<string, string>;
  engines?: Record<string, string>;
  hasInstallScript?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}
interface Shrinkwrap {
  name: string;
  version: string;
  lockfileVersion: number;
  packages: Record<string, LockEntry>;
}

const readSw = (): Shrinkwrap => JSON.parse(readFileSync(SW_PATH, "utf8")) as Shrinkwrap;

/** Exact-pinned registry version: no ranges, globs, tags, or non-registry specs. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

describe("npm-shrinkwrap.json", () => {
  test("exists as a real regular file (not a symlink) and is in the files list", () => {
    expect(existsSync(SW_PATH)).toBe(true);
    const st = lstatSync(SW_PATH);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isFile()).toBe(true);
    expect(pkg.files).toContain("npm-shrinkwrap.json");
  });

  test("npm pack --dry-run ships npm-shrinkwrap.json in the tarball", () => {
    // The `files` opt-in is the mechanism, but the guarantee that matters is
    // the tarball contents — compute the pack list exactly the way the
    // publish does. --dry-run writes nothing, --ignore-scripts keeps
    // prepublish hooks out, and pack never touches the registry.
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const run = Bun.spawnSync([npm, "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: PKG_DIR });
    expect(run.exitCode).toBe(0);
    const text = run.stdout.toString();
    const packed = JSON.parse(text.slice(text.indexOf("["))) as Array<{
      files?: Array<{ path?: string }>;
    }>;
    const files = packed[0]?.files ?? [];
    expect(files.some((f) => f.path === "npm-shrinkwrap.json")).toBe(true);
    // npm on the Windows runner needs more than the default 5 s; "exit code null" there was the test timeout killing npm pack.
  }, 60_000);

  test("generator refuses a dangling shrinkwrap output symlink before generating", () => {
    if (!IN_MONOREPO) return;
    const dir = mkdtempSync(join(tmpdir(), "sw-generator-"));
    try {
      const fixturePkg = join(dir, "packages", "cli");
      mkdirSync(join(fixturePkg, "scripts"), { recursive: true });
      mkdirSync(join(fixturePkg, "test"));
      const script = join(fixturePkg, "scripts", "gen-shrinkwrap.ts");
      copyFileSync(join(PKG_DIR, "scripts", "gen-shrinkwrap.ts"), script);
      copyFileSync(join(PKG_DIR, "test", "shrinkwrap-graph.ts"), join(fixturePkg, "test", "shrinkwrap-graph.ts"));
      const destination = join(fixturePkg, "npm-shrinkwrap.json");
      const absent = join(dir, "absent.json");
      symlinkSync(absent, destination);
      const run = Bun.spawnSync([process.execPath, script]);
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toMatch(/refusing to write .*npm-shrinkwrap\.json/);
      expect(lstatSync(destination).isSymbolicLink()).toBe(true);
      expect(existsSync(absent)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Measured ~20 ms locally; the generator already refuses before any slow step. The only cost is a cold `bun` child
    // start, which on the macos-latest runner intermittently exceeded the default 5 s (spawnSync blocks, so bun reports
    // "timed out after 5000ms" afterwards). Same reason for the npm ci test below (~240 ms locally).
  }, 30_000);

  test("root entry mirrors the package's locked dependencies exactly", () => {
    const sw = readSw();
    expect(sw.name).toBe(pkg.name);
    expect(sw.version).toBe(pkg.version);
    expect(sw.lockfileVersion).toBe(3);
    const root = sw.packages[""];
    expect(root).toBeDefined();
    expect(root!.dependencies).toEqual(pkg.dependencies);
    if (pkg.engines) expect(root!.engines).toEqual(pkg.engines);
    expect(root!.devDependencies).toEqual(IN_MONOREPO ? undefined : pkg.devDependencies);
  });

  test("npm ci accepts the public manifest and lock without a registry or populated cache", () => {
    const stage = mkdtempSync(join(tmpdir(), "sw-npm-ci-"));
    try {
      const sw = readSw();
      let publicPkg = pkg;
      if (IN_MONOREPO) {
        const overlay = JSON.parse(readFileSync(join(PKG_DIR, "scripts", "public-dev-lock.json"), "utf8")) as {
          devDependencies: Record<string, string>;
          packages: Record<string, LockEntry>;
        };
        publicPkg = { ...pkg, devDependencies: overlay.devDependencies };
        sw.packages[""]!.devDependencies = overlay.devDependencies;
        for (const [path, entry] of Object.entries(overlay.packages)) {
          expect(sw.packages[path]).toBeUndefined();
          expect(entry.dev === true || entry.devOptional === true).toBe(true);
          sw.packages[path] = entry;
        }
      }
      const { missing, unsatisfied } = unresolvedLockEdges(sw.packages, Bun.semver.satisfies);
      expect(missing).toEqual([]);
      expect(unsatisfied).toEqual([]);
      writeFileSync(join(stage, "package.json"), JSON.stringify(publicPkg));
      writeFileSync(join(stage, "npm-shrinkwrap.json"), JSON.stringify(sw));
      const npm = process.platform === "win32" ? "npm.cmd" : "npm";
      const run = Bun.spawnSync(
        [npm, "ci", "--dry-run", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(stage, "cache")],
        { cwd: stage },
      );
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }, 30_000);

  test("every resolved entry is an exact pinned registry version with integrity", () => {
    const sw = readSw();
    const bad: string[] = [];
    for (const [path, entry] of Object.entries(sw.packages)) {
      if (path === "") continue;
      if (entry.link) bad.push(`${path}: link entries cannot ship`);
      if (!entry.version || !EXACT_VERSION.test(entry.version)) {
        bad.push(`${path}: version ${JSON.stringify(entry.version)} is not an exact pin`);
      }
      if (typeof entry.resolved !== "string" || !/^https?:\/\/.+\.tgz$/.test(entry.resolved)) {
        bad.push(`${path}: resolved ${JSON.stringify(entry.resolved)} is not a registry tarball`);
      }
      if (typeof entry.integrity !== "string" || !/^sha(1|256|384|512)-/.test(entry.integrity)) {
        bad.push(`${path}: missing integrity hash`);
      }
      if (IN_MONOREPO && (entry.dev === true || entry.devOptional === true)) {
        bad.push(`${path}: dev-flagged entry in a production lock`);
      }
    }
    expect(bad).toEqual([]);
  });

  test("the dependency graph is complete: every declared edge resolves inside the lock", () => {
    const sw = readSw();
    const { missing, unsatisfied } = unresolvedLockEdges(sw.packages, Bun.semver.satisfies);
    expect(missing).toEqual([]);
    expect(unsatisfied).toEqual([]);
  });

  test("bun.lock workspace spec matches package.json (the exact spec roots resolve against)", () => {
    if (!IN_MONOREPO) {
      console.log("bun.lock not present (public mirror): workspace-spec check skipped");
      return;
    }
    const lock = parseBunLock(readFileSync(BUN_LOCK, "utf8"));
    // The specs bun recorded for this workspace are what root resolution is
    // checked against; drift here means bun.lock predates a package.json
    // edit and the generated lock would describe a different graph.
    expect(lock.workspaces[WORKSPACE_KEY]?.dependencies).toEqual(pkg.dependencies);
  });

  test("matches the reviewed bun.lock runtime graph (version, resolved, integrity)", () => {
    if (!IN_MONOREPO) {
      console.log("bun.lock not present (public mirror): structural checks only");
      return;
    }
    const sw = readSw();
    const lock = parseBunLock(readFileSync(BUN_LOCK, "utf8"));
    const closure = runtimeClosure(lock, pkg.dependencies, Bun.semver.satisfies, WORKSPACE_KEY);
    expect(closureLockProblems(closure, sw.packages)).toEqual([]);
  });

  test("CLI workspace resolution prefers a local pin over a matching hoisted pin in bun.lock", () => {
    if (!IN_MONOREPO) return;
    const lock = parseBunLock(readFileSync(BUN_LOCK, "utf8"));
    const name = "@gravity-ai/api";
    const workspaceName = lock.workspaces[WORKSPACE_KEY]!.name;
    const hoisted = lock.packages[name]!;
    const local = { ...hoisted };
    lock.packages[`${workspaceName}/${name}`] = local;

    const closure = runtimeClosure(lock, pkg.dependencies, Bun.semver.satisfies, WORKSPACE_KEY);
    expect(closure.get(name)).toBe(local);
    expect(closureLockProblems(closure, readSw().packages)).toEqual([]);
  });

  test("carries the reviewed runtime compatibility metadata (engines, install scripts)", () => {
    if (!IN_MONOREPO) {
      console.log("bun.lock not present (public mirror): metadata comparison skipped");
      return;
    }
    const manifests = installedManifestIndex(REPO_ROOT, WORKSPACE_KEY);
    if (manifests.size === 0) {
      console.log("node_modules not installed: manifest comparison skipped");
      return;
    }
    const sw = readSw();
    const lock = parseBunLock(readFileSync(BUN_LOCK, "utf8"));
    const closure = runtimeClosure(lock, pkg.dependencies, Bun.semver.satisfies, WORKSPACE_KEY);
    const bad: string[] = [];
    for (const [key, entry] of closure) {
      const path = npmPath(key);
      const locked = sw.packages[path];
      if (!locked) continue; // missing entries are the graph test's job
      const expected = compatFields(entry, manifests);
      for (const f of ["os", "cpu", "bin", "engines", "hasInstallScript"] as const) {
        const have = (locked as Record<string, unknown>)[f];
        if (!Bun.deepEquals(have, expected[f])) {
          bad.push(`${path}: ${f} ${JSON.stringify(have)} != reviewed ${JSON.stringify(expected[f])}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

// Fixture regressions for the graph semantics themselves — synthetic
// bun.lock/package data, no filesystem or network. Each one pins a rule the
// reviewed implementation must keep; run against the previous code each of
// them exposes the bug it covers.
describe("shrinkwrap-graph semantics", () => {
  const pkgEntry = (spec: string, meta: BunLockPackage["meta"] = {}, integrity?: string): BunLockPackage => ({
    spec,
    resolution: "",
    meta,
    integrity,
  });
  const fakeLock = (packages: Record<string, BunLockPackage>): BunLock => ({ workspaces: {}, packages });

  test("ordinary optionalDependencies are part of the runtime closure", () => {
    const lock = fakeLock({
      app: pkgEntry("app@1.0.0", { optionalDependencies: { opt: "^1.0.0" } }),
      opt: pkgEntry("opt@1.2.3"),
    });
    const closure = runtimeClosure(lock, { app: "1.0.0" }, Bun.semver.satisfies);
    expect([...closure.keys()]).toEqual(["app", "opt"]);
  });

  test("an optionalDependency bun never installed is tolerated, not required", () => {
    const lock = fakeLock({
      app: pkgEntry("app@1.0.0", { optionalDependencies: { absent: "^1.0.0" } }),
    });
    expect([...runtimeClosure(lock, { app: "1.0.0" }, Bun.semver.satisfies).keys()]).toEqual(["app"]);
  });

  test("optional peer edges are skipped even when the peer is installed elsewhere", () => {
    const lock = fakeLock({
      app: pkgEntry("app@1.0.0", { peerDependencies: { zod: "^4.0.0" }, optionalPeers: ["zod"] }),
      zod: pkgEntry("zod@4.4.3"), // hoisted for another consumer — npm would not install it for app
    });
    expect([...runtimeClosure(lock, { app: "1.0.0" }, Bun.semver.satisfies).keys()]).toEqual(["app"]);
  });

  test("required peer edges are followed, and a missing required edge fails", () => {
    const lock = fakeLock({
      app: pkgEntry("app@1.0.0", { peerDependencies: { react: "^19.0.0" } }),
      react: pkgEntry("react@19.2.4"),
    });
    expect([...runtimeClosure(lock, { app: "1.0.0" }, Bun.semver.satisfies).keys()]).toEqual(["app", "react"]);

    const broken = fakeLock({
      app: pkgEntry("app@1.0.0", { peerDependencies: { react: "^19.0.0" } }),
    });
    expect(() => runtimeClosure(broken, { app: "1.0.0" }, Bun.semver.satisfies)).toThrow(
      /app -> react@\^19\.0\.0/,
    );
  });

  test("root resolution checks the declared spec, not just the name", () => {
    const lock = fakeLock({ dep: pkgEntry("dep@2.0.0") });
    // bun.lock holds 2.0.0 but the workspace declared ^1.0.0 — resolving by
    // name alone would pin the wrong package.
    expect(() => runtimeClosure(lock, { dep: "^1.0.0" }, Bun.semver.satisfies)).toThrow(/does not satisfy/);
    // And a root with no bun.lock entry must fail, not silently drop.
    expect(() => runtimeClosure(lock, { ghost: "1.0.0" }, Bun.semver.satisfies)).toThrow(/no entry/);
    // A non-registry root spec can never become a registry pin.
    expect(() => runtimeClosure(lock, { dep: "workspace:*" }, Bun.semver.satisfies)).toThrow(
      /not a registry spec/,
    );
  });

  test("workspace-local roots and their nested dependencies are projected into the standalone package", () => {
    const lock: BunLock = {
      workspaces: { "packages/cli": { name: "free-pi-cli" } },
      packages: {
        dep: pkgEntry("dep@1.0.0"),
        "free-pi-cli/dep": pkgEntry("dep@1.1.0", { dependencies: { child: "2.0.0" } }),
        "free-pi-cli/dep/child": pkgEntry("child@2.0.0"),
        hoisted: pkgEntry("hoisted@3.0.0"),
      },
    };
    const closure = runtimeClosure(lock, { dep: "^1.0.0", hoisted: "3.0.0" }, Bun.semver.satisfies, "packages/cli");
    expect([...closure].map(([key, entry]) => [npmPath(key), entry.spec])).toEqual([
      ["node_modules/dep", "dep@1.1.0"],
      ["node_modules/hoisted", "hoisted@3.0.0"],
      ["node_modules/dep/node_modules/child", "child@2.0.0"],
    ]);
    expect(() => runtimeClosure(lock, { dep: "1.0.0" }, Bun.semver.satisfies, "packages/cli"))
      .toThrow(/free-pi-cli\/dep.*does not satisfy/);
  });

  test("a workspace dependency can be keyed by the workspace path", () => {
    const lock: BunLock = {
      workspaces: { "packages/cli": { name: "free-pi-cli" } },
      packages: {
        "@example/dep": pkgEntry("@example/dep@1.0.0"),
        "packages/cli/@example/dep": pkgEntry("@example/dep@2.0.0", { dependencies: { sibling: "1.0.0" } }),
        "packages/cli/sibling": pkgEntry("sibling@1.0.0"),
      },
    };
    const closure = runtimeClosure(lock, { "@example/dep": "2.0.0" }, Bun.semver.satisfies, "packages/cli");
    expect([...closure].map(([key, entry]) => [key, entry.spec])).toEqual([
      ["@example/dep", "@example/dep@2.0.0"],
      ["sibling", "sibling@1.0.0"],
    ]);
  });

  test("a missing required transitive edge fails the closure", () => {
    const lock = fakeLock({
      app: pkgEntry("app@1.0.0", { dependencies: { gone: "^1.0.0" } }),
    });
    expect(() => runtimeClosure(lock, { app: "1.0.0" }, Bun.semver.satisfies)).toThrow(/gone@\^1\.0\.0/);
  });

  test("closureLockProblems catches integrity, resolved and version drift — and extras", () => {
    const lock = fakeLock({
      a: pkgEntry("a@1.0.0", {}, "sha512-good"),
      b: pkgEntry("b@2.0.0", {}, "sha512-keep"),
    });
    const closure = runtimeClosure(lock, { a: "1.0.0", b: "2.0.0" }, Bun.semver.satisfies);
    const clean = {
      "node_modules/a": { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity: "sha512-good" },
      "node_modules/b": { version: "2.0.0", resolved: "https://registry.npmjs.org/b/-/b-2.0.0.tgz", integrity: "sha512-keep" },
    };
    expect(closureLockProblems(closure, clean)).toEqual([]);
    // Right name and path, wrong tarball hash.
    const tampered = { ...clean, "node_modules/a": { ...clean["node_modules/a"], integrity: "sha512-bad" } };
    expect(closureLockProblems(closure, tampered).join("\n")).toContain("integrity drift");
    // Same name, version rewritten — and a resolved URL pointing elsewhere.
    const rewrote = {
      ...clean,
      "node_modules/a": { version: "9.9.9", resolved: "https://registry.npmjs.org/a/-/a-9.9.9.tgz", integrity: "sha512-good" },
    };
    const problems = closureLockProblems(closure, rewrote).join("\n");
    expect(problems).toContain("!= bun.lock 1.0.0");
    expect(problems).toContain("resolved");
    // An entry the reviewed graph does not contain.
    const extra = { ...clean, "node_modules/smuggled": { version: "1.0.0" } };
    expect(closureLockProblems(closure, extra).join("\n")).toContain("extra node_modules/smuggled");
    // A missing integrity on the reviewed side is a problem too.
    const noIntegrity = new Map(closure);
    noIntegrity.set("b", pkgEntry("b@2.0.0", {}, undefined));
    expect(closureLockProblems(noIntegrity, clean).join("\n")).toContain("no integrity hash");
  });

  test("compatFields fills engines and install scripts from manifests, meta wins", () => {
    const manifests = new Map([
      ["a@1.0.0", { engines: { node: ">=20" }, hasInstallScript: true, bin: { a: "bin.js" } }],
    ]);
    const gap = compatFields(pkgEntry("a@1.0.0"), manifests);
    expect(gap).toEqual({ bin: { a: "bin.js" }, engines: { node: ">=20" }, hasInstallScript: true });
    // bun.lock meta is the reviewed source — it beats the manifest.
    const own = compatFields(
      pkgEntry("a@1.0.0", { engines: { node: ">=22" }, os: ["linux"] }),
      manifests,
    );
    expect(own).toEqual({ os: ["linux"], bin: { a: "bin.js" }, engines: { node: ">=22" }, hasInstallScript: true });
  });

  test("isPlainRegularFile rejects symlinks, directories and missing paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-regfile-"));
    try {
      const real = join(dir, "real.json");
      const link = join(dir, "npm-shrinkwrap.json");
      writeFileSync(real, "{}");
      symlinkSync(real, link);
      expect(isPlainRegularFile(real)).toBe(true);
      expect(isPlainRegularFile(link)).toBe(false);
      expect(isPlainRegularFile(dir)).toBe(false);
      expect(isPlainRegularFile(join(dir, "absent"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unresolvedLockEdges tolerates absent optional edges, still flags required ones", () => {
    const packages = {
      "": { dependencies: { app: "1.0.0" } },
      "node_modules/app": {
        version: "1.0.0",
        dependencies: { gone: "^1.0.0" },
        optionalDependencies: { maybe: "^1.0.0" },
        peerDependencies: { peer: "^1.0.0", loose: "^1.0.0" },
        peerDependenciesMeta: { loose: { optional: true } },
      },
    };
    const { missing } = unresolvedLockEdges(packages, Bun.semver.satisfies);
    expect(missing.join("\n")).toContain("gone@^1.0.0");
    expect(missing.join("\n")).toContain("peer@^1.0.0");
    expect(missing.join("\n")).not.toContain("maybe@^1.0.0");
    expect(missing.join("\n")).not.toContain("loose@^1.0.0");
  });

  test("edgesOf marks optional peer edges, and only those, as optional", () => {
    const entry = pkgEntry("x@1.0.0", {
      dependencies: { d: "1" },
      optionalDependencies: { o: "1" },
      peerDependencies: { p: "1", q: "1" },
      optionalPeers: ["q"],
    });
    const byName = Object.fromEntries(edgesOf(entry).map((e) => [e.name, e]));
    expect(byName.d!.optional).toBe(false);
    expect(byName.o!.optional).toBe(true);
    expect(byName.p!.optional).toBe(false);
    expect(byName.q!.optional).toBe(true);
  });
});
