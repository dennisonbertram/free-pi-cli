// check_3d_model: builds a parametric model file (name.f3d.js), checks that it can be 3D printed,
// and saves its picture, name.3mf and name.stl beside it. The model file is code an AI wrote, so the
// bundled checker runs in a child Node with the permission model: it reads only itself and that file,
// writes only its own picture and print files, starts no programs and gets no environment secrets.
// /3d opens the interactive viewer (dist/model3d/viewer.html) from a loopback server with a secret URL.
// The agent never opens the browser: only the person typing /3d does.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Text, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { openBrowser } from "./browser";
import { createImageCard } from "./image-card";
import { isLocalOpenSupported } from "./local-open";

export const CHECK_3D_TOOL_NAME = "check_3d_model";

const MODEL = /\.f3d\.js$/i;
const PICTURE = ".f3d.png";
const VIEWABLE = /\.(?:f3d\.js|stl)$/i;
const EXPORTS: Readonly<Record<string, string>> = { "3mf": ".3mf", stl: ".stl", glb: ".glb", blueprint: "-blueprint.png", patent: "-patent.png" };
export const CHECK_TIMEOUT_MS = 60_000;
export const MAX_REPORT_BYTES = 256 * 1024;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_EXPORT_BYTES = 100 * 1024 * 1024;

/** Directory with the built check.mjs and viewer.html: dist/model3d next to the bundle. */
export function defaultAssetsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const built = join(here, "model3d");
  return existsSync(join(built, "check.mjs")) ? built : join(here, "..", "dist", "model3d");
}

const isInside = (root: string, file: string): boolean => file.startsWith(root.endsWith(sep) ? root : root + sep);

export type ResolvedModel = { ok: true; file: string } | { ok: false; text: string };

/** The model file after realpath, inside cwd, ending in .f3d.js. */
export async function resolveModelPath(cwd: string, path: string): Promise<ResolvedModel> {
  if (!MODEL.test(path)) return { ok: false, text: "path must end in .f3d.js." };
  const root = await realpath(cwd);
  let file: string;
  try { file = await realpath(resolve(root, path)); } catch { return { ok: false, text: `No file at ${path}.` }; }
  if (!isInside(root, file) || !MODEL.test(file)) return { ok: false, text: "path must be inside the working directory." };
  return { ok: true, file };
}

const exists = async (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** The checker always writes its picture with the print files, so print files alone belong to the user. */
export async function wouldReplaceUserFiles(file: string): Promise<boolean> {
  const base = file.replace(MODEL, "");
  if (await exists(`${base}${PICTURE}`)) return false;
  for (const ending of [".stl", ".3mf", ".glb"]) if (await exists(`${base}${ending}`)) return true;
  return false;
}

export interface CheckRun { readonly text: string; readonly finished: boolean }

/** Node flags that confine the checker. `--permission` is stable from Node 22.13 (the CLI needs 22.15). */
export function checkerArgs(checker: string, file: string): string[] {
  const base = file.replace(MODEL, "");
  return [
    "--max-old-space-size=2048",
    "--permission",
    `--allow-fs-read=${checker}`,
    `--allow-fs-read=${file}`,
    ...[PICTURE, ".stl", ".3mf"].map((ending) => `--allow-fs-write=${base}${ending}`),
    checker,
    file,
  ];
}

/** The confinement needs Node's permission model; under Bun (tests, `bun src`) use the Node on PATH. */
const nodeBinary = (): string => (process.versions.bun === undefined ? process.execPath : "node");

/** Run the bundled checker on one model file in a confined child Node. */
export async function runChecker(checkerPath: string, file: string, signal?: AbortSignal, timeoutMs = CHECK_TIMEOUT_MS): Promise<CheckRun> {
  const checker = await realpath(checkerPath).catch(() => checkerPath);
  // No tokens: only PATH, and F3D_CHILD so the checker does not spawn itself again.
  const env = { PATH: process.env.PATH ?? "", F3D_CHILD: "1" };
  return await new Promise((done, reject) => {
    if (signal?.aborted) { reject(new Error("Cancelled.")); return; }
    const child = spawn(nodeBinary(), checkerArgs(checker, file), { cwd: dirname(file), env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let ended: "overflow" | "timeout" | "cancel" | undefined;
    const stop = (why: "overflow" | "timeout" | "cancel") => { ended ??= why; child.kill("SIGKILL"); };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const onAbort = () => stop("cancel");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_REPORT_BYTES) stop("overflow");
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_REPORT_BYTES) stderr += chunk;
      else stop("overflow");
    });
    child.on("error", (error) => { ended ??= "cancel"; clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (ended === "cancel") { reject(new Error("Cancelled.")); return; }
      if (ended === "overflow" || (ended === undefined && code === 3)) { // 3: the checker stopped itself (f3d.mjs)
        done({ finished: false, text: `${stdout.slice(0, 2000)}\nPROBLEM: the model file printed too much text. Remove its console.log calls.` });
        return;
      }
      if (ended === "timeout") {
        done({ finished: false, text: `${stdout.slice(0, 4000)}\nPROBLEM: building took longer than ${Math.round(timeoutMs / 1000)} seconds. Use fewer pieces or lower detail.` });
        return;
      }
      const finished = /^RESULT: /m.test(stdout);
      // Output piles up in the child faster than a slow reader takes it, so a flood can end in running out of memory first.
      if (!finished && /heap out of memory/.test(stderr)) {
        done({ finished: false, text: `${stdout.slice(0, 2000)}\nPROBLEM: the model file used too much memory or printed too much text. Remove its console.log calls and use fewer pieces.` });
        return;
      }
      // Bundled code has very long lines, so a crash quotes only their start.
      const trouble = finished ? "" : stderr.split("\n").slice(0, 12).map((line) => line.slice(0, 300)).join("\n");
      done({ finished, text: [stdout, trouble].filter((part) => part.trim() !== "").join("\n").trim() || "PROBLEM: the checker stopped without a report." });
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Viewer server for /3d.

/**
 * Page around the sandboxed frame. It holds the secret and answers the frame's postMessage calls.
 * No CSP here: a blob frame inherits it and the viewer needs WebAssembly. The frame has an opaque origin,
 * so the server refuses its requests (Origin: null) and only this page can read or save.
 */
function hostPage(file: string): string {
  const name = JSON.stringify(basename(file)).replaceAll("<", "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Freepi 3D view</title>
<style>html,body{margin:0;height:100%;background:#111;color:#ddd;font:14px system-ui}iframe{border:0;width:100%;height:100%;display:block}#bar{position:fixed;right:12px;bottom:12px;background:#222c;padding:6px 10px;border-radius:6px;display:none}</style></head>
<body><iframe id="f" sandbox="allow-scripts" title="3D view"></iframe><div id="bar" role="status"></div><script>
const NAME=${name}, frame=document.getElementById('f'), bar=document.getElementById('bar');
const send=m=>frame.contentWindow&&frame.contentWindow.postMessage(m,'*');
const api=(p,q='')=>location.pathname.replace(/\\/$/,'')+'/'+p+q;
let data, queue=Promise.resolve(), lost, newest=0;
const status=t=>{bar.textContent=t;bar.style.display=t?'block':'none'};
async function save(kind, body, base, follow, quiet){
  const r=await fetch(api('save','?kind='+kind+(follow?'&follow=1':'')),{method:'POST',headers:{'content-type':'application/octet-stream'},body}).catch(()=>undefined);
  const j=r&&r.ok?await r.json():undefined;
  if(!j){const changed=r&&r.status===409; if(!changed&&quiet&&quiet())return; send({type:'note',text:changed?'The file changed on disk since this view read it. Run /3d again to load the new version.':'Could not save.',...(changed||base===undefined?{}:{disk:base})})}
  return j&&j.name;
}
fetch(api('viewer')).then(r=>r.text()).then(html=>{frame.src=URL.createObjectURL(new Blob([html],{type:'text/html'}))});
fetch(api('file')).then(r=>{if(!r.ok)throw 0;return r.arrayBuffer()}).then(b=>{data=b;show()}).catch(()=>status('Could not read the model file.'));
let ready=false;
function show(){if(!ready||!data)return; const model=/\\.stl$/i.test(NAME)?{bytes:data}:{source:new TextDecoder().decode(data)}; send({type:'model',file:NAME,...model})}
addEventListener('message',e=>{
  if(e.source!==frame.contentWindow)return; const m=e.data;
  if(m&&m.type==='ready'){let p={};try{p=JSON.parse(localStorage.getItem('freepi.model3d')||'{}')}catch{} send({type:'prefs',prefs:p}); send({type:'theme',dark:matchMedia('(prefers-color-scheme: dark)').matches}); ready=true; show()}
  if(m&&m.type==='prefs'){const s=JSON.stringify(m.prefs); if(s&&s.length<=2000)try{localStorage.setItem('freepi.model3d',s)}catch{}}
  if(m&&m.type==='ask'&&typeof m.text==='string'){send({type:'note',text:'Type this in Freepi: '+m.text.slice(0,300)})}
  if(m&&m.type==='source'&&typeof m.source==='string'&&typeof m.base==='string'){
    const source=m.source, started=m.base, turn=++newest, print=m.print||{};
    queue=queue.then(async()=>{const base=lost&&lost.source===started?lost.base:started; lost=undefined;
      if(await save('source',JSON.stringify({source,base}),base,false,()=>turn<newest)===undefined){if(turn<newest)lost={source,base};return}
      status('Saved sizes to '+NAME);
      for(const k of ['3mf','stl'])if(print[k] instanceof ArrayBuffer)await save(k,print[k],undefined,true)});
  }
  if(m&&m.type==='export'&&m.bytes instanceof ArrayBuffer&&typeof m.kind==='string'){const k=m.kind,b=m.bytes; queue=queue.then(async()=>{const n=await save(k,b); if(n)status('Saved '+n)})}
});
</script></body></html>`;
}

export interface ViewerServer { url: string; close(): Promise<void> }

const MAX_BODY = MAX_EXPORT_BYTES + 1;

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Save one export or the edited source beside `file`, with the desktop app's rules. */
export async function saveForViewer(file: string, kind: string, follow: boolean, body: Buffer): Promise<{ status: number; json: object }> {
  if (!VIEWABLE.test(file)) return { status: 400, json: { ok: false, error: "not_a_model" } };
  const ending = Object.hasOwn(EXPORTS, kind) ? EXPORTS[kind] : undefined;
  const source = kind === "source" && MODEL.test(file);
  if (ending === undefined && !source) return { status: 400, json: { ok: false, error: "invalid_request" } };
  let edit: { source?: unknown; base?: unknown } | undefined;
  if (source) {
    try { edit = JSON.parse(body.toString("utf8")) as typeof edit; } catch { edit = undefined; }
    if (typeof edit?.source !== "string" || typeof edit.base !== "string") return { status: 400, json: { ok: false, error: "invalid_request" } };
  }
  const bytes = source ? Buffer.from(String(edit?.source)) : body;
  if (bytes.byteLength === 0 || bytes.byteLength > (source ? MAX_SOURCE_BYTES : MAX_EXPORT_BYTES)) return { status: 413, json: { ok: false, error: "invalid_size" } };
  // The agent or the user's editor may have changed the file since the viewer read it.
  if (source && (await readFile(file, "utf8")) !== edit?.base) return { status: 409, json: { ok: false, error: "changed" } };
  const base = file.replace(VIEWABLE, "");
  // An STL or a never-checked model is the user's own, so exports get a -freepi name instead of replacing theirs.
  const theirs = !MODEL.test(file) || !(await exists(`${base}${PICTURE}`));
  if (theirs && follow) return { status: 200, json: { ok: true } };
  const target = source ? file : `${base}${theirs ? "-freepi" : ""}${ending ?? ""}`;
  // Renaming replaces whatever has the target's name, so a planted link never redirects the write.
  const draft = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    await access(target, constants.W_OK).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
    await writeFile(draft, bytes, { flag: "wx" });
    await rename(draft, target);
  } catch {
    await rm(draft, { force: true }).catch(() => undefined);
    return { status: 500, json: { ok: false, error: "write_failed" } };
  }
  return { status: 200, json: { ok: true, name: relative(dirname(file), target) } };
}

/** Serve one model's viewer on 127.0.0.1 at a random port, under /<secret>/. */
export async function startViewerServer(file: string, assets: string): Promise<ViewerServer> {
  const secret = randomBytes(24).toString("hex");
  const prefix = `/${secret}`;
  let origin = "";
  const reply = (res: ServerResponse, status: number, body: string | Buffer, type = "application/json"): void => {
    res.writeHead(status, {
      "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store",
      "referrer-policy": "no-referrer", "x-frame-options": "DENY",
    });
    res.end(body);
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://x");
      // DNS rebinding: only our own host name; cross-site requests carry another Origin.
      if (req.headers.host !== origin.slice("http://".length)) return reply(res, 403, '{"ok":false}');
      const from = req.headers.origin;
      if (from !== undefined && from !== origin) return reply(res, 403, '{"ok":false}');
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return reply(res, 404, '{"ok":false}');
      const route = url.pathname.slice(prefix.length);
      if (req.method === "GET" && (route === "/" || route === "")) return reply(res, 200, hostPage(file), "text/html; charset=utf-8");
      // Sent as text: the host page puts it in a sandboxed frame, so opening this address directly must not run it.
      if (req.method === "GET" && route === "/viewer") return reply(res, 200, await readFile(join(assets, "viewer.html")), "text/plain; charset=utf-8");
      if (req.method === "GET" && route === "/file") {
        if ((await stat(file)).size > MAX_EXPORT_BYTES) return reply(res, 413, '{"ok":false,"error":"too_large"}');
        return reply(res, 200, await readFile(file), "application/octet-stream");
      }
      if (req.method === "POST" && route === "/save") {
        if (from !== origin) return reply(res, 403, '{"ok":false}');
        const body = await readBody(req, MAX_BODY);
        if (body === undefined) return reply(res, 413, '{"ok":false,"error":"invalid_size"}');
        const result = await saveForViewer(file, url.searchParams.get("kind") ?? "", url.searchParams.get("follow") === "1", body);
        return reply(res, result.status, JSON.stringify(result.json));
      }
      return reply(res, 404, '{"ok":false}');
    })().catch(() => { if (!res.headersSent) reply(res, 500, '{"ok":false}'); else res.destroy(); });
  });
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", () => done()); });
  const port = (server.address() as { port: number }).port;
  origin = `http://127.0.0.1:${port}`;
  server.unref();
  return {
    url: `${origin}${prefix}/`,
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

// ---------------------------------------------------------------------------------------------

export interface CreateModel3dOptions {
  assetsDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  open?: (url: string) => Promise<boolean>;
  timeoutMs?: number;
}

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });

export function createModel3dExtension(opts: CreateModel3dOptions = {}): InlineExtension {
  const assets = opts.assetsDir ?? defaultAssetsDir();
  let lastModel: string | undefined;
  let viewer: ViewerServer | undefined;
  const closeViewer = () => { const v = viewer; viewer = undefined; return v?.close(); };
  return {
    name: "free-pi-model3d-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: CHECK_3D_TOOL_NAME,
        label: "Check 3D model",
        description: [
          "For making something to 3D print from a description. The file format is described only in the guide, so unless that guide is",
          'already in your instructions, first load it: call find_skill with id "quickstart-text-to-3d". Do not search the project for it.',
          "This tool builds a 3D model file (name.f3d.js) and checks that it can be 3D printed: sizes, gaps and collisions between parts,",
          "thin walls, overhangs, balance, slicing, and every size at its smallest and largest value.",
          "Saves a picture with six views (name.f3d.png), name.3mf and name.stl next to the file, and shows the model to the user.",
          "Fix every PROBLEM and run it again. Use look_at_image on the picture to confirm it looks like the request.",
        ].join(" "),
        promptSnippet: "Build and check a 3D printable model file (name.f3d.js); load the quickstart-text-to-3d guide first",
        parameters: Type.Object({
          path: Type.String({ minLength: 1, description: "Model file in the working directory, ending in .f3d.js" }),
        }),
        async execute(_id, params, signal, _onUpdate, ctx) {
          const cwd = resolve(opts.cwd ?? (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd());
          const found = await resolveModelPath(cwd, params.path);
          if (!found.ok) return done(found.text, { ok: false });
          const { file } = found;
          if (await wouldReplaceUserFiles(file)) {
            return done("A .stl, .3mf or .glb file with this name already exists and would be replaced. Give the model file another name.", { ok: false });
          }
          if (!existsSync(join(assets, "check.mjs"))) return done("3D checks are not available in this build of Freepi.", { ok: false });
          const base = file.replace(MODEL, "");
          const started = Date.now();
          const run = await runChecker(join(assets, "check.mjs"), file, signal, opts.timeoutMs);
          const root = await realpath(cwd);
          const picture = await stat(`${base}${PICTURE}`).catch(() => undefined);
          const fresh = run.finished && picture !== undefined && picture.mtimeMs >= started - 2000;
          const title = /^(.{1,80}): \d+ part\(s\)$/m.exec(run.text)?.[1];
          const rel = (p: string) => relative(root, p);
          const files = fresh ? [`${base}.3mf`, `${base}.stl`].filter((p) => existsSync(p)).map(rel) : [];
          if (run.finished) lastModel = file;
          return done(run.text.replaceAll(root, "."), {
            ok: run.finished,
            ...(fresh ? { picture: rel(`${base}${PICTURE}`), files, title: title ?? basename(file) } : {}),
          });
        },
        renderResult(res, _options, theme, ctx) {
          const d = res.details as { picture?: string; files?: string[]; title?: string } | undefined;
          const text = res.content.find((c) => c.type === "text")?.text ?? "";
          const summary = d?.picture
            ? `${d.title ?? "3D model"} · saved ${[d.picture, ...(d.files ?? [])].join(", ")} · type /3d for the interactive view`
            : text.split("\n").slice(-6).join("\n");
          const textBlock = new Text(theme.fg("toolOutput", summary), 0, 0);
          let card: Component | undefined;
          if (d?.picture && ctx.showImages && getCapabilities().images) {
            const st = ctx.state as { path?: string; card?: Component };
            if (st.path !== d.picture) {
              st.path = d.picture;
              st.card = createImageCard({ cwd: opts.cwd ?? ctx.cwd, path: d.picture, label: d.title, showImages: ctx.showImages, theme });
            }
            card = st.card;
          }
          return {
            card,
            render: (w: number) => (card ? [...textBlock.render(w), "", ...card.render(w)] : textBlock.render(w)),
            handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => card?.handleMouse?.(event),
            invalidate: () => { textBlock.invalidate(); card?.invalidate(); },
          };
        },
      });

      pi.registerCommand("3d", {
        description: "Open the interactive 3D view of a model (default: the last checked one)",
        handler: async (args: string, ctx) => {
          const cwd = resolve(opts.cwd ?? ctx.cwd ?? process.cwd());
          const say = (msg: string, level: "info" | "error" = "info") => ctx.ui.notify(msg, level);
          const asked = args.trim();
          let file = lastModel;
          if (asked) {
            const target = /\.stl$/i.test(asked) ? asked : MODEL.test(asked) ? asked : `${asked}.f3d.js`;
            const root = await realpath(cwd);
            const real = await realpath(resolve(root, target)).catch(() => undefined);
            if (real === undefined || !isInside(root, real) || !VIEWABLE.test(real)) {
              say(`No .f3d.js or .stl file at ${asked} in this folder.`, "error");
              return;
            }
            file = real;
          }
          if (file === undefined) { say("No model yet. Ask for something to 3D print, or type /3d name.f3d.js."); return; }
          await closeViewer();
          viewer = await startViewerServer(file, assets);
          const env = opts.env ?? process.env;
          const opened = isLocalOpenSupported({ env, hasUI: ctx.hasUI }) ? await (opts.open ?? openBrowser)(viewer.url) : false;
          say(opened ? `Opened the 3D view of ${basename(file)} in your browser.` : `3D view of ${basename(file)}: ${viewer.url}`);
        },
      });

      pi.on("session_shutdown", async () => { await closeViewer(); });
    },
  };
}
