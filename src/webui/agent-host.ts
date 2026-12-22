// Headless agent host: one process per open chat, spawned by the web UI server
// (agent-manager.ts). It builds the same free-pi runtime the terminal UI uses
// (createFreePiRuntime) and then serves pi's JSON-lines RPC protocol on
// stdin/stdout. Protocol lines are written straight to fd 1 so that any stray
// log line from startup cannot be mistaken for one.
import { writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { loadJwt } from "../credentials";
import { resolveBaseUrl } from "../env";
import { getCredentialsPath, getFreePiAgentDir } from "../paths";
import { launchPiRpc } from "../pi-launch";
import { checkClientVersion } from "../update-check";
import { CLI_VERSION } from "../version";

function emit(message: Record<string, unknown>): void {
  try {
    writeSync(1, `${JSON.stringify(message)}\n`);
  } catch {
    // The server closed the pipe; nothing left to say.
  }
}

function savedTrust(cwd: string, agentDir: string): boolean {
  try {
    return new ProjectTrustStore(agentDir).get(cwd) === true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cwd: { type: "string" },
      "agent-dir": { type: "string" },
      "session-dir": { type: "string" },
      "base-url": { type: "string" },
      session: { type: "string" },
      model: { type: "string" },
    },
    allowPositionals: false,
  });
  const cwd = values.cwd ?? process.cwd();
  process.chdir(cwd);
  const agentDir = values["agent-dir"] ?? getFreePiAgentDir();
  const baseUrl = values["base-url"] ?? resolveBaseUrl();

  const jwt = await loadJwt(getCredentialsPath(agentDir));
  if (!jwt) {
    emit({ type: "host_error", code: "not_signed_in", message: "Not signed in. Run free-pi-cli once in a terminal to sign in." });
    process.exit(2);
  }

  const check = await checkClientVersion(baseUrl, CLI_VERSION, fetch, jwt).catch(() => undefined);
  if (check?.action === "block") {
    emit({
      type: "host_error",
      code: "update_required",
      message: `This version of free-pi-cli (${CLI_VERSION}) is no longer supported. Update with: npm i -g free-pi-cli@latest`,
    });
    process.exit(3);
  }

  await launchPiRpc(
    {
      baseUrl,
      jwt,
      agentDir,
      ...(values.session ? { session: values.session } : {}),
      ...(values.model ?? check?.model ? { model: values.model ?? check?.model } : {}),
      ...(check?.models ? { models: check.models } : {}),
      ...(check?.fusion ? { fusion: check.fusion } : {}),
      ...(check?.costArm ? { costArm: check.costArm } : {}),
      projectTrusted: savedTrust(cwd, agentDir),
      listIsSaved: () => false,
    },
    (info) => emit({ type: "ready", ...info }),
  );
}

main().catch((error: unknown) => {
  emit({ type: "host_error", message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
