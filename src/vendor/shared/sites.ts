// FreePi Sites shared contract (phase 1). One place for the site manifest
// (`freepi.json`), the three collection rules, limits, the user-content
// domain setting, storage keys, the owner token, the /sites API types and the
// provider interface the server uses to reach Cloudflare (or the local
// Miniflare runtime). Plan: docs/plans/2026-11-22-site-hosting-plan.md.
//
// Everything here must run in Bun, Node, the browser and workerd: no Node
// built-ins, WebCrypto only.
import { z } from "zod";

// ---------------------------------------------------------------------------
// Domain config
// ---------------------------------------------------------------------------

/** Default user-content domain. Change it with the SITES_DOMAIN setting, never in code. */
export const DEFAULT_SITES_DOMAIN = "sandboxes.club";

/** First-party domain: never a user-content domain, or tenant pages would sit on our own site. */
const FIRST_PARTY_DOMAIN = "freepi.ai";

const DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * Parse SITES_DOMAIN: a comma-separated list of user-content domains. The
 * first entry is the primary domain (used for new URLs); every entry is served
 * by the gateway. Unset or blank gives the default. Throws on an invalid entry
 * so a typo fails at startup instead of serving nothing.
 */
export function parseSitesDomains(value: string | undefined | null): string[] {
  const raw = (value ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (raw.length === 0) return [DEFAULT_SITES_DOMAIN];
  const out: string[] = [];
  for (const d of raw) {
    if (!DOMAIN_RE.test(d) || d === FIRST_PARTY_DOMAIN || d.endsWith(`.${FIRST_PARTY_DOMAIN}`)) {
      throw new Error(`invalid SITES_DOMAIN entry: ${JSON.stringify(d)}`);
    }
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

export function siteHostname(name: string, domain: string): string {
  return `${name}.${domain}`;
}

export function siteUrl(name: string, domain: string, scheme: "https" | "http" = "https"): string {
  return `${scheme}://${siteHostname(name, domain)}`;
}

/** Site name for a Host header, or null when the host is not a first-level name under a configured domain. */
export function siteNameFromHost(host: string | null | undefined, domains: readonly string[]): string | null {
  if (!host) return null;
  const h = host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  for (const d of domains) {
    const suffix = `.${d}`;
    if (h.endsWith(suffix)) {
      const label = h.slice(0, -suffix.length);
      if (label && !label.includes(".") && isValidSiteName(label)) return label;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Site names
// ---------------------------------------------------------------------------

export const SITE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,30})[a-z0-9]$/;

export function isValidSiteName(name: string): boolean {
  return typeof name === "string" && SITE_NAME_RE.test(name) && !name.includes("--");
}

// Ported from the Spaces proof (experiments/spaces-cloudflare/src/reserved.js).
const RESERVED_WORDS = new Set([
  "pi",
  // infrastructure
  "www", "mail", "smtp", "imap", "pop", "mx", "ns", "ns1", "ns2", "dns", "api", "admin", "root", "sys", "system",
  "login", "logout", "signin", "signup", "register", "auth", "oauth", "sso", "account", "accounts", "user", "users",
  "claim",
  "me", "dashboard", "console", "portal", "status", "health", "docs", "doc", "blog", "news", "cdn", "static",
  "assets", "files", "img", "images", "media", "download", "downloads", "dev", "staging", "test", "testing", "demo",
  "sandbox", "sandboxes", "app", "apps", "chat", "hello", "search", "search-ai", "ai", "spaces", "space", "sites",
  "spaces-origin", "spaces-fallback",
  // impersonation
  "support", "help", "helpdesk", "billing", "invoice", "invoices", "payment", "payments", "pay", "checkout",
  "secure", "security", "verify", "verification", "official", "team", "staff", "legal", "abuse", "trust", "safety",
  "privacy", "terms", "wallet", "bank", "alert", "alerts", "notice", "notification", "notifications", "update",
  "updates", "password", "passwords", "reset", "recover", "recovery", "unsubscribe", "contact", "info", "no-reply",
  "noreply", "postmaster", "hostmaster", "webmaster", "freepi-support",
  // brands commonly phished
  "paypal", "stripe", "google", "apple", "microsoft", "amazon", "facebook", "meta", "instagram", "github", "coinbase",
  "binance", "metamask", "netflix", "chase", "wellsfargo", "openai", "anthropic", "claude", "chatgpt",
]);

export const RESERVED_SITE_NAMES: ReadonlySet<string> = RESERVED_WORDS;

const BRAND_RE = /fr[e3]+-?p[i1]/;

export function isReservedSiteName(name: string): boolean {
  if (typeof name !== "string") return true;
  const lower = name.toLowerCase();
  if (lower.length < 3) return true;
  if (/^\d+$/.test(lower)) return true;
  if (/^-|-$/.test(lower)) return true;
  if (BRAND_RE.test(lower)) return true;
  if (RESERVED_WORDS.has(lower)) return true;
  for (const word of RESERVED_WORDS) {
    if (lower.startsWith(`${word}-`) || lower.startsWith(`${word}_`) || new RegExp(`^${word}\\d`).test(lower)) return true;
    if (word.length >= 5 && lower.endsWith(`-${word}`)) return true;
  }
  return false;
}

/** `<name>-2`, `<name>-3`, ... : the first suffix not in `taken`. */
export function suggestSiteName(name: string, taken: ReadonlySet<string>): string {
  const base = name.slice(0, 28).replace(/-+$/, "");
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now() % 100000}`;
}

// ---------------------------------------------------------------------------
// Collections and rules
// ---------------------------------------------------------------------------

export const COLLECTION_RULES = ["private-inbox", "public-read", "public-guestbook"] as const;
export type CollectionRule = (typeof COLLECTION_RULES)[number];
export type CollectionActor = "visitor" | "owner";
export type CollectionOp = "add" | "list" | "update" | "delete";

const RULE_TABLE: Record<CollectionRule, Record<CollectionActor, readonly CollectionOp[]>> = {
  "private-inbox": { visitor: ["add"], owner: ["list", "delete"] },
  "public-read": { visitor: ["list"], owner: ["add", "list", "update", "delete"] },
  "public-guestbook": { visitor: ["add", "list"], owner: ["list", "delete"] },
};

/** The single source of truth for the three rules. Enforced by the site runtime; the server re-checks owner writes. */
export function collectionRuleAllows(rule: CollectionRule, actor: CollectionActor, op: CollectionOp): boolean {
  return RULE_TABLE[rule]?.[actor]?.includes(op) ?? false;
}

export const COLLECTION_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const MAX_COLLECTIONS_PER_SITE = 20;

export const CollectionConfigSchema = z.strictObject({
  rule: z.enum(COLLECTION_RULES),
  /** Optional list of field names the agent intends to store; informational for the owner UI. */
  fields: z.array(z.string().min(1).max(64)).max(50).optional(),
});
export type CollectionConfig = z.infer<typeof CollectionConfigSchema>;

/** `freepi.json` at the site root. Unknown keys are rejected so the manifest cannot grow server code by accident. */
export const SiteManifestSchema = z.strictObject({
  name: z.string().refine(isValidSiteName, "invalid site name").optional(),
  title: z.string().max(120).optional(),
  description: z.string().max(300).optional(),
  collections: z
    .record(z.string().regex(COLLECTION_NAME_RE, "invalid collection name"), CollectionConfigSchema)
    .refine((c) => Object.keys(c).length <= MAX_COLLECTIONS_PER_SITE, `at most ${MAX_COLLECTIONS_PER_SITE} collections`)
    .default({}),
});
export type SiteManifest = z.infer<typeof SiteManifestSchema>;

// ---------------------------------------------------------------------------
// Limits (all configurable; defaults are the plan's proposed free allowance)
// ---------------------------------------------------------------------------

export const SitesLimitsSchema = z.object({
  maxSitesPerAccount: z.number().int().min(0).default(3),
  maxSiteBytes: z.number().int().min(1).default(50 * 1024 * 1024),
  maxFileBytes: z.number().int().min(1).default(10 * 1024 * 1024),
  maxFilesPerSite: z.number().int().min(1).default(500),
  maxRowsPerSite: z.number().int().min(1).default(10_000),
  maxRowBytes: z.number().int().min(1).default(4096),
  maxViewsPerDay: z.number().int().min(1).default(50_000),
  maxAddsPerIpPerHour: z.number().int().min(1).default(30),
  maxPublishesPerHour: z.number().int().min(1).default(30),
  maxVersionsKept: z.number().int().min(1).default(10),
});
export type SitesLimits = z.infer<typeof SitesLimitsSchema>;

// ---------------------------------------------------------------------------
// Storage layout shared by the server, the gateway and the site runtime
// ---------------------------------------------------------------------------

/** Workers KV key prefix for the Space list. Value: JSON SpaceEntry. */
export const SITE_KV_PREFIX = "site:";
export function siteKvKey(name: string): string {
  return `${SITE_KV_PREFIX}${name}`;
}

/** Safe relative file path inside a site: no leading slash, no `..`, no backslash, no empty or dot segments. */
export function isSafeSitePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** R2 object key for one file of one immutable version. */
export function siteObjectKey(siteId: string, versionId: string, path: string): string {
  if (!isSafeSitePath(path)) throw new Error(`unsafe site path: ${JSON.stringify(path)}`);
  return `sites/${siteId}/${versionId}/${path}`;
}

/**
 * Gateway denylist: a file whose R2 object key has a row in the platform D1 table `blocked_files` (primary key = this value) is not served
 * (HTTP 451), whatever the site entry says. Written by infra/sites-screen-hosted.ts to take a screened file offline without deleting or
 * moving it. D1 is used, not KV, because KV caches misses at the edge for 60 s or more, so a new block would take effect late.
 * The value is the SHA-256 of the object key, a fixed length for any path.
 */
export async function siteBlockedId(objectKey: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(objectKey)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export const BLOCKED_FILES_DDL = "CREATE TABLE IF NOT EXISTS blocked_files (id TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at TEXT NOT NULL)";

export type SiteStatus = "active" | "suspended";

/**
 * One site as the gateway sees it, written to KV by apps/server on every
 * change. The gateway serves from this alone, so visitors keep working while
 * the API box is down. An unpublished site has no KV entry.
 */
export interface SpaceEntry {
  siteId: string;
  name: string;
  status: SiteStatus;
  /** Workers for Platforms script name of this site's runtime Worker. */
  scriptName: string;
  activeVersionId: string;
  /** Files of the active version: path -> content type. The runtime serves only these. */
  files: Record<string, string>;
  title?: string;
  description?: string;
  collections: Record<string, CollectionConfig>;
  /** The server's runtime quotas for this site; the gateway prefers them over its own defaults. */
  limits?: Pick<SitesLimits, "maxRowsPerSite" | "maxRowBytes" | "maxAddsPerIpPerHour">;
  /** ISO time; set only while the site is unclaimed (anonymous MCP publish). The gateway shows the expiry in the bar and refuses /_db. */
  unclaimedUntil?: string;
  updatedAt: string;
}

/** Headers the gateway sets on the request it dispatches to the site runtime (after stripping every incoming x-freepi-* header). */
export const RUNTIME_HEADERS = {
  /** JSON RuntimeContext. */
  context: "x-freepi-runtime",
  /** "1" when the request carried a valid owner token for this site. */
  owner: "x-freepi-owner",
  /** Hashed visitor IP for rate limits (never the raw IP). */
  visitor: "x-freepi-visitor",
} as const;

export interface RuntimeContext {
  siteId: string;
  name: string;
  versionId: string;
  files: Record<string, string>;
  collections: Record<string, CollectionConfig>;
  limits: Pick<SitesLimits, "maxRowsPerSite" | "maxRowBytes" | "maxAddsPerIpPerHour">;
  /** The gateway holds a Turnstile site key, so visitor adds must be verified; the runtime fails closed without a secret. */
  turnstileRequired?: boolean;
}

// ---------------------------------------------------------------------------
// Collections HTTP API on each site (served under /_db/ by the runtime)
//
//   GET    /_db/collections                        owner: {collections: CollectionSummary[]}
//   GET    /_db/collections/:c/rows?limit&cursor   list (rule-checked) -> ListRowsResponse
//   POST   /_db/collections/:c/rows   {data}       add  (rule-checked) -> {row}
//   PATCH  /_db/collections/:c/rows/:id {data}     update (owner, rule-checked) -> {row}
//   DELETE /_db/collections/:c/rows/:id            delete (owner, rule-checked) -> {ok:true}
//
// Owner requests carry `Authorization: Bearer <site owner token>`; the gateway
// verifies it and sets RUNTIME_HEADERS.owner. Visitor requests carry none.
// ---------------------------------------------------------------------------

export const SITE_DB_PREFIX = "/_db/";

export type RowData = Record<string, string | number | boolean | null>;

export interface SiteRow {
  id: string;
  collection: string;
  data: RowData;
  createdAt: string;
  updatedAt: string;
}

export const RowDataSchema = z.record(
  z.string().min(1).max(64),
  z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]),
);
export const RowWriteSchema = z.strictObject({ data: RowDataSchema });

/**
 * A real embedded file: a data URI of an image, video or PDF with a payload (base64 with any media-type parameters, or percent-encoded text such
 * as an SVG). Prose that merely names "data:image/png" is not one. Tested on the raw value and on its percent-decoded form.
 */
const EMBEDDED_FILE = /data:(?:image|video)\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*;base64,[A-Za-z0-9+/=\s\\]{64,}|data:application\/pdf(?:;[a-z0-9=.+-]+)*;base64,[A-Za-z0-9+/=\s\\]{64,}|data:image\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,(?:%[0-9a-f]{2}|[A-Za-z0-9+/=_.~-]){64,}/i;
const decoded = (v: string): string => { try { return decodeURIComponent(v); } catch { return v; } };
const hasFile = (v: string): boolean => EMBEDDED_FILE.test(v) || EMBEDDED_FILE.test(decoded(v));
/** True when any string inside a row body (JSON value, form field or raw text) carries an embedded image, video or PDF. Rows hold text. */
export function rowHasEmbeddedFile(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return hasFile(value);
  if (depth > 6 || value === null || typeof value !== "object") return false;
  return Object.values(value).some((v) => rowHasEmbeddedFile(v, depth + 1));
}
/** The same check on a raw request body. The content type is not trusted to pick the parser: the raw text, the JSON values and the form fields are all tested. */
export function rowBodyHasEmbeddedFile(text: string): boolean {
  if (hasFile(text)) return true;
  try { if (rowHasEmbeddedFile(JSON.parse(text))) return true; } catch { /* not JSON */ }
  try { if ([...new URLSearchParams(text).values()].some(hasFile)) return true; } catch { /* not a form */ }
  return false;
}

export interface ListRowsResponse {
  rows: SiteRow[];
  nextCursor: string | null;
}

export interface CollectionSummary {
  name: string;
  rule: CollectionRule;
  rowCount: number;
}

export type SiteDbErrorCode =
  | "bad_request"
  | "not_found"
  | "collection_not_found"
  | "rule_denied"
  | "row_too_large"
  | "site_full"
  | "rate_limited"
  | "turnstile_failed";

export interface SiteDbError {
  error: { code: SiteDbErrorCode; message: string };
}

// ---------------------------------------------------------------------------
// Owner token: short-lived HMAC-SHA256, issued by apps/server, checked by the
// gateway. Format: base64url(JSON payload) "." base64url(signature).
// ---------------------------------------------------------------------------

export const MAX_OWNER_TOKEN_TTL_SECONDS = 15 * 60;

interface OwnerTokenPayload {
  v: 1;
  sid: string;
  scope: "owner";
  exp: number;
}

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** `now` is unix seconds (injectable for tests). */
export async function signSiteOwnerToken(
  input: { siteId: string; ttlSeconds: number; now?: number },
  secret: string,
): Promise<string> {
  if (!secret || secret.length < 32) throw new Error("site owner token secret must be at least 32 characters");
  if (!(input.ttlSeconds > 0 && input.ttlSeconds <= MAX_OWNER_TOKEN_TTL_SECONDS)) throw new Error("ttl out of range");
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const payload: OwnerTokenPayload = { v: 1, sid: input.siteId, scope: "owner", exp: now + input.ttlSeconds };
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  return `${body}.${b64urlEncode(await hmac(secret, body))}`;
}

export async function verifySiteOwnerToken(
  token: string | null | undefined,
  expected: { siteId: string; now?: number },
  secret: string,
): Promise<boolean> {
  if (!token || !secret || token.length > 1024) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [body, sig] = parts as [string, string];
  const sigBytes = b64urlDecode(sig);
  if (!sigBytes) return false;
  if (!constantTimeEqual(await hmac(secret, body), sigBytes)) return false;
  const raw = b64urlDecode(body);
  if (!raw) return false;
  let payload: OwnerTokenPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return false;
  }
  const now = expected.now ?? Math.floor(Date.now() / 1000);
  return payload?.v === 1 && payload.scope === "owner" && payload.sid === expected.siteId && typeof payload.exp === "number" && now < payload.exp;
}

// ---------------------------------------------------------------------------
// apps/server /sites API (user's FreePi bearer token on every route except
// GET /sites/config and the public report form)
//
//   GET    /sites/config                    SitesConfigResponse (no auth; CLI feature probe)
//   GET    /sites                           {sites: SiteSummary[]}
//   POST   /sites/publish  PublishSiteRequest   -> PublishSiteResponse (creates the site on first publish)
//   GET    /sites/:name                     SiteDetail
//   POST   /sites/:name/rollback {versionId} -> SiteDetail
//   DELETE /sites/:name                     unpublish (KV entry removed; files and data kept) -> {ok:true}
//   GET    /sites/:name/data                {collections: CollectionSummary[]}
//   GET    /sites/:name/data/:collection?limit&cursor   ListRowsResponse
//   POST   /sites/:name/data/:collection    {data} -> {row}      (owner write; rule-checked)
//   PATCH  /sites/:name/data/:collection/:id {data} -> {row}
//   DELETE /sites/:name/data/:collection/:id -> {ok:true}
//   GET    /sites/report?site=<name>        HTML report form (public; linked from the site bar)
//   POST   /sites/report                    {site, reason, details?} or form-encoded (public, rate-limited)
//   GET    /admin/sites/reports             admin
//   POST   /admin/sites/:name/suspend       admin {reason}
//   POST   /admin/sites/:name/restore       admin
//
// Website dashboard (apps/web) routes, same gate as /internal/account-github/*
// (FREEPI_WEB_SERVICE_TOKEN bearer + the Clerk-resolved identity fields in the
// JSON body, see apps/web/lib/account-github.ts):
//
//   POST /internal/account-sites/list      {...identity}                  -> {sites: SiteSummary[]}
//   POST /internal/account-sites/detail    {...identity, name}            -> SiteDetail
//   POST /internal/account-sites/data      {...identity, name}            -> {collections: CollectionSummary[]}
//   POST /internal/account-sites/rows      {...identity, name, collection, limit?, cursor?} -> ListRowsResponse
//   POST /internal/account-sites/unpublish {...identity, name}            -> {ok:true}
//
// They answer 404 {code:"not_found"} when SITES_ENABLED is off.
//
// When SITES_ENABLED is off every route except /sites/config answers 404
// {error:"sites_disabled"} and /sites/config answers {enabled:false}.
// ---------------------------------------------------------------------------

export interface SitesConfigResponse {
  enabled: boolean;
  /** Present when enabled. The first is the primary domain for new sites. */
  domains?: string[];
  limits?: SitesLimits;
}

export const SiteFileSchema = z.strictObject({
  path: z.string().refine(isSafeSitePath, "unsafe path"),
  contentType: z.string().max(100).optional(),
  /** File bytes, base64 (phase 1 uploads go through the server). */
  contentBase64: z.string(),
});
export type SiteFile = z.infer<typeof SiteFileSchema>;

export const PublishSiteRequestSchema = z.strictObject({
  name: z.string().refine(isValidSiteName, "invalid site name"),
  files: z.array(SiteFileSchema).min(1),
  /** Parsed `freepi.json`. When omitted the server reads `freepi.json` from `files` if present. */
  manifest: SiteManifestSchema.optional(),
  /** "artifact" for create_artifact, "site" for free_pi_sites. Informational. */
  kind: z.enum(["artifact", "site"]).default("site"),
});
export type PublishSiteRequest = z.input<typeof PublishSiteRequestSchema>;

export type SiteState = "live" | "suspended" | "unpublished";

export interface SiteSummary {
  name: string;
  url: string;
  state: SiteState;
  title: string | null;
  activeVersionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SiteVersionSummary {
  id: string;
  number: number;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
  active: boolean;
}

export interface SiteDetail extends SiteSummary {
  versions: SiteVersionSummary[];
  collections: CollectionSummary[] | Array<{ name: string; rule: CollectionRule }>;
  suspendedReason?: string | null;
}

export interface PublishSiteResponse {
  site: SiteSummary;
  versionId: string;
  created: boolean;
  /** Always shown to the user: the page is public and may be cached or indexed. */
  notice: string;
}

/** Error body of every /sites route. */
export interface SitesApiError {
  error: string;
  message: string;
  /** For name_taken / name_reserved. */
  suggestion?: string;
}

export const SITES_PUBLIC_NOTICE =
  "This site is public: anyone with the link can see it, and it may be cached or indexed. Free sites show a small \"Made on sandboxes.club\" bar — no ads.";

/**
 * The consent_version a brand-new FreePi account records when the sites claim page provisions it:
 * the product's current consent-text version (the same version the CLI's consent.ts records for
 * every sign-up — the "ads + training" text with the Terms and Privacy links). The claim page only
 * sends it after the new user checks the agreement box, and the claim route refuses to provision
 * without exactly this version — never "freepi_bots", which is the Bots app's own consent marker.
 */
export const ACCOUNT_CONSENT_VERSION = "4";

// ---------------------------------------------------------------------------
// Provider: how apps/server reaches the hosting platform. Two
// implementations: `cloudflare` (REST API) and `local` (the Miniflare dev
// runtime in apps/sites-gateway, through LOCAL_CONTROL below).
// ---------------------------------------------------------------------------

export interface ProvisionedSite {
  scriptName: string;
  databaseId: string;
}

export interface ProviderFile {
  path: string;
  contentType: string;
  body: Uint8Array;
}

export interface SiteFetchRequest {
  method: string;
  /** Path and query on the site, e.g. "/_db/collections/bookings/rows?limit=50". */
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface SiteFetchResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface SitesProvider {
  readonly kind: "cloudflare" | "local";
  /** Idempotent: create the site's D1 and upload the site runtime Worker bound to it (and to the files bucket). */
  provisionSite(input: { siteId: string; name: string; turnstileSecret?: string }): Promise<ProvisionedSite>;
  /** Write one immutable version's files under siteObjectKey(siteId, versionId, path). */
  putVersionFiles(input: { siteId: string; versionId: string; files: ProviderFile[] }): Promise<void>;
  /** Delete one version's stored files, by their exact paths under siteObjectKey(siteId, versionId, path). */
  deleteVersionFiles(input: { siteId: string; versionId: string; paths: string[] }): Promise<void>;
  /** Write (or overwrite) the KV entry the gateway serves from. */
  putSpace(entry: SpaceEntry): Promise<void>;
  /** Remove the KV entry (unpublish). Files and data are kept. */
  deleteSpace(name: string): Promise<void>;
  /**
   * Fully remove a site — the Worker script, the D1 database, every stored file under
   * `sites/<siteId>/` and the KV entry — tolerating parts that are already gone. Used by the
   * unclaimed-site sweeper only: owner unpublish keeps files and data for a later republish.
   */
  removeSite(input: { siteId: string; name: string; scriptName: string | null; databaseId: string | null }): Promise<void>;
  /** Send a request to the site through the gateway (used for owner data operations). */
  siteFetch(input: { name: string; domain: string; request: SiteFetchRequest }): Promise<SiteFetchResponse>;
}

/**
 * Control API of the local dev runtime (`apps/sites-gateway`, Miniflare). It
 * listens on its own port, separate from the public gateway port, and requires
 * `Authorization: Bearer <LOCAL_CONTROL_TOKEN>`. It exists only locally and
 * mirrors SitesProvider one-to-one.
 */
export const LOCAL_CONTROL = {
  /** POST {siteId, name} -> ProvisionedSite */
  provision: "/__control/provision",
  /** POST {siteId, versionId, files: [{path, contentType, contentBase64}]} -> {ok:true};
      DELETE {siteId, versionId, paths: [string]} -> {ok:true} */
  files: "/__control/files",
  /** PUT body = JSON SpaceEntry -> {ok:true} */
  putSpace: "/__control/space",
  /** DELETE /__control/space/:name -> {ok:true} */
  deleteSpace: "/__control/space/",
  /** POST {siteId, name} -> {ok:true}; removes the worker, its files and the KV entry */
  remove: "/__control/remove",
  /** POST {host, request: SiteFetchRequest} -> SiteFetchResponse */
  fetch: "/__control/fetch",
  /** GET -> {ok:true} */
  health: "/__control/health",
} as const;
