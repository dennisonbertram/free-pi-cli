// Two file primitives for files that must not be swapped or overwritten: "is this path still the file I opened?" and
// "publish this finished file only if nothing is there yet".
import { constants } from "node:fs";
import { copyFile, link } from "node:fs/promises";

/** The identity fields of a `{ bigint: true }` stat. Plain stats round 64-bit Windows ids. */
export interface FileId {
  dev: bigint;
  ino: bigint;
}

const low32 = (n: bigint): bigint => BigInt.asUintN(32, n);

/**
 * Whether a path stat and an open file's stat name the same file. On Windows, Node with libuv 1.49-1.50 (22.15-22.16, 23.x,
 * 24.0-24.1) reports a 64-bit volume serial for a path and its low 32 bits, or 0, for an open file.
 */
export function sameFile(a: FileId, b: FileId, platform: NodeJS.Platform = process.platform): boolean {
  if (a.ino !== b.ino) return false;
  if (platform !== "win32") return a.dev === b.dev;
  // No usable inode: only an exact, real device id counts, as before.
  if (!a.ino) return a.dev === b.dev && a.dev !== 0n;
  if (a.dev === b.dev || a.dev === 0n || b.dev === 0n) return true;
  // Two different full-width ids are two volumes; only a truncated id may match by its low half.
  return (low32(a.dev) === a.dev || low32(b.dev) === b.dev) && low32(a.dev) === low32(b.dev);
}

/** What systems without usable hard links answer (Android/Termux: EACCES). */
const LINK_REFUSED = new Set(["EACCES", "EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

/** The two calls that publish a file. Tests replace them to inject failures. */
export const publishFs = { link, copyFile };

/**
 * Puts the finished file `tmp` at `dest`, or throws EEXIST: it never replaces a file, whoever wrote it. `tmp` stays for the caller
 * to remove. Where hard links are refused the file is copied (same mode), so a reader can catch it incomplete for a moment and a
 * crash mid-copy can leave it so.
 */
export async function publishNew(tmp: string, dest: string): Promise<void> {
  try {
    await publishFs.link(tmp, dest);
  } catch (err) {
    if (!LINK_REFUSED.has((err as NodeJS.ErrnoException | null)?.code ?? "")) throw err;
    await publishFs.copyFile(tmp, dest, constants.COPYFILE_EXCL);
  }
}
