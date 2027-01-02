import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModel3dExtension,
  resolveModelPath,
  runChecker,
  saveForViewer,
  startViewerServer,
  wouldReplaceUserFiles,
  type ViewerServer,
} from "../src/model3d-tool";
import { changeLook, copyForChecker, fileTime, namedFiles, svgFrame } from "../src/model3d-files";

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
  }, 180_000);

  // The server ships these guides: one for kits with the newer functions, one for all others. The snippets use solids and sizes the
  // reader has made, so each model below makes them first. The older guide must only use functions that were in the kit from the start.
  const guides = join(pkg, "..", "..", "skills", "quickstart-text-to-3d");
  const LATER = ["sculpt", "smoothBody", "round", "sweep", "loft", "wheel", "radial", "gearPair"];
  for (const [name, take, before, after] of [["variants/kit-3d-v3.md", `const { box, sculpt, union, cylinderY, cylinder, smoothBody, hull, sphere, extrudeSide, poly2, revolve, sweep, loft, wheel, radial, gearPair } = kit`, `  const body = sculpt([{ at: [0, 0, 30], r: [20, 20, 30] }]).trimByPlane([0, 0, 1], 3), limbs = sculpt([{ from: [-12, -12, 30], to: [0, -22, 30], r: 4 }])
  const plate = box(-30, -4, 0, 30, 4, 60), piece = box(0, 0, 0, 12, 6, 5), disc = cylinderY(15, 8), rod = 3, thick = 8
  const outer = smoothBody([[15, 0], [20, 15], [12, 30]]), inner = smoothBody([[12, 3], [17, 15], [9, 31]]), spout = sculpt([{ path: [[14, 0, 12], [26, 0, 18], [32, 0, 28]], r: [5, 4, 3] }]), bore = sculpt([{ path: [[14, 0, 12], [26, 0, 18], [32, 0, 30]], r: [3, 2.4, 2] }])`, `  const R = 15, h = 30, coil = sweep(1.5, curve(72, t => [R * Math.cos(6 * Math.PI * t), R * Math.sin(6 * Math.PI * t), h * t]))
  const square = (s, z) => [[-s, -s, z], [s, -s, z], [s, s, z], [-s, s, z]], core = cylinder(8, 20)
  const spiral = sweep([[-1, 0], [1, 0], [1, 4], [-1, 4]], curve(72, t => [(4 + 12 * t) * Math.cos(6 * Math.PI * t), (4 + 12 * t) * Math.sin(6 * Math.PI * t), 0]))
  const at = (s, x, y = 0) => s.translate(x, y, -s.boundingBox().min[2])
  const all = [at(patch, 0), at(union([wall, rim]), -60), at(shell, 50), at(rows, 0, 50), at(roller, -60, 50), at(coil, 60, 50), at(both(soft(20, 10, 8, 2).translate(20, 0, 0)), 0, -50), at(ring(6, () => torus(5, 2).translate(15, 0, 0)), 60, -50), at(pipe(smooth([[0, 0, 0], [10, 0, 10], [0, 0, 20]]), 3, 2), -60, -50), at(wheel(16, 8, { bore: 3, tread: 'groove' }), -60, 100), at(core.add(radial(core, [[7, 0], [16, 0], [7, 18]], { count: 8 })), -20, 100), at(loft([square(10, 0), square(5, 25), [[0, 0, 32]]]), 20, 100), at(spiral, 60, 100)]
  const floor = box(-100, -80, -2, 100, 122, 1)
  return colours([['Band', '#884422', inlay(body, box(-30, -30, 40, 30, 30, 46)).translate(0, 0, -3), 'leather'], ['Parts', '#c9a063', union(all), 'wood'], ['Body', '#dddddd', body.translate(0, 0, -3), 'ceramic'], ['Floor', '#777777', floor, 'stone']])
}`],
    ["SKILL.md", `const { box, blob, union, cylinderY, hull, sphere, extrudeSide, poly2, revolve } = kit`, `  const turned = pts => revolve([[0, pts[0][1]], ...smooth(pts), [0, pts.at(-1)[1]]])
  const body = blob([{ at: [0, 0, 30], r: [20, 20, 30] }]).trimByPlane([0, 0, 1], 3), limbs = blob([{ from: [-12, -12, 30], to: [0, -22, 30], r: 4 }])
  const plate = box(-30, -4, 0, 30, 4, 60), piece = box(0, 0, 0, 12, 6, 5), disc = cylinderY(15, 8), rod = 3, thick = 8
  const outer = turned([[15, 0], [20, 15], [12, 30]]), inner = turned([[12, 3], [17, 15], [9, 31]]), spout = pipe(smooth([[14, 0, 12], [26, 0, 18], [32, 0, 28]]), 3.4), bore = pipe(smooth([[14, 0, 12], [26, 0, 18], [32, 0, 30]]), 1.8)`, `  const R = 15, h = 30, coil = pipe(curve(60, t => [R * Math.cos(6 * Math.PI * t), R * Math.sin(6 * Math.PI * t), h * t]), 2)
  const at = (s, x, y = 0) => s.translate(x, y, -s.boundingBox().min[2])
  const all = [at(patch, 0), at(union([wall, rim]), -60), at(shell, 50), at(rows, 0, 50), at(wheel, -60, 50), at(coil, 60, 50), at(both(soft(20, 10, 8, 2).translate(20, 0, 0)), 0, -50), at(ring(6, () => torus(5, 2).translate(15, 0, 0)), 60, -50), at(pipe(smooth([[0, 0, 0], [10, 0, 10], [0, 0, 20]]), 3, 2), -60, -50)]
  const floor = box(-100, -80, -2, 100, 80, 1)
  return colours([['Band', '#884422', inlay(body, box(-30, -30, 40, 30, 30, 46)).translate(0, 0, -3)], ['Parts', '#c9a063', union(all)], ['Body', '#dddddd', body.translate(0, 0, -3)], ['Floor', '#777777', floor]])
}`]] as const) {
    test.skipIf(!existsSync(join(guides, name)))(`the example, helpers and snippets in ${name} build and pass the check`, async () => {
      const text = readFileSync(join(guides, name), "utf8");
      const [example, helpers, snippets, ...rest] = [...text.matchAll(/```js\n([^]*?)```/g)].map((m) => m[1]!);
      expect(rest).toEqual([]);
      if (name === "SKILL.md") expect(LATER.filter((f) => new RegExp(`\\b${f}\\(`).test(text))).toEqual([]);
      const motion = /`(export const motion = .*?)`/.exec(text)![1];
      const head = "export const title = 'Guide test'\nexport const params = { s: { label: 'Size', value: 10, min: 8, max: 12, step: 1 } }\n";
      const codes = [example!, `${head}export function build(kit, p) {\n${take}\n${helpers}${before}\n${snippets}${after}\n`];
      if (name !== "SKILL.md") codes.push(`${head}${motion}\nexport const build = kit => { const { a, b } = kit.gearPair(12, 24); return [{ name: 'Small', solid: a }, { name: 'Large', solid: b }] }`);
      for (const [i, code] of codes.entries()) {
        const run = await runChecker(join(assets, "check.mjs"), model(`guide-${i}.f3d.js`, code));
        expect([i, run.text.match(/^.*PROBLEM.*$/gm), /RESULT: passed/.test(run.text)]).toEqual([i, null, true]);
      }
    }, 240_000);
  }

  test("stops a model that loops forever", async () => {
    const file = model("loop.f3d.js", "export const params = {}\nexport function build() { for (;;) {} }\n");
    const run = await runChecker(join(assets, "check.mjs"), file, undefined, 2_000);
    expect(run.finished).toBe(false);
    expect(run.text).toContain("PROBLEM: building took longer than 2 seconds");
  }, 20_000);

  test("saves the object put together, and a layout for the bed when its parts print apart", async () => {
    const pair = (group: string) => `export const title = 'Pair'
export const params = {}
export const build = k => [{ name: 'A', ${group} solid: k.box(0, 0, 0, 20, 20, 10) }, { name: 'B', ${group} explode: [0, 0, 20], solid: k.box(0, 0, 10, 20, 20, 20) }]
`;
    for (const [name, group, flat] of [["apart", "", true], ["joined", "group: 'one',", false]] as const) {
      const run = await runChecker(join(assets, "check.mjs"), model(`${name}.f3d.js`, pair(group)));
      expect(run.text).toContain(flat ? "To print, open apart-print.3mf" : "to look at and to print");
      expect(existsSync(join(work, `${name}-print.3mf`))).toBe(flat);
      // 20 mm tall: the second part still stands on the first.
      const stl = readFileSync(join(work, `${name}.stl`));
      let top = 0;
      for (let i = 0; i < stl.readUInt32LE(80); i++) for (const o of [20, 32, 44]) top = Math.max(top, stl.readFloatLE(84 + 50 * i + o));
      expect(top).toBe(20);
    }
  }, 180_000);

  test("a crash of the shape library still saves the model and reports plainly", async () => {
    const file = model("crash.f3d.js", `let n = 0
export const params = {}
export const build = (k) => { if (!n++) throw new WebAssembly.RuntimeError('Aborted()'); return [{ name: 'A', solid: k.box(0, 0, 0, 20, 20, 10) }] }
`);
    const run = await runChecker(join(assets, "check.mjs"), file);
    expect(run.finished).toBe(true);
    expect(run.text).toContain("PROBLEM the checks ran out of memory, so the model is saved but not fully checked");
    expect(run.text).not.toContain("Aborted");
    expect(existsSync(join(work, "crash.3mf"))).toBe(true);
  }, 180_000);

  test("a crash while another size is tried never saves a model that was turned down", async () => {
    const file = model("turned.f3d.js", `export const params = { size: { label: 'Size', unit: 'mm', step: 5, value: 5000, min: 10, max: 5000 } }
export const build = (k, p) => { if (p.size === 10) throw new WebAssembly.RuntimeError('Aborted()'); return [{ name: 'A', solid: k.box(0, 0, 0, p.size, 20, 10) }] }
`);
    writeFileSync(join(work, "turned.3mf"), "earlier");
    const run = await runChecker(join(assets, "check.mjs"), file);
    expect(run.text).toContain("the checks ran out of memory, so the model is not fully checked");
    expect(readFileSync(join(work, "turned.3mf"), "utf8")).toBe("earlier");
  }, 180_000);

  test("a crash does not say that files were saved when they could not be written", async () => {
    const file = model("full.f3d.js", `let n = 0
export const params = {}
export const build = (k) => { if (!n++) throw new WebAssembly.RuntimeError('Aborted()'); return [{ name: 'A', solid: k.box(0, 0, 0, 20, 20, 10) }] }
`);
    mkdirSync(join(work, "full.3mf"));
    const run = await runChecker(join(assets, "check.mjs"), file);
    expect(run.text).toContain("could not be saved");
    expect(run.text).not.toContain("is saved but");
  }, 180_000);

  test("the third check in one request tells the model to stop, until the person writes again", async () => {
    let said: (event: object) => void = () => {};
    let tool: { execute(id: string, params: object, signal: undefined, update: undefined, ctx: object): Promise<{ content: { text: string }[] }> } | undefined;
    const pi = { on: (name: string, fn: typeof said) => { if (name === "message_start") said = fn; }, registerTool: (t: typeof tool) => { tool = t; }, registerCommand: () => {} };
    await (createModel3dExtension({ assetsDir: assets, cwd: work }) as { factory(pi: unknown): unknown }).factory(pi);
    const check = async (path: string) => (await tool!.execute("1", { path }, undefined, undefined, {})).content[0]!.text;
    model("again.f3d.js", "export const params = {}\nexport const build = (k) => [{ name: 'A', solid: k.box(0, 0, 0, 20, 20, 10) }]\n");
    model("loose.f3d.js", "export const params = {}\nexport const build = (k) => [{ name: 'A', solid: k.union([k.box(0, 0, 0, 9, 9, 9), k.box(20, 0, 0, 29, 9, 9)]) }]\n");
    for (let i = 0; i < 2; i++) expect(await check("again.f3d.js")).toStartWith("Model: 1 part");
    expect(await check("again.f3d.js")).toStartWith("STOP: this is check 3");
    said({ message: { role: "assistant" } });
    expect(await check("again.f3d.js")).toStartWith("STOP: this is check 4");
    for (let i = 0; i < 2; i++) await check("loose.f3d.js");
    expect(await check("loose.f3d.js")).toStartWith("STOP AFTER THIS: this is check 3");
    said({ message: { role: "user" } });
    expect(await check("again.f3d.js")).toStartWith("Model: 1 part");
  }, 180_000);

  test("a print layout that the user saved is never replaced", async () => {
    const file = model("mine.f3d.js", `export const params = {}
export const build = (k) => [{ name: 'A', solid: k.box(0, 0, 0, 20, 20, 10) }, { name: 'B', solid: k.box(40, 0, 0, 60, 20, 10), print: [180, 0, 0] }]
`);
    const layout = join(work, "mine-print.3mf");
    await runChecker(join(assets, "check.mjs"), file);
    expect(await wouldReplaceUserFiles(file)).toBe(false);
    expect((await saveForViewer(file, "print", false, readFileSync(layout))).json).toMatchObject({ name: "mine-print.3mf" });
    writeFileSync(layout, "a project saved by the slicer");
    expect(await wouldReplaceUserFiles(file)).toBe(true);
    expect((await saveForViewer(file, "print", false, Buffer.from("x"))).json).toMatchObject({ name: "mine-freepi-print.3mf" });
    expect(readFileSync(layout, "utf8")).toBe("a project saved by the slicer");
  }, 180_000);

  test("a problem at one size is counted when time runs out at the next", async () => {
    const file = model("worse.f3d.js", `export const params = { w: { label: 'Width', value: 20, min: 10, max: 30, step: 1 } }
export const build = (k, p) => { while (p.w === 30); if (p.w === 10) throw new Error('no'); return [{ name: 'A', solid: k.box(0, 0, 0, p.w, 20, 10) }] }
`);
    const run = await runChecker(join(assets, "check.mjs"), file, undefined, 20_000);
    expect(run.text).toContain("RESULT: 1 problem(s) to fix");
  }, 180_000);

  test("running out of time on the other sizes keeps the result for the starting sizes", async () => {
    const file = model("late.f3d.js", `export const title = 'Late'
export const params = { w: { label: 'Width', unit: 'mm', value: 20, min: 10, max: 30, step: 1 } }
export const build = (k, p) => { while (p.w !== 20); return [{ name: 'A', solid: k.box(0, 0, 0, p.w, 20, 10) }] }
`);
    const run = await runChecker(join(assets, "check.mjs"), file, undefined, 20_000);
    expect(run.finished).toBe(true);
    expect(run.text).toContain("not all of them were checked");
    expect(run.text).toContain("RESULT: passed at the starting sizes");
    expect(existsSync(join(work, "late.stl"))).toBe(true);
  }, 180_000);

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

describe.skipIf(!hasEngine)("looks and pictures", () => {
  const look = (name: string) => join(work, `${name}.look.json`);
  const change = (file: string, ...changes: object[]) => changeLook(file, Buffer.from(JSON.stringify(changes)));

  test("a chosen look is used by the check, and the model file stays as it is", async () => {
    const file = model("chosen.f3d.js", MODEL);
    await runChecker(join(assets, "check.mjs"), file);
    const before = { picture: readFileSync(join(work, "chosen.f3d.png")), stl: readFileSync(join(work, "chosen.stl")) };
    const chosen = '{"Plate": {"color": "#d9482b", "material": "wood"}, "Gone": {"detail": 0}}';
    writeFileSync(look("chosen"), chosen);
    const run = await runChecker(join(assets, "check.mjs"), file);
    expect(run.text).toContain("the user chose color #d9482b, material wood for Plate, in chosen.look.json");
    expect(run.text).toContain("a look for Gone, but no part has that name");
    expect(readFileSync(join(work, "chosen.f3d.png")).equals(before.picture)).toBe(false);
    expect(readFileSync(join(work, "chosen.stl")).equals(before.stl)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(MODEL);
    expect(readFileSync(look("chosen"), "utf8")).toBe(chosen);
    writeFileSync(look("chosen"), "{");
    expect((await runChecker(join(assets, "check.mjs"), file)).text).toContain("WARNING chosen.look.json cannot be read");
  }, 180_000);

  test("changes made at the same time are all kept, and a damaged or linked file is left alone", async () => {
    const file = model("many.f3d.js", MODEL);
    const all = await Promise.all([change(file, { part: "__proto__", color: "#3fa7a0" }), ...Array.from({ length: 12 }, (_, i) => change(file, { part: `P${i}`, detail: 1 }))]);
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(look("many"), "utf8")))).toHaveLength(13);
    expect((await change(file, { part: "P0", color: "red" })).status).toBe(400);
    writeFileSync(look("many"), '{"P0": {"color": "red"}}');
    expect((await change(file, { part: "P0", detail: 1 })).status).toBe(409);
    expect(readFileSync(look("many"), "utf8")).toBe('{"P0": {"color": "red"}}');
    // One part too many would make a file that nothing can read.
    writeFileSync(look("many"), JSON.stringify(Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`Q${i}`, { detail: 1 }]))));
    expect((await change(file, { part: "P0", detail: 1 })).status).toBe(413);
    // Undo leaves a choice alone that another tab made since.
    expect((await change(file, { part: "Q1", detail: null, was: { detail: 2 } })).status).toBe(200);
    expect(JSON.parse(readFileSync(look("many"), "utf8")).Q1).toEqual({ detail: 1 });
    rmSync(look("many"));
    const outside = mkdtempSync(join(tmpdir(), "f3d-look-"));
    writeFileSync(join(outside, "x.json"), "{}");
    symlinkSync(join(outside, "x.json"), look("many"));
    expect((await change(file, { part: "P0", detail: 1 })).status).toBe(409);
    expect(readFileSync(join(outside, "x.json"), "utf8")).toBe("{}");
    rmSync(outside, { recursive: true, force: true });
  });

  test("only one of two tabs saves a size they both started from", async () => {
    const file = model("race.f3d.js", MODEL);
    const save = async (value: number) => (await saveForViewer(file, "source", false, Buffer.from(JSON.stringify({ source: MODEL.replace("value: 40", `value: ${value}`), base: MODEL })))).status;
    for (let round = 0; round < 10; round++) {
      writeFileSync(file, MODEL);
      expect((await Promise.all([save(45), save(50)])).sort()).toEqual([200, 409]);
    }
  });

  test("print files follow a change only while the files are what they were built from", async () => {
    const file = model("follow.f3d.js", MODEL);
    writeFileSync(join(work, "follow.f3d.png"), "checked before");
    const built = (source: string, looks: string, bytes: string, meshes?: object) => {
      const from = Buffer.from(JSON.stringify({ source, looks, meshes }));
      const size = Buffer.alloc(4);
      size.writeUInt32LE(from.length);
      return Buffer.concat([size, from, Buffer.from(bytes)]);
    };
    const save = (body: Buffer) => saveForViewer(file, "stl", true, body);
    const skipped = { status: 200, json: { ok: true } };
    expect((await save(Buffer.from("no text in front"))).status).toBe(400);
    expect(await save(built("older", "{}", "wrong size"))).toEqual(skipped);
    await change(file, { part: "Plate", color: "#3fa7a0" });
    expect(await save(built(MODEL, "{}", "wrong color"))).toEqual(skipped);
    expect(existsSync(join(work, "follow.stl"))).toBe(false);
    expect(await save(built(MODEL, readFileSync(look("follow"), "utf8"), "right"))).toEqual({ status: 200, json: { ok: true, name: "follow.stl" } });
    expect(readFileSync(join(work, "follow.stl"), "utf8")).toBe("right");
    // An STL file the model imports counts too.
    writeFileSync(join(work, "leg.stl"), "first");
    const held = readFileSync(look("follow"), "utf8");
    const time = await fileTime(file, "leg.stl");
    expect((await save(built(MODEL, held, "with leg", { "leg.stl": time }))).json).toMatchObject({ name: "follow.stl" });
    for (const wrong of [{ "leg.stl": "1" }, { "gone.stl": time }, { "../leg.stl": time }]) expect(await save(built(MODEL, held, "wrong leg", wrong))).toEqual(skipped);
    // A model that became one object loses its layout for the bed, unless the view is behind or the user saved that file.
    const layout = join(work, "follow-print.3mf");
    const drop = (source: string) => saveForViewer(file, "print", true, built(source, held, ""));
    writeFileSync(layout, "Made by Freepi");
    await drop("older");
    expect(existsSync(layout)).toBe(true);
    await drop(MODEL);
    expect(existsSync(layout)).toBe(false);
    writeFileSync(layout, "from a slicer");
    await drop(MODEL);
    expect(existsSync(layout)).toBe(true);
  });

  test("a model cannot import the file its own print file replaces, and a check that a save overtook says so", async () => {
    const own = model("own.f3d.js", MODEL);
    await runChecker(join(assets, "check.mjs"), own);
    const made = readFileSync(join(work, "own.stl"));
    writeFileSync(own, MODEL.replace(/solid: .*/, "solid: kit.mesh('own.stl') }]"));
    const text = (await runChecker(join(assets, "check.mjs"), own)).text;
    expect(text).toContain("Rename one of them");
    expect(readFileSync(join(work, "own.stl")).equals(made)).toBe(true);
    const slow = model("slow.f3d.js", MODEL);
    const run = runChecker(join(assets, "check.mjs"), slow);
    await new Promise((done) => setTimeout(done, 100));
    await change(slow, { part: "Plate", detail: 1 });
    expect((await run).text).toContain("were changed during this check");
  }, 180_000);

  test("a model cannot switch its own check into the app's review", async () => {
    const run = await runChecker(join(assets, "check.mjs"), model("review.f3d.js", `process.env.F3D_REVIEW = '/nowhere'\n${MODEL}`));
    expect(run.text).toContain("starting sizes checked");
  }, 180_000);

  test("the checker draws pictures on a part, and says where an SVG goes", async () => {
    const source = (image: string) => MODEL.replace("color: '#3b82f6',", `color: '#3b82f6', texture: { image: '${image}', size: 20 },`);
    await runChecker(join(assets, "check.mjs"), model("art.f3d.js", MODEL));
    const plain = readFileSync(join(work, "art.f3d.png"));
    writeFileSync(join(work, "photo.png"), plain);
    writeFileSync(join(work, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="20" height="10"/></svg>');
    const photo = await runChecker(join(assets, "check.mjs"), model("art.f3d.js", source("photo.png")));
    expect(photo.text).not.toContain("photo.png is not beside");
    expect(photo.text).not.toContain("gray frame");
    expect(readFileSync(join(work, "art.f3d.png")).equals(plain)).toBe(false);
    const logo = await runChecker(join(assets, "check.mjs"), model("art.f3d.js", source("logo.svg")));
    expect(logo.text).toContain("gray frame in place of logo.svg");
    expect((await runChecker(join(assets, "check.mjs"), model("art.f3d.js", source("none.png")))).text).toContain("WARNING the picture none.png is not beside");
    expect(svgFrame('<svg viewBox="0 0 20 10">').readUInt32LE(4)).toBe(128);
    expect(svgFrame('<svg width="10px" height="30">').readUInt32LE(4)).toBe(768);
    expect(svgFrame("nothing").readUInt32LE(4)).toBe(256);
  }, 180_000);

  test("the checker gets copies of files in the folder only, and the view only what the model names", async () => {
    const outside = mkdtempSync(join(tmpdir(), "f3d-beside-"));
    writeFileSync(join(outside, "secret.png"), "secret");
    symlinkSync(join(outside, "secret.png"), join(work, "linked.png"));
    const file = model("names.f3d.js", `${MODEL}// 'linked.png' "box.stl" '../up.png' 'gone.png'\n`);
    writeFileSync(join(work, "box.stl"), "solid box");
    const into = mkdtempSync(join(tmpdir(), "f3d-into-"));
    const { copies } = await copyForChecker(file, into);
    expect(copies.some((c) => /linked|up\.png/.test(c))).toBe(false);
    expect(copies).toContain(join(into, "box.stl"));
    expect(await namedFiles(file)).toEqual({ names: ["box.stl", "linked.png"], over: false });
    const server = await startViewerServer(file, assets);
    const get = (path: string) => fetch(`${server.url}${path}`);
    expect(await (await get("beside?name=box.stl")).text()).toBe("solid box");
    for (const name of ["linked.png", "../up.png", "gone.png", "sizes.f3d.js", "plate.stl"]) expect((await get(`beside?name=${encodeURIComponent(name)}`)).status).toBe(404);
    expect(await (await get("look")).json()).toEqual({ ok: true });
    const post = (origin?: string) => fetch(`${server.url}look`, { method: "POST", body: '[{"part":"Plate","color":"#3fa7a0"}]', headers: origin ? { origin } : {} });
    expect((await post()).status).toBe(403);
    expect(await (await post(new URL(server.url).origin)).json()).toEqual({ ok: true, text: '{\n  "Plate": {"color":"#3fa7a0"}\n}\n' });
    await server.close();
    for (const dir of [outside, into]) rmSync(dir, { recursive: true, force: true });
  });

  test("the files shared with the desktop app match their fingerprint", async () => {
    const { expected, fingerprint } = await import(join(pkg, "model3d/shared.mjs"));
    // Changed one? model3d/shared.mjs says what to do.
    expect(fingerprint()).toBe(expected());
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
    // Only Freepi Desktop starts Blender, so its scripts stay out of the package.
    expect(readdirSync(dist).filter((f) => f.endsWith(".py"))).toEqual([]);
    // Licence notices survive minification.
    expect(readFileSync(join(dist, "check.mjs"), "utf8")).toMatch(/@license|license/i);
  });
});
