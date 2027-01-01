// generate_image: thin client for the server's POST /tools/image. The server
// calls the image model and meters the cost against the user's daily allowance;
// this file POSTs with the user's JWT, saves the returned image under
// <cwd>/images/, and gives the model only the file path (never the bytes).
// Errors come back as text, never thrown. cost_usd stays in `details`, out of
// model context. Outside packages/pi-ads on the same grounds as web-tools.ts.
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Text, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { friendlyStatus, friendlyThrown } from "./friendly-error";
import { createImageCard } from "./image-card";
import { createClickableFileResult, maybeOpenGeneratedFile } from "./local-open";
import { SVG_QUALITY_GUIDELINE } from "./svg-tool";
import { creditCostLine } from "./tool-cost";
import type { SpendCheck } from "./tool-spend";

export const IMAGE_TOOL_NAME = "generate_image";

export interface CreateImageToolOptions {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** Project directory images/ is created in. Defaults to process.cwd(). */
  cwd?: string;
  openFile?: (absPath: string) => boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Asks on screen before a call would spend saved credits (daily allowance used up). */
  spendCheck?: SpendCheck;
}

const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export const IMAGE_GUIDELINES = [
  "Use generate_image only when the user asks for an image, mockup, icon, illustration or other visual asset. Do not call it for diagrams you can write as code, SVG or ASCII.",
  "Make one call per asset. Put the style, any exact text to render, and the composition in the prompt, and pick aspect_ratio to suit the use (16:9 for banners, 1:1 for icons).",
  "The tool saves the image to a file and displays it inline for the user. Refer to the saved path in code, docs, or your answer, and call look_at_image if you need to inspect or verify how it looks. Never tell the user you cannot see images.",
  "Each image uses part of the user's daily allowance, so do not regenerate unless the user asks.",
  SVG_QUALITY_GUIDELINE,
];

const ERROR_TEXT: Record<string, string> = {
  guest_login_required: "This tool needs a sign-in; the guest trial cannot use it. Do not retry or work around it; tell the user to run /login (it also gives a free daily allowance), and continue without this tool.",
  guest_unavailable: "The guest trial is not available right now. Do not retry; tell the user to run /login to sign in, and continue without this tool.",
  daily_cap: "The user's free allowance for today is used up. Do not retry. Tell the user they can get credits at freepi.ai/extra-credits, and continue without this tool.",
  rolling_cap: "The user's short-term usage limit is reached. Do not retry; continue without this tool.",
  rate_limited: "Too many image requests right now. Do not call generate_image again in this turn unless the user asks.",
  not_configured: "Image generation is not available on this server. Do not call generate_image again in this session.",
  upstream_error: "The image provider failed. You may retry once.",
  account_review: "This account is under review, so image generation is disabled. Do not retry; tell the user and continue without it.",
  content_rejected: "The image provider rejected this prompt. Do not retry the same prompt; tell the user and offer to reword it.",
};

type Result = { ok: true; data: any } | { ok: false; text: string };

async function post(opts: CreateImageToolOptions, body: unknown, signal: AbortSignal | undefined): Promise<Result> {
  try {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/tools/image`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await opts.getToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.ok) return { ok: true, data: await res.json() };
    const j = (await res.json().catch(() => ({}))) as { code?: string; message?: string; error?: { code?: string; message?: string } };
    const code = j.error?.code ?? j.code ?? "";
    const mapped = ERROR_TEXT[code];
    if (mapped) return { ok: false, text: mapped };
    return { ok: false, text: friendlyStatus(res.status, "model", j.error?.message ?? j.message) };
  } catch (e) {
    return { ok: false, text: friendlyThrown(e) };
  }
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "") || "image";
}

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
// Exactly the names execute() writes: images/<slug>-<6 hex>.<ext>.
const SAFE_PATH = /^images\/[a-z0-9-]+-[0-9a-f]{6}\.(png|jpg|webp)$/;
const MAX_CELLS_W = 60;
const MAX_CELLS_H = 40;

/**
 * UI-only rendering of a tool result: a short "Saved" line, plus the image
 * itself when the terminal supports inline images (pi-tui detection: Kitty,
 * Ghostty, WezTerm, Warp, iTerm2; never under tmux/screen). The bytes are read
 * back from the saved file, so they never enter `content` (model context) or
 * the session log. Any failure falls back to the text line alone.
 */
export function renderImageResult(
  res: { content: Array<{ type: string; text?: string }>; details?: unknown },
  ctx: { cwd: string; showImages: boolean; state: any; hasUI?: boolean },
  theme: { fg: (c: any, s: string) => string },
  openOpts?: { onOpen?: (absPath: string) => boolean; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
) {
  const d = res.details as { ok?: boolean; path?: string; absPath?: string } | undefined;
  const displayPath = d?.absPath || d?.path;
  const text = d?.ok && displayPath ? `Saved image to ${displayPath}` : (res.content.find((c) => c.type === "text")?.text ?? "");
  let card: Component | undefined;
  const caps = getCapabilities();
  if (d?.ok && d.path && SAFE_PATH.test(d.path) && ctx.showImages && (caps.images || caps.trueColor)) {
    try {
      const st = ctx.state as { path?: string; card?: Component };
      if (st.path !== d.path) {
        const ext = d.path.split(".").pop() ?? "";
        const mime = Object.hasOwn(MIME, ext) ? MIME[ext] : undefined;
        const file = join(ctx.cwd, d.path);
        st.path = d.path;
        st.card = mime && statSync(file).size <= MAX_BYTES
          ? createImageCard({
              cwd: ctx.cwd,
              path: d.path,
              showImages: ctx.showImages,
              maxWidthCells: MAX_CELLS_W,
              maxHeightCells: MAX_CELLS_H,
              theme,
            })
          : undefined;
      }
      card = st.card;
    } catch { /* file gone or unreadable: text line only */ }
  }
  const header: Component = !card && d?.ok && d.absPath
    ? createClickableFileResult({
        text,
        absPath: d.absPath,
        hint: "Click to open",
        theme,
        onOpen: openOpts?.onOpen,
        env: openOpts?.env,
        platform: openOpts?.platform,
        hasUI: ctx.hasUI,
      })
    : new Text(theme.fg("toolOutput", text), 0, 0);
  const costLine = creditCostLine(res.details);
  return {
    card,
    render: (w: number) => [
      ...header.render(w),
      ...(costLine ? [theme.fg("dim", costLine)] : []),
      ...(card ? ["", ...card.render(w)] : []),
    ],
    handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined =>
      card?.handleMouse?.(event) ?? header.handleMouse?.(event),
    invalidate: () => { header.invalidate(); card?.invalidate(); },
  };
}

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });

export function createImageToolExtension(opts: CreateImageToolOptions): InlineExtension {
  return {
    name: "free-pi-image-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: IMAGE_TOOL_NAME,
        label: "Generate Image",
        description:
          "Generate one image from a text prompt and save it as a file under images/ in the project. Displays inline for the user and returns the file path (use look_at_image if you want to inspect it). Use it only when the user asks for an image, mockup, icon or illustration. Each call uses part of the user's daily allowance.",
        promptSnippet: "Generate an image file from a prompt when the user asks for one (counts against the user's daily allowance)",
        promptGuidelines: IMAGE_GUIDELINES,
        parameters: Type.Object({
          prompt: Type.String({ minLength: 1, maxLength: 1000, description: "What to draw: subject, style, any exact text to render, and composition" }),
          aspect_ratio: Type.Optional(Type.Union([Type.Literal("1:1"), Type.Literal("16:9"), Type.Literal("9:16"), Type.Literal("4:3"), Type.Literal("3:2")], { description: "Default 1:1" })),
          name: Type.Optional(Type.String({ maxLength: 60, description: "Short file name hint, e.g. hero-banner; used only for the saved file's name" })),
          open: Type.Optional(Type.Boolean({ description: "Open the saved image in the default viewer when supported (skipped in headless or SSH sessions)." })),
        }),
        renderResult: (res, _opts, theme, ctx) =>
          renderImageResult(res, ctx, theme, { onOpen: opts.openFile, env: opts.env, platform: opts.platform }),
        async execute(_id, params, signal, _onUpdate, ctx) {
          const spend = await opts.spendCheck?.(ctx, "image generation", signal);
          if (spend && !spend.ok) return fail(spend.text);
          const r = await post(opts, { prompt: params.prompt, ...(params.aspect_ratio ? { aspect_ratio: params.aspect_ratio } : {}) }, signal);
          if (!r.ok) return fail(r.text);
          const d = r.data as { image_b64: string; media_type: string; cost_usd: string; model: string };
          const ext = EXT[d.media_type];
          if (!ext) return fail(`The server returned an unsupported image type (${d.media_type}). Nothing was saved.`);
          const buf = Buffer.from(d.image_b64 ?? "", "base64");
          if (buf.length === 0) return fail("The server returned an empty image. Nothing was saved.");
          if (buf.length > MAX_BYTES) return fail("The generated image was too large to save (over 8 MB). Nothing was saved.");
          const cwd = resolve((ctx as { cwd?: string } | undefined)?.cwd ?? opts.cwd ?? process.cwd());
          const rel = `images/${slug(params.name ?? params.prompt)}-${randomBytes(3).toString("hex")}.${ext}`;
          const absPath = join(cwd, rel);
          try {
            await mkdir(join(cwd, "images"), { recursive: true });
            const fh = await open(absPath, "wx");
            try { await fh.writeFile(buf); } finally { await fh.close(); }
          } catch (e) {
            const why = ({ EACCES: "permission denied", EPERM: "permission denied", ENOSPC: "the disk is full", ENOENT: "the folder does not exist" } as Record<string, string>)[(e as NodeJS.ErrnoException).code ?? ""] ?? "it could not be written";
            return fail(`Couldn't save the image to images: ${why}.`);
          }
          const { opened, note } = maybeOpenGeneratedFile(absPath, params.open, {
            env: opts.env,
            platform: opts.platform,
            hasUI: (ctx as { hasUI?: boolean } | undefined)?.hasUI,
            openFile: opts.openFile,
            offerTarget: "they can click the card",
          });
          const openNote = note ? ` ${note}` : "";
          return done(
            `Saved image to ${absPath} (${ext}, ${buf.length} bytes).${openNote}`,
            { ok: true, path: rel, absPath, ...(opened !== undefined ? { opened } : {}), cost_usd: d.cost_usd, model: d.model },
          );
        },
      });
    },
  };
}
