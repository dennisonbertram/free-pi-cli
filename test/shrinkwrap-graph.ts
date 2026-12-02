// Shared graph math for the published npm-shrinkwrap.json: parse the monorepo
// bun.lock, walk the runtime closure of packages/cli's production dependencies,
// and translate bun's nested install paths to npm's lockfile paths.
//
// Lives in test/ so it mirrors into the public repo together with
// npm-shrinkwrap.test.ts — the mirror copies src/, test/ and skills/ but not
// scripts/. The generator (scripts/gen-shrinkwrap.ts, monorepo-only) imports
// it too, so the check verifies exactly what the generator produces.
//
// bun.lock is JSONC (trailing commas allowed). Its `packages` map keys are
// install paths relative to the root node_modules: a nested key like
// "axios/https-proxy-agent" means node_modules/axios/node_modules/
// https-proxy-agent, and "jayson/@types/ws" means node_modules/jayson/
// node_modules/@types/ws — i.e. each key is a chain of package names, and a
// scoped name occupies two raw segments.

import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface BunLockPackage {
  /** "name@version" identity string. */
  spec: string;
  resolution: string;
  meta: {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalPeers?: string[];
    bin?: Record<string, string>;
    os?: string | string[];
    cpu?: string | string[];
    engines?: Record<string, string>;
    [k: string]: unknown;
  };
  integrity?: string;
}

export interface BunLock {
  workspaces: Record<string, { name?: string; dependencies?: Record<string, string> }>;
  packages: Record<string, BunLockPackage>;
}

/** Parse bun.lock (JSONC with trailing commas). */
export function parseBunLock(text: string): BunLock {
  const data = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")) as {
    workspaces: BunLock["workspaces"];
    packages: Record<string, [string, string, BunLockPackage["meta"], string?]>;
  };
  const packages: Record<string, BunLockPackage> = {};
  for (const [key, entry] of Object.entries(data.packages)) {
    packages[key] = { spec: entry[0], resolution: entry[1], meta: entry[2] ?? {}, integrity: entry[3] };
  }
  return { workspaces: data.workspaces, packages };
}

/** Split a bun.lock packages key into package names (a scoped name is one item). */
export function packageChain(key: string): string[] {
  const raw = key.split("/");
  const out: string[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i]!.startsWith("@") && i + 1 < raw.length) {
      out.push(`${raw[i]}/${raw[i + 1]}`);
      i += 2;
    } else {
      out.push(raw[i]!);
      i += 1;
    }
  }
  return out;
}

/** The bun.lock key for the package containing `key`, or "" for a top-level entry. */
export function parentKey(key: string): string {
  const chain = packageChain(key);
  return chain.length > 1 ? chain.slice(0, -1).join("/") : "";
}

/** Last package name in a bun.lock key. */
export function packageName(key: string): string {
  const chain = packageChain(key);
  return chain[chain.length - 1]!;
}

/** npm lockfile path for a bun.lock key: "a/b" -> "node_modules/a/node_modules/b". */
export function npmPath(key: string): string {
  return `node_modules/${packageChain(key).join("/node_modules/")}`;
}

/** Inverse of npmPath: "node_modules/a/node_modules/b" -> ["a","b"]. "" for the root. */
export function npmPathChain(path: string): string[] {
  if (path === "") return [];
  const raw = path.split("/");
  const out: string[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i] !== "node_modules") throw new Error(`not a node_modules lock path: ${path}`);
    const seg = raw[i + 1];
    if (seg === undefined) throw new Error(`not a node_modules lock path: ${path}`);
    if (seg.startsWith("@")) {
      out.push(`${seg}/${raw[i + 2] ?? ""}`);
      i += 3;
    } else {
      out.push(seg);
      i += 2;
    }
  }
  return out;
}

/**
 * Resolve dependency `name` required by the package at bun.lock key `at`:
 * node-style walk-up — deepest nested match wins, then each ancestor, then the
 * top level. Returns the bun.lock key, or null when nothing provides it.
 */
export function resolveKey(lock: BunLock, name: string, at: string, workspacePrefix?: string): string | null {
  for (let prefix = at; ; prefix = prefix === workspacePrefix ? "" : parentKey(prefix)) {
    const key = prefix ? `${prefix}/${name}` : name;
    if (lock.packages[key]) return key;
    if (!prefix) return null;
  }
}

/**
 * Resolve dependency `name` required by the package at npm lock path `atPath`
 * ("" is the root). Walks node_modules levels up from the requiring package.
 * Returns the npm lock path, or null when no entry provides it.
 */
export function resolveNpmPath(
  packages: Record<string, unknown>,
  name: string,
  atPath: string,
): string | null {
  const chain = npmPathChain(atPath);
  for (let depth = chain.length; depth >= 0; depth--) {
    const prefix = chain.slice(0, depth).join("/node_modules/");
    const candidate = prefix ? `node_modules/${prefix}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[candidate]) return candidate;
  }
  return null;
}

/** Version out of a bun.lock identity spec like "@scope/name@1.2.0". */
export function specVersion(spec: string): string {
  return spec.slice(spec.lastIndexOf("@") + 1);
}

export interface ClosureEdge {
  name: string;
  spec: string;
  kind: "dependencies" | "optionalDependencies" | "peerDependencies";
  /**
   * True for edges npm may legitimately leave uninstalled: optional peers,
   * and ordinary optionalDependencies bun could not install.
   */
  optional: boolean;
}

/**
 * The dependency edges of a bun.lock entry: deps + optional deps + peers.
 * optionalDependencies are real installs — npm installs them (tolerating
 * failure), so they belong in the runtime closure exactly like `dependencies`.
 * Optional peers are the only edges npm never installs on their own account.
 */
export function edgesOf(entry: BunLockPackage): ClosureEdge[] {
  const { meta } = entry;
  const optionalPeers = new Set(meta.optionalPeers ?? []);
  const edges: ClosureEdge[] = [];
  for (const kind of ["dependencies", "optionalDependencies"] as const) {
    for (const [name, spec] of Object.entries(meta[kind] ?? {})) {
      edges.push({ name, spec, kind, optional: kind === "optionalDependencies" });
    }
  }
  for (const [name, spec] of Object.entries(meta.peerDependencies ?? {})) {
    edges.push({ name, spec, kind: "peerDependencies", optional: optionalPeers.has(name) });
  }
  return edges;
}

/** Specs a lockfile is not expected to satisfy via the registry. */
const NON_REGISTRY_SPEC = /^(npm:|workspace:|link:|file:|git|https?:|catalog:)/;

/**
 * The bun.lock keys forming the runtime closure of `roots` (a dependencies
 * map of name -> spec): every package npm would install for the CLI, in the
 * layout bun chose.
 *
 * Resolve roots from the workspace before looking at hoisted entries and
 * check every selected version against the manifest. The standalone package
 * has no enclosing workspace, so drop that prefix when emitting npm paths.
 *
 * Edge rules mirror npm's install semantics:
 * - optional peer edges are skipped — npm never installs a package on account
 *   of an optional peer; when something real requires it, the real edge
 *   reaches it. (In the monorepo, optional-peer candidates like zod are
 *   hoisted for other workspaces, so following those edges would pull in
 *   packages the CLI's published lock must not contain.)
 * - ordinary optionalDependencies are followed — npm installs them when they
 *   resolve. One bun never installed (no lock entry) is skipped, matching
 *   npm's tolerance for a missing optional dep.
 * - non-registry specs (workspace:, link:, file:) are skipped — workspace
 *   deps are bundled into dist, not installed.
 * - a required edge with no bun.lock entry is a problem: under npm that edge
 *   would resolve to a floating registry version — nondeterministic drift.
 * `satisfies` is injected so this file stays free of Bun-only APIs.
 */
export function runtimeClosure(
  lock: BunLock,
  roots: Record<string, string>,
  satisfies: (version: string, spec: string) => boolean,
  workspaceKey?: string,
): Map<string, BunLockPackage> {
  const workspacePrefixes = workspaceKey
    ? [...new Set([lock.workspaces[workspaceKey]?.name ?? workspaceKey, workspaceKey])]
    : [];
  const workspacePrefixFor = (key: string) => workspacePrefixes.find((prefix) => key.startsWith(`${prefix}/`));
  const out = new Map<string, BunLockPackage>();
  const sources = new Map<string, string>();
  const queue: string[] = [];
  const problems: string[] = [];
  const enqueue = (key: string) => {
    const prefix = workspacePrefixFor(key);
    const standaloneKey = prefix ? key.slice(prefix.length + 1) : key;
    const existing = sources.get(standaloneKey);
    if (existing) {
      if (existing !== key) problems.push(`${existing} and ${key} both map to ${npmPath(standaloneKey)}`);
      return;
    }
    sources.set(standaloneKey, key);
    out.set(standaloneKey, lock.packages[key]!);
    queue.push(key);
  };
  for (const [name, spec] of Object.entries(roots)) {
    if (NON_REGISTRY_SPEC.test(spec)) {
      problems.push(`root dependency ${name}@${spec} is not a registry spec — npm-shrinkwrap cannot pin it`);
      continue;
    }
    const localKey = workspacePrefixes.map((prefix) => `${prefix}/${name}`).find((key) => lock.packages[key]);
    const key = localKey ?? resolveKey(lock, name, "");
    if (!key) {
      problems.push(`root dependency ${name}@${spec} has no entry in bun.lock`);
      continue;
    }
    const found = specVersion(lock.packages[key]!.spec);
    let ok = false;
    try {
      ok = satisfies(found, spec);
    } catch {
      ok = false;
    }
    if (!ok) {
      problems.push(
        `root dependency ${name}@${spec}: bun.lock resolved ${found} at ${key} — does not satisfy the declared spec`,
      );
      continue;
    }
    enqueue(key);
  }
  while (queue.length) {
    const key = queue.shift()!;
    const entry = lock.packages[key]!;
    const workspacePrefix = workspacePrefixFor(key);
    for (const edge of edgesOf(entry)) {
      if (edge.kind === "peerDependencies" && edge.optional) continue;
      if (NON_REGISTRY_SPEC.test(edge.spec)) continue;
      const resolved = resolveKey(lock, edge.name, key, workspacePrefix);
      if (!resolved) {
        if (!edge.optional) {
          problems.push(`${key} -> ${edge.name}@${edge.spec} (${edge.kind}) has no entry in bun.lock`);
        }
        continue;
      }
      enqueue(resolved);
    }
  }
  if (problems.length) {
    throw new Error(`bun.lock runtime closure is incomplete:\n  ${problems.join("\n  ")}`);
  }
  return out;
}

/** Deterministic npm tarball URL for a registry package. */
export function tarballUrl(name: string, version: string): string {
  return `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;
}

export interface LockPackageEntry {
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/**
 * Internal completeness of an npm lockfile: every dependency edge declared by
 * an entry must resolve to an in-lock version that satisfies the spec.
 * Absent optional edges (optional peers, and optionalDependencies npm could
 * not install) are tolerated — npm tolerates them too. An optionalDependency
 * that IS expected (present in the reviewed bun.lock closure) is enforced by
 * the closure comparison, which checks membership, version, resolved URL and
 * integrity per entry — that is where drift cannot hide.
 * `satisfies` is injected so the same check runs under Bun and node/tsc.
 */
export function unresolvedLockEdges(
  packages: Record<string, LockPackageEntry>,
  satisfies: (version: string, spec: string) => boolean,
): { missing: string[]; unsatisfied: string[] } {
  const missing: string[] = [];
  const unsatisfied: string[] = [];
  for (const [path, entry] of Object.entries(packages)) {
    const edges: Array<[string, string, boolean]> = [];
    for (const [n, s] of Object.entries(entry.dependencies ?? {})) edges.push([n, s, false]);
    if (path === "") for (const [n, s] of Object.entries(entry.devDependencies ?? {})) edges.push([n, s, false]);
    for (const [n, s] of Object.entries(entry.optionalDependencies ?? {})) edges.push([n, s, true]);
    for (const [n, s] of Object.entries(entry.peerDependencies ?? {})) {
      edges.push([n, s, entry.peerDependenciesMeta?.[n]?.optional === true]);
    }
    for (const [name, spec, optional] of edges) {
      if (NON_REGISTRY_SPEC.test(spec)) continue;
      const hit = resolveNpmPath(packages, name, path);
      if (!hit) {
        if (!optional) missing.push(`${path} -> ${name}@${spec}`);
        continue;
      }
      const version = packages[hit]!.version!;
      if (!satisfies(version, spec)) {
        unsatisfied.push(`${path} -> ${name}@${spec} resolved to ${hit}@${version}`);
      }
    }
  }
  return { missing, unsatisfied };
}

interface LockEntryLite {
  version?: string;
  resolved?: string;
  integrity?: string;
}

/**
 * Drift between the reviewed bun.lock runtime closure and an npm-shrinkwrap
 * packages map: every closure member must appear at its npm path with the
 * bun.lock version, resolved URL and integrity hash — and the shrinkwrap must
 * not carry entries the reviewed graph does not contain. Comparing all three
 * fields is what catches a lock that pins the right name to the wrong
 * tarball, or a tarball whose contents no longer match the reviewed hash.
 */
export function closureLockProblems(
  closure: Map<string, BunLockPackage>,
  packages: Record<string, LockEntryLite>,
): string[] {
  const problems: string[] = [];
  const expected = new Map([...closure.keys()].map((k) => [npmPath(k), k]));
  for (const [key, entry] of closure) {
    const path = npmPath(key);
    const want = specVersion(entry.spec);
    const locked = packages[path];
    if (!locked) {
      problems.push(`missing ${path}@${want}`);
      continue;
    }
    if (locked.version !== want) {
      problems.push(`${path}: shrinkwrap ${locked.version} != bun.lock ${want}`);
    }
    const wantResolved = entry.resolution || tarballUrl(packageName(key), want);
    if (locked.resolved !== wantResolved) {
      problems.push(`${path}: resolved ${JSON.stringify(locked.resolved)} != ${JSON.stringify(wantResolved)}`);
    }
    if (!entry.integrity) {
      problems.push(`${path}@${want}: bun.lock registry entry has no integrity hash`);
    } else if (locked.integrity !== entry.integrity) {
      problems.push(`${path}: integrity drift — shrinkwrap ${locked.integrity} != bun.lock ${entry.integrity}`);
    }
  }
  for (const path of Object.keys(packages)) {
    if (path === "") continue;
    if (!expected.has(path)) {
      problems.push(`extra ${path}@${packages[path]!.version} — not in the bun.lock runtime closure`);
    }
  }
  return problems;
}

/** Runtime-compatibility fields npm honors when installing a package. */
export const COMPAT_FIELDS = ["os", "cpu", "bin", "engines", "hasInstallScript"] as const;

export interface InstalledManifest {
  os?: string | string[];
  cpu?: string | string[];
  bin?: Record<string, string>;
  engines?: Record<string, string>;
  hasInstallScript?: boolean;
}

const readDir = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

/**
 * name@version -> runtime-compat metadata, read from the installed
 * node_modules tree. bun.lock does not record `engines` or install-script
 * flags; the installed manifests are the deterministic source (bun installed
 * exactly what bun.lock pins). Two layouts are covered:
 * - bun's isolated store: node_modules/.bun/<name>@<version>[+hash]/ holds
 *   each package instance at node_modules/<name>/package.json
 * - the flat view: node_modules/<name> or node_modules/@scope/<name>
 * Indexed by the manifest's own name@version, never the directory name, so
 * peer-hash variants of one version collapse to the same entry.
 */
export function installedManifestIndex(root: string, workspaceKey?: string): Map<string, InstalledManifest> {
  const index = new Map<string, InstalledManifest>();
  const readManifest = (pkgDir: string) => {
    let m: {
      name?: string;
      version?: string;
      os?: string | string[];
      cpu?: string | string[];
      bin?: Record<string, string> | string;
      engines?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    try {
      m = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    } catch {
      return;
    }
    if (typeof m.name !== "string" || typeof m.version !== "string") return;
    const s = m.scripts ?? {};
    const manifest: InstalledManifest = {
      os: m.os,
      cpu: m.cpu,
      bin: typeof m.bin === "string" ? { [m.name]: m.bin } : m.bin,
      engines: m.engines,
      hasInstallScript: Boolean(s.preinstall || s.install || s.postinstall) || undefined,
    };
    index.set(`${m.name}@${m.version}`, manifest);
  };
  const nm = join(root, "node_modules");
  for (const storeKey of readDir(join(nm, ".bun"))) {
    if (storeKey === "node_modules" || storeKey.startsWith(".")) continue;
    const at = storeKey.lastIndexOf("@");
    if (at <= 0) continue;
    readManifest(join(nm, ".bun", storeKey, "node_modules", ...storeKey.slice(0, at).split("+")));
  }
  const scanModules = (dir: string) => {
    const scanPackage = (path: string) => {
      readManifest(path);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
      const nested = join(path, "node_modules");
      if (lstatSync(nested, { throwIfNoEntry: false })?.isDirectory()) scanModules(nested);
    };
    for (const top of readDir(dir)) {
      if (top.startsWith(".")) continue;
      if (top.startsWith("@")) {
        for (const sub of readDir(join(dir, top))) scanPackage(join(dir, top, sub));
      } else {
        scanPackage(join(dir, top));
      }
    }
  };
  scanModules(nm);
  if (workspaceKey) scanModules(join(root, workspaceKey, "node_modules"));
  return index;
}

/**
 * The runtime-compat fields to seed into a lock entry: bun.lock's own meta
 * wins (it is the reviewed source), the installed manifest fills what
 * bun.lock does not record (engines, install scripts).
 */
export function compatFields(
  entry: BunLockPackage,
  manifests: Map<string, InstalledManifest>,
): Record<string, unknown> {
  const m = manifests.get(entry.spec);
  const out: Record<string, unknown> = {};
  for (const f of COMPAT_FIELDS) {
    const v = entry.meta[f] ?? m?.[f];
    if (v !== undefined) out[f] = v;
  }
  return out;
}

/**
 * True when `path` exists as a real regular file — not a symlink and not a
 * directory. npm packs the shrinkwrap source as a regular file; a symlink at
 * that path would let the tarball (and any verification reading it) silently
 * follow content outside the package.
 */
export function isPlainRegularFile(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}
