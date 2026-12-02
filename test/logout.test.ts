import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { clearJwt, loadCredentials, loadJwt, saveJwt } from "../src/credentials";
import { runLogout, type LogoutDeps } from "../src/logout";

function tempCredentialsPath(): string {
  return join(mkdtempSync(join(tmpdir(), "free-pi-cli-logout-")), "credentials.json");
}

/** A JWT-shaped string whose payload decodes (the signature is never verified client-side). */
function encodeJwt(claims: object): string {
  return `eyJhbGciOiJIUzI1NiIsImtpZCI6InQifQ.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

const SIGNED_IN_JWT = encodeJwt({ sub: "user-1", iat: 1_700_000_000 });
const OTHER_JWT = encodeJwt({ sub: "user-2", iat: 1_700_000_100 });
const GUEST_JWT = encodeJwt({ sub: "guest-1", guest: true, iat: 1_700_000_000 });

const PROD = "https://api.freepi.ai";
const ALT = "https://freepi-staging.example.com";

/** Real credential fns against a temp dir (the firstrun.test approach) plus a log recorder. */
function realDeps(credentialsPath: string, extra: Partial<LogoutDeps> = {}): LogoutDeps & { logs: string[] } {
  const logs: string[] = [];
  return { credentialsPath, loadCredentials, clearJwt, log: (m) => logs.push(m), logs, ...extra };
}

interface SeenRequest {
  url: string;
  method?: string;
  authorization?: string;
  redirect?: string;
  /** True if credentials.json still existed when the revoke call ran (must: it authenticates the call). */
  fileExistedAtCall: boolean;
}

/** A fetch double that records the request and answers `status`; `throws` simulates a network failure. */
function fakeFetch(
  credentialsPath: string,
  opts: { status?: number; throws?: boolean } = {},
): { fetchImpl: typeof fetch; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const fetchImpl = ((url: URL | string, init?: RequestInit) => {
    seen.push({
      url: url.toString(),
      method: init?.method,
      authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
      redirect: init?.redirect,
      fileExistedAtCall: existsSync(credentialsPath),
    });
    if (opts.throws) return Promise.reject(new Error("fetch failed"));
    return Promise.resolve(new Response(null, { status: opts.status ?? 204 }));
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

describe("runLogout — local cleanup, always exits 0", () => {
  test("stored token -> file removed, 'Logged out' names the path, next loadJwt is null", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "jwt-abc");
    const deps = realDeps(credentialsPath);

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(existsSync(credentialsPath)).toBe(false);
    expect(await loadJwt(credentialsPath)).toBeNull();
    expect(deps.logs.join("\n")).toContain("Logged out");
    expect(deps.logs.join("\n")).toContain(credentialsPath);
  });

  test("no stored token -> still exits 0 and says already logged out (idempotent)", async () => {
    const deps = realDeps(tempCredentialsPath());

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(deps.logs.join("\n")).toContain("Already logged out");
  });

  test("corrupt credentials fail without removing the file or leaking its contents", async () => {
    const credentialsPath = tempCredentialsPath();
    await writeFile(credentialsPath, "not json at all");
    const deps = realDeps(credentialsPath, { baseUrl: PROD });

    const r = await runLogout(deps);

    expect(r.code).toBe(1);
    expect(r.local).toBe("failed");
    expect(await readFile(credentialsPath, "utf8")).toBe("not json at all");
    expect(deps.logs.join("\n")).toContain("invalid JSON");
    expect(deps.logs.join("\n")).not.toContain("not json at all");
    expect(deps.logs.join("\n")).not.toContain("Already logged out");
  });

  test("credential read failure reports the reason and skips local cleanup", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: PROD });
    const { fetchImpl, seen } = fakeFetch(credentialsPath);
    const deps = realDeps(credentialsPath, {
      baseUrl: PROD,
      fetchImpl,
      loadCredentials: () => Promise.reject(new Error("EACCES: permission denied")),
    });

    const r = await runLogout(deps);

    expect(r.code).toBe(1);
    expect(r.local).toBe("failed");
    expect(seen).toHaveLength(0);
    expect(await loadJwt(credentialsPath)).toBe(SIGNED_IN_JWT);
    expect(deps.logs.join("\n")).toContain("permission denied");
  });

  test("a concurrent sign-in is preserved when the initial read finds no file", async () => {
    const credentialsPath = tempCredentialsPath();
    const deps = realDeps(credentialsPath, {
      loadCredentials: async (path) => {
        const stored = await loadCredentials(path);
        await saveJwt(path, OTHER_JWT, { issuer: PROD });
        return stored;
      },
    });

    const r = await runLogout(deps);

    expect(r.local).toBe("replaced");
    expect(await loadJwt(credentialsPath)).toBe(OTHER_JWT);
    expect(deps.logs.join("\n")).toContain("left in place");
  });

  test("logout twice in a row -> second run is a clean no-op, not an error", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, "jwt-abc");

    expect((await runLogout(realDeps(credentialsPath))).code).toBe(0);
    const second = realDeps(credentialsPath);
    expect((await runLogout(second)).code).toBe(0);
    expect(second.logs.join("\n")).toContain("Already logged out");
  });

  test("local removal fails (clearJwt throws) -> nonzero code, honest error, remote result still reported", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: PROD });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    let attributionClears = 0;
    const deps = realDeps(credentialsPath, {
      baseUrl: PROD,
      fetchImpl,
      clearJwt: () => Promise.reject(new Error("EACCES: permission denied")),
      clearAttribution: async () => {
        attributionClears++;
      },
    });

    const r = await runLogout(deps);

    expect(r.code).not.toBe(0);
    expect(r.local).toBe("failed");
    expect(r.remote).toBe("revoked");
    expect(attributionClears).toBe(0);
    expect(seen).toHaveLength(1);
    const out = deps.logs.join("\n");
    expect(out).toContain("Couldn't remove");
    expect(out).toContain(credentialsPath);
    // The remote result must not be hidden by the local failure.
    expect(out).toContain("revoked");
    expect(out).not.toContain(SIGNED_IN_JWT);
  });
});

describe("runLogout — remote revocation via POST /auth/logout-all", () => {
  test("signed-in token: revokes BEFORE deleting, Bearer header, success message says everywhere", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(r.remote).toBe("revoked");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.test/auth/logout-all");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.authorization).toBe(`Bearer ${SIGNED_IN_JWT}`);
    // The revoke call must run while the token is still on disk (it authenticates the request).
    expect(seen[0]!.fileExistedAtCall).toBe(true);
    expect(existsSync(credentialsPath)).toBe(false);
    expect(deps.logs.join("\n")).toContain("Logged out");
    expect(deps.logs.join("\n")).toContain("every device");
    // The token itself never reaches the log output.
    expect(deps.logs.join("\n")).not.toContain(SIGNED_IN_JWT);
  });

  test("legacy token (no issuer): never transmitted to production", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT);
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: PROD, fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("issuer-unknown");
    expect(seen).toHaveLength(0);
    expect(existsSync(credentialsPath)).toBe(false);
    expect(deps.logs.join("\n")).toContain("issuer is unknown");
  });

  test("server rejects the revoke (HTTP 500): local cleanup still runs, warning does not claim remote sign-out", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 500 });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(r.remote).toBe("failed");
    expect(seen).toHaveLength(1);
    expect(existsSync(credentialsPath)).toBe(false);
    const out = deps.logs.join("\n");
    expect(out).toContain("Logged out");
    expect(out).toContain("may still work");
    expect(out).not.toContain("every device");
    expect(out).not.toContain(SIGNED_IN_JWT);
  });

  test("network failure (fetch throws): local cleanup still runs, warning does not claim remote sign-out", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { throws: true });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(r.remote).toBe("failed");
    expect(seen).toHaveLength(1);
    expect(existsSync(credentialsPath)).toBe(false);
    const out = deps.logs.join("\n");
    expect(out).toContain("Logged out");
    expect(out).toContain("may still work");
    expect(out).not.toContain(SIGNED_IN_JWT);
  });

  test("server rejects the revoke (HTTP 401, token already dead): same warning, local cleanup", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const { fetchImpl } = fakeFetch(credentialsPath, { status: 401 });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("failed");
    expect(existsSync(credentialsPath)).toBe(false);
    expect(deps.logs.join("\n")).toContain("may still work");
  });

  test("guest token: no revoke attempted (it is not a sign-in), local delete reports the plain line", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, GUEST_JWT);
    const { fetchImpl, seen } = fakeFetch(credentialsPath);
    const deps = realDeps(credentialsPath, { baseUrl: PROD, fetchImpl });

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(r.remote).toBe("skipped");
    expect(seen).toHaveLength(0);
    expect(existsSync(credentialsPath)).toBe(false);
    expect(deps.logs.join("\n")).toContain("Logged out");
  });

  test("no baseUrl: purely local logout, no fetch", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT);
    const { fetchImpl, seen } = fakeFetch(credentialsPath);
    const deps = realDeps(credentialsPath, { fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("skipped");
    expect(seen).toHaveLength(0);
    expect(existsSync(credentialsPath)).toBe(false);
    expect(deps.logs.join("\n")).toContain("Logged out");
  });

  test("no stored token: no revoke attempted, already-logged-out line", async () => {
    const credentialsPath = tempCredentialsPath();
    const { fetchImpl, seen } = fakeFetch(credentialsPath);
    const deps = realDeps(credentialsPath, { baseUrl: PROD, fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("skipped");
    expect(seen).toHaveLength(0);
    expect(deps.logs.join("\n")).toContain("Already logged out");
  });
});

describe("runLogout — issuer binding: a token is only ever sent back to the origin that minted it", () => {
  test("production-issued token + a different FREEPI_BASE_URL: never transmitted, local cleanup + warning", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: PROD });
    const { fetchImpl, seen } = fakeFetch(credentialsPath);
    const deps = realDeps(credentialsPath, { baseUrl: ALT, fetchImpl });

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(r.remote).toBe("issuer-mismatch");
    expect(seen).toHaveLength(0); // the token is never sent to the wrong origin
    expect(existsSync(credentialsPath)).toBe(false); // local logout still happens
    const out = deps.logs.join("\n");
    expect(out).toContain("Logged out");
    expect(out).toContain(PROD); // names where the token belongs
    expect(out).toContain("may still work");
    expect(out).not.toContain("every device");
    expect(out).not.toContain(SIGNED_IN_JWT);
  });

  test("legacy token (no issuer): never transmitted to an override", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT); // legacy {token} — no proof it belongs to ALT
    const { fetchImpl, seen } = fakeFetch(credentialsPath);
    const deps = realDeps(credentialsPath, { baseUrl: ALT, fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("issuer-unknown");
    expect(seen).toHaveLength(0);
    expect(existsSync(credentialsPath)).toBe(false);
    expect(deps.logs.join("\n")).toContain("may still work");
    expect(deps.logs.join("\n")).toContain("issuer is unknown");
    expect(deps.logs.join("\n")).not.toContain(SIGNED_IN_JWT);
  });

  test("token issued by the override origin itself: sent there (matching recorded issuer)", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: ALT });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: ALT, fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("revoked");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${ALT}/auth/logout-all`);
  });

  test("baseUrl normalization: trailing slash/path still matches the recorded origin", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: PROD });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: `${PROD}/`, fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("revoked");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${PROD}/auth/logout-all`);
  });
});

describe("runLogout — revoke request contract: redirect:error, bounded timeout, exactly 204", () => {
  test("the request refuses redirects and carries an abort signal", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const signals: Array<RequestInit["signal"]> = [];
    const fetchImpl = ((url: URL | string, init?: RequestInit) => {
      signals.push(init?.signal ?? null);
      expect(init?.redirect).toBe("error");
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as unknown as typeof fetch;
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    await runLogout(deps);

    expect(signals).toHaveLength(1);
    expect(signals[0]).not.toBeNull();
  });

  test("a redirect response (302) is a failure, not a revocation", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 302 });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("failed");
    expect(seen).toHaveLength(1);
    expect(deps.logs.join("\n")).toContain("may still work");
    expect(deps.logs.join("\n")).not.toContain("every device");
  });

  test("a final 200 (a proxy that followed a redirect) is NOT a revocation — only 204 is", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const { fetchImpl } = fakeFetch(credentialsPath, { status: 200 });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("failed");
    expect(deps.logs.join("\n")).toContain("may still work");
    expect(deps.logs.join("\n")).not.toContain("every device");
  });
});

describe("runLogout — the token actually in use (interactive /logout)", () => {
  test("credentials file replaced by another account: revokes THIS session's token, preserves the file", async () => {
    const credentialsPath = tempCredentialsPath();
    // Terminal B signed in after this TUI started: the file now holds a different token.
    await saveJwt(credentialsPath, OTHER_JWT, { issuer: PROD });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: PROD, fetchImpl, activeCredentials: { token: SIGNED_IN_JWT, issuer: PROD } });

    const r = await runLogout(deps);

    expect(r.remote).toBe("revoked");
    expect(seen).toHaveLength(1);
    // The token revoked is this session's own — never the replacement the file now holds.
    expect(seen[0]!.authorization).toBe(`Bearer ${SIGNED_IN_JWT}`);
    expect(seen[0]!.authorization).not.toBe(`Bearer ${OTHER_JWT}`);
    // The other sign-in's credentials are left in place and the report says so.
    expect(r.local).toBe("replaced");
    expect(existsSync(credentialsPath)).toBe(true);
    expect(await loadJwt(credentialsPath)).toBe(OTHER_JWT);
    const out = deps.logs.join("\n");
    expect(out).toContain("different sign-in");
    expect(out).toContain("left in place");
    expect(out).not.toContain(SIGNED_IN_JWT);
    expect(out).not.toContain(OTHER_JWT);
  });

  test("alternate-origin TUI revokes its active token there even after another sign-in replaces the file", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, OTHER_JWT, { issuer: PROD });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: ALT, fetchImpl, activeCredentials: { token: SIGNED_IN_JWT, issuer: ALT } });

    const r = await runLogout(deps);

    expect(r.remote).toBe("revoked");
    expect(r.local).toBe("replaced");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${ALT}/auth/logout-all`);
    expect(seen[0]!.authorization).toBe(`Bearer ${SIGNED_IN_JWT}`);
    expect(await loadJwt(credentialsPath)).toBe(OTHER_JWT);
  });

  test("credentials file still holds this session's token: revokes it and removes the file", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: PROD });
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: PROD, fetchImpl, activeCredentials: { token: SIGNED_IN_JWT, issuer: PROD } });

    const r = await runLogout(deps);

    expect(r.remote).toBe("revoked");
    expect(r.local).toBe("cleared");
    expect(seen[0]!.authorization).toBe(`Bearer ${SIGNED_IN_JWT}`);
    expect(existsSync(credentialsPath)).toBe(false);
  });

  test("credentials file already gone: revokes this session's token anyway, reports cleaned", async () => {
    const credentialsPath = tempCredentialsPath();
    const { fetchImpl, seen } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: PROD, fetchImpl, activeCredentials: { token: SIGNED_IN_JWT, issuer: PROD } });

    const r = await runLogout(deps);

    expect(r.remote).toBe("revoked");
    expect(seen[0]!.authorization).toBe(`Bearer ${SIGNED_IN_JWT}`);
    expect(existsSync(credentialsPath)).toBe(false);
  });

  test("file replaced AND remote revoke fails: preserves the file and warns (never claims full sign-out)", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, OTHER_JWT, { issuer: PROD });
    const { fetchImpl } = fakeFetch(credentialsPath, { status: 500 });
    const deps = realDeps(credentialsPath, { baseUrl: PROD, fetchImpl, activeCredentials: { token: SIGNED_IN_JWT, issuer: PROD } });

    const r = await runLogout(deps);

    expect(r.remote).toBe("failed");
    expect(r.local).toBe("replaced");
    expect(await loadJwt(credentialsPath)).toBe(OTHER_JWT);
    const out = deps.logs.join("\n");
    expect(out).toContain("may still work");
    expect(out).toContain("left in place");
    expect(out).not.toContain("every device");
  });
});

describe("runLogout — attribution cleanup is best-effort and honest", () => {
  test("attribution removal fails after a FAILED remote revoke: still warns, never a clean success", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    // attribution.json is a non-empty directory, so rm({force:true}) rejects.
    const attr = join(dirname(credentialsPath), "attribution.json");
    await mkdir(join(attr, "x"), { recursive: true });
    const { fetchImpl } = fakeFetch(credentialsPath, { status: 500 });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.code).toBe(0);
    expect(r.remote).toBe("failed");
    expect(r.local).toBe("cleared");
    expect(r.attributionFailed).toBe(true);
    const out = deps.logs.join("\n");
    // The failed revocation still drives the message — no false "every device" success.
    expect(out).toContain("may still work");
    expect(out).not.toContain("every device");
    // And the attribution miss is surfaced, not hidden.
    expect(out).toContain("attribution");
  });

  test("attribution removal fails after a successful revoke: success stands, the miss is noted", async () => {
    const credentialsPath = tempCredentialsPath();
    await saveJwt(credentialsPath, SIGNED_IN_JWT, { issuer: "https://api.test" });
    const attr = join(dirname(credentialsPath), "attribution.json");
    await mkdir(join(attr, "x"), { recursive: true });
    const { fetchImpl } = fakeFetch(credentialsPath, { status: 204 });
    const deps = realDeps(credentialsPath, { baseUrl: "https://api.test", fetchImpl });

    const r = await runLogout(deps);

    expect(r.remote).toBe("revoked");
    expect(r.attributionFailed).toBe(true);
    const out = deps.logs.join("\n");
    expect(out).toContain("every device");
    expect(out).toContain("attribution");
  });
});
