// image_to_svg: thin client for the server's POST /tools/svg (baidu/Unlimited-SVG).
// Registered with `exposure: "deferred"` so it stays behind pi's `tool_search` tool
// and does not pollute the default tool schema. Reads one local PNG/JPEG/WebP inside
// the project folder (reusing vision-tool.ts's safe realpath/O_NONBLOCK loader),
// sends base64 to POST /tools/svg, saves the sanitized .svg under <cwd>/svgs/, and
// returns the relative path (never dumps megabytes of raw SVG into model context).

import { randomBytes } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createClickableFileResult, maybeOpenGeneratedFile } from "./local-open";
import { callMediaJob, mediaJobResult } from "./media-job";
import { load as loadLocalImage, type VisionFs } from "./vision-tool";
import { creditCostLine } from "./tool-cost";
import type { SpendCheck } from "./tool-spend";

export const SVG_TOOL_NAME = "image_to_svg";

export interface CreateSvgToolOptions {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** Project directory images are read from and svgs/ is created in. Defaults to process.cwd(). */
  cwd?: string;
  fs?: VisionFs;
  openFile?: (absPath: string) => boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Asks on screen before a call would spend saved credits (daily allowance used up). */
  spendCheck?: SpendCheck;
}

export const SVG_QUALITY_GUIDELINE =
  "When generating SVGs directly: plan the composition and layered shapes first, use sensible proportions and a cohesive palette, and verify the viewBox, margins, and text bounds so labels never clip or overlap.";

export const SVG_GUIDELINES = [
  "Use image_to_svg to vectorize an existing PNG, JPEG, or WebP image inside the project folder into a clean, editable SVG.",
  "Pick style='precise' (default) for logos, icons, UI mockups, charts, and diagrams; pick style='creative' for photos or artistic illustrations.",
  "The tool saves the SVG to svgs/<name>-<hex>.svg and returns the full path; read or reference that file directly instead of regenerating.",
  "The first call after a quiet period can take 2-4 minutes while the GPU worker starts; the tool waits for it, so do not retry a call that is still running.",
  SVG_QUALITY_GUIDELINE,
];

const ERROR_TEXT: Record<string, string> = {
  guest_login_required: "This tool needs a sign-in; the guest trial cannot use it. Do not retry; tell the user to run /login and continue without this tool.",
  guest_unavailable: "The guest trial is not available right now. Do not retry; tell the user to run /login.",
  daily_cap: "The user's free allowance for today is used up. Do not retry. Tell the user they can get credits at freepi.ai/extra-credits.",
  rolling_cap: "The user's short-term usage limit is reached. Do not retry; continue without this tool.",
  rate_limited: "Another image request is running or SVG conversions are too frequent. Wait a moment before retrying.",
  not_configured: "Image-to-SVG conversion is not enabled on this server. Do not call image_to_svg again in this session.",
  upstream_error: "The SVG conversion service failed. You may retry once.",
  account_review: "This account is under review, so image-to-SVG is disabled. Do not retry; tell the user.",
  invalid_request: "The server rejected this image. Check that it is a valid PNG, JPEG, or WebP under 5 MB.",
};

function slug(filePath: string): string {
  const stem = basename(filePath, extname(filePath));
  return stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "") || "vector";
}

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });

export function createSvgToolExtension(opts: CreateSvgToolOptions): InlineExtension {
  return {
    name: "free-pi-svg-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: SVG_TOOL_NAME,
        label: "Image to SVG",
        description:
          "Convert a local PNG, JPEG, or WebP image into a structured, editable SVG using Unlimited-SVG and save it under svgs/.",
        promptSnippet: "Convert a raster image (PNG/JPEG/WebP) into an editable SVG file",
        promptGuidelines: SVG_GUIDELINES,
        // Deferred: hidden from default tool declarations; discovered on demand via tool_search.
        exposure: "deferred",
        defaultActive: false,
        parameters: Type.Object({
          path: Type.String({
            minLength: 1,
            description: "Path to a PNG, JPEG, or WebP image inside the project folder (<= 5 MB).",
          }),
          style: Type.Optional(
            Type.Union([Type.Literal("precise"), Type.Literal("balanced"), Type.Literal("creative")], {
              description: "Decoding style: 'precise' (default, logos/icons/diagrams), 'balanced', or 'creative' (photos/illustrations).",
            }),
          ),
          max_tokens: Type.Optional(
            Type.Integer({
              minimum: 256,
              maximum: 30000,
              description: "Max SVG tokens to generate (default 8192; raise for very detailed artwork).",
            }),
          ),
          open: Type.Optional(
            Type.Boolean({
              description: "Open the saved SVG in the default viewer/browser when supported (skipped in headless or SSH sessions).",
            }),
          ),
        }),
        renderResult: (res, _o, theme, ctx) => {
          const d = res.details as { ok?: boolean; path?: string; absPath?: string } | undefined;
          const filePath = d?.absPath || d?.path;
          const baseText = d?.ok && filePath ? `Saved SVG to ${filePath}` : (res.content.find((c) => c.type === "text")?.text ?? "");
          const cost = creditCostLine(res.details);
          const text = cost ? `${baseText}\n${theme.fg("dim", cost)}` : baseText;
          return createClickableFileResult({
            text,
            absPath: d?.ok ? d.absPath : undefined,
            hint: "Click to open",
            theme,
            onOpen: opts.openFile,
            env: opts.env,
            platform: opts.platform,
            hasUI: (ctx as { hasUI?: boolean } | undefined)?.hasUI,
          });
        },
        async execute(_id, params, signal, _onUpdate, ctx) {
          const spend = await opts.spendCheck?.(ctx, "image-to-SVG conversion", signal);
          if (spend && !spend.ok) return fail(spend.text);
          const cwd = resolve((ctx as { cwd?: string } | undefined)?.cwd ?? opts.cwd ?? process.cwd());
          const loaded = loadLocalImage(cwd, params.path, opts.fs);
          if (!loaded.ok) return fail(loaded.text);

          const result = await mediaJobResult(async () =>
            callMediaJob({
              fetchImpl: opts.fetchImpl ?? fetch,
              baseUrl: opts.baseUrl,
              path: "/tools/svg",
              token: await opts.getToken(),
              body: {
                image_b64: loaded.data.toString("base64"),
                media_type: loaded.type,
                style: params.style ?? "precise",
                ...(params.max_tokens !== undefined ? { max_tokens: params.max_tokens } : {}),
              },
              signal,
            }), ERROR_TEXT);
          if (!result.ok) return fail(result.text);
          const { res } = result;

          const data = (await res.json().catch(() => null)) as {
            svg?: string;
            viewBox?: string | null;
            width?: string | null;
            height?: string | null;
            elapsed_ms?: number;
            cost_usd?: string;
          } | null;

          if (!data?.svg) return fail("The server returned an empty SVG response.");

          const dir = join(cwd, "svgs");
          await mkdir(dir, { recursive: true });
          const filename = `${slug(params.path)}-${randomBytes(3).toString("hex")}.svg`;
          const relPath = `svgs/${filename}`;
          const absPath = join(dir, filename);
          const fh = await open(absPath, "wx", 0o644);
          try {
            await fh.writeFile(data.svg, "utf8");
          } finally {
            await fh.close();
          }

          const { opened, note } = maybeOpenGeneratedFile(absPath, params.open, {
            env: opts.env,
            platform: opts.platform,
            hasUI: (ctx as { hasUI?: boolean } | undefined)?.hasUI,
            openFile: opts.openFile,
          });
          const openNote = note ? ` ${note}` : "";

          const dims = data.viewBox ? ` (viewBox="${data.viewBox}")` : "";
          return done(`Saved SVG to ${absPath}${dims} (${data.svg.length} bytes).${openNote}`, {
            ok: true,
            path: relPath,
            absPath,
            ...(opened !== undefined ? { opened } : {}),
            viewBox: data.viewBox ?? null,
            bytes: data.svg.length,
            elapsed_ms: data.elapsed_ms,
            cost_usd: data.cost_usd,
          });
        },
      });
    },
  };
}
