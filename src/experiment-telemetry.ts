// Fire-and-forget experiment telemetry to POST /telemetry/experiment.
// Shared across main.ts, run.ts, and pi-launch.ts so headers, timeouts, and
// redirect hardening stay in one place.

export interface ReportExperimentOptions {
  baseUrl: string;
  jwt: string;
  experiment: string;
  event: string;
  extra?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}

export function reportExperiment(opts: ReportExperimentOptions): void {
  const fetchImpl = opts.fetchImpl ?? fetch;
  void fetchImpl(new URL("/telemetry/experiment", opts.baseUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${opts.jwt}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      experiment: opts.experiment,
      event: opts.event,
      ...(opts.extra ?? {}),
    }),
    signal: AbortSignal.timeout(3_000),
    redirect: "error",
  }).catch(() => {});
}
