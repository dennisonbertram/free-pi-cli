// create_artifact (local): saves a self-contained HTML page into <cwd>/artifacts/<folder>/<file>.html
// and rebuilds artifacts/index.html, a static page listing every .html under artifacts/ grouped by
// subfolder (each page's <title> and modified time, newest first). Nothing is uploaded: no network
// call, no server — the index works opened from disk. Errors come back as text, never thrown; page
// content is never logged.
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { redactSecrets } from "./import-sessions";
import { createClickableFileResult, maybeOpenGeneratedFile } from "./local-open";
import { SVG_QUALITY_GUIDELINE } from "./svg-tool";

export const ARTIFACT_TOOL_NAME = "create_artifact";

export interface CreateArtifactToolOptions {
  /** The project folder artifacts/ lives in. Defaults to the process working directory. */
  cwd?: () => string;
  openFile?: (absPath: string) => boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

const MAX_FILES = 20;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_TITLE = 120;
const MAX_FOLDER = 60;
const FOLDER_RE = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)?$/;
const FILE_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

/**
 * The create_artifact / create_website decision rule. sites-tool.ts reuses it verbatim as its own
 * first guideline: keep the two copies the same string.
 */
export const ARTIFACT_GUIDELINES = [
  "create_artifact is for things the user looks at on their own computer. create_website is for things other people visit or use. If anyone besides the user will open it, if it should stay online at a public address, or if it must save anything a visitor types, use create_website.",
  "Keep artifacts/ tidy: pick a short topic subfolder (reports, dashboards, design, research, ...), reuse one that already fits, give the file a descriptive name, and update an existing artifact instead of making a near-duplicate.",
  "Make each page self-contained (inline CSS and JS). Never put secrets or credentials in it.",
  "After saving, give the user the page path and the artifacts/index.html path.",
  SVG_QUALITY_GUIDELINE,
];

const clean = (t: string) => t.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The default file name: a lowercase slug of the title, "page" when nothing letters remains. */
function slugOf(title: string): string {
  const s = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  return s || "page";
}

/** A relative path the extra files may use: no leading /, no backslash, no empty/dot/.. segments. */
function safePath(p: string): boolean {
  return p.length > 0 && p.length <= 200 && !p.startsWith("/") && !p.includes("\\") && !p.includes("\0") && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/** `target` is `root` itself or inside it. */
function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const isSymlink = (p: string): boolean => {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
};

let tmpSeq = 0;
/** Writes to a temp file in the target's directory, then renames it over the target: an existing
 *  hard link or symlink is replaced outright, never written through. */
function writeAtomic(target: string, bytes: Uint8Array | string): void {
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${++tmpSeq}.tmp`);
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* temp already gone */ }
    throw e;
  }
}

const SCAN_HEAD = 65_536;
/** The first SCAN_HEAD bytes of a file, decoded as utf8: enough head matter to find the <title>. */
function readHead(p: string): string {
  const fd = openSync(p, "r");
  try {
    const buf = Buffer.allocUnsafe(SCAN_HEAD);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, SCAN_HEAD, 0));
  } finally { closeSync(fd); }
}

/** Any existing path part between `root` (exclusive) and `target` (inclusive) is a symlink. */
function hitsSymlink(root: string, target: string): boolean {
  let cur = root;
  for (const seg of relative(root, target).split(sep)) {
    cur = join(cur, seg);
    if (isSymlink(cur)) return true;
  }
  return false;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&apos;": "'" };
const decodeEntities = (s: string) => s.replace(/&(?:amp|lt|gt|quot|apos|#39|#x27);/gi, (e) => ENTITIES[e.toLowerCase()] ?? e);

/** The page's <title> as plain text, "" when absent. */
function titleOf(head: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  if (!m) return "";
  return decodeEntities(m[1]!.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim()).slice(0, 200);
}

const fmtTime = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

interface IndexEntry { rel: string; group: string; title: string; mtime: number }

/** Every .html under `root` except the root index.html itself; hidden dirs, node_modules and symlinks skipped. */
function scanArtifacts(root: string): IndexEntry[] {
  const out: IndexEntry[] = [];
  const visit = (abs: string, rel: string) => {
    let ents;
    try { ents = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const ent of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      const p = join(abs, ent.name);
      if (ent.isDirectory()) { visit(p, r); continue; }
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".html") || r === "index.html") continue;
      let title = "";
      let mtime = 0;
      try {
        mtime = statSync(p).mtimeMs;
        title = titleOf(readHead(p));
      } catch { /* unreadable: still listed, without title or time */ }
      out.push({ rel: r, group: rel, title, mtime });
    }
  };
  visit(root, "");
  return out;
}

/** The self-contained index page: inline CSS, no JS, every title and path escaped, links relative. */
function buildIndex(root: string): string {
  const groups = new Map<string, IndexEntry[]>();
  for (const e of scanArtifacts(root)) {
    const g = groups.get(e.group) ?? [];
    g.push(e);
    groups.set(e.group, g);
  }
  const ordered = [...groups.values()]
    .map((g) => g.sort((a, b) => b.mtime - a.mtime))
    .sort((a, b) => b[0]!.mtime - a[0]!.mtime);
  const body = ordered.length
    ? ordered.map((g) => [
      `  <h2>${esc(g[0]!.group || "(top level)")}</h2>`,
      "  <ul>",
      ...g.map((e) => `    <li><a href="${esc(e.rel.split("/").map(encodeURIComponent).join("/"))}">${esc(e.title || e.rel)}</a>${e.mtime ? ` <time>${fmtTime(e.mtime)}</time>` : ""}</li>`),
      "  </ul>",
    ].join("\n")).join("\n")
    : "  <p>No artifacts yet.</p>";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Artifacts</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#222}
h1{font-size:1.4rem;margin-bottom:.2rem}
h2{font-size:1.05rem;margin:1.6rem 0 .3rem}
.note{color:#555;margin-top:.2rem}
ul{list-style:none;padding:0;margin:0}
li{padding:.22rem 0}
a{color:#0645ad;text-decoration:none}
a:hover{text-decoration:underline}
time{color:#777;font-size:.85rem;margin-left:.5rem}
</style>
</head>
<body>
<h1>Artifacts</h1>
<p class="note">These are local pages the agent made on this computer. They were not uploaded anywhere; open them from here or from the folder.</p>
${body}
</body>
</html>
`;
}

export function createArtifactToolExtension(opts: CreateArtifactToolOptions = {}): InlineExtension {
  const cwd = opts.cwd ?? process.cwd;
  return {
    name: "free-pi-artifact-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: ARTIFACT_TOOL_NAME,
        label: "Create Artifact",
        description:
          "Save a visual page on the user's computer: a dashboard, chart, report, comparison, diagram, plan or mockup, as a self-contained HTML file. It goes into the project's artifacts/ folder, in a topic subfolder you choose, and artifacts/index.html is rebuilt so the user can browse every artifact. Nothing is uploaded and nothing is public. Use it whenever a visual page shows something better than text in the terminal. For anything other people will visit or use, use create_website instead.",
        promptSnippet: "Save local HTML visuals (dashboards, charts, reports, mockups) into the project's artifacts/ folder, with a browsable index",
        promptGuidelines: ARTIFACT_GUIDELINES,
        parameters: Type.Object({
          title: Type.String({ minLength: 1, maxLength: MAX_TITLE, description: "Short page title, for the user's reference" }),
          html: Type.String({ minLength: 1, description: "The complete, self-contained HTML document" }),
          folder: Type.String({ minLength: 1, maxLength: MAX_FOLDER, description: "Topic subfolder under artifacts/, e.g. reports, dashboards, design. Lowercase letters, digits, hyphens; one optional nested level (design/2026)." }),
          file: Type.Optional(Type.String({ description: "File name without extension (lowercase letters, digits, hyphens). Default: a slug of the title. Reusing a name updates that page." })),
          files: Type.Optional(Type.Array(
            Type.Object({
              path: Type.String({ description: "Relative path beside the page, e.g. data.csv or img/a.svg" }),
              content: Type.String(),
            }),
            { maxItems: MAX_FILES - 1, description: "Extra text files the page references by relative path" },
          )),
          open: Type.Optional(Type.Boolean({ description: "Open the saved HTML page in the default browser when supported (skipped in headless or SSH sessions)." })),
        }),
        renderResult: (res, _o, theme, ctx) => {
          const d = res.details as { ok?: boolean; path?: string } | undefined;
          const text = d?.ok && d.path ? `Saved ${d.path}` : (res.content.find((c) => c.type === "text")?.text ?? "");
          return createClickableFileResult({
            text,
            absPath: d?.ok ? d.path : undefined,
            hint: "Click to open in browser",
            theme,
            onOpen: opts.openFile,
            env: opts.env,
            platform: opts.platform,
            hasUI: (ctx as { hasUI?: boolean } | undefined)?.hasUI,
          });
        },
        async execute(_id, params, _signal, _onUpdate, ctx) {
          const title = params.title.trim();
          if (!title || title.length > MAX_TITLE) return fail(`Title must be 1 to ${MAX_TITLE} characters. Nothing was saved.`);
          if (!params.html.trim()) return fail("The html is empty. Nothing was saved.");
          const folder = params.folder.trim();
          // File names and paths are checked for secrets before any check that echoes them.
          const secretInPath = "Refused: a file name or path contains something that looks like a secret (key, token, password or private key). Nothing was saved. Remove it and tell the user.";
          if (redactSecrets(folder) !== folder) return fail(secretInPath);
          if (folder.length > MAX_FOLDER || !FOLDER_RE.test(folder)) {
            return fail(`Invalid folder "${clean(folder).slice(0, 80)}": use a short lowercase topic name (letters, digits, hyphens), optionally one nested level like design/2026. Nothing was saved.`);
          }
          const file = params.file === undefined ? slugOf(title) : params.file.trim();
          if (redactSecrets(file) !== file) return fail(secretInPath);
          if (!FILE_RE.test(file)) return fail(`Invalid file name "${clean(file).slice(0, 80)}": use lowercase letters, digits and hyphens, without a path or extension. Nothing was saved.`);

          const writes: Array<{ rel: string; content: string }> = [{ rel: `${folder}/${file}.html`, content: params.html }];
          const seen = new Set([writes[0]!.rel.toLowerCase()]);
          for (const f of params.files ?? []) {
            if (redactSecrets(f.path) !== f.path) return fail(secretInPath);
            if (!safePath(f.path)) return fail(`Invalid file path "${clean(f.path).slice(0, 80)}": use a relative path without "..". Nothing was saved.`);
            const rel = `${folder}/${f.path}`;
            if (seen.has(rel.toLowerCase())) return fail(`Duplicate file path "${clean(f.path).slice(0, 80)}". Nothing was saved.`);
            seen.add(rel.toLowerCase());
            writes.push({ rel, content: f.content });
          }
          if (writes.length > MAX_FILES) return fail(`Too many files (limit ${MAX_FILES}). Nothing was saved.`);
          const sized = writes.map((w) => ({ ...w, bytes: new TextEncoder().encode(w.content) }));
          if (sized.reduce((n, f) => n + f.bytes.length, 0) > MAX_BYTES) return fail(`The page is over the ${Math.round(MAX_BYTES / (1024 * 1024))} MB limit. Nothing was saved.`);
          // Secrets check: reuses the CLI's redaction patterns; any change means something looks like a secret.
          for (const f of sized) {
            if (redactSecrets(f.content) !== f.content) {
              return fail(`Refused: ${clean(f.rel)} contains something that looks like a secret (key, token, password or private key). Nothing was saved. Remove it and tell the user.`);
            }
          }

          const root = join(resolve(ctx?.cwd ?? cwd()), "artifacts");
          if (isSymlink(root)) return fail("Refused: artifacts/ is a symlink. Remove it or pick another folder. Nothing was saved.");
          const indexPath = join(root, "index.html");
          for (const f of sized) {
            const target = resolve(root, f.rel);
            if (!inside(root, target) || target === indexPath) {
              return fail(`Invalid file path "${clean(f.rel)}": it escapes artifacts/ or overwrites the index. Nothing was saved.`);
            }
            if (hitsSymlink(root, target)) return fail(`Refused: "${clean(f.rel)}" goes through a symlink. Nothing was saved.`);
          }
          if (hitsSymlink(root, indexPath)) return fail("Refused: artifacts/index.html is a symlink. Remove it and try again. Nothing was saved.");

          try {
            for (const f of sized) {
              const target = join(root, f.rel);
              mkdirSync(dirname(target), { recursive: true });
              writeAtomic(target, f.bytes);
            }
          } catch {
            return fail("Could not write the artifact files. The folder may be partially written.");
          }
          const pagePath = join(root, sized[0]!.rel);
          const { opened, note } = maybeOpenGeneratedFile(pagePath, params.open, {
            env: opts.env,
            platform: opts.platform,
            hasUI: (ctx as { hasUI?: boolean } | undefined)?.hasUI,
            openFile: opts.openFile,
            openedText: "Opened in your browser.",
          });
          const openNote = note ? `\n${note}` : "";
          try {
            writeAtomic(indexPath, buildIndex(root));
          } catch {
            return done(`Saved "${title}".\nPage: ${pagePath}\n(The artifacts index could not be rebuilt.)\nGive the user both paths.${openNote}`, { ok: true, path: pagePath, indexPath, indexOk: false, ...(opened !== undefined ? { opened } : {}) });
          }
          return done(
            `Saved "${title}".\nPage: ${pagePath}\nIndex: ${indexPath}\nGive the user both paths — they can open the index in a browser to browse every artifact.${openNote}`,
            { ok: true, path: pagePath, indexPath, ...(opened !== undefined ? { opened } : {}) },
          );
        },
      });
    },
  };
}
