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
  revokeAll(): void;
  stop(): void;
};

const ACCOUNT = "acc-11111111";
const DRIVE = "22222222-2222-4222-8222-222222222222";

export function startFakeAgentDrive(port = 0): FakeAgentDrive {
  const keys = new Set<string>();
  const files = new Map<string, Version>();
  const intents = new Map<string, { path: string; ciphertextSize: number; wrappedKey: string; bytes?: Uint8Array }>();
  let seq = 0;
  const state = { partnerCalls: 0 };
  const err = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });
  const wire = (v: Version) => ({ id: `f-${v.id}`, path: v.path, version_id: v.id, ciphertext_size: v.ciphertextSize, agent_id: "ag-1", machine_id: null, user_id: null, tags: [], description: null, created_at: v.createdAt });
  const mint = () => {
    state.partnerCalls++;
    const key = `adk_fake_${++seq}_${crypto.randomUUID().replaceAll("-", "")}`;
    keys.add(key);
    return { account_id: ACCOUNT, agent_id: "ag-1", drive_id: DRIVE, api_key: key, scopes: ["read", "write", "delete", "share"], plan: "free", created: state.partnerCalls === 1 };
  };

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const base: string = `http://127.0.0.1:${server.port}`;
      const p = url.pathname;
      if (p === "/api/partner/accounts" && req.method === "POST") return Response.json(mint());
      if (p === "/me/agent-drive" && req.method === "POST") return Response.json({ api_url: `${base}/api`, ...mint() });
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
      if (!keys.has(bearer)) return err(401, "unauthorized", "Invalid API key.");
      const route = m[1]!;
      if (route === "usage") {
        const used = [...files.values()].reduce((n, v) => n + v.ciphertextSize, 0);
        return Response.json({ plan: "free", limits: { storageBytes: 1024 ** 3, operations: 100000, drives: 1 }, drives: [{ id: DRIVE, name: "FreePi", quotaBytes: 1024 ** 3, deleting: false, storageBytes: used, liveFiles: files.size, versions: files.size, egressBytes: null }], agents: [], storageBytes: used, operations: 0, egressBytes: null, egressMeteringConfigured: false, egressNotMetered: true, cost: null });
      }
      const d = route.match(/^drives\/([^/]+)\/(list|put|commit|get)$/);
      if (!d || decodeURIComponent(d[1]!) !== DRIVE) return err(404, "not_found", "Drive not found.");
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
    driveId: DRIVE,
    keys,
    files,
    get partnerCalls() {
      return state.partnerCalls;
    },
    revokeAll: () => keys.clear(),
    stop: () => server.stop(true),
  };
}

if (import.meta.main) {
  const fake = startFakeAgentDrive(Number(process.argv[2] ?? 0));
  console.log(`fake Agent Drive at ${fake.url} (partner: ${fake.url}/api/partner/accounts)`);
}
