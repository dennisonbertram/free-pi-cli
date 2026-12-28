import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveModelPath,
  runChecker,
  saveForViewer,
  startViewerServer,
  wouldReplaceUserFiles,
  type ViewerServer,
} from "../src/model3d-tool";

const pkg = join(import.meta.dir, "..");
// The public mirror carries src/ and test/ only, not the model3d engine sources.
const hasEngine = existsSync(join(pkg, "model3d", "build.mjs"));
let assets: string;
let work: string;

const MODEL = `export const params = { width: { label: 'Width', value: 40, min: 30, max: 60, step: 1 } }
export const stands = false
export function build(kit, p) {
  const plate = kit.box(-p.width / 2, 10, 0, p.width / 2, 15, 60)
  return [{ name: 'Plate', color: '#3b82f6', solid: plate.add(kit.box(-8, -30, 0, 8, 11, 8)) }]
}
`;

function model(name: string, body: string): string {
  const file = join(work, name);
  writeFileSync(file, body);
  return realpathSync(file);
}

beforeAll(async () => {
  if (!hasEngine) return;
  assets = mkdtempSync(join(tmpdir(), "f3d-assets-"));
  const { buildModel3d } = await import(join(pkg, "model3d/build.mjs"));
  await buildModel3d(assets);
  work = realpathSync(mkdtempSync(join(tmpdir(), "f3d-work-")));
}, 120_000);

afterAll(() => {
  if (!hasEngine) return;
  rmSync(assets, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe.skipIf(!hasEngine)("check_3d_model paths", () => {
  test("refuses files outside the working directory, also through a symlink", async () => {
    const outside = mkdtempSync(join(tmpdir(), "f3d-out-"));
    writeFileSync(join(outside, "x.f3d.js"), MODEL);
    symlinkSync(join(outside, "x.f3d.js"), join(work, "link.f3d.js"));
    mkdirSync(join(work, "sub"));
    symlinkSync(outside, join(work, "sub", "dir"));
    expect(await resolveModelPath(work, "../x.f3d.js")).toMatchObject({ ok: false });
    expect(await resolveModelPath(work, join(outside, "x.f3d.js"))).toMatchObject({ ok: false, text: "path must be inside the working directory." });
    expect(await resolveModelPath(work, "link.f3d.js")).toMatchObject({ ok: false, text: "path must be inside the working directory." });
    expect(await resolveModelPath(work, "sub/dir/x.f3d.js")).toMatchObject({ ok: false, text: "path must be inside the working directory." });
    expect(await resolveModelPath(work, "model.js")).toMatchObject({ ok: false, text: "path must end in .f3d.js." });
    rmSync(outside, { recursive: true, force: true });
  });

  test("refuses to replace the user's own print files", async () => {
    const file = model("mine.f3d.js", MODEL);
    writeFileSync(join(work, "mine.stl"), "solid mine");
    expect(await wouldReplaceUserFiles(file)).toBe(true);
    // Once the checker wrote its picture, the print files beside it are ours.
    writeFileSync(join(work, "mine.f3d.png"), "png");
    expect(await wouldReplaceUserFiles(file)).toBe(false);
  });
});

describe.skipIf(!hasEngine)("check_3d_model checker process", () => {
  test("builds a model and writes picture, 3MF and STL", async () => {
    const file = model("plate.f3d.js", MODEL);
    const run = await runChecker(join(assets, "check.mjs"), file);
    expect(run.finished).toBe(true);
    expect(run.text).toContain("RESULT:");
    for (const ending of [".f3d.png", ".3mf", ".stl"]) expect(existsSync(join(work, `plate${ending}`))).toBe(true);
  }, 60_000);

  test("stops a model that loops forever", async () => {
    const file = model("loop.f3d.js", "export const params = {}\nexport function build() { for (;;) {} }\n");
    const run = await runChecker(join(assets, "check.mjs"), file, undefined, 2_000);
    expect(run.finished).toBe(false);
    expect(run.text).toContain("PROBLEM: building took longer than 2 seconds");
  }, 20_000);

  test("caps a model that prints too much", async () => {
    const file = model("loud.f3d.js", "for (;;) console.log('x'.repeat(10000))\nexport function build() { return [] }\n");
    const run = await runChecker(join(assets, "check.mjs"), file);
    expect(run.finished).toBe(false);
    expect(run.text).toContain("printed too much text");
    expect(run.text).toContain("PROBLEM:");
    expect(run.text.length).toBeLessThan(3000);
  }, 20_000);

  test("a model cannot read another file, start a program or see the environment", async () => {
    writeFileSync(join(work, "secret.txt"), "TOPSECRET");
    process.env.FREEPI_TEST_TOKEN = "tok-123";
    const file = model("snoop.f3d.js", `import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
let read = 'blocked', ran = 'blocked'
try { read = readFileSync(${JSON.stringify(join(work, "secret.txt"))}, 'utf8') } catch (e) { read = e.code }
try { ran = execSync('echo hi').toString() } catch (e) { ran = e.code }
console.log('READ=' + read, 'RAN=' + ran, 'ENV=' + (process.env.FREEPI_TEST_TOKEN ?? 'none'))
export const params = {}
export function build() { throw new Error('stop') }
`);
    const run = await runChecker(join(assets, "check.mjs"), file);
    delete process.env.FREEPI_TEST_TOKEN;
    expect(run.text).not.toContain("TOPSECRET");
    expect(run.text).toContain("READ=ERR_ACCESS_DENIED");
    expect(run.text).toContain("RAN=ERR_ACCESS_DENIED");
    expect(run.text).toContain("ENV=none");
    expect(run.finished).toBe(false);
  }, 20_000);

  test("cancel stops the checker", async () => {
    const file = model("slow.f3d.js", "export const params = {}\nexport function build() { for (;;) {} }\n");
    const controller = new AbortController();
    const started = Date.now();
    const running = runChecker(join(assets, "check.mjs"), file, controller.signal);
    setTimeout(() => controller.abort(), 300);
    await expect(running).rejects.toThrow("Cancelled.");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);
});

describe.skipIf(!hasEngine)("/3d viewer server", () => {
  let server: ViewerServer;
  let file: string;
  beforeAll(async () => {
    file = model("view.f3d.js", MODEL);
    writeFileSync(join(work, "view.f3d.png"), "png");
    server = await startViewerServer(file, assets);
  });
  afterAll(() => server.close());

  const call = (path: string, headers: Record<string, string>, method = "GET", body?: string) =>
    new Promise<number>((done, fail) => {
      const url = new URL(server.url);
      const req = request({ host: "127.0.0.1", port: url.port, path, method, headers }, (res) => { res.resume(); done(res.statusCode ?? 0); });
      req.on("error", fail);
      req.end(body);
    });

  test("binds to loopback and serves the page only under the secret", async () => {
    const url = new URL(server.url);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname.length).toBeGreaterThan(40);
    expect(await call(url.pathname, { host: url.host })).toBe(200);
    expect(await call(`${url.pathname}file`, { host: url.host })).toBe(200);
    expect(await call("/", { host: url.host })).toBe(404);
    expect(await call("/file", { host: url.host })).toBe(404);
    expect(await call(`/wrong${url.pathname}`, { host: url.host })).toBe(404);
  });

  test("rejects a wrong Host and a wrong Origin", async () => {
    const url = new URL(server.url);
    expect(await call(url.pathname, { host: `evil.example:${url.port}` })).toBe(403);
    expect(await call(url.pathname, { host: `localhost:${url.port}` })).toBe(403);
    expect(await call(`${url.pathname}save?kind=stl`, { host: url.host, origin: "https://evil.example" }, "POST", "solid")).toBe(403);
    // A save without any Origin is not from the viewer page.
    expect(await call(`${url.pathname}save?kind=stl`, { host: url.host }, "POST", "solid")).toBe(403);
    expect(await call(`${url.pathname}save?kind=stl`, { host: url.host, origin: url.origin }, "POST", "solid x")).toBe(200);
    expect(readFileSync(join(work, "view.stl"), "utf8")).toBe("solid x");
  });

  test("serves the viewer as text so opening it directly runs nothing", async () => {
    const res = await fetch(`${server.url}viewer`);
    expect(res.headers.get("content-type")).toContain("text/plain");
  });
});

describe.skipIf(!hasEngine)("viewer saves", () => {
  test("saves sizes back to the source, and rejects a save after an outside edit", async () => {
    const file = model("sizes.f3d.js", MODEL);
    const edited = MODEL.replace("value: 40", "value: 50");
    const ok = await saveForViewer(file, "source", false, Buffer.from(JSON.stringify({ source: edited, base: MODEL })));
    expect(ok).toEqual({ status: 200, json: { ok: true, name: "sizes.f3d.js" } });
    expect(readFileSync(file, "utf8")).toBe(edited);
    writeFileSync(file, `${edited}// changed in an editor\n`);
    const stale = await saveForViewer(file, "source", false, Buffer.from(JSON.stringify({ source: MODEL, base: edited })));
    expect(stale.status).toBe(409);
    expect(readFileSync(file, "utf8")).toContain("changed in an editor");
  });

  test("exports beside a never-checked model get a -freepi name, and unknown kinds are refused", async () => {
    const file = model("fresh.f3d.js", MODEL);
    writeFileSync(join(work, "fresh.3mf"), "theirs");
    expect(await saveForViewer(file, "3mf", false, Buffer.from("ours"))).toEqual({ status: 200, json: { ok: true, name: "fresh-freepi.3mf" } });
    expect(readFileSync(join(work, "fresh.3mf"), "utf8")).toBe("theirs");
    expect((await saveForViewer(file, "exe", false, Buffer.from("x"))).status).toBe(400);
    expect((await saveForViewer(file, "glb", false, Buffer.alloc(0))).status).toBe(413);
  });
});

describe.skipIf(!hasEngine)("packaging", () => {
  test("bun run build puts check.mjs and viewer.html in dist/model3d", () => {
    // Only dist/index.js is committed; the main chunk exists only after a real build (`bun run build` in packages/cli).
    const dist = join(pkg, "dist", "model3d");
    // The public mirror runs these tests with no dist folder at all.
    if (!existsSync(join(pkg, "dist")) || !readdirSync(join(pkg, "dist")).some((f) => /^main-.*\.js$/.test(f))) return;
    expect(existsSync(join(dist, "check.mjs"))).toBe(true);
    expect(existsSync(join(dist, "viewer.html"))).toBe(true);
    // Licence notices survive minification.
    expect(readFileSync(join(dist, "check.mjs"), "utf8")).toMatch(/@license|license/i);
  });
});
