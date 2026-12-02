import { dirname } from "node:path";
import { clearAttribution, getAttributionPath } from "./attribution";
import { normalizeOrigin, type ClearJwtOutcome, type StoredCredentials } from "./credentials";
import { clearPendingLogin } from "./pending-login";

// `free-pi-cli logout`: revoke the sign-in server-side, then remove the stored
// JWT so the next run repeats first-run consent + GitHub sign-in (consent lives
// server-side, keyed to the sign-in — clearing the local token is what
// re-triggers both).
//
// The remote half is POST /auth/logout-all, which sets the user's revocation
// cutoff so every session token minted so far stops working — copies on other
// devices included. It runs BEFORE the local delete because the request
// authenticates with this token, and the token is sent ONLY to the origin that
// minted it: new credentials record that origin, and a token whose recorded
// issuer is unknown or differs from this run's target is never transmitted.
//
// When the server cannot be reached or refuses, the local cleanup still
// happens (logout must work offline) but the report warns that other copies
// may stay valid instead of claiming a remote sign-out. A guest JWT is an
// anonymous trial token, not a sign-in: logout for it stays purely local.
// Deps are injected like run()'s, so tests never touch a real home directory
// or a real network.
export interface LogoutDeps {
  credentialsPath: string;
  loadCredentials: (credentialsPath: string) => Promise<StoredCredentials | null>;
  clearJwt: (credentialsPath: string, expected: StoredCredentials | null) => Promise<ClearJwtOutcome>;
  /** Best-effort removal of the sibling attribution.json. Default deletes it; a failure is reported, never thrown. */
  clearAttribution?: (credentialsPath: string) => Promise<void>;
  log: (message: string) => void;
  /** Server origin for the remote revoke. Omit for a purely local logout. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** The active TUI sign-in and its recorded issuer, independent of the file on disk. */
  activeCredentials?: StoredCredentials;
}

/**
 * What the remote revoke did: "revoked" = the server confirmed it (every copy
 * of the sign-in is dead), "failed" = attempted but not confirmed (other
 * copies may still work), "issuer-mismatch" = never sent because the token's
 * recorded issuer differs from this run's target origin, "issuer-unknown" =
 * never sent because the issuer could not be established, "skipped" = never
 * attempted (no token, a guest token, or no baseUrl).
 */
export type LogoutRemote = "revoked" | "failed" | "issuer-mismatch" | "issuer-unknown" | "skipped";

/**
 * What happened to credentials.json: "cleared" = removed or already gone,
 * "replaced" = left in place because it now holds a different sign-in,
 * "failed" = could not be removed.
 */
export type LogoutLocal = "cleared" | "replaced" | "failed";

export interface LogoutResult {
  code: number;
  remote: LogoutRemote;
  local: LogoutLocal;
  /** Best-effort attribution.json cleanup failed. remote/local stay authoritative — this only adds a note to the report. */
  attributionFailed: boolean;
  /** Why the credentials file could not be removed (local === "failed"). */
  localError?: string;
}

/** The revoke call is bounded: logging out on flaky wifi must not hang. */
const REVOKE_TIMEOUT_MS = 5_000;

/**
 * True when the stored token is a guest trial JWT ({guest:true}). The payload
 * is read unverified — it only decides whether a remote revoke applies, and a
 * decode failure counts as a sign-in so the revoke is still attempted.
 */
function isGuestJwt(jwt: string): boolean {
  try {
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as unknown;
    return typeof claims === "object" && claims !== null && (claims as { guest?: unknown }).guest === true;
  } catch {
    return false;
  }
}

/**
 * POST /auth/logout-all with the session JWT. True only on an exact 204 — the
 * route's contract — with redirects refused outright (never followed into a
 * cross-origin GET), and a bounded timeout. Never throws, never logs the token.
 */
async function revokeSessions(baseUrl: string, jwt: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(new URL("/auth/logout-all", baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}` },
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
      redirect: "error",
    });
    return res.status === 204;
  } catch {
    return false;
  }
}

const defaultClearAttribution = (credentialsPath: string): Promise<void> =>
  clearAttribution(getAttributionPath(dirname(credentialsPath)));

export async function runLogout(deps: LogoutDeps): Promise<LogoutResult> {
  const path = deps.credentialsPath;
  let stored: StoredCredentials | null;
  try {
    stored = await deps.loadCredentials(path);
  } catch (err) {
    const localError = err instanceof Error ? err.message : String(err);
    deps.log(`Couldn't read ${path}: ${localError.replace(/\.$/, "")}. Resolve the file error and retry logout.`);
    return { code: 1, remote: "skipped", local: "failed", attributionFailed: false, localError };
  }
  // A running TUI uses its own token and issuer even if the file has changed.
  const credentials = deps.activeCredentials ?? stored;
  const token = credentials?.token ?? null;
  const issuer = credentials?.issuer;
  const target = deps.baseUrl === undefined ? undefined : normalizeOrigin(deps.baseUrl);

  // Revoke while the token is still usable. A token that is already dead
  // server-side answers non-2xx like any other failure — the warning stays
  // honest because the revoke could not be confirmed.
  let remote: LogoutRemote = "skipped";
  if (token !== null && deps.baseUrl !== undefined && !isGuestJwt(token)) {
    if (issuer === undefined) {
      remote = "issuer-unknown";
    } else if (issuer !== target) {
      remote = "issuer-mismatch";
    } else {
      remote = (await revokeSessions(issuer, token, deps.fetchImpl ?? fetch)) ? "revoked" : "failed";
    }
  }

  let local: LogoutLocal;
  let localError: string | undefined;
  try {
    local = await deps.clearJwt(path, credentials);
  } catch (err) {
    local = "failed";
    localError = err instanceof Error ? err.message : String(err);
  }

  // Optional file: its failure must never rewrite the outcomes above or read
  // as a clean success. Skipped entirely on "replaced" — the directory now
  // belongs to another sign-in, so its attribution state is not ours to clear.
  let attributionFailed = false;
  if (local === "cleared") {
    // A leftover "one step to finish signing in" marker died with the sign-in; best effort, never reported.
    await clearPendingLogin(path).catch(() => {});
    try {
      await (deps.clearAttribution ?? defaultClearAttribution)(deps.credentialsPath);
    } catch {
      attributionFailed = true;
    }
  }

  const skippedNote = remote === "issuer-unknown"
    ? "Remote sign-out was skipped because the token's issuer is unknown. The sign-in may still work until it expires."
    : remote === "issuer-mismatch"
      ? `Remote sign-out was skipped because the sign-in was issued by ${issuer} and this run targets ${target ?? "an invalid origin"}. The sign-in may still work until it expires.`
      : undefined;

  if (local === "failed") {
    const remoteNote =
      remote === "revoked"
        ? " Your sign-in was revoked on the server."
        : skippedNote
          ? ` ${skippedNote}`
          : remote === "failed"
            ? " Remote sign-out was not confirmed — the token may still work on other devices until it expires."
            : "";
    deps.log(
      `Couldn't remove ${path}: ${(localError ?? "unknown error").replace(/\.$/, "")}. Resolve the file error and retry logout.${remoteNote}`,
    );
  } else if (local === "replaced") {
    const remoteNote = remote === "revoked"
      ? "Signed you out everywhere — the token stops working on every device."
      : skippedNote ?? (remote === "failed"
        ? "free-pi could not confirm remote sign-out — other copies of your sign-in may still work until they expire."
        : token === null ? "Another terminal signed in during logout." : "Logged out.");
    deps.log(`${remoteNote} ${path} now belongs to a different sign-in, so it was left in place.`);
  } else if (token === null) {
    deps.log("Already logged out — no stored sign-in token.");
  } else if (remote === "revoked") {
    deps.log(`Logged out: removed ${path} and signed you out everywhere — the token stops working on every device.`);
  } else if (remote === "failed") {
    deps.log(
      `Logged out locally: removed ${path}, but free-pi could not confirm remote sign-out — other copies of your sign-in may still work until they expire.`,
    );
  } else if (skippedNote) {
    deps.log(`Logged out locally: removed ${path}. ${skippedNote}`);
  } else {
    deps.log(`Logged out: removed ${path}. The next run signs in again.`);
  }
  if (attributionFailed) deps.log("Note: local attribution data could not be removed.");

  return {
    code: local === "failed" ? 1 : 0,
    remote,
    local,
    attributionFailed,
    ...(localError !== undefined ? { localError } : {}),
  };
}
