// Client-side reversible Secret Shield engine.
// Outbound (leaving machine -> Freepi): scans text/JSON for API keys, credentials,
// private keys, and crypto keys/seed phrases and substitutes deterministic placeholders
// backed by the local SecretVault.
// Inbound (model response / tool calls -> local machine): transparently restores
// placeholders across streaming SSE chunks and tool arguments.
import { scanSecretSpans, type SecretSpan } from "@freepi/shared/secret-patterns";
import { scanCryptoSpans } from "./secret-bip39";
import {
  SECRET_PLACEHOLDER_PREFIX,
  SECRET_PLACEHOLDER_RE,
  SECRET_PLACEHOLDER_SUFFIX,
  SecretVault,
} from "./secret-vault";

const MAX_PLACEHOLDER_LEN = 64;
const PLACEHOLDER_BODY_CHAR = /^[A-Z0-9_:]$/;

export function mergeSpans(a: SecretSpan[], b: SecretSpan[]): SecretSpan[] {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const all = [...a, ...b].sort((x, y) => x.start - y.start || y.end - x.end);
  const out: SecretSpan[] = [];
  for (const s of all) {
    const prev = out[out.length - 1];
    if (!prev || s.start >= prev.end) out.push({ ...s });
    else prev.end = Math.max(prev.end, s.end);
  }
  return out;
}

/**
 * Streaming placeholder restorer with trailing-prefix holdback so a placeholder split
 * across arbitrary SSE chunks (e.g. `"«FREEPI_"` + `"SECRET:API_KEY_1»"`) is restored cleanly.
 */
export function createPlaceholderRestorer(
  resolve: (placeholder: string) => string | undefined,
  opts: { jsonEscape?: boolean } = {},
): { push(chunk: string): string; flush(): string } {
  let pending = "";

  const formatSecret = (secret: string): string =>
    opts.jsonEscape ? JSON.stringify(secret).slice(1, -1) : secret;

  const replaceComplete = (input: string): string =>
    input.replace(SECRET_PLACEHOLDER_RE, (full) => {
      const secret = resolve(full);
      return secret !== undefined ? formatSecret(secret) : full;
    });

  const holdbackIndex = (text: string): number => {
    const lastOpen = text.lastIndexOf("«");
    if (lastOpen < 0) return -1;
    const tail = text.slice(lastOpen);
    if (tail.length > MAX_PLACEHOLDER_LEN) return -1;
    if (tail.includes(SECRET_PLACEHOLDER_SUFFIX)) return -1;
    // Check if tail is a prefix of `«FREEPI_SECRET:...`
    if (SECRET_PLACEHOLDER_PREFIX.startsWith(tail)) return lastOpen;
    if (tail.startsWith(SECRET_PLACEHOLDER_PREFIX)) {
      const body = tail.slice(SECRET_PLACEHOLDER_PREFIX.length);
      if ([...body].every((ch) => PLACEHOLDER_BODY_CHAR.test(ch))) return lastOpen;
    }
    return -1;
  };

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      const combined = pending + chunk;
      const replaced = replaceComplete(combined);
      const splitAt = holdbackIndex(replaced);
      if (splitAt >= 0) {
        pending = replaced.slice(splitAt);
        return replaced.slice(0, splitAt);
      }
      pending = "";
      return replaced;
    },
    flush(): string {
      if (!pending) return "";
      const out = replaceComplete(pending);
      pending = "";
      return out;
    },
  };
}

export class SecretShield {
  private enabled: boolean;
  readonly vault: SecretVault;
  private readonly onPersistToggle?: (enabled: boolean) => void;
  private readonly listeners = new Set<() => void>();

  constructor(opts: {
    vault: SecretVault;
    enabled: boolean;
    onPersistToggle?: (enabled: boolean) => void;
  }) {
    this.vault = opts.vault;
    this.enabled = opts.enabled;
    this.onPersistToggle = opts.onPersistToggle;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(next: boolean): void {
    if (this.enabled === next) return;
    this.enabled = next;
    try {
      this.onPersistToggle?.(next);
    } catch {}
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {}
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Replaces detected secrets with reversible local placeholders when enabled. */
  scrubText(text: string): string {
    if (!this.enabled || !text) return text;
    const spans = mergeSpans(scanSecretSpans(text), scanCryptoSpans(text));
    if (spans.length === 0) return text;
    let out = "";
    let cursor = 0;
    for (const span of spans) {
      if (span.start > cursor) out += text.slice(cursor, span.start);
      const raw = text.slice(span.start, span.end);
      out += this.vault.tokenize(raw, span.type);
      cursor = span.end;
    }
    if (cursor < text.length) out += text.slice(cursor);
    this.vault.flush();
    return out;
  }

  /**
   * Restores placeholders back to real local secrets. Stays active even if the user
   * toggled Secret Shield off mid-session, as long as the local vault has entries.
   */
  restoreText(text: string): string {
    if (!text || !this.vault.hasEntries() || !text.includes(SECRET_PLACEHOLDER_PREFIX)) return text;
    return text.replace(SECRET_PLACEHOLDER_RE, (full) => this.vault.resolve(full) ?? full);
  }

  /** Recursively scrubs strings in a JSON-compatible structure, skipping image/base64 payloads. */
  scrubValue<T>(value: T): T {
    if (!this.enabled || value === null || value === undefined) return value;
    if (typeof value === "string") return this.scrubText(value) as unknown as T;
    if (Array.isArray(value)) return value.map((item) => this.scrubValue(item)) as unknown as T;
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      // Skip base64 image blocks so binary image payloads are never touched.
      if (obj.type === "image" || obj.type === "image_url") return value;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "data" && typeof obj.mimeType === "string" && obj.mimeType.startsWith("image/")) {
          out[k] = v;
        } else {
          out[k] = this.scrubValue(v);
        }
      }
      return out as T;
    }
    return value;
  }

  /** Recursively restores placeholders in a JSON-compatible structure (e.g. tool call arguments). */
  restoreValue<T>(value: T): T {
    if (!this.vault.hasEntries() || value === null || value === undefined) return value;
    if (typeof value === "string") return this.restoreText(value) as unknown as T;
    if (Array.isArray(value)) return value.map((item) => this.restoreValue(item)) as unknown as T;
    if (typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.restoreValue(v);
      }
      return out as T;
    }
    return value;
  }

  /** Restores placeholders inside a pi AssistantMessage in place (content text, thinking, toolCall arguments). */
  restoreAssistantMessage(msg: unknown): void {
    if (!this.vault.hasEntries() || !msg || typeof msg !== "object") return;
    const m = msg as { content?: unknown[] };
    if (!Array.isArray(m.content)) return;
    for (const block of m.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (typeof b.text === "string") b.text = this.restoreText(b.text);
      if (typeof b.thinking === "string") b.thinking = this.restoreText(b.thinking);
      if (b.type === "toolCall" && b.arguments && typeof b.arguments === "object") {
        b.arguments = this.restoreValue(b.arguments);
      }
    }
  }
}

interface StreamEventLike {
  type?: string;
  contentIndex?: number;
  delta?: string;
  content?: string;
  partial?: unknown;
  toolCall?: { arguments?: unknown };
  message?: unknown;
  error?: unknown;
}

interface EventStreamLike extends AsyncIterable<StreamEventLike> {
  result?: () => Promise<unknown>;
}

/**
 * Wraps a pi AssistantMessageEventStream to transparently restore placeholders across
 * streaming text/thinking/toolcall deltas and the final AssistantMessage.
 */
export function wrapSecretShieldStream<T extends EventStreamLike>(stream: T, shield: SecretShield): T {
  const resolve = (p: string) => shield.vault.resolve(p);
  const textRestorers = new Map<number, ReturnType<typeof createPlaceholderRestorer>>();
  const toolRestorers = new Map<number, ReturnType<typeof createPlaceholderRestorer>>();

  const getRestorer = (
    map: Map<number, ReturnType<typeof createPlaceholderRestorer>>,
    idx: number,
    jsonEscape: boolean,
  ) => {
    let r = map.get(idx);
    if (!r) {
      r = createPlaceholderRestorer(resolve, { jsonEscape });
      map.set(idx, r);
    }
    return r;
  };

  const transformEvent = (ev: StreamEventLike): StreamEventLike => {
    if (!shield.vault.hasEntries()) return ev;
    if (ev.partial) shield.restoreAssistantMessage(ev.partial);
    const idx = typeof ev.contentIndex === "number" ? ev.contentIndex : 0;

    if ((ev.type === "text_delta" || ev.type === "thinking_delta") && typeof ev.delta === "string") {
      const nextDelta = getRestorer(textRestorers, idx, false).push(ev.delta);
      return { ...ev, delta: nextDelta };
    }
    if (ev.type === "text_end" || ev.type === "thinking_end") {
      textRestorers.get(idx)?.flush();
      textRestorers.delete(idx);
      return typeof ev.content === "string" ? { ...ev, content: shield.restoreText(ev.content) } : ev;
    }
    if (ev.type === "toolcall_delta" && typeof ev.delta === "string") {
      const nextDelta = getRestorer(toolRestorers, idx, true).push(ev.delta);
      return { ...ev, delta: nextDelta };
    }
    if (ev.type === "toolcall_end") {
      toolRestorers.get(idx)?.flush();
      toolRestorers.delete(idx);
      if (ev.toolCall && ev.toolCall.arguments !== undefined) {
        return { ...ev, toolCall: { ...ev.toolCall, arguments: shield.restoreValue(ev.toolCall.arguments) } };
      }
      return ev;
    }
    if (ev.type === "done" && ev.message) {
      shield.restoreAssistantMessage(ev.message);
      return ev;
    }
    if (ev.type === "error" && ev.error) {
      shield.restoreAssistantMessage(ev.error);
      return ev;
    }
    return ev;
  };

  const origIter = stream[Symbol.asyncIterator].bind(stream);
  const origResult = typeof stream.result === "function" ? stream.result.bind(stream) : undefined;

  return new Proxy(stream, {
    get(target, prop, receiver) {
      if (prop === Symbol.asyncIterator) {
        return async function* () {
          for await (const ev of { [Symbol.asyncIterator]: origIter }) {
            yield transformEvent(ev);
          }
        };
      }
      if (prop === "result" && origResult) {
        return async () => {
          const msg = await origResult();
          shield.restoreAssistantMessage(msg);
          return msg;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * Wraps a pi ModelRuntime's `streamSimple` so every Freepi-bound request (main chat,
 * compaction, branch summaries, bug summaries, subagents) is scrubbed before leaving
 * the machine and transparently restored on the way back.
 */
export function guardSecretShieldRuntime(
  runtime: { streamSimple: (...args: any[]) => any },
  shield: SecretShield,
  freePiProviders: readonly string[],
): void {
  const origStreamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (
    model: { provider?: string },
    context: unknown,
    options?: { onPayload?: (payload: unknown, m?: unknown) => unknown; [k: string]: unknown },
  ) => {
    if (!model?.provider || !freePiProviders.includes(model.provider)) {
      return origStreamSimple(model, context, options);
    }
    const scrubbedContext = shield.isEnabled() ? shield.scrubValue(context) : context;
    const origOnPayload = options?.onPayload;
    const wrappedOptions = {
      ...options,
      onPayload: async (payload: unknown, m?: unknown) => {
        const afterOrig = origOnPayload ? await origOnPayload(payload, m) : payload;
        const effective = afterOrig !== undefined ? afterOrig : payload;
        return shield.isEnabled() ? shield.scrubValue(effective) : effective;
      },
    };
    const stream = origStreamSimple(model, scrubbedContext, wrappedOptions);
    const wrapIfStream = (s: unknown) =>
      s && typeof s === "object" && Symbol.asyncIterator in s
        ? wrapSecretShieldStream(s as EventStreamLike, shield)
        : s;
    if (stream && typeof (stream as PromiseLike<unknown>).then === "function") {
      return (stream as Promise<unknown>).then(wrapIfStream);
    }
    return wrapIfStream(stream);
  };
}
