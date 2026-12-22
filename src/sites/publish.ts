// Reads a site folder from disk and publishes it. The server re-checks everything; these checks
// give clear errors and keep the user's own secrets and hidden files off the public internet.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isReservedSiteName, isValidSiteName, SITES_PUBLIC_NOTICE, SiteManifestSchema } from "@freepi/shared/sites";
import type { PublishSiteResponse, SiteManifest, SitesLimits } from "@freepi/shared/sites";
import { hasCredential, SECRET_SCAN_CAP } from "@freepi/shared/secret-patterns";
import { cleanText, probeSites, safeUrl, sitesCall, SITES_DISABLED_TEXT, type SitesClientOptions } from "./client";

export interface PublishSiteDirOptions extends SitesClientOptions {
  cwd: string;
  name: string;
  dir: string;
  signal?: AbortSignal;
  /** /share only: it scans the session text itself; the exported page holds it encoded, and its viewer code trips the scan. */
  skipSecretScan?: boolean;
}
export interface ToolOutcome { ok: boolean; text: string; details: Record<string, unknown> }
export const outcome = (ok: boolean, text: string, details: Record<string, unknown> = {}): ToolOutcome => ({ ok, text, details: { ok, ...details } });

const SKIP_DIRS = new Set(["node_modules"]);
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8", json: "application/json", txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8", xml: "application/xml", svg: "image/svg+xml", webmanifest: "application/manifest+json",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", mp3: "audio/mpeg", mp4: "video/mp4", webm: "video/webm", pdf: "application/pdf",
};
export const contentTypeFor = (path: string) => TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

const TEXT_TYPE = /^(text\/|application\/(json|xml|manifest\+json)|image\/svg)/;

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Folder walk: skips hidden entries, node_modules and symlinks (reported by name), never leaves
 *  the folder. `neverPublish` (the project's local artifacts/ folder) is skipped silently. */
function walk(root: string, limits: SitesLimits, neverPublish: string): { files: Array<{ path: string; bytes: Buffer }>; skipped: string[] } | string {
  const files: Array<{ path: string; bytes: Buffer }> = [];
  const skipped: string[] = [];
  let total = 0;
  const visit = (abs: string, rel: string): string | undefined => {
    for (const ent of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.name.startsWith(".") || SKIP_DIRS.has(ent.name) || ent.isSymbolicLink()) { skipped.push(r); continue; }
      const p = join(abs, ent.name);
      if (p === neverPublish) continue;
      if (ent.isDirectory()) { const e = visit(p, r); if (e) return e; continue; }
      if (!ent.isFile()) { skipped.push(r); continue; }
      const st = lstatSync(p);
      if (files.length >= limits.maxFilesPerSite) return `The folder has more than ${limits.maxFilesPerSite} files (the limit is ${limits.maxFilesPerSite} files). Nothing was published.`;
      if (st.size > limits.maxFileBytes) return `${r} is over the per-file size limit of ${limits.maxFileBytes} bytes. Nothing was published.`;
      total += st.size;
      if (total > limits.maxSiteBytes) return `The folder is over the total size limit of ${limits.maxSiteBytes} bytes. Nothing was published.`;
      files.push({ path: r, bytes: readFileSync(p) });
    }
    return undefined;
  };
  const err = visit(root, "");
  return err ?? { files, skipped };
}

/** The tool's publish path as a plain function (an end-to-end script drives exactly this). */
export async function publishSiteDir(o: PublishSiteDirOptions): Promise<ToolOutcome> {
  if (!isValidSiteName(o.name)) return outcome(false, "Invalid site name: use 3 to 32 lowercase letters, digits and single hyphens. Nothing was published.");
  if (isReservedSiteName(o.name)) return outcome(false, `The name "${o.name}" is reserved. Pick another name. Nothing was published.`);
  const cfg = await probeSites(o, o.signal);
  if (!cfg) return outcome(false, SITES_DISABLED_TEXT);

  let base: string;
  let root: string;
  try {
    base = realpathSync(resolve(o.cwd));
    root = realpathSync(resolve(base, o.dir));
    if (!inside(base, root) || !lstatSync(root).isDirectory()) throw new Error("outside");
  } catch {
    return outcome(false, "The site folder must be an existing folder inside the current project (no symlinks out of it). Nothing was published.");
  }

  // create_artifact's local folder is never published: skipped in the walk, refused as the site dir.
  const artifactsDir = join(base, "artifacts");
  if (root === artifactsDir) return outcome(false, "The artifacts/ folder is local; it is never published. Pick the site folder instead. Nothing was published.");

  const read = walk(root, cfg.limits, artifactsDir);
  if (typeof read === "string") return outcome(false, read);
  const { files, skipped } = read;
  if (!files.some((f) => f.path === "index.html")) return outcome(false, "The folder needs an index.html at its top level. Nothing was published.");

  for (const f of o.skipSecretScan ? [] : files) {
    if (!TEXT_TYPE.test(contentTypeFor(f.path)) && f.bytes.subarray(0, 8192).includes(0)) continue; // binary; a NUL byte does not hide a text file
    // Same detector and bound as the server's create_website scan (SECRET_SCAN_CAP, first hit wins).
    const text = f.bytes.subarray(0, SECRET_SCAN_CAP).toString("utf8");
    if (hasCredential(text)) {
      return outcome(false, `Refused: ${cleanText(f.path).slice(0, 120)} contains something that looks like a secret (key, token, password or private key). Nothing was published. Remove it and tell the user.`);
    }
  }

  let manifest: SiteManifest | undefined;
  const mf = files.find((f) => f.path === "freepi.json");
  if (mf) {
    let parsed: unknown;
    try { parsed = JSON.parse(mf.bytes.toString("utf8")); } catch { return outcome(false, "freepi.json is not valid JSON. Nothing was published."); }
    const v = SiteManifestSchema.safeParse(parsed);
    if (!v.success) {
      const issues = v.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${cleanText(i.message)}`).join("; ");
      return outcome(false, `freepi.json is invalid (${issues}). Nothing was published.`);
    }
    manifest = v.data;
  }

  const res = await sitesCall<PublishSiteResponse>(o, "POST", "/sites/publish", {
    name: o.name,
    kind: "site",
    files: files.map((f) => ({ path: f.path, contentType: contentTypeFor(f.path), contentBase64: f.bytes.toString("base64") })),
  }, o.signal);
  if (!res.ok) return outcome(false, `${res.text} Nothing was published.`, { code: res.code, status: res.status, suggestion: res.suggestion });

  const url = safeUrl(res.data.site?.url);
  if (!url) return outcome(false, "Freepi sent an unexpected reply. Try again.", { status: 200 });
  const collections = Object.entries(manifest?.collections ?? {}).map(([n, c]) => `${n} (${c.rule})`);
  const lines = [
    `Published "${o.name}" (version ${cleanText(String(res.data.versionId))}, ${res.data.created ? "new site" : "updated"}).`,
    `URL: ${url}`,
    `Collections: ${collections.length ? collections.join(", ") : "none"}`,
    ...(skipped.length ? [`Skipped (hidden, node_modules or symlinks): ${skipped.slice(0, 10).map((s) => cleanText(s).slice(0, 80)).join(", ")}${skipped.length > 10 ? `, and ${skipped.length - 10} more` : ""}`] : []),
    cleanText(res.data.notice || SITES_PUBLIC_NOTICE),
    "Show the user the URL exactly as given.",
  ];
  return outcome(true, lines.join("\n"), { siteUrl: url, versionId: res.data.versionId });
}
