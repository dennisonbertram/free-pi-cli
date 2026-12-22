// Workspace file browsing for the web UI side panel. Every path is resolved
// against the project root and re-checked after following symlinks, so a
// request can never reach outside the folder the user opened.
import { open, readdir, realpath, stat } from "node:fs/promises";
import { join, normalize, relative as relativePath, resolve, sep } from "node:path";

export interface FileEntry {
  name: string;
  /** Path relative to the workspace root, always with forward slashes. */
  path: string;
  dir: boolean;
  size: number;
  mtime: number;
  /** The entry is a symlink; its target is outside the workspace and it cannot be opened. */
  blocked?: boolean;
}

export interface DirectoryListing {
  root: string;
  path: string;
  parent: string | null;
  entries: FileEntry[];
}

export interface FileContent {
  path: string;
  size: number;
  mtime: number;
  binary: boolean;
  truncated: boolean;
  text: string;
}

export class FileAccessError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const MAX_PREVIEW_BYTES = 512 * 1024;

function toWirePath(root: string, absolute: string): string {
  const relative = relativePath(root, absolute);
  return relative.split(sep).join("/");
}

async function workspaceRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    throw new FileAccessError("That project folder is gone.", 404);
  }
}

/** Resolve `requested` (relative to the workspace root) and prove it stays inside. */
async function resolveInside(root: string, requested: string): Promise<string> {
  if (requested.split(/[\\/]/).some((part) => part === "..")) {
    throw new FileAccessError("Path escapes the project folder.", 403);
  }
  const clean = normalize(`/${requested}`).replace(/^\/+/, "");
  const absolute = resolve(root, clean);
  let target: string;
  try {
    target = await realpath(absolute);
  } catch {
    throw new FileAccessError("No such file or folder.", 404);
  }
  if (target !== root && !target.startsWith(root + sep)) throw new FileAccessError("Path escapes the project folder.", 403);
  return target;
}

export async function listDirectory(workspace: string, requested = ""): Promise<DirectoryListing> {
  const root = await workspaceRoot(workspace);
  const target = await resolveInside(root, requested);
  const info = await stat(target).catch(() => null);
  if (!info) throw new FileAccessError("No such folder.", 404);
  if (!info.isDirectory()) throw new FileAccessError("That is a file, not a folder.", 400);

  const dirents = await readdir(target, { withFileTypes: true });
  const entries: FileEntry[] = [];
  for (const dirent of dirents) {
    const absolute = join(target, dirent.name);
    const stats = await stat(absolute).catch(() => null);
    if (!stats) continue;
    const dir = stats.isDirectory();
    const path = toWirePath(root, absolute);
    const entry: FileEntry = { name: dirent.name, path, dir, size: dir ? 0 : stats.size, mtime: stats.mtimeMs };
    if (dirent.isSymbolicLink()) {
      const real = await realpath(absolute).catch(() => null);
      if (!real || (real !== root && !real.startsWith(root + sep))) entry.blocked = true;
    }
    entries.push(entry);
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.dir ? -1 : 1));

  const path = toWirePath(root, target);
  const parent = path === "" ? null : path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return { root, path, parent, entries };
}

export async function readTextFile(workspace: string, requested: string, maxBytes = MAX_PREVIEW_BYTES): Promise<FileContent> {
  if (!requested) throw new FileAccessError("A path is required.", 400);
  const root = await workspaceRoot(workspace);
  const target = await resolveInside(root, requested);
  const info = await stat(target).catch(() => null);
  if (!info) throw new FileAccessError("No such file.", 404);
  if (info.isDirectory()) throw new FileAccessError("That is a folder, not a file.", 400);

  const handle = await open(target, "r");
  try {
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    const binary = buffer.includes(0);
    return {
      path: toWirePath(root, target),
      size: info.size,
      mtime: info.mtimeMs,
      binary,
      truncated: info.size > length,
      text: binary ? "" : buffer.toString("utf8"),
    };
  } finally {
    await handle.close();
  }
}
