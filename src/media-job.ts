// Poll client for the server's background media jobs (POST /tools/{svg,tweet}/jobs). A GPU cold start
// takes 2-4 minutes, longer than one request should stay open, so the server answers 202 {job_id,
// poll_url} and we poll until the stored final reply is ready. A server without the job route answers
// a plain 404 (not job_not_found) and we fall back once to the synchronous POST. The first non-202
// reply is returned unchanged, so the caller keeps one response parser.

import { friendlyStatus, friendlyThrown } from "./friendly-error";

export async function mediaJobResult(request: () => Promise<Response>, messages: Record<string, string>) {
  let res: Response;
  try {
    res = await request();
  } catch (e) {
    return { ok: false, text: friendlyThrown(e) } as const;
  }
  if (res.ok) return { ok: true, res } as const;

  const body = (await res.json().catch(() => ({}))) as {
    code?: string;
    message?: string;
    error?: { code?: string; message?: string };
  };
  const code = body.error?.code ?? body.code ?? "";
  const text = messages[code] ?? friendlyStatus(res.status, "model", body.error?.message ?? body.message);
  return { ok: false, text } as const;
}

export async function callMediaJob(opts: {
  fetchImpl: typeof fetch;
  baseUrl: string;
  path: "/tools/svg" | "/tools/tweet";
  token: string;
  body: unknown;
  signal?: AbortSignal;
  /** Bounds the whole submit + poll sequence (default 8 minutes). */
  totalMs?: number;
}): Promise<Response> {
  const signals = [AbortSignal.timeout(opts.totalMs ?? 8 * 60_000)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);
  const headers = { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" };
  const post = (url: string) =>
    opts.fetchImpl(url, { method: "POST", headers, body: JSON.stringify(opts.body), signal });

  let res = await post(`${opts.baseUrl}${opts.path}/jobs?wait=20`);
  if (res.status === 404) {
    const j = (await res.json().catch(() => null)) as { code?: string; error?: { code?: string } } | null;
    if ((j?.error?.code ?? j?.code) !== "job_not_found") return post(`${opts.baseUrl}${opts.path}`);
    res = new Response(JSON.stringify(j), { status: res.status, headers: res.headers });
  }
  while (res.status === 202) {
    const j = (await res.json().catch(() => null)) as { job_id?: string; poll_url?: string } | null;
    const pollUrl =
      typeof j?.poll_url === "string" && j.poll_url ? j.poll_url : `${opts.path}/jobs/${j?.job_id ?? ""}`;
    // Once we hold the job id the server keeps working and charges on success, so a failed poll is retried until the overall
    // deadline instead of abandoning the job (a retried tool call would submit and pay again).
    for (;;) {
      try {
        res = await opts.fetchImpl(`${opts.baseUrl}${pollUrl}?wait=25`, {
          headers: { Authorization: headers.Authorization },
          signal,
        });
        break;
      } catch (e) {
        if (signal.aborted) throw e;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }
  return res;
}
