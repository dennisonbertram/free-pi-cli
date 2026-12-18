// A real process.exit must be intercepted by run() after an accepted 426.
// If interception breaks, only the child exits, before it can report a result.
import { join } from "node:path";
import { saveJwt } from "../src/credentials";
import { run, type RunDeps } from "../src/run";
import { UPDATE_RESUME_ON_426 } from "../src/update-resume-on-426";

const [, , mode, dir] = process.argv;
if (!dir || (mode !== "exit-after-accept" && mode !== "signal-after-commit")) throw new Error("Missing handoff fixture arguments");
const baseUrl = "http://127.0.0.1:1";
const credentialsPath = join(dir, "credentials.json");
await saveJwt(credentialsPath, "test-jwt", { issuer: baseUrl });

const posts: unknown[] = [];
const relaunches: unknown[] = [];
const stopHandlers: Array<() => void> = [];
let handlersAtAccept = 0;
let signalFired = false;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("/telemetry/experiment")) {
    posts.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({ ok: true });
  }
  throw new Error(`update-exit-handoff child: real network is disabled (${url})`);
}) as typeof fetch;

const deps: RunDeps = {
  baseUrl,
  agentDir: dir,
  credentialsPath,
  env: {},
  promptConsent: async () => true,
  openBrowser: () => {},
  sleep: async () => {},
  log: () => {},
  stdinIsTTY: true,
  checkClientVersion: async () => ({
    action: "ok",
    ...(mode === "signal-after-commit" ? { latest: "0.9.1" } : {}),
    experiments: { [UPDATE_RESUME_ON_426]: { variant: "treatment" } },
  }),
  maybeSelfUpdate: async (action) => (action === "notice" ? "notice" : "blocked"),
  observeTerminateSignals: (handler) => {
    stopHandlers.push(handler);
    return () => {
      const i = stopHandlers.indexOf(handler);
      if (i >= 0) stopHandlers.splice(i, 1);
    };
  },
  launchPi: async (opts) => {
    if (mode === "exit-after-accept") opts.updateResume!.latest = "0.9.1";
    opts.updateResume!.requested = { sessionId: "sess-42" };
    handlersAtAccept = stopHandlers.length;
    process.exit(0); // real exit; run()'s hijack commits the handoff here
    if (mode === "signal-after-commit") {
      stopHandlers[0]!();
      signalFired = true;
      throw new Error("handoff should have committed before signal");
    }
    throw new Error("mode.run must not continue after shutdown exit");
  },
  relaunchLatest: async (latest, _onSkip, opts) => {
    relaunches.push({ latest, argv: opts?.argv, extraEnv: opts?.extraEnv });
    return mode === "signal-after-commit" ? 7 : 0;
  },
};
const code = await run(deps, ["node", "free-pi-cli"]);
console.log("result:" + JSON.stringify({ code, relaunches, posts, handlersAtAccept, signalFired }));
process.exitCode = code;
