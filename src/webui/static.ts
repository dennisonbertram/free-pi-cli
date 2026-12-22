// Static asset serving for the web UI bundle (dist/webui). Everything is
// prebuilt at publish time, so this only maps a URL to a file and sets
// cache headers: the HTML is revalidated, hashed asset URLs are immutable.
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export interface AssetResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer | string;
}

/** Resolve a request path to a file under `assetsDir`; null means "not found". */
export function assetPath(assetsDir: string, urlPath: string): string | null {
  const decoded = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  const relative = decoded === "/" || decoded === "" ? "index.html" : decoded.replace(/^\/+/, "");
  const resolved = normalize(join(assetsDir, relative));
  const root = normalize(assetsDir).replace(/[\\/]+$/, "");
  if (resolved !== root && !resolved.startsWith(root + sep)) return null;
  return resolved;
}

export async function readAsset(assetsDir: string, urlPath: string, version: string): Promise<AssetResponse | null> {
  const path = assetPath(assetsDir, urlPath);
  if (!path) return null;
  let body: Buffer;
  try {
    body = await readFile(path);
  } catch {
    return null;
  }
  const ext = extname(path);
  const headers: Record<string, string> = {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "x-content-type-options": "nosniff",
  };
  if (ext === ".html") {
    headers["cache-control"] = "no-cache";
    return { status: 200, headers, body: String(body).replaceAll("__ASSET_VERSION__", encodeURIComponent(version)) };
  }
  headers["cache-control"] = "public, max-age=31536000, immutable";
  return { status: 200, headers, body };
}
