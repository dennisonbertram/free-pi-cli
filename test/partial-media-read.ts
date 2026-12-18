// Cap the first read below the length of the PNG signature. Both loaders
// import readSync directly, so install the mock before importing them.
import { mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";

const [, , tool, dir] = process.argv;
if (!dir || (tool !== "look_at_image" && tool !== "create_video")) throw new Error("Missing media fixture arguments");
const png = Buffer.from("89504e470d0a1a0a72657374", "hex");
fs.writeFileSync(join(dir, "p.png"), png);

// Bun also updates existing module bindings. Keep the original function by value.
const read = fs.readSync;
const reads: number[] = [];
let opened: number | undefined;
mock.module("node:fs", () => ({
  ...fs,
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    if (fd !== opened) return read(fd, buffer, offset, length, position);
    const n = read(fd, buffer, offset, reads.length ? length : Math.min(length, 3), position);
    reads.push(n);
    return n;
  },
}));

const fileSystem = {
  ...fs,
  openSync: ((...args: Parameters<typeof fs.openSync>) => (opened = fs.openSync(...args))) as typeof fs.openSync,
};
const result = tool === "look_at_image"
  ? (await import("../src/vision-tool")).load(dir, "p.png", fileSystem)
  : (await import("../src/video-tool")).loadImage(dir, "p.png", fileSystem);
if (!result.ok || opened === undefined) throw new Error(`${tool} failed to read the PNG`);
let closed = false;
try {
  fs.fstatSync(opened);
} catch (e) {
  closed = (e as NodeJS.ErrnoException).code === "EBADF";
}
console.log("result:" + JSON.stringify({ type: result.type, data: result.data.toString("base64"), reads, closed }));
