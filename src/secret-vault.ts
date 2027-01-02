// Local reversible KV vault for Secret Shield (~/.free-pi/agent/secret-vault.json).
// Never leaves the user's machine. Written with 0o600 permissions, symlink refusal,
// and atomic rename so concurrent CLIs never corrupt the store.
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { atomicRenameSync } from "./atomic-rename";

export const SECRET_PLACEHOLDER_PREFIX = "«FREEPI_SECRET:";
export const SECRET_PLACEHOLDER_SUFFIX = "»";
export const SECRET_PLACEHOLDER_RE = /«FREEPI_SECRET:([A-Z0-9_]+_\d+)»/g;

interface VaultFileShape {
  version: 1;
  nextId: number;
  entries: Record<string, string>;
}

function normalizeType(type: string): string {
  const clean = type.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return clean || "SECRET";
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export class SecretVault {
  private readonly filePath: string;
  private readonly persist: boolean;
  private nextId = 1;
  private readonly placeholderToSecret = new Map<string, string>();
  private readonly secretToPlaceholder = new Map<string, string>();
  private dirty = false;

  constructor(filePath: string, opts: { persist?: boolean } = {}) {
    this.filePath = filePath;
    this.persist = opts.persist !== false;
    if (this.persist) this.load();
  }

  private load(): void {
    try {
      if (isSymlink(this.filePath)) return;
      const fd = openSync(
        this.filePath,
        constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0),
      );
      let raw: string;
      try {
        raw = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const parsed = JSON.parse(raw) as Partial<VaultFileShape> | null;
      if (!parsed || parsed.version !== 1 || typeof parsed.entries !== "object" || !parsed.entries) return;
      if (typeof parsed.nextId === "number" && Number.isInteger(parsed.nextId) && parsed.nextId > 0) {
        this.nextId = parsed.nextId;
      }
      for (const [placeholder, secret] of Object.entries(parsed.entries)) {
        if (typeof placeholder === "string" && typeof secret === "string" && secret.length > 0) {
          this.placeholderToSecret.set(placeholder, secret);
          if (!this.secretToPlaceholder.has(secret)) {
            this.secretToPlaceholder.set(secret, placeholder);
          }
        }
      }
    } catch {
      // Missing or unreadable vault starts empty; never throws at CLI startup.
    }
  }

  /** Returns the deterministic placeholder for `secret`, allocating a new monotonic ID if unseen. */
  tokenize(secret: string, type: string): string {
    if (!secret) return secret;
    // Never double-tokenize an existing placeholder.
    if (secret.startsWith(SECRET_PLACEHOLDER_PREFIX) && secret.endsWith(SECRET_PLACEHOLDER_SUFFIX)) {
      return secret;
    }
    const existing = this.secretToPlaceholder.get(secret);
    if (existing) return existing;
    const tag = `${normalizeType(type)}_${this.nextId++}`;
    const placeholder = `${SECRET_PLACEHOLDER_PREFIX}${tag}${SECRET_PLACEHOLDER_SUFFIX}`;
    this.secretToPlaceholder.set(secret, placeholder);
    this.placeholderToSecret.set(placeholder, secret);
    this.dirty = true;
    return placeholder;
  }

  /** Resolves a full placeholder (`«FREEPI_SECRET:API_KEY_1»`) back to the real local secret. */
  resolve(placeholder: string): string | undefined {
    return this.placeholderToSecret.get(placeholder);
  }

  /** Checks text against the local vault without returning any stored value. */
  containsSecret(text: string): boolean {
    if (!text) return false;
    for (const secret of this.placeholderToSecret.values()) {
      if (secret && text.includes(secret)) return true;
    }
    return false;
  }

  /** Every place in `text` where a stored value stands, in order; places that overlap are one. */
  storedSpans(text: string): { start: number; end: number }[] {
    const all: { start: number; end: number }[] = [];
    for (const secret of this.secretToPlaceholder.keys()) {
      for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) all.push({ start: at, end: at + secret.length });
    }
    all.sort((a, b) => a.start - b.start || b.end - a.end);
    const out: typeof all = [];
    for (const span of all) {
      const last = out.at(-1);
      if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
      else out.push(span);
    }
    return out;
  }

  /** Length of the longest stored value. */
  longest(): number {
    let max = 0;
    for (const secret of this.secretToPlaceholder.keys()) max = Math.max(max, secret.length);
    return max;
  }

  hasEntries(): boolean {
    return this.placeholderToSecret.size > 0;
  }

  count(): number {
    return this.placeholderToSecret.size;
  }

  /** Persists any newly added entries to disk (0o600, atomic rename, symlink-refusing). */
  flush(): void {
    if (!this.persist || !this.dirty) return;
    if (isSymlink(this.filePath)) return;
    const dir = dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const data: VaultFileShape = {
        version: 1,
        nextId: this.nextId,
        entries: Object.fromEntries(this.placeholderToSecret.entries()),
      };
      writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Windows ignores POSIX chmod.
      }
      atomicRenameSync(tmpPath, this.filePath);
      this.dirty = false;
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {}
    }
  }

  /** Wipes all stored secrets from memory and removes the local vault file. */
  clear(): void {
    this.placeholderToSecret.clear();
    this.secretToPlaceholder.clear();
    this.nextId = 1;
    this.dirty = false;
    if (this.persist && !isSymlink(this.filePath)) {
      try {
        rmSync(this.filePath, { force: true });
      } catch {}
    }
  }
}
