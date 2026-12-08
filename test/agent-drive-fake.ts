// An in-memory Agent Drive for tests and the local tmux witness: the partner endpoint (POST /api/partner/accounts), the
// v1 routes the library calls (list, put, commit, get, usage) and presigned-style storage URLs. It only ever sees
// ciphertext and wrapped keys, like the real service. Also answers POST /me/agent-drive as a stand-in FreePi server.
// Run standalone: bun packages/cli/test/agent-drive-fake.ts [port]   (prints the base URL)

type Version = { id: string; path: string; ciphertextSize: number; wrappedKey: string; createdAt: string; bytes: Uint8Array };

export type FakeAgentDrive = {
  url: string;
  driveId: string;
  keys: Set<string>;
  files: Map<string, Version>;
  partnerCalls: number;
  /** Bodies sent to the stand-in POST /me/agent-drive (null when there was none). */
  meBodies: unknown[];
  revokeAll(): void;
  /** The drive was deleted on the Agent Drive website: drive routes 404, FreePi answers 410. */
  deleteDrive(): void;
  /** The whole account was deleted and purged: old keys 401, the old drive_id gets 410, a setup without one makes a new drive. */
  purgeAccount(): void;
  /** Drive routes answer 403 for every key (Agent Drive after a website deletion of only the partner drive: the key stays active
   * but loses the drive). "deleted": FreePi answers 410 to a refresh. "stuck": FreePi still refreshes the same drive. */
  forbidDrive(mode: "deleted" | "stuck"): void;
  /** Account deletion is pending: every key 401, FreePi answers 409. */
  setDeleting(on: boolean): void;
  /** Behave like an Agent Drive from before drive_id existed: ignore it (a purged account then comes back as a new drive). */
  ignoreDriveId: boolean;
  stop(): void;
};

const ACCOUNT = "acc-11111111";
const DRIVE = "22222222-2222-4222-8222-222222222222";

export function startFakeAgentDrive(port = 0): FakeAgentDrive {
  const keys = new Set<string>();
  const files = new Map<string, Version>();
  const intents = new Map<string, { path: string; ciphertextSize: number; wrappedKey: string; bytes?: Uint8Array }>();
  let seq = 0;
  const state = { partnerCalls: 0, drive: DRIVE, driveDeleted: false, deleting: false, ignoreDriveId: false, forbidden: null as "deleted" | "stuck" | null };
  const meBodies: unknown[] = [];
  const err = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });
  const wire = (v: Version) => ({ id: `f-${v.id}`, path: v.path, version_id: v.id, ciphertext_size: v.ciphertextSize, agent_id: "ag-1", machine_id: null, user_id: null, tags: [], description: null, created_at: v.createdAt });
  const mint = () => {
    state.partnerCalls++;
    const key = `adk_fake_${++seq}_${crypto.randomUUID().replaceAll("-", "")}`;
    keys.add(key);
    return { account_id: ACCOUNT, agent_id: "ag-1", drive_id: state.drive, api_key: key, scopes: ["read", "write", "delete", "share"], plan: "free", created: state.partnerCalls === 1 };
  };

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const base: string = `http://127.0.0.1:${server.port}`;
      const p = url.pathname;
      if (p === "/api/partner/accounts" && req.method === "POST") return Response.json(mint());
      if (p === "/me/agent-drive" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as { drive_id?: string } | null;
        meBodies.push(body);
        if (state.deleting) return Response.json({ code: "agent_drive_deleting", message: "Your Agent Drive is being deleted." }, { status: 409 });
        const staleId = !state.ignoreDriveId && body?.drive_id !== undefined && body.drive_id !== state.drive;
        if (state.driveDeleted || staleId || state.forbidden === "deleted") return Response.json({ code: "agent_drive_deleted", message: "Your Agent Drive was deleted on agentdrive.xyz." }, { status: 410 });
        return Response.json({ api_url: `${base}/api`, ...mint() });
      }
      if (p.startsWith("/storage/")) {
        const id = p.slice("/storage/".length);
        if (req.method === "PUT") {
          const it = intents.get(id);
          if (!it) return new Response("no", { status: 404 });
          it.bytes = new Uint8Array(await req.arrayBuffer());
          return new Response(null, { status: 200 });
        }
        const v = [...files.values()].find((x) => x.id === id);
        return v ? new Response(v.bytes) : new Response("no", { status: 404 });
      }
      const m = p.match(/^\/api\/v1\/(.+)$/);
      if (!m) return err(404, "not_found", "Endpoint not found.");
      const bearer = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (state.deleting || !keys.has(bearer)) return err(401, "unauthorized", "Invalid API key.");
      const route = m[1]!;
      if (state.forbidden && route.startsWith("drives/")) return err(403, "permission_denied", "The API key is not authorized for this drive.");
      if (route === "usage") {
        const used = [...files.values()].reduce((n, v) => n + v.ciphertextSize, 0);
        return Response.json({ plan: "free", limits: { storageBytes: 1024 ** 3, operations: 100000, drives: 1 }, drives: [{ id: state.drive, name: "FreePi", quotaBytes: 1024 ** 3, deleting: false, storageBytes: used, liveFiles: files.size, versions: files.size, egressBytes: null }], agents: [], storageBytes: used, operations: 0, egressBytes: null, egressMeteringConfigured: false, egressNotMetered: true, cost: null });
      }
      const d = route.match(/^drives\/([^/]+)\/(list|put|commit|get)$/);
      if (!d || state.driveDeleted || decodeURIComponent(d[1]!) !== state.drive) return err(404, "not_found", "Drive not found.");
      const op = d[2];
      if (op === "list") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const all = [...files.values()].filter((v) => v.path.startsWith(prefix)).sort((a, b) => a.path.localeCompare(b.path));
        return Response.json({ items: all.slice(0, limit).map(wire), nextCursor: all.length > limit ? "more" : null });
      }
      if (op === "put") {
        const b = (await req.json()) as { path: string; ciphertextSize: number; wrappedKey: string; ifVersionId?: string | null };
        if (b.ifVersionId === null && files.has(b.path)) return err(409, "conflict", "The file already exists.");
        const id = crypto.randomUUID();
        intents.set(id, { path: b.path, ciphertextSize: b.ciphertextSize, wrappedKey: b.wrappedKey });
        return Response.json({ intentId: id, uploadUrl: `${base}/storage/${id}`, ciphertextSize: b.ciphertextSize });
      }
      if (op === "commit") {
        const { intentId } = (await req.json()) as { intentId: string };
        const it = intents.get(intentId);
        if (!it?.bytes || it.bytes.byteLength !== it.ciphertextSize) return err(409, "upload_incomplete", "Upload incomplete.");
        const v: Version = { id: crypto.randomUUID(), path: it.path, ciphertextSize: it.ciphertextSize, wrappedKey: it.wrappedKey, createdAt: new Date().toISOString(), bytes: it.bytes };
        files.set(it.path, v);
        return Response.json({ version: { id: v.id, path: v.path, ciphertextSize: v.ciphertextSize, wrappedKey: v.wrappedKey, agentId: "ag-1", machineId: null, userId: null, tags: [], description: null, createdAt: v.createdAt } });
      }
      // get
      const v = files.get(url.searchParams.get("path") ?? "");
      if (!v) return err(404, "not_found", "File not found.");
      return Response.json({ id: v.id, path: v.path, ciphertextSize: v.ciphertextSize, wrappedKey: v.wrappedKey, agentId: "ag-1", machineId: null, userId: null, tags: [], description: null, createdAt: v.createdAt, downloadUrl: `${base}/storage/${v.id}` });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    get driveId() {
      return state.drive;
    },
    keys,
    files,
    meBodies,
    get partnerCalls() {
      return state.partnerCalls;
    },
    revokeAll: () => keys.clear(),
    deleteDrive: () => {
      state.driveDeleted = true;
      files.clear();
    },
    purgeAccount: () => {
      keys.clear();
      files.clear();
      state.drive = crypto.randomUUID();
    },
    forbidDrive: (mode: "deleted" | "stuck") => {
      state.forbidden = mode;
    },
    setDeleting: (on: boolean) => {
      state.deleting = on;
    },
    get ignoreDriveId() {
      return state.ignoreDriveId;
    },
    set ignoreDriveId(v: boolean) {
      state.ignoreDriveId = v;
    },
    stop: () => server.stop(true),
  };
}

if (import.meta.main) {
  const fake = startFakeAgentDrive(Number(process.argv[2] ?? 0));
  console.log(`fake Agent Drive at ${fake.url} (partner: ${fake.url}/api/partner/accounts)`);
}
