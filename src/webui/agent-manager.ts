// Keeps one headless agent process per open chat and hands it out to whoever
// asks (event streams, message posts, model switches). Processes are reused
// while a chat stays open and reaped after a long idle spell.
import { AgentProcess, type HostCommand } from "./agent-process";
import { sessionsDirFor } from "./sessions";

export interface AgentManagerOptions {
  agentDir: string;
  baseUrl: string;
  host: HostCommand;
  idleTimeoutMs?: number;
  onLog?: (line: string) => void;
  spawnImpl?: typeof import("node:child_process").spawn;
}

const DEFAULT_IDLE_TIMEOUT_MS = 20 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export class AgentManager {
  private readonly agents = new Map<string, AgentProcess>();
  private readonly starting = new Map<string, Promise<AgentProcess>>();
  private readonly idleTimeoutMs: number;
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(private readonly options: AgentManagerOptions) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweeper.unref?.();
  }

  /** The live process for a session, if one is attached. */
  get(sessionId: string): AgentProcess | undefined {
    return this.agents.get(sessionId);
  }

  liveSessions(): Array<{ sessionId: string; state?: AgentProcess["state"]; running: boolean }> {
    return [...this.agents.entries()].map(([sessionId, agent]) => ({
      sessionId,
      state: agent.state,
      running: agent.state?.isStreaming === true,
    }));
  }

  isRunning(sessionId: string): boolean {
    return this.agents.get(sessionId)?.state?.isStreaming === true;
  }

  /** Resume (or attach to) an existing session. */
  async ensure(sessionId: string, cwd: string): Promise<AgentProcess> {
    const existing = this.agents.get(sessionId);
    if (existing && !existing.exited) return existing;
    const inFlight = this.starting.get(sessionId);
    if (inFlight) return inFlight;
    const promise = this.spawn({ sessionId, cwd }).finally(() => this.starting.delete(sessionId));
    this.starting.set(sessionId, promise);
    return promise;
  }

  /** Start a brand-new session; the host picks the id. */
  async create(cwd: string): Promise<AgentProcess> {
    return this.spawn({ cwd });
  }

  private async spawn(target: { sessionId?: string; cwd: string }): Promise<AgentProcess> {
    const agent = await AgentProcess.start({
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      cwd: target.cwd,
      agentDir: this.options.agentDir,
      sessionDir: sessionsDirFor(target.cwd, this.options.agentDir),
      baseUrl: this.options.baseUrl,
      host: this.options.host,
      ...(this.options.onLog ? { onLog: this.options.onLog } : {}),
      ...(this.options.spawnImpl ? { spawnImpl: this.options.spawnImpl } : {}),
    });
    const id = agent.sessionId;
    if (!id) {
      agent.kill();
      throw new Error("The agent started without a session id.");
    }
    this.agents.set(id, agent);
    agent.onExit(() => {
      if (this.agents.get(id) === agent) this.agents.delete(id);
    });
    await agent.refreshState().catch(() => undefined);
    return agent;
  }

  async kill(sessionId: string): Promise<void> {
    const agent = this.agents.get(sessionId);
    this.agents.delete(sessionId);
    agent?.kill();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, agent] of this.agents) {
      if (agent.subscriberCount > 0) continue;
      if (agent.state?.isStreaming) continue;
      if (now - agent.lastUsed < this.idleTimeoutMs) continue;
      this.agents.delete(id);
      agent.kill();
    }
  }

  async shutdown(): Promise<void> {
    clearInterval(this.sweeper);
    const agents = [...this.agents.values()];
    this.agents.clear();
    await Promise.all(agents.map((agent) => Promise.resolve(agent.kill())));
  }
}
