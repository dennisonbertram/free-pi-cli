// /share publishes the session as a page on Freepi Sites; /unshare takes this account's shared pages from this computer offline.
// Accounts get only a few live sites, so all shares are pages of one site, each at a random address. Publishing replaces the
// whole site, so the pages are kept in <agentDir>/shares/<account> and sent again with each new one.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { SiteDetail } from "@freepi/shared/sites";
import { hasCredential } from "@freepi/shared/secret-patterns";
import { probeSites, sitesCall, SITES_DISABLED_TEXT, type SitesClientOptions } from "./sites/client";
import { publishSiteDir } from "./sites/publish";

export interface ShareOptions extends SitesClientOptions {
  agentDir: string;
}

/** What is online: the site's name, and the page file of each shared session. */
interface Shares {
  site: string;
  pages: Record<string, string>;
  /** When a publish got no clear answer: until it settles, "not found" can mean "not there yet". */
  unsure?: number;
}

const INDEX = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Freepi</title><p>Open the full link you were given to see a shared session.</p></html>\n';
const BUSY = "Another /share or /unshare is still running. Try again when it is done.";
const UNSURE_MS = 5 * 60_000;
const SETTLING = "The last /share is still being processed. Try again in a minute.";
const settling = (s: Shares) => s.unsure !== undefined && Date.now() - s.unsure < UNSURE_MS;
const isSite = (s: unknown): s is string => typeof s === "string" && /^shared-[0-9a-f]{16}$/.test(s);
const isPage = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{32}\.html$/.test(s);

/** One folder per account, so switching accounts neither publishes nor forgets the other one's pages. */
async function accountDir(o: ShareOptions): Promise<string> {
  let who = "";
  try {
    const claims = JSON.parse(Buffer.from((await o.getToken()).split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: unknown };
    who = String(claims.sub ?? "");
  } catch {
    // An unreadable token shares one folder; the server still checks who owns the site.
  }
  return join(o.agentDir, "shares", createHash("sha256").update(who).digest("hex").slice(0, 16));
}

// Hidden files are never published, so the record can live beside the pages.
const recordFile = (dir: string) => join(dir, ".shares.json");
function readShares(dir: string): Shares | undefined {
  try {
    const r = JSON.parse(readFileSync(recordFile(dir), "utf8")) as Shares;
    return isSite(r.site) ? { site: r.site, ...(typeof r.unsure === "number" ? { unsure: r.unsure } : {}), pages: Object.fromEntries(Object.entries(r.pages ?? {}).filter(([, p]) => isPage(p))) } : undefined;
  } catch {
    return undefined;
  }
}
const writeShares = (dir: string, s: Shares) => writeFileSync(recordFile(dir), JSON.stringify(s), { mode: 0o600 });

/** Runs one share or unshare at a time across every open CLI: overlapping ones could put pages back online unrecorded. */
async function exclusive<T>(o: ShareOptions, busy: T, run: () => Promise<T>): Promise<T> {
  const lock = join(o.agentDir, "shares.lock");
  const mine = `${process.pid} ${randomBytes(8).toString("hex")}`;
  const take = () => writeFileSync(lock, mine, { flag: "wx", mode: 0o600 });
  const held = () => {
    try {
      if (Date.now() - statSync(lock).mtimeMs > UNSURE_MS) return false; // longer than every timeout here: its pid was reused
      process.kill(Number(readFileSync(lock, "utf8").split(" ")[0]) || -1e9, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const owned = () => existsSync(lock) && readFileSync(lock, "utf8") === mine;
  try {
    take();
  } catch {
    if (held()) return busy;
    rmSync(lock, { force: true });
    try {
      take();
    } catch {
      return busy;
    }
  }
  try {
    return owned() ? await run() : busy;
  } finally {
    if (owned()) rmSync(lock, { force: true });
  }
}

/** Publishes one exported page. `render` writes the HTML file. */
export function publishShare(o: ShareOptions, sessionId: string, render: (path: string) => Promise<unknown>): Promise<{ url: string } | { error: string }> {
  return exclusive<{ url: string } | { error: string }>(o, { error: BUSY }, async () => {
    if (!(await probeSites({ ...o, timeoutMs: 5_000 }))) return { error: SITES_DISABLED_TEXT };
    const dir = await accountDir(o);
    let shares = readShares(dir);
    if (shares) {
      const site = await sitesCall<SiteDetail>({ ...o, timeoutMs: 15_000 }, "GET", `/sites/${shares.site}`);
      if (!site.ok && site.code !== "not_found") return { error: site.text };
      if (!site.ok && settling(shares)) return { error: SETTLING };
      // Taken down on the website: sending the old pages again would put them back online.
      if (!site.ok || site.data.state === "unpublished") shares = undefined;
    }
    shares ??= { site: `shared-${randomBytes(8).toString("hex")}`, pages: {} };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const known = new Set(Object.values(shares.pages));
    for (const f of readdirSync(dir)) if (f.endsWith(".html") && !known.has(f)) rmSync(join(dir, f)); // never published, or taken down
    writeFileSync(join(dir, "index.html"), INDEX);
    const page = shares.pages[sessionId] ?? `${randomBytes(16).toString("hex")}.html`;
    const path = join(dir, page);
    const before = existsSync(path) ? readFileSync(path) : undefined;
    const undo = () => (before ? writeFileSync(path, before) : rmSync(path, { force: true }));
    const next: Shares = { site: shares.site, pages: { ...shares.pages, [sessionId]: page } };
    try {
      await render(path);
      writeShares(dir, { ...next, unsure: Date.now() }); // before sending: /unshare must know the site even if this process dies here
      const r = await publishSiteDir({ ...o, timeoutMs: 120_000, cwd: dir, dir: ".", name: shares.site, skipSecretScan: true });
      if (r.ok) writeShares(dir, next);
      if (r.ok) return { url: new URL(page, `${String(r.details.siteUrl).replace(/\/$/, "")}/`).href };
      const { status, code } = r.details as { status?: number; code?: string };
      if (status !== undefined && !code && (status === 0 || status === 200 || status >= 500)) return { error: "No clear answer from the server, so the page may be online. Run /share again to get its link, or /unshare to take it down." };
      undo();
      writeShares(dir, shares);
      return { error: r.text.split("\n")[0]!.replace(/(Nothing was published)[^.]*\. Nothing was published\.$/, "$1.") };
    } catch (e) {
      undo();
      return { error: e instanceof Error ? e.message : "Could not export the session." };
    }
  });
}

/** Takes the account's shared pages offline. Returns what to tell the user. */
export function unshare(o: ShareOptions): Promise<{ ok: boolean; text: string }> {
  return exclusive(o, { ok: false, text: BUSY }, async () => {
    const dir = await accountDir(o);
    const shares = readShares(dir);
    if (!shares) return { ok: true, text: "This account has no shared sessions from this computer." };
    const r = await sitesCall(o, "DELETE", `/sites/${shares.site}`);
    if (!r.ok && r.code === "not_found" && settling(shares)) return { ok: false, text: SETTLING };
    if (!r.ok && r.code === "site_suspended") return { ok: false, text: "Freepi has already blocked these pages, so nobody can open them." };
    // not_found: nothing was ever published under that name. Any other failure keeps the record, so this can be tried again.
    if (!r.ok && r.code !== "not_found") return { ok: false, text: `Your shared sessions are still online: ${r.text}` };
    rmSync(dir, { recursive: true, force: true });
    return { ok: true, text: "Your shared sessions are taken down. The links stop working within about a minute." };
  });
}

// A full disk or an unwritable folder must not end the session.
const failed = (e: unknown) => ({ error: e instanceof Error ? e.message : "Something went wrong." });

type Entry = { type: string; id: string; parentId: string | null; display?: boolean; systemMessage?: unknown; message?: { role?: string } };
interface ShareSession {
  sessionId: string;
  sessionManager: { getBranch(): unknown[]; getHeader(): object | null };
  exportToHtml(path: string): Promise<unknown>;
}

const NO_IMAGE = "[image not included]";
/**
 * Images are left out: the exporter hides them inside base64 session data, where the server's image screening cannot see them.
 * Covers image parts, any object that says it holds an image, and data: links inside text.
 */
function withoutImages(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/data:(?:image|video)\/[^,\s"']{1,100},[^\s"')<>]*/gi, NO_IMAGE);
  if (Array.isArray(v)) return v.map(withoutImages);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (o.type === "image" || /^image\//i.test(String(o.mimeType ?? o.mediaType ?? o.media_type ?? ""))) return { type: "text", text: NO_IMAGE };
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, withoutImages(x)]));
}

/**
 * The session as the user sees it now: only the current branch, without the system prompt (it carries the user's own AGENTS.md
 * files; a compaction keeps a copy), hidden messages, extension data, or the header's local paths and parent session.
 */
export function shareable(s: ShareSession): ShareSession & { entries: Entry[] } {
  const entries: Entry[] = [];
  for (const { systemMessage: _, ...e } of s.sessionManager.getBranch() as Entry[]) {
    if (e.type === "custom" || e.display === false || e.message?.role === "system") continue;
    entries.push({ ...(withoutImages(e) as Entry), parentId: entries.at(-1)?.id ?? null });
  }
  const { parentSession: _p, cwd: _c, ...header } = (s.sessionManager.getHeader() ?? {}) as Record<string, unknown>;
  const sessionManager = Object.create(s.sessionManager, {
    getEntries: { value: () => entries },
    getBranch: { value: () => entries },
    getLeafId: { value: () => entries.at(-1)?.id ?? null },
    getHeader: { value: () => header },
  });
  return Object.create(s, { entries: { value: entries }, state: { value: {} }, sessionManager: { value: sessionManager } });
}

function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  return v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
}

type Mode = {
  handleShareCommand?: () => Promise<void>;
  showExtensionConfirm?: (title: string, message: string) => Promise<boolean>;
  showStatus?: (msg: string) => void;
  showError?: (msg: string) => void;
  session?: ShareSession;
};

/** Replaces pi's /share, which uploads the whole session, system prompt included, to a GitHub gist. */
export function installShareHandler(mode: object, o: ShareOptions): void {
  const m = mode as Mode;
  m.handleShareCommand = async () => {
    if (!m.session) return;
    const s = shareable(m.session); // taken now, so what is published is what the question was about
    // A new session already holds its model setting, and is only saved to a file once the agent has replied.
    if (!s.entries.some((e) => e.message?.role === "assistant")) return m.showStatus?.("Nothing to share yet.");
    const secret = strings(s.entries).some(hasCredential);
    const ok = await m.showExtensionConfirm?.(
      "Share this session?",
      `${secret ? "Warning: this session contains something that looks like a key or password.\n" : ""}It is published as a web page with your prompts, the replies, the model's thinking, and any file contents and command output the agent saw. Images are left out. Anyone with the link can open it. /unshare takes it down.`,
    );
    if (!ok) return;
    m.showStatus?.("Sharing the session…");
    const r = await publishShare(o, s.sessionId, (path) => s.exportToHtml(path)).catch(failed);
    if ("url" in r) m.showStatus?.(`Shared: ${r.url}\nRun /share again to update it, or /unshare to take it down.`);
    else m.showError?.(`Could not share: ${r.error.replace(/\.?$/, ".")} /export saves the session as a file instead.`);
  };
}

export function createShareExtension(o: ShareOptions): InlineExtension {
  return {
    name: "free-pi-share",
    factory: (pi) =>
      pi.registerCommand("unshare", {
        description: "Take the sessions you shared from this computer offline",
        handler: async (_args, ctx) => {
          const r = await unshare(o).catch((e) => ({ ok: false, text: `Your shared sessions may still be online: ${failed(e).error}` }));
          ctx.ui.notify(r.text, r.ok ? "info" : "error");
        },
      }),
  };
}
