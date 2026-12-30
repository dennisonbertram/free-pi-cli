// Agent Drive: the user's free encrypted file storage, included with FreePi. Three tools (agent_drive_save, _get, _list)
// and the /drive command. The account is created on first use: POST /me/agent-drive on the FreePi server returns a scoped
// Agent Drive key; the 32-byte drive key is generated HERE and never leaves this computer (not sent to FreePi or to Agent
// Drive). Encryption and file I/O go through @dennisonbertram/agent-drive, so files stay readable by the real Agent Drive
// CLI and MCP. Local state is <agentDir>/agent-drive.json (0600). No key or token ever appears in tool output or a notice.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AgentDriveApiError, AgentDriveClient, DriveCryptoError, decodeDriveKey, generateDriveKey } from "@dennisonbertram/agent-drive";
import { plaintextSize } from "@dennisonbertram/agent-drive/crypto";
import { atomicRename } from "./atomic-rename";
import { friendlyStatus, friendlyThrown } from "./friendly-error";

export const AGENT_DRIVE_SAVE_TOOL = "agent_drive_save";
export const AGENT_DRIVE_GET_TOOL = "agent_drive_get";
export const AGENT_DRIVE_LIST_TOOL = "agent_drive_list";
export const AGENT_DRIVE_TOOL_NAMES = [AGENT_DRIVE_SAVE_TOOL, AGENT_DRIVE_GET_TOOL, AGENT_DRIVE_LIST_TOOL] as const;

export const AGENT_DRIVE_TIP =
  "Your free Agent Drive is ready — encrypted storage for your work that follows you across machines. Its key lives only on this computer. Back it up now with: /drive backup ~/agent-drive-recovery.txt";

/** First-start offer (once per computer, signed-in users without a drive). The prompt is the feature announcement. */
export const OFFER_TITLE = "New: a private cloud drive for your agent";
export const OFFER_BODY =
  "Your agent gets an encrypted cloud drive to keep its work: 5 GB, free. Files are encrypted on this computer and private to you. No one at Freepi can open them. Ask your agent any time to get a file back.\n\nSet it up now? You can also type /drive later, or let your agent set it up when it needs it (it will ask you first).";
export const OFFER_DECLINED_TEXT =
  "No problem. Type /drive any time to set it up. If your agent wants to use it, it will ask you first.";
/** Asked before a tool would create the drive, when the user has not said yes yet. */
export const USE_TITLE = "Set up Agent Drive?";
export const USE_BODY =
  "Your agent wants to save files to Agent Drive, a free encrypted cloud drive (5 GB). Files are encrypted on this computer and private to you. No one at Freepi can open them.\n\nSet it up now?";
export const NOT_SET_UP_TEXT =
  "Agent Drive is not set up, and the user has not agreed to set it up. Do not call Agent Drive tools again unless the user asks. They can set it up with /drive.";

export const AGENT_DRIVE_GUIDELINES = [
  "Agent Drive is the user's free encrypted file storage, included with FreePi. Files saved there persist across sessions and machines.",
  "When you finish something the user will want to keep (a plan, report, design, generated asset, or handoff notes), save it with agent_drive_save and tell the user the path.",
  "At the start of work that may continue an earlier session, check agent_drive_list for earlier notes or handoffs.",
  "Never save secrets, .env files or credentials to Agent Drive unless the user asks.",
];

/** Said once, when FreePi reports the drive or the whole account was deleted on the Agent Drive website. */
export const DRIVE_DELETED_TEXT = "Your Agent Drive was deleted on agentdrive.xyz. Agent Drive is now off. Run /drive setup to start a new one.";
/** After that: the tools and /drive answer this without contacting anyone, until the user runs /drive setup. */
export const DRIVE_OFF_TEXT = "Agent Drive is off on this computer. Only the user can turn it back on, with /drive setup.";
export const DRIVE_DELETING_TEXT = "Your Agent Drive is being deleted on agentdrive.xyz, so it cannot be used.";
/** /drive setup when the drive was deleted but the Agent Drive account still exists: Agent Drive will not grant a second drive. */
export const SETUP_DELETED_TEXT =
  "Your Agent Drive was deleted on agentdrive.xyz, and Freepi cannot set up a new one while that Agent Drive account exists. Email legal@freepi.ai for help.";

export const SECOND_MACHINE_TEXT =
  "This Agent Drive already has files, but its key is not on this computer. Run /drive import <recovery-file> with the recovery file you made with /drive backup on your other computer.";

/** Files read or written in one call; the library holds the whole file in memory. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const RECOVERY_MAX_BYTES = 64 * 1024;
const BUNDLE_PREFIX = "adcred1.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** .env*, *.pem, *.key, private ssh keys (id_rsa, not id_rsa.pub), credentials files, this tool's own state. */
const SECRET_NAME = /^(\.env(\..*)?|.*\.pem|.*\.key|id_[^.]+|.*credentials.*|\.npmrc|\.netrc|\.pgpass|agent-drive\.json(\.deleted-.*)?)$/i;

export type DriveState = {
  api_url: string;
  api_key: string;
  account_id: string;
  drive_id: string;
  drive_key: string;
  created_at: string;
  /** The Freepi user this drive belongs to (the session JWT's subject). */
  freepi_user_id: string;
  /** Optional human-readable account hint (GitHub handle or email) for diagnostics. */
  account_label?: string;
  backed_up_at?: string;
  /** When this computer's key-check upload claimed the drive. Until it is set, every open retries the claim before the drive is used. */
  claimed_at?: string;
};

export interface AgentDriveOptions {
  /** True on a guest-trial session: no offer, no account. */
  isGuest?: () => boolean;
  baseUrl: string;
  getToken: () => string | Promise<string>;
  agentDir: string;
  fetchImpl?: typeof fetch;
  /** The tool call's own abort signal (the user pressed Esc): cancels any Agent Drive request in flight. */
  signal?: AbortSignal;
}

/** Each Agent Drive request is bounded: metadata calls (list, usage, the key check, the FreePi account call) and transfers. */
const METADATA_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;
const bounded = (o: AgentDriveOptions, ms: number, own?: AbortSignal | null) =>
  AbortSignal.any([AbortSignal.timeout(ms), ...(o.signal ? [o.signal] : []), ...(own ? [own] : [])]);
/** A fetch for the Agent Drive client in which every request has a timeout and follows the tool's abort signal. */
const boundedFetch = (o: AgentDriveOptions, ms: number) => (input: Request | string | URL, init?: RequestInit) =>
  (o.fetchImpl ?? fetch)(input, { ...init, signal: bounded(o, ms, init?.signal) });

/** `code` is set when FreePi says the drive was deleted, or is being deleted, on the Agent Drive website. */
type Fail = { ok: false; text: string; code?: "deleted" | "deleting" };
const fail = (text: string, code?: Fail["code"]): Fail => ({ ok: false, text, ...(code ? { code } : {}) });
const errorCode = (e: unknown) => (typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined);

export const agentDriveStatePath = (agentDir: string) => join(agentDir, "agent-drive.json");
/** Per-account Agent Drive key file used when another Freepi account already owns `agent-drive.json` on this computer. */
export const agentDriveAccountStatePath = (agentDir: string, userId: string) =>
  join(agentDir, `agent-drive-${createHash("sha256").update(userId).digest("hex").slice(0, 16)}.json`);
/** True for `agent-drive.json`, `agent-drive-<hash>.json`, and rotated `.deleted-*` variants. */
export const isAgentDriveStateFilename = (name: string) => /^agent-drive(?:-[0-9a-f]{16})?\.json(?:\.|$)/i.test(name);
/** The user's answer to the Agent Drive offer: "yes" or "no", or "off" after the drive was deleted on the Agent Drive website
 * (never asked again; only /drive setup turns it back on). Not a secret; absent until they answer. */
export const agentDriveOfferPath = (agentDir: string) => join(agentDir, "agent-drive-offer.json");
type Offer = "yes" | "no" | "off";
export async function readOffer(agentDir: string): Promise<Offer | null> {
  try {
    const v = (JSON.parse(await readFile(agentDriveOfferPath(agentDir), "utf8")) as { answer?: unknown }).answer;
    return v === "yes" || v === "no" || v === "off" ? v : null;
  } catch {
    return null;
  }
}
export async function writeOffer(agentDir: string, answer: Offer): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(agentDriveOfferPath(agentDir), `${JSON.stringify({ answer, at: new Date().toISOString() })}\n`);
}
/** Whether this computer already has a drive key file for `userId` (or any drive when `userId` is omitted). */
export async function hasLocalDrive(agentDir: string, userId?: string): Promise<boolean> {
  if (userId) {
    const perAccount = await readDriveState(agentDriveAccountStatePath(agentDir, userId)).catch(() => null);
    if (perAccount && perAccount.freepi_user_id === userId) return true;
    const legacy = await readDriveState(agentDriveStatePath(agentDir)).catch(() => null);
    return legacy !== null && legacy.freepi_user_id === userId;
  }
  return (await readDriveState(agentDriveStatePath(agentDir)).catch(() => null)) !== null;
}

/** Written create-only with the drive key the moment a computer claims an empty drive: a second computer then sees a
 * non-empty drive and asks for /drive import instead of making a second key, and import checks a recovery key against it. */
export const KEY_CHECK_PATH = "/.freepi/key-check";
const KEY_CHECK_TEXT = "Agent Drive key check (FreePi). Do not delete.";
/** Under /.freepi/ (any case, any extra slashes): FreePi's own files, never listed or written by the tools. */
const hidden = (path: string) => path.split("/").find(Boolean)?.toLowerCase() === ".freepi";

/** The signed-in Freepi user id and optional handle/email label from the session JWT (the server verifies every call). */
async function currentAccount(o: AgentDriveOptions): Promise<{ userId: string; label?: string } | null> {
  try {
    const payload = (await o.getToken()).split(".")[1] ?? "";
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const sub = claims.sub;
    if (typeof sub !== "string" || !sub) return null;
    const rawHandle = claims.github_handle ?? claims.handle ?? claims.username;
    const handle = typeof rawHandle === "string" && rawHandle.trim() ? `@${rawHandle.trim().replace(/^@/, "")}` : undefined;
    const email = typeof claims.email === "string" && claims.email.trim() ? claims.email.trim() : undefined;
    return { userId: sub, label: handle ?? email };
  } catch {
    return null;
  }
}
async function currentUser(o: AgentDriveOptions): Promise<string | null> {
  return (await currentAccount(o))?.userId ?? null;
}
export function otherAccountText(label?: string): string {
  return label
    ? `The Agent Drive on this computer belongs to a different Freepi account (${label}). Sign in with that account (/login) to use it.`
    : "The Agent Drive on this computer belongs to a different Freepi account. Sign in with that account (/login) to use it.";
}
export const OTHER_ACCOUNT_TEXT = otherAccountText();

// ---- local state ------------------------------------------------------------------------------------------------

function validState(v: unknown): v is DriveState {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return false;
  for (const k of ["api_url", "api_key", "account_id", "drive_id", "drive_key", "created_at", "freepi_user_id"]) if (typeof o[k] !== "string" || !o[k]) return false;
  for (const k of ["account_label", "backed_up_at", "claimed_at"]) if (o[k] !== undefined && typeof o[k] !== "string") return false;
  try {
    decodeDriveKey(o.drive_key as string);
    return true;
  } catch {
    return false;
  }
}

/** Opens without following a symlink (same care as credentials.ts). Missing = null; the content never appears in an error. */
async function readPrivate(path: string, maxBytes: number): Promise<string | null> {
  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile()) throw new Error(`${path} is not a regular file`);
      if (st.size > maxBytes) throw new Error(`${path} is too large`);
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    if (errorCode(e) === "ELOOP") throw new Error(`${path} is a symlink; refusing to read it`);
    throw e;
  }
}

export async function readDriveState(path: string): Promise<DriveState | null> {
  const raw = await readPrivate(path, RECOVERY_MAX_BYTES);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!validState(parsed)) throw new Error(`${path} is damaged. It was left unchanged; move it away only if you have a backup of its key.`);
  return parsed;
}

/**
 * Publish `tmp` at `path` without ever replacing an existing file: link() is atomic and fails with EEXIST,
 * but some kernels refuse hard links outright (Android/Termux under SELinux: EACCES, some network filesystems:
 * EPERM/ENOTSUP). There, an exclusive create ("wx") keeps the same never-replace guarantee; the copy is not
 * atomic, so a crash mid-copy can leave a partial file, but a wrong key is never published over a good one.
 */
async function publishExclusive(tmp: string, path: string): Promise<"written" | "exists"> {
  try {
    await link(tmp, path);
    return "written";
  } catch (e) {
    const code = errorCode(e);
    if (code === "EEXIST") return "exists";
    if (code !== "EACCES" && code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw e;
  }
  let dest: Awaited<ReturnType<typeof open>>;
  try {
    dest = await open(path, "wx", 0o600);
  } catch (e) {
    if (errorCode(e) === "EEXIST") return "exists";
    throw e;
  }
  try {
    await dest.chmod(0o600);
    await dest.writeFile(await readFile(tmp));
    await dest.sync(); // the key must be on disk before anything is encrypted with it
  } finally {
    await dest.close();
  }
  return "written";
}

/** Atomic 0600 write. `onlyIfMissing` publishes exclusively (see publishExclusive), so two terminals provisioning at once keep one key. */
async function writeDriveState(path: string, state: DriveState, onlyIfMissing = false): Promise<"written" | "exists"> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.agent-drive.json.${randomUUID()}`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(JSON.stringify(state, null, 2));
    await handle.sync(); // the key must be on disk before anything is encrypted with it
  } finally {
    await handle.close();
  }
  try {
    if (onlyIfMissing) return await publishExclusive(tmp, path);
    const cur = await lstat(path).catch(() => null);
    if (cur && !cur.isFile()) throw new Error(`${path} is not a regular file`);
    await atomicRename(tmp, path);
    return "written";
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/** Changes only the given fields, on the CURRENT file, so a key refresh and a backup never undo each other. */
async function updateDriveState(path: string, driveKey: string, patch: Partial<Pick<DriveState, "api_url" | "api_key" | "backed_up_at" | "claimed_at">>): Promise<DriveState> {
  const cur = await readDriveState(path);
  if (!cur || cur.drive_key !== driveKey) throw new Error("The Agent Drive key on this computer changed during this command. Nothing was changed; try again.");
  const next = { ...cur, ...patch };
  await writeDriveState(path, next);
  return next;
}

// ---- provisioning -----------------------------------------------------------------------------------------------

type Account = { api_url: string; api_key: string; account_id: string; drive_id: string; plan: string; created: boolean };

/** POST /me/agent-drive: this user's Agent Drive account and a freshly minted scoped key. With `driveId` (a key refresh) Agent Drive
 * only refreshes that drive and never creates an account: a deleted drive or account answers 410 instead. */
export async function requestAccount(o: AgentDriveOptions, driveId?: string): Promise<{ ok: true; account: Account } | Fail> {
  try {
    const res = await (o.fetchImpl ?? fetch)(`${o.baseUrl}/me/agent-drive`, {
      method: "POST",
      headers: { authorization: `Bearer ${await o.getToken()}`, ...(driveId ? { "content-type": "application/json" } : {}) },
      ...(driveId ? { body: JSON.stringify({ drive_id: driveId }) } : {}),
      signal: bounded(o, METADATA_TIMEOUT_MS),
    });
    if (res.status === 404) return fail("Agent Drive is not available on this FreePi server yet.");
    const body = (await res.json().catch((e: unknown) => {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw e; // not "an unexpected reply"
      return null;
    })) as Record<string, unknown> | null;
    if (body?.code === "agent_drive_deleted") return fail(SETUP_DELETED_TEXT, "deleted");
    if (body?.code === "agent_drive_deleting") return fail(DRIVE_DELETING_TEXT, "deleting");
    if (!res.ok) return fail(friendlyStatus(res.status, "user", typeof body?.message === "string" ? body.message : undefined));
    const str = (k: string) => typeof body?.[k] === "string" && (body[k] as string).length > 0;
    if (!str("api_url") || !str("api_key") || !str("account_id") || !str("drive_id")) return fail("FreePi sent an unexpected reply. Try again.");
    return { ok: true, account: { api_url: body!.api_url as string, api_key: body!.api_key as string, account_id: body!.account_id as string, drive_id: body!.drive_id as string, plan: String(body!.plan ?? "free"), created: body!.created === true } };
  } catch (e) {
    return fail(friendlyThrown(e));
  }
}

const clientFor = (s: Pick<DriveState, "api_url" | "api_key" | "drive_key">, o: AgentDriveOptions, timeoutMs = METADATA_TIMEOUT_MS) =>
  new AgentDriveClient({ apiUrl: s.api_url, apiKey: s.api_key, driveKey: s.drive_key, fetch: boundedFetch(o, timeoutMs) });

export type Drive = { ok: true; state: DriveState; statePath: string; client: AgentDriveClient; created: boolean };

/**
 * Resolves the state file for `userId` without ever disturbing another account's key:
 * 1. Check the per-account file (`agent-drive-<hash>.json`).
 * 2. Check the legacy file (`agent-drive.json`): use it if it belongs to `userId`;
 *    if it belongs to a different account, leave it untouched and assign `userId` its own per-account file.
 * 3. If neither exists, use `agent-drive.json` (backwards-compatible default for single-account machines).
 */
async function resolveDriveSlot(
  agentDir: string,
  userId: string,
): Promise<{ ok: true; statePath: string; existing: DriveState | null } | Fail> {
  const accountPath = agentDriveAccountStatePath(agentDir, userId);
  const perAccount = await readDriveState(accountPath);
  if (perAccount) {
    if (perAccount.freepi_user_id !== userId) return fail(otherAccountText(perAccount.account_label));
    return { ok: true, statePath: accountPath, existing: perAccount };
  }
  const legacyPath = agentDriveStatePath(agentDir);
  const legacy = await readDriveState(legacyPath);
  if (legacy) {
    if (legacy.freepi_user_id === userId) return { ok: true, statePath: legacyPath, existing: legacy };
    // Another Freepi account owns legacy `agent-drive.json`: keep it intact and give this account its own file.
    return { ok: true, statePath: accountPath, existing: null };
  }
  return { ok: true, statePath: legacyPath, existing: null };
}

/** The local drive, provisioning it on first use, and claimed (see claimDrive) before it is returned. Never generates a key over
 * a drive that already has files. A rejected Agent Drive key (401) during the claim is replaced once, as in withDrive. */
export async function openDrive(o: AgentDriveOptions): Promise<Drive | Fail> {
  const d = await localDrive(o);
  if (!d.ok) return d;
  try {
    return await claimDrive(o, d);
  } catch (e) {
    const fresh = await recover(o, d, e);
    if (!fresh) throw e;
    return fresh.ok ? claimDrive(o, fresh) : fresh;
  }
}

async function localDrive(o: AgentDriveOptions): Promise<Drive | Fail> {
  const acct = await currentAccount(o);
  if (!acct) return fail("Sign in with GitHub (/login) to use Agent Drive.");
  const { userId: user, label } = acct;
  const slot = await resolveDriveSlot(o.agentDir, user);
  if (!slot.ok) return slot;
  const { statePath: path, existing } = slot;
  if (existing) {
    return { ok: true, state: existing, statePath: path, client: clientFor(existing, o), created: false };
  }
  // Off (the drive was deleted on the website): never make an account, even for a call that passed its check before the turn-off.
  if ((await readOffer(o.agentDir)) === "off") return fail(DRIVE_OFF_TEXT);
  const acc = await requestAccount(o);
  if (!acc.ok) {
    if (acc.code === "deleted") await writeOffer(o.agentDir, "off"); // the tools and the first-start offer stop asking
    return acc;
  }
  const probe = new AgentDriveClient({ apiUrl: acc.account.api_url, apiKey: acc.account.api_key, fetch: boundedFetch(o, METADATA_TIMEOUT_MS) });
  if ((await probe.list(acc.account.drive_id, undefined, 1)).items.length > 0) return fail(SECOND_MACHINE_TEXT);
  const { plan: _plan, created: _created, ...rest } = acc.account;
  const state: DriveState = {
    ...rest,
    drive_key: generateDriveKey(),
    created_at: new Date().toISOString(),
    freepi_user_id: user,
    ...(label ? { account_label: label } : {}),
  };
  // The key is durable here before anything is encrypted with it.
  if ((await writeDriveState(path, state, true)) === "exists") {
    // Another terminal provisioned first: use its key, never a second one.
    const theirs = await readDriveState(path);
    if (!theirs || theirs.freepi_user_id !== user) return fail("Agent Drive setup was interrupted. Try again.");
    return { ok: true, state: theirs, statePath: path, client: clientFor(theirs, o), created: false };
  }
  return { ok: true, state, statePath: path, client: clientFor(state, o), created: true };
}

export const KEY_CONFLICT_TEXT =
  "This computer's Agent Drive key does not open your drive's key-check file. Another computer probably set up the drive first (or the key-check file is damaged). Nothing was changed. If another computer set it up: back up this key (/drive backup <file>), move agent-drive.json out of the Freepi folder, then run /drive import <recovery-file> with that computer's recovery file.";

/** Whether the drive's key-check file opens with this key. Throws on anything inconclusive (network, quota, server errors). */
async function keyCheck(d: Drive): Promise<"ours" | "theirs" | "missing"> {
  try {
    await d.client.get(d.state.drive_id, KEY_CHECK_PATH, { maxPlaintextBytes: 1024 });
    return "ours";
  } catch (e) {
    if (e instanceof AgentDriveApiError && e.status === 404) return "missing";
    if (e instanceof DriveCryptoError) return "theirs";
    throw e;
  }
}

/**
 * Claims the drive for this computer's key and records it (claimed_at). Until that is recorded the claim is retried on every open,
 * so a key whose claim failed is never used. The key-check file is read first (a drive claimed by 0.6.31, which did not record
 * claimed_at, needs no write); a missing one is written create-only, and a 409 means someone wrote it meanwhile, so it is read again.
 * A key-check this key cannot open (another computer claimed the drive, or the file is damaged) leaves the key in place, unclaimed
 * and unused, and tells the user how to import: the key may already protect files, and moving a state file that another terminal
 * may be changing could move the wrong key. Other errors are thrown; the drive stays unclaimed and unused until a later call succeeds.
 */
async function claimDrive(o: AgentDriveOptions, d: Drive): Promise<Drive | Fail> {
  if (d.state.claimed_at) return d;
  let check = await keyCheck(d);
  if (check === "missing") {
    try {
      // Not cancelled with the tool call: a half-made claim would let another computer claim this drive with a second key.
      await clientFor(d.state, { ...o, signal: undefined }).put(d.state.drive_id, KEY_CHECK_PATH, new TextEncoder().encode(KEY_CHECK_TEXT), { mode: "create" });
      check = "ours";
    } catch (e) {
      if (!(e instanceof AgentDriveApiError && e.status === 409)) throw e;
      check = await keyCheck(d);
    }
  }
  if (check === "theirs") return fail(KEY_CONFLICT_TEXT);
  if (check === "missing") throw new Error("Agent Drive's key check disappeared while this computer was claiming the drive. Try again.");
  const state = await updateDriveState(d.statePath, d.state.drive_key, { claimed_at: new Date().toISOString() });
  return { ...d, state, client: clientFor(state, o) };
}

/** A fresh Agent Drive API key from FreePi for the same drive, keeping the drive key. When the drive or the whole account was
 * deleted on the Agent Drive website, Agent Drive is turned off instead (see turnOff). An older Agent Drive ignores drive_id and,
 * after an account purge, hands back a brand-new drive: that is the same case, and the new drive is never adopted. */
async function refreshDrive(o: AgentDriveOptions, d: Drive): Promise<Drive | Fail> {
  const acc = await requestAccount(o, d.state.drive_id);
  if (!acc.ok) return acc.code === "deleted" ? turnOff(o, d) : acc;
  if (acc.account.drive_id !== d.state.drive_id) return turnOff(o, d);
  const state = await updateDriveState(d.statePath, d.state.drive_key, { api_url: acc.account.api_url, api_key: acc.account.api_key });
  return { ...d, state, client: clientFor(state, o) };
}

/**
 * The drive was deleted on the Agent Drive website (or the whole account, whose keys and files are gone): this computer's key no
 * longer opens anything. Its state file is renamed to <stateFile>.deleted-<date> (never deleted: the key may still open a
 * backup somewhere) and Agent Drive is turned off ("off"), so nothing asks again, nothing uploads with the old key and no new
 * account is made. Only /drive setup turns it back on.
 */
async function turnOff(o: AgentDriveOptions, d: Drive): Promise<Fail> {
  const path = d.statePath;
  const cur = await readDriveState(path).catch(() => null);
  if (cur?.drive_key !== d.state.drive_key) return fail("The Agent Drive key on this computer changed during this command. Nothing was changed; try again.");
  let dest = `${path}.deleted-${new Date().toISOString().slice(0, 10)}`;
  if (await lstat(dest).catch(() => null)) dest = `${dest}-${Date.now()}`;
  await writeOffer(o.agentDir, "off"); // first: once the key file is gone, nothing may provision with a stale "yes"
  await atomicRename(path, dest);
  return fail(`${DRIVE_DELETED_TEXT} The old key file was kept at ${dest}.`, "deleted");
}

/** Whether the drive itself is gone: a 404 on a one-item list (a missing file never 404s a list). */
async function driveGone(d: Drive): Promise<boolean> {
  try {
    await d.client.list(d.state.drive_id, undefined, 1);
    return false;
  } catch (e) {
    return e instanceof AgentDriveApiError && e.status === 404;
  }
}

/** After an Agent Drive error: a rejected key (401) or a key that lost the drive (403: the drive was deleted on the website while
 * the key stays active) is refreshed from FreePi, which turns Agent Drive off when the drive is gone; the caller retries once
 * with the fresh key and shows a second failure as it is. A 404 for the whole drive asks FreePi the same way. null = not
 * recoverable here, rethrow the original error. */
async function recover(o: AgentDriveOptions, d: Drive, e: unknown): Promise<Drive | Fail | null> {
  if (!(e instanceof AgentDriveApiError)) return null;
  if (e.status === 401 || e.status === 403) return refreshDrive(o, d);
  if (e.status !== 404 || !(await driveGone(d))) return null;
  const fresh = await refreshDrive(o, d);
  return fresh.ok ? null : fresh;
}

/** Runs `fn` against the drive. A rejected Agent Drive key (401 or 403) is replaced once with a fresh one from FreePi. */
export async function withDrive<T>(o: AgentDriveOptions, fn: (d: Drive) => Promise<T>): Promise<{ ok: true; value: T; drive: Drive } | Fail> {
  const d = await openDrive(o);
  if (!d.ok) return d;
  try {
    return { ok: true, value: await fn(d), drive: d };
  } catch (e) {
    const fresh = await recover(o, d, e);
    if (!fresh) throw e;
    if (!fresh.ok) return fresh;
    return { ok: true, value: await fn(fresh), drive: fresh };
  }
}

/** A thrown error as one plain line, with every key of `state` removed. */
export function driveErrorText(e: unknown, state?: Partial<DriveState>): string {
  let text: string;
  if (e instanceof DriveCryptoError) text = "Could not decrypt that file with this computer's Agent Drive key.";
  else if (e instanceof AgentDriveApiError) text = `Agent Drive: ${e.message}${e.upgradeUrl ? ` (${e.upgradeUrl})` : ""}`;
  else if (e instanceof Error && e.name === "TimeoutError") text = "Agent Drive did not respond in time. Try again.";
  else if (e instanceof Error && e.name === "AbortError") text = "Agent Drive call cancelled.";
  else if (e instanceof Error && /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(e.message)) text = "Couldn't reach Agent Drive. Check your connection and try again.";
  else text = e instanceof Error ? e.message : "Agent Drive failed.";
  for (const secret of [state?.api_key, state?.drive_key]) if (secret) text = text.split(secret).join("[redacted]");
  return text.replace(/adk_[A-Za-z0-9_-]+/g, "[redacted]");
}

// ---- paths ------------------------------------------------------------------------------------------------------

const inside = (root: string, p: string) => {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
const posix = (p: string) => p.split(sep).join("/");

/** "/a/b" form; refuses "..", empty and control characters. */
export function remotePath(p: string): string | null {
  const clean = `/${p.trim().replace(/^\/+/, "")}`;
  if (clean === "/" || /[\x00-\x1f]/.test(clean) || clean.split("/").some((s) => s === ".." || s === ".")) return null;
  return clean;
}

export function isSecretName(path: string): boolean {
  return SECRET_NAME.test(basename(path));
}

const fmtBytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;

// ---- tool actions -----------------------------------------------------------------------------------------------

export type ActionResult = { ok: boolean; text: string; created?: boolean; code?: Fail["code"] };

export async function saveFile(o: AgentDriveOptions, cwd: string, p: { local_path: string; remote_path?: string; allow_secret?: boolean }): Promise<ActionResult> {
  let root: string, real: string;
  try {
    root = await realpath(cwd);
    real = await realpath(resolve(root, p.local_path));
  } catch {
    return { ok: false, text: `No file at ${p.local_path}. Nothing was saved.` };
  }
  const OUTSIDE = { ok: false, text: "agent_drive_save only saves files inside the project folder. Nothing was saved." };
  if (!inside(root, real)) return OUTSIDE;
  if ((isSecretName(real) || isSecretName(p.local_path)) && p.allow_secret !== true) {
    return { ok: false, text: `${basename(real)} looks like a secret or credentials file, so it was not saved. Save it only if the user explicitly asked for this file (then pass allow_secret: true).` };
  }
  const remote = remotePath(p.remote_path ?? `${basename(root)}/${posix(relative(root, real))}`);
  if (!remote) return { ok: false, text: "Invalid remote_path. Nothing was saved." };
  if (hidden(remote)) return { ok: false, text: "/.freepi/ is reserved for Freepi's own Agent Drive files. Choose another remote_path. Nothing was saved." };
  // Read through one descriptor, then check the path still names that same file inside the project (no swap after the check).
  let bytes: Uint8Array;
  const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!handle) return { ok: false, text: `Could not read ${p.local_path}. Nothing was saved.` };
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { ok: false, text: `${p.local_path} is not a file. Nothing was saved.` };
    if (st.size > MAX_FILE_BYTES) return { ok: false, text: `${p.local_path} is larger than ${fmtBytes(MAX_FILE_BYTES)}. Nothing was saved.` };
    const now = await realpath(real).then((r) => stat(r).then((x) => ({ r, x }))).catch(() => null);
    if (!now || !inside(root, now.r) || now.x.ino !== st.ino || now.x.dev !== st.dev) return OUTSIDE;
    bytes = new Uint8Array(await handle.readFile());
    if (bytes.byteLength > MAX_FILE_BYTES) return { ok: false, text: `${p.local_path} is larger than ${fmtBytes(MAX_FILE_BYTES)}. Nothing was saved.` };
  } finally {
    await handle.close();
  }
  let state: DriveState | undefined;
  try {
    const r = await withDrive(o, async (d) => {
      state = d.state;
      return clientFor(d.state, o, TRANSFER_TIMEOUT_MS).put(d.state.drive_id, remote, bytes, { mode: "overwrite" });
    });
    if (!r.ok) return r;
    return { ok: true, created: r.drive.created, text: `Saved ${posix(relative(root, real))} to Agent Drive at ${remote} (${fmtBytes(bytes.byteLength)}, encrypted).` };
  } catch (e) {
    return { ok: false, text: driveErrorText(e, state) };
  }
}

export async function getFile(o: AgentDriveOptions, cwd: string, p: { remote_path: string; local_path: string; overwrite?: boolean }): Promise<ActionResult> {
  const remote = remotePath(p.remote_path);
  if (!remote) return { ok: false, text: "Invalid remote_path." };
  const root = await realpath(cwd);
  const target = resolve(root, p.local_path);
  const OUTSIDE = { ok: false, text: "agent_drive_get only writes inside the project folder. Nothing was written." };
  if (!inside(root, target) || target === root) return OUTSIDE;
  if (isAgentDriveStateFilename(basename(target))) return { ok: false, text: "agent_drive_get never writes a file named agent-drive.json. Nothing was written." };
  // The nearest existing folder must already resolve inside the project before anything is created.
  let existingDir = dirname(target);
  while (!(await lstat(existingDir).catch(() => null))) existingDir = dirname(existingDir);
  if (!inside(root, await realpath(existingDir))) return OUTSIDE;
  const existing = await lstat(target).catch(() => null);
  if (existing && !existing.isFile()) return { ok: false, text: `${p.local_path} exists and is not a regular file. Nothing was written.` };
  if (existing && p.overwrite !== true) return { ok: false, text: `${p.local_path} already exists. Pass overwrite: true to replace it. Nothing was written.` };
  let state: DriveState | undefined;
  try {
    const r = await withDrive(o, async (d) => {
      state = d.state;
      return clientFor(d.state, o, TRANSFER_TIMEOUT_MS).get(d.state.drive_id, remote, { maxPlaintextBytes: MAX_FILE_BYTES });
    });
    if (!r.ok) return r;
    await mkdir(dirname(target), { recursive: true });
    const dir = await realpath(dirname(target));
    if (!inside(root, dir)) return OUTSIDE;
    const final = join(dir, basename(target));
    const tmp = join(dir, `.${basename(target)}.agent-drive-${randomUUID()}`);
    try {
      // Private while it holds plaintext. A new download stays 0600; a file it replaces (overwrite: true) keeps its own mode.
      await writeFile(tmp, r.value.bytes, { flag: "wx", mode: 0o600 });
      const prior = await lstat(final).catch(() => null);
      if (prior && !prior.isFile()) return { ok: false, text: `${p.local_path} exists and is not a regular file. Nothing was written.` };
      await chmod(tmp, prior && p.overwrite === true ? prior.mode & 0o777 : 0o600);
      if (p.overwrite === true) await atomicRename(tmp, final);
      else if ((await publishExclusive(tmp, final)) === "exists") {
        return { ok: false, text: `${p.local_path} already exists. Pass overwrite: true to replace it. Nothing was written.` };
      }
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return { ok: true, created: r.drive.created, text: `Downloaded ${remote} from Agent Drive to ${posix(relative(root, target))} (${fmtBytes(r.value.bytes.byteLength)}).` };
  } catch (e) {
    if (e instanceof AgentDriveApiError && e.status === 404) return { ok: false, text: `No file at ${remote} in Agent Drive.` };
    return { ok: false, text: driveErrorText(e, state) };
  }
}

export async function listFiles(o: AgentDriveOptions, prefix?: string): Promise<ActionResult> {
  const pre = prefix?.trim() ? remotePath(prefix) : undefined;
  if (pre === null) return { ok: false, text: "Invalid prefix." };
  let state: DriveState | undefined;
  try {
    const r = await withDrive(o, async (d) => {
      state = d.state;
      return d.client.list(d.state.drive_id, pre, 100);
    });
    if (!r.ok) return r;
    const items = r.value.items.filter((f) => !hidden(f.path));
    if (items.length === 0) return { ok: true, created: r.drive.created, text: pre ? `No files under ${pre} in Agent Drive.` : "Agent Drive is empty." };
    const lines = items.map((f) => `${f.path}  ${fmtBytes(plaintextSize(f.ciphertextSize))}  ${f.createdAt}`);
    if (r.value.nextCursor) lines.push("(more files; list a narrower prefix)");
    return { ok: true, created: r.drive.created, text: lines.join("\n") };
  } catch (e) {
    return { ok: false, text: driveErrorText(e, state) };
  }
}

// ---- tools ------------------------------------------------------------------------------------------------------

const SAVE_PARAMS = Type.Object({
  local_path: Type.String({ description: "The file to save, relative to the project folder." }),
  remote_path: Type.Optional(Type.String({ description: "Where to keep it in Agent Drive. Defaults to /<project folder name>/<local_path>. Saving to the same path again keeps the old version." })),
  allow_secret: Type.Optional(Type.Boolean({ description: "Only when the user explicitly asked to save this secret or credentials file." })),
});
const GET_PARAMS = Type.Object({
  remote_path: Type.String({ description: "The file's path in Agent Drive (see agent_drive_list)." }),
  local_path: Type.String({ description: "Where to write it, relative to the project folder." }),
  overwrite: Type.Optional(Type.Boolean({ description: "Replace an existing local file. Default false." })),
});
const LIST_PARAMS = Type.Object({
  prefix: Type.Optional(Type.String({ description: "Only paths under this folder, e.g. /my-project/" })),
});

export function createAgentDriveToolExtension(o: AgentDriveOptions & { cwd?: () => string }): InlineExtension {
  const cwd = o.cwd ?? process.cwd;
  const finish = (r: ActionResult, ctx: { ui?: { notify(m: string, t?: "info" | "warning" | "error"): void } } | undefined) => {
    if (r.created) ctx?.ui?.notify(AGENT_DRIVE_TIP, "info");
    const text = r.created ? `${r.text}\n\n${AGENT_DRIVE_TIP}` : r.text;
    return { content: [{ type: "text" as const, text }], details: { ok: r.ok } };
  };
  // "no" for the rest of this session once the user declines a tool's question, so the model cannot ask again and again.
  let declinedThisSession = false;
  type Ctx = { hasUI?: boolean; mode?: string; ui?: { confirm(title: string, message: string): Promise<boolean>; notify(m: string, t?: "info" | "warning" | "error"): void } } | undefined;
  /** Before a tool would create the drive: ask, unless the user already said yes or a drive exists. Never creates one silently. */
  const allowed = async (ctx: Ctx): Promise<boolean | "off"> => {
    const user = (await currentUser(o)) ?? undefined;
    if (await hasLocalDrive(o.agentDir, user)) return true;
    const offer = await readOffer(o.agentDir);
    if (offer === "off") return "off";
    if (offer === "yes") return true;
    if (declinedThisSession || !ctx?.hasUI || !ctx.ui) return false;
    const yes = (await ctx.ui.confirm(USE_TITLE, USE_BODY)) === true;
    if (yes) await writeOffer(o.agentDir, "yes");
    else declinedThisSession = true;
    return yes;
  };
  /** Runs a tool action when allowed; otherwise the not-set-up or off text, so the model stops calling. */
  const gated = async (ctx: unknown, action: () => Promise<ActionResult>) => {
    const ok = await allowed(ctx as Ctx);
    if (ok !== true) return { content: [{ type: "text" as const, text: ok === "off" ? DRIVE_OFF_TEXT : NOT_SET_UP_TEXT }], details: { ok: false } };
    const r = await action();
    const ui = (ctx as Ctx)?.ui;
    // A deletion on the website is told to the user, on screen; the model only learns that Agent Drive is off.
    if (r.code === "deleted" && ui) {
      ui.notify(r.text, "warning");
      return finish({ ok: false, text: DRIVE_OFF_TEXT }, ctx as Ctx);
    }
    return finish(r, ctx as Ctx);
  };
  return {
    name: "free-pi-agent-drive-tool",
    factory(pi: ExtensionAPI) {
      // The announcement: on the first interactive start, a signed-in user without a drive is asked once whether to set it up.
      pi.on("session_start", (_event, ctx) => {
        if (ctx.mode !== "tui" || !ctx.hasUI || o.isGuest?.()) return;
        void (async () => {
          const user = (await currentUser(o)) ?? undefined;
          if ((await readOffer(o.agentDir)) !== null || (await hasLocalDrive(o.agentDir, user))) return;
          if (!(await currentUser(o))) return;
          const yes = (await ctx.ui.confirm(OFFER_TITLE, OFFER_BODY)) === true;
          await writeOffer(o.agentDir, yes ? "yes" : "no");
          if (!yes) return ctx.ui.notify(OFFER_DECLINED_TEXT, "info");
          const d = await openDrive(o).catch((e: unknown) => fail(driveErrorText(e)));
          ctx.ui.notify(d.ok ? AGENT_DRIVE_TIP : d.text, d.ok ? "info" : "warning");
        })().catch(() => {});
      });
      pi.registerTool({
        name: AGENT_DRIVE_SAVE_TOOL,
        label: "Save to Agent Drive",
        description: "Save a file to the user's free, encrypted Agent Drive so it is kept across sessions and machines.",
        promptSnippet: "Save a file to the user's free encrypted Agent Drive (kept across sessions and machines)",
        promptGuidelines: AGENT_DRIVE_GUIDELINES,
        parameters: SAVE_PARAMS,
        async execute(_id, params, signal, _onUpdate, ctx) {
          return gated(ctx, () => saveFile({ ...o, signal }, ctx?.cwd ?? cwd(), params));
        },
      });
      pi.registerTool({
        name: AGENT_DRIVE_GET_TOOL,
        label: "Get from Agent Drive",
        description: "Download a file from the user's Agent Drive into the project folder (decrypted). Does not replace an existing file unless overwrite is true.",
        promptSnippet: "Download a file from the user's Agent Drive into the project",
        parameters: GET_PARAMS,
        async execute(_id, params, signal, _onUpdate, ctx) {
          return gated(ctx, () => getFile({ ...o, signal }, ctx?.cwd ?? cwd(), params));
        },
      });
      pi.registerTool({
        name: AGENT_DRIVE_LIST_TOOL,
        label: "List Agent Drive",
        description: "List files in the user's Agent Drive: path, size and when it was saved.",
        promptSnippet: "List the user's Agent Drive files (earlier notes, handoffs, saved work)",
        parameters: LIST_PARAMS,
        async execute(_id, params, signal, _onUpdate, ctx) {
          return gated(ctx, () => listFiles({ ...o, signal }, params.prefix));
        },
      });
    },
  };
}

// ---- /drive -----------------------------------------------------------------------------------------------------

export const DRIVE_HELP = [
  "Agent Drive — your free encrypted file storage, included with FreePi.",
  "  /drive                  status: plan, storage, drive id, key file, backup",
  "  /drive ls [prefix]      list files",
  "  /drive backup <file>    write a recovery file (keep it somewhere safe, off this computer)",
  "  /drive import <file>    use a recovery file on this computer",
  "  /drive setup            set up Agent Drive (or start a new one after deleting the old one)",
  "  /drive delete           how to delete your drive and its files",
  "  /drive help             this help",
  "The drive key lives only on this computer. Without a backup, losing this computer loses access to your files.",
].join("\n");

/** Deletion happens on the Agent Drive website, never from the CLI or by the model (owner 2026-12-08). */
export const DRIVE_DELETE_TEXT =
  "To delete your Agent Drive and its files, open https://freepi.ai/dashboard, sign in with your Freepi account, and click Agent Drive. That signs you in to the Agent Drive website; open Settings there to delete your drive. Deleted files cannot be recovered.";

const expandHome = (p: string, home: string) => resolve(p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p);

/** The adcred1 credentials bundle Agent Drive's own CLI reads (AGENT_DRIVE_CREDENTIALS / `credentials import`). */
export function encodeRecoveryBundle(s: DriveState): string {
  const bundle = { v: 1, apiUrl: s.api_url, apiKey: s.api_key, driveKeys: { [s.drive_id]: s.drive_key }, driveKeyOrigins: { [s.drive_id]: new URL(s.api_url).origin } };
  return BUNDLE_PREFIX + Buffer.from(JSON.stringify(bundle)).toString("base64url");
}

/** Drive id -> key from an adcred1 bundle or an Agent Drive console recovery file. Errors never repeat the content. */
export function decodeRecovery(text: string): Record<string, string> | null {
  const t = text.trim().replace(/^AGENT_DRIVE_CREDENTIALS=/, "");
  let keys: Record<string, unknown> | undefined;
  try {
    if (t.startsWith(BUNDLE_PREFIX)) {
      const b = JSON.parse(Buffer.from(t.slice(BUNDLE_PREFIX.length), "base64url").toString("utf8")) as { v?: unknown; driveKeys?: Record<string, unknown> };
      if (b?.v === 1 && b.driveKeys && typeof b.driveKeys === "object") keys = b.driveKeys;
    } else {
      const f = JSON.parse(t) as { format?: unknown; driveId?: unknown; key?: unknown };
      if (f?.format === "agent-drive-key-v1" && typeof f.driveId === "string") keys = { [f.driveId]: f.key };
    }
  } catch {
    return null;
  }
  if (!keys) return null;
  const out: Record<string, string> = {};
  for (const [id, key] of Object.entries(keys)) {
    if (!UUID.test(id) || typeof key !== "string") return null;
    try {
      decodeDriveKey(key);
    } catch {
      return null;
    }
    out[id] = key;
  }
  return Object.keys(out).length ? out : null;
}

type Notice = { text: string; type: "info" | "warning" | "error" };

async function driveStatus(o: AgentDriveOptions): Promise<Notice> {
  const d = await openDrive(o);
  if (!d.ok) return { text: d.text, type: "error" };
  let plan = "free";
  let storage = "unavailable right now";
  try {
    const u = await withDrive(o, (dd) => dd.client.usage(dd.state.drive_id));
    if (!u.ok && u.code) return { text: u.text, type: "error" };
    if (u.ok) {
      plan = u.value.plan || plan;
      const used = u.value.drives.find((x) => x.id === d.state.drive_id)?.storageBytes ?? u.value.storageBytes;
      const limit = Number(u.value.limits?.storageBytes);
      storage = `${fmtBytes(used)}${Number.isFinite(limit) && limit > 0 ? ` of ${fmtBytes(limit)}` : ""} used`;
    }
  } catch {
    // Status still shows what this computer knows.
  }
  const lines = [
    ...(d.created ? [AGENT_DRIVE_TIP, ""] : []),
    `Agent Drive (${plan} plan)`,
    `Storage: ${storage}`,
    `Drive: ${d.state.drive_id}`,
    `Key file: ${d.statePath} (the key exists only on this computer)`,
    d.state.backed_up_at
      ? `Backup: made ${d.state.backed_up_at.slice(0, 10)}`
      : "Backup: not made yet. Run /drive backup ~/agent-drive-recovery.txt",
  ];
  return { text: lines.join("\n"), type: "info" };
}

async function driveBackup(o: AgentDriveOptions, arg: string, home: string): Promise<Notice> {
  if (!arg) return { text: "Usage: /drive backup <file>, for example /drive backup ~/agent-drive-recovery.txt", type: "error" };
  // An existing key is backed up as it is, without contacting the drive (offline, or a key that lost the claim). A new one is
  // provisioned and then claimed (openDrive, with its 401 refresh) before it is backed up.
  const local = await localDrive(o);
  const opened = local.ok && local.created ? await openDrive(o) : local;
  const d = opened.ok && local.ok && local.created ? { ...opened, created: true } : opened;
  if (!d.ok) return { text: d.text, type: "error" };
  const target = expandHome(arg, home);
  try {
    await writeFile(target, `${encodeRecoveryBundle(d.state)}\n`, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (errorCode(e) === "EEXIST") return { text: `${target} already exists. Choose a new file name; nothing was overwritten.`, type: "error" };
    if (errorCode(e) === "ENOENT") return { text: `The folder for ${target} does not exist.`, type: "error" };
    return { text: `Could not write ${target}.`, type: "error" };
  }
  await updateDriveState(d.statePath, d.state.drive_key, { backed_up_at: new Date().toISOString() });
  return {
    text: [
      ...(d.created ? [AGENT_DRIVE_TIP, ""] : []),
      `Recovery file written to ${target} (only you can read it).`,
      "Keep a copy somewhere safe off this computer (a password manager is best). Anyone with this file can read your Agent Drive.",
      "On another computer run /drive import <file>. The real Agent Drive CLI also reads it: AGENT_DRIVE_CREDENTIALS=\"$(cat <file>)\" agent-drive ls",
    ].join("\n"),
    type: "info",
  };
}

async function driveImport(o: AgentDriveOptions, arg: string, home: string): Promise<Notice> {
  if (!arg) return { text: "Usage: /drive import <recovery-file>", type: "error" };
  // Never echo pasted credentials back into the terminal.
  if (/adcred1\.|AGENT_DRIVE_CREDENTIALS|"key"\s*:/.test(arg)) return { text: "Give the path of the recovery file, not its contents: /drive import <recovery-file>", type: "error" };
  const acct = await currentAccount(o);
  if (!acct) return { text: "Sign in with GitHub (/login) to use Agent Drive.", type: "error" };
  const { userId: user, label } = acct;
  const source = expandHome(arg, home);
  let raw: string | null;
  try {
    raw = await readPrivate(source, RECOVERY_MAX_BYTES);
  } catch {
    raw = null;
  }
  if (raw === null) return { text: `Could not read ${source}.`, type: "error" };
  const keys = decodeRecovery(raw);
  if (!keys) return { text: `${source} is not an Agent Drive recovery file.`, type: "error" };
  // The local key is checked first: with one in place nothing contacts FreePi (an account call without drive_id could make a new account).
  let path: string;
  let local: DriveState | null;
  try {
    const slot = await resolveDriveSlot(o.agentDir, user);
    if (!slot.ok) return { text: slot.text, type: "error" };
    path = slot.statePath;
    local = slot.existing;
  } catch (e) {
    return { text: driveErrorText(e), type: "error" };
  }
  if (local && Object.values(keys).includes(local.drive_key)) return { text: "This computer already has this Agent Drive key. Nothing to do.", type: "info" };
  if (local) return { text: `This computer already has a different Agent Drive key in ${path}. Nothing was changed. If you are sure that key is not needed, back it up with /drive backup first, move that file away, and import again.`, type: "error" };
  const acc = await requestAccount(o);
  if (!acc.ok) return { text: acc.text, type: "error" };
  const key = keys[acc.account.drive_id];
  if (!key) return { text: "That recovery file is for a different Agent Drive than your FreePi account's. Nothing was changed.", type: "error" };
  // Check the key against the drive's key-check file, when the drive has one.
  const { plan: _p, created: _c, ...rest } = acc.account;
  let claimed = false; // the key-check file opened with this key: the drive is already claimed for it
  try {
    await clientFor({ ...rest, drive_key: key }, o).get(rest.drive_id, KEY_CHECK_PATH, { maxPlaintextBytes: 1024 });
    claimed = true;
  } catch (e) {
    if (e instanceof DriveCryptoError) return { text: "That recovery file's key does not open your Agent Drive. Nothing was changed.", type: "error" };
    if (!(e instanceof AgentDriveApiError && e.status === 404)) return { text: driveErrorText(e, { api_key: rest.api_key, drive_key: key }), type: "error" };
  }
  const now = new Date().toISOString();
  if (
    (await writeDriveState(
      path,
      {
        ...rest,
        drive_key: key,
        created_at: now,
        backed_up_at: now,
        freepi_user_id: user,
        ...(label ? { account_label: label } : {}),
        ...(claimed ? { claimed_at: now } : {}),
      },
      true,
    )) === "exists"
  ) {
    return { text: `Another free-pi on this computer set up Agent Drive at the same time. Run /drive to check it; nothing was changed.`, type: "error" };
  }
  return { text: `Agent Drive is set up on this computer. Key saved to ${path}.`, type: "info" };
}

/** /drive [ls [prefix] | backup <file> | import <file> | help]. Never throws; never shows a key. */
export async function driveCommand(o: AgentDriveOptions, args: string, home = homedir()): Promise<Notice> {
  const [sub = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
  const arg = rest.join(" ");
  const cmd = sub.toLowerCase();
  const wasOff = (await readOffer(o.agentDir)) === "off";
  try {
    const user = (await currentUser(o)) ?? undefined;
    // Off after a deletion on the Agent Drive website: nothing contacts Agent Drive or makes an account until /drive setup.
    if (!["setup", "help", "delete"].includes(cmd) && wasOff && !(await hasLocalDrive(o.agentDir, user))) return { text: DRIVE_OFF_TEXT, type: "info" };
    // Typing /drive (status, ls or setup) is the user choosing Agent Drive: record it so the tools never ask.
    if (["", "status", "ls", "list", "setup"].includes(cmd)) await writeOffer(o.agentDir, "yes").catch(() => {});
    switch (cmd) {
      case "setup": {
        const r = await driveStatus(o);
        // Not set up (deletion still pending, or Agent Drive unreachable): stay off, so nothing provisions on its own later.
        if (r.type === "error" && wasOff) await writeOffer(o.agentDir, "off").catch(() => {});
        return r;
      }
      case "":
      case "status":
        return await driveStatus(o);
      case "ls":
      case "list": {
        const r = await listFiles(o, arg || undefined);
        return { text: r.created ? `${AGENT_DRIVE_TIP}\n\n${r.text}` : r.text, type: r.ok ? "info" : "error" };
      }
      case "backup":
        return await driveBackup(o, arg, home);
      case "import":
        return await driveImport(o, arg, home);
      case "help":
        return { text: DRIVE_HELP, type: "info" };
      case "delete":
        return { text: DRIVE_DELETE_TEXT, type: "info" };
      default:
        return { text: `Unknown /drive command "${sub}".\n${DRIVE_HELP}`, type: "error" };
    }
  } catch (e) {
    if (cmd === "setup" && wasOff) await writeOffer(o.agentDir, "off").catch(() => {});
    return { text: driveErrorText(e), type: "error" };
  }
}
