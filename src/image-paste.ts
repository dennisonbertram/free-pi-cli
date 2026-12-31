// Clipboard image paste cache + atomic [Image #N] chips.
// Saves pasted clipboard images into a private per-session directory under
// <agentDir>/pasted-images/ (0o700) that vision-tool.ts explicitly allowlists,
// so pasting a screenshot and asking the model about it works with look_at_image
// without relaxing the project-directory trust boundary for anything else.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { sniffImageMime, type ImageMime } from "./image-card";

const MAX_PASTED_IMAGE_BYTES = 5 * 1024 * 1024;
const EXT_BY_MIME: Record<ImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function defaultPasteCacheDir(agentDir?: string): string {
  const base = agentDir || join(homedir(), ".free-pi", "agent");
  return join(base, "pasted-images");
}

export interface PastedImageRecord {
  id: number;
  path: string;
  chip: string;
  mime: ImageMime;
  bytes: number;
}

export type SavePastedImageResult =
  | ({ ok: true } & PastedImageRecord)
  | { ok: false; reason: "empty" | "too_large" | "not_an_image" | "write_failed" };

export const formatImageChip = (id: number): string => `[Image #${id}]`;

/**
 * Manages pasted clipboard images for one CLI session: validates magic bytes,
 * writes them to a private cache directory, tracks [Image #N] chips, and cleans
 * up the session's files on shutdown.
 */
export class ImagePasteStore {
  readonly cacheDir: string;
  private nextId = 1;
  private readonly records = new Map<number, PastedImageRecord>();

  constructor(cacheDir?: string) {
    this.cacheDir = cacheDir ?? defaultPasteCacheDir();
  }

  save(data: Buffer): SavePastedImageResult {
    if (data.length === 0) return { ok: false, reason: "empty" };
    if (data.length > MAX_PASTED_IMAGE_BYTES) return { ok: false, reason: "too_large" };
    const mime = sniffImageMime(data);
    if (!mime) return { ok: false, reason: "not_an_image" };

    const id = this.nextId++;
    const ext = EXT_BY_MIME[mime];
    const name = `paste-${id}-${randomBytes(4).toString("hex")}.${ext}`;
    const fullPath = join(this.cacheDir, name);

    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      writeFileSync(fullPath, data, { mode: 0o600 });
      try { chmodSync(fullPath, 0o600); } catch { /* Windows ignores POSIX chmod */ }
    } catch {
      return { ok: false, reason: "write_failed" };
    }

    const record: PastedImageRecord = {
      id,
      path: fullPath,
      chip: formatImageChip(id),
      mime,
      bytes: data.length,
    };
    this.records.set(id, record);
    return { ok: true, ...record };
  }

  get(id: number): PastedImageRecord | undefined {
    return this.records.get(id);
  }

  list(): PastedImageRecord[] {
    return [...this.records.values()];
  }

  /**
   * Expands `[Image #N]` chips in a user prompt to include the saved paste-cache
   * path so the model can inspect the image via `look_at_image`.
   */
  resolveChips(text: string): string {
    return text.replace(/\[Image #(\d+)\]/g, (full, rawId: string) => {
      const rec = this.records.get(Number(rawId));
      return rec ? `${full} (${rec.path})` : full;
    });
  }

  /** Formats a compact one-line attachment strip for display above the editor. */
  formatStrip(): string | undefined {
    if (this.records.size === 0) return undefined;
    const parts = [...this.records.values()].map((r) => {
      const kb = Math.max(1, Math.round(r.bytes / 1024));
      return `${r.chip} ${kb}KB`;
    });
    return `Attached: ${parts.join(" · ")}`;
  }

  /** Copies a user-referenced image file into the cache (so look_at_image's project allowlist accepts it). */
  saveFile(path: string): SavePastedImageResult {
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size === 0) return { ok: false, reason: "not_an_image" };
      if (st.size > MAX_PASTED_IMAGE_BYTES) return { ok: false, reason: "too_large" };
      return this.save(readFileSync(path));
    } catch {
      return { ok: false, reason: "not_an_image" };
    }
  }

  /** Deletes only files created by this session store. */
  cleanup(): void {
    for (const rec of this.records.values()) {
      try {
        if (existsSync(rec.path)) rmSync(rec.path, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
    this.records.clear();
  }
}

const DATA_IMAGE_URI_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)/g;
const IMAGE_PATH_RE = /(?:~|\/)[^\s"'<>()]+\.(?:png|jpe?g|webp|gif)\b/gi;

/**
 * Turns images a user brings in as text into paste-cache files the model can inspect:
 * pasted `data:image…;base64,…` URIs (the only image paste Termux terminals can deliver),
 * typed `[Image #N]` chips from this session, and explicit image file paths (copied into
 * the cache so look_at_image's project allowlist accepts them). Anything unrecognized or
 * unreadable is left exactly as written.
 */
export function createImageInputExtension(store: ImagePasteStore): InlineExtension {
  return {
    name: "free-pi-image-input",
    factory(pi: ExtensionAPI) {
      pi.on("input", (event) => {
        let text = event.text;
        text = store.resolveChips(text);
        text = text.replace(DATA_IMAGE_URI_RE, (_full, data: string) => {
          const saved = store.save(Buffer.from(data, "base64"));
          return saved.ok
            ? `${saved.chip} (${saved.path})`
            : `[image omitted: ${saved.reason === "too_large" ? "over the 5 MB paste limit" : "not a supported image"}]`;
        });
        text = text.replace(IMAGE_PATH_RE, (full) => {
          if (full.startsWith(store.cacheDir)) return full;
          const expanded = full.startsWith("~/") ? join(homedir(), full.slice(2)) : full;
          const saved = store.saveFile(expanded);
          return saved.ok ? `${saved.chip} (${saved.path})` : full;
        });
        return text !== event.text ? { action: "transform" as const, text } : undefined;
      });
      pi.on("session_shutdown", () => store.cleanup());
    },
  };
}
