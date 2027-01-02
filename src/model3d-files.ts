// The files beside a 3D model (name.f3d.js): the STL files and pictures it names, and name.look.json with the looks a
// person chose in the 3D view. Used by the checker, which gets private copies, and by the viewer server of /3d.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { diffLooks, MAX_LOOK_BYTES, mergeLooks, parseLooks, readChanges, writeLooks } from "./model3d-look";

const MODEL = /\.f3d\.js$/i;
const STL = /\.stl$/i;
const SVG = /\.svg$/i;
/** Quoted names in a model file of an STL beside it, for kit.mesh, or of a picture, for a texture or decal. */
const NAMED = /'([^'/\\\n]+\.(?:stl|png|jpe?g|webp|svg))'|"([^"/\\\n]+\.(?:stl|png|jpe?g|webp|svg))"/gi;
const TYPES: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const MAX_IMAGES = 16;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_SIDE = 512;
/** The checker may try names the text does not hold, so that it can say how to write them. */
const MAX_CHECK_MESHES = 200;
const MAX_CHECK_BYTES = 100 * 1024 * 1024;
/** Limits of one model in the 3D view, the same as in the desktop app. */
const MAX_VIEW_MESHES = 8;
const MAX_VIEW_BYTES = 60 * 1024 * 1024;

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** The bytes of a regular file in `folder`, at most `most` long; undefined for a link or anything else. */
async function plainFile(folder: string, name: string, most: number): Promise<Buffer | undefined> {
  const path = join(folder, name);
  const seen = await lstat(path);
  if (!seen.isFile() || seen.size > most || dirname(await realpath(path)) !== folder) return undefined;
  // Windows has no O_NOFOLLOW, where this adds nothing; the identity check below covers it.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const held = await handle.stat();
    // The path may have changed between the look and the open.
    if (held.ino !== seen.ino || held.dev !== seen.dev || held.size > most) return undefined;
    return await handle.readFile();
  } finally { await handle.close(); }
}

const lookPath = (file: string): string => file.replace(MODEL, ".look.json");

/** The text of a model's look file: undefined when there is none, and an empty text, which is not valid, for one that may not be read. */
export async function lookText(file: string): Promise<string | undefined> {
  const path = lookPath(file);
  try { return (await plainFile(dirname(path), basename(path), MAX_LOOK_BYTES))?.toString("utf8") ?? ""; }
  catch (error) { return missing(error) ? undefined : ""; }
}

const writing = new Map<string, Promise<unknown>>();
/** Run `work` after everything that already waits to write this file, so two browser tabs never write it at once. */
export async function inOrder<T>(file: string, work: () => Promise<T>): Promise<T> {
  const mine = (writing.get(file) ?? Promise.resolve()).then(work, work);
  writing.set(file, mine);
  try { return await mine; } finally { if (writing.get(file) === mine) writing.delete(file); }
}

/**
 * Replace a file in one step, after every write that already waits for it. Renaming replaces whatever has the target's name,
 * so a planted link never redirects the write. `still` is asked right before; false leaves the file as it is.
 */
export async function replaceFile(target: string, bytes: Uint8Array | string, still?: () => Promise<boolean>): Promise<boolean> {
  return inOrder(target, () => replaceNow(target, bytes, still));
}

async function replaceNow(target: string, bytes: Uint8Array | string, still?: () => Promise<boolean>): Promise<boolean> {
  const draft = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    // Renaming would replace a file the user marked read-only.
    await access(target, constants.W_OK).catch((error: unknown) => { if (!missing(error)) throw error; });
    await writeFile(draft, bytes, { flag: "wx" });
    if (still !== undefined && !(await still())) { await rm(draft, { force: true }); return false; }
    await rename(draft, target);
    return true;
  } catch (error) {
    await rm(draft, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Lay a list of changes over the looks a person chose. Each request names only what it changes, so no view undoes another's choice. */
export async function changeLook(file: string, body: Buffer): Promise<{ status: number; json: object }> {
  const refuse = (error: string, status: number) => ({ status, json: { ok: false, error } });
  if (!MODEL.test(file)) return refuse("not_a_model", 400);
  let sent: unknown;
  try { sent = JSON.parse(body.toString("utf8")); } catch { sent = undefined; }
  const changes = readChanges(sent);
  if (changes === undefined) return refuse("invalid_request", 400);
  const target = lookPath(file);
  return inOrder(target, async () => {
    const before = await lookText(file);
    const looks = parseLooks(before ?? "{}");
    // Someone wrote this file by hand, so what it says is not thrown away.
    if (looks === undefined) return refuse("damaged", 409);
    const text = writeLooks(mergeLooks(looks, changes));
    // One more part can be one too many, and then nothing could read the file again.
    if (Buffer.byteLength(text) > MAX_LOOK_BYTES || parseLooks(text) === undefined) return refuse("invalid_size", 413);
    try {
      if (!(await replaceNow(target, text, async () => (await lookText(file)) === before))) return refuse("changed", 409);
    } catch { return refuse("write_failed", 500); }
    return { status: 200, json: { ok: true, text } };
  });
}

/** What print files were built from: the model's text, the looks laid over it, and when each STL file it imports was written. */
interface Origin { source: unknown; looks: unknown; meshes: unknown; bytes: Buffer }

/** Split print files from the text in front of them: its length in four bytes, then the text. */
export function readOrigin(sent: Buffer): Origin | undefined {
  const end = sent.length < 4 ? Infinity : 4 + sent.readUInt32LE(0);
  if (end > sent.length) return undefined;
  try {
    const { source, looks, meshes } = JSON.parse(sent.toString("utf8", 4, end)) as { source?: unknown; looks?: unknown; meshes?: unknown };
    return { source, looks, meshes, bytes: sent.subarray(end) };
  } catch { return undefined; }
}

/** Whether the model file, its look file and the STL files it imports are still what print files were built from. */
export async function isCurrent(file: string, from: Origin): Promise<boolean> {
  const held = parseLooks((await lookText(file)) ?? "{}");
  const built = typeof from.looks === "string" ? parseLooks(from.looks) : undefined;
  for (const [name, time] of Object.entries(from.meshes ?? {})) {
    if (name !== basename(name) || (await fileTime(file, name)) !== time) return false;
  }
  return held !== undefined && built !== undefined && diffLooks(held, built).length === 0 && (await readFile(file, "utf8")) === from.source;
}

/** When a file beside the model was last written, as text; undefined when there is none. */
export const fileTime = async (file: string, name: string): Promise<string | undefined> =>
  stat(join(dirname(file), name)).then((s) => String(s.mtimeMs), () => undefined);

const namesIn = (source: string): string[] =>
  [...new Set(Array.from(source.matchAll(NAMED), (match) => (match[1] ?? match[2]) as string))].filter((name) => !/^\.|\*/.test(name));

/** The bytes of an STL file or picture the model names, for the 3D view. */
export async function besideModel(file: string, name: string): Promise<Buffer | undefined> {
  if (!namesIn(await readFile(file, "utf8")).includes(name)) return undefined;
  return plainFile(dirname(file), name, STL.test(name) ? MAX_VIEW_BYTES : MAX_IMAGE_BYTES).catch(() => undefined);
}

/** Names of the files the 3D view loads with a model, within its limits. `over` says a limit left one out. */
export async function namedFiles(file: string): Promise<{ names: string[]; over: boolean }> {
  const all = namesIn(await readFile(file, "utf8"));
  const solids = all.filter((name) => STL.test(name));
  const names: string[] = [];
  let total = 0;
  let over = solids.length > MAX_VIEW_MESHES;
  for (const name of [...solids.slice(0, MAX_VIEW_MESHES), ...all.filter((n) => !STL.test(n)).slice(0, MAX_IMAGES)]) {
    const size = (await lstat(join(dirname(file), name)).catch(() => undefined))?.size;
    if (size === undefined) continue;
    if (total + size > MAX_VIEW_BYTES) { over = true; continue; }
    total += size;
    names.push(name);
  }
  return { names, over };
}

const raw = (width: number, height: number, data: Uint8Array): Buffer => {
  const size = Buffer.alloc(8);
  size.writeUInt32LE(width, 0);
  size.writeUInt32LE(height, 4);
  return Buffer.concat([size, data]);
};

/**
 * A plain gray frame with the proportions of an SVG.
 * ponytail: drawing the SVG itself needs a renderer that adds about 1 MB to the download. Only the checker's picture lacks it.
 */
export function svgFrame(text: string): Buffer {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0] ?? "";
  const box = /\bviewBox\s*=\s*["']\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)/i.exec(tag);
  const side = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`, "i").exec(tag)?.[1];
  const ratio = Number(box?.[2] ?? side("height")) / Number(box?.[1] ?? side("width"));
  const width = 256;
  const height = Math.round(width * Math.min(4, Math.max(0.05, ratio > 0 && Number.isFinite(ratio) ? ratio : 1)));
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.fill(Math.min(x, y, width - 1 - x, height - 1 - y) < 4 ? 0x70 : 0xd8, (y * width + x) * 4, (y * width + x) * 4 + 3);
  }
  return raw(width, height, data);
}

interface Photon { PhotonImage: { new_from_byteslice(bytes: Uint8Array): { get_width(): number; get_height(): number; get_raw_pixels(): Uint8Array; free(): void } } }

/** A picture as plain pixels: width and height as 32-bit numbers, then four bytes for each pixel. Undefined when it cannot be decoded. */
async function pixels(name: string, bytes: Buffer): Promise<Buffer | undefined> {
  if (SVG.test(name)) return svgFrame(bytes.toString("utf8"));
  const small = await resizeImage(bytes, TYPES[extname(name).toLowerCase()] ?? "", { maxWidth: IMAGE_SIDE, maxHeight: IMAGE_SIDE });
  if (small === null) return undefined;
  // The image library pi installs for itself; a copy of our own would make the download larger.
  const pi = await realpath(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  const { PhotonImage } = createRequire(pi)("@silvia-odwyer/photon-node") as Photon;
  const image = PhotonImage.new_from_byteslice(Buffer.from(small.data, "base64"));
  try { return raw(image.get_width(), image.get_height(), image.get_raw_pixels()); } finally { image.free(); }
}

/**
 * Copy what the checker needs beside the model into a private folder, and return the paths of the copies, and the
 * SVG pictures it can only draw as a frame. It reads only these copies:
 * a permission for the user's own folder would widen with a `*` in a name and follow a file swapped for a link.
 */
export async function copyForChecker(file: string, into: string, signal?: AbortSignal): Promise<{ copies: string[]; frames: string[] }> {
  const folder = dirname(file);
  const source = await readFile(file, "utf8");
  const copies: string[] = [];
  const frames: string[] = [];
  const keep = async (name: string, bytes: Uint8Array | string) => {
    // Where `Logo.png` and `logo.png` are one file, the second name finds the copy of the first.
    await writeFile(join(into, name), bytes, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    copies.push(join(into, name));
  };
  const look = await lookText(file);
  if (look !== undefined) await keep("look.json", look);
  const meshes = (await readdir(folder)).filter((name) => STL.test(name) && !/^\.|[*/\\]/.test(name))
    .sort((a, b) => Number(source.includes(b)) - Number(source.includes(a))).slice(0, MAX_CHECK_MESHES);
  let total = 0;
  for (const name of meshes) {
    signal?.throwIfAborted();
    // One file that cannot be read must not stop the check of a model that may not use it.
    const bytes = await plainFile(folder, name, MAX_CHECK_BYTES - total).catch(() => undefined);
    if (bytes === undefined) continue;
    total += bytes.length;
    await keep(name, bytes);
  }
  for (const name of namesIn(source).filter((n) => !STL.test(n)).slice(0, MAX_IMAGES)) {
    signal?.throwIfAborted();
    // The checker says which pictures are missing, and the model is drawn without them.
    const bytes = await plainFile(folder, name, MAX_IMAGE_BYTES).then((b) => b && pixels(name, b)).catch(() => undefined);
    if (bytes === undefined) continue;
    await keep(`${name}.rgba`, bytes);
    if (SVG.test(name)) frames.push(name);
  }
  return { copies, frames };
}
