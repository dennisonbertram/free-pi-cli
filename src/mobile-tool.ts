// mobile_device: unified iOS Simulator (xcrun simctl + optional AXe) and Android Emulator (adb + uiautomator)
// tool for interactive mobile development. Accessibility-tree-first for exact element targeting + inline
// ImageCard screenshots in the terminal (and native image attachment for multimodal models).
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Text, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createImageCard, validateLocalImage } from "./image-card";
import {
  bootAndroidAvd,
  buttonAndroid,
  findAndroidBinary,
  installAndroid,
  isAdbAvailable,
  launchAndroid,
  listAndroidDevices,
  logsAndroid,
  openUrlAndroid,
  screenSizeAndroid,
  screenshotAndroid,
  swipeAndroid,
  tapAndroid,
  typeAndroid,
  uiTreeAndroid,
} from "./mobile/android-driver";
import {
  bootIosDevice,
  buttonIos,
  installIos,
  isAxeAvailable,
  isSimctlAvailable,
  launchIos,
  listIosDevices,
  logsIos,
  openUrlIos,
  screenshotIos,
  swipeIos,
  tapIos,
  typeIos,
  uiTreeIos,
  type ExecFileLike,
  type MobileDeviceInfo,
} from "./mobile/ios-driver";
import { formatUiTree, resolveUiTarget, type UiElement } from "./mobile/ui-tree";

export const MOBILE_DEVICE_TOOL_NAME = "mobile_device";
export const MOBILE_DEVICE_EXT_NAME = "free-pi-mobile-tool";

const SCREENSHOTS_REL_DIR = ".freepi/screenshots";

export const MOBILE_DEVICE_GUIDELINES = [
  "Use mobile_device for iOS Simulator (macOS) and Android Emulator development: status, boot, ui_tree, tap, swipe, type, button, screenshot, open_url, install, launch, and logs.",
  "Prefer ui_tree before tapping so you can target elements by numeric ref (e.g. tap { ref: 3 }) or label/id without guessing coordinates. Call screenshot to verify layout visually (multimodal models receive the image directly; text-only models can call look_at_image on the saved path).",
];

export interface CreateMobileDeviceToolOptions {
  cwd?: string;
  platform?: NodeJS.Platform;
  execImpl?: ExecFileLike;
}

async function ensureSafeScreenshotsDir(cwd: string): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
  const root = resolve(cwd);
  const freepiDir = join(root, ".freepi");
  const outDir = join(freepiDir, "screenshots");
  try {
    for (const d of [freepiDir, outDir]) {
      try {
        if (lstatSync(d).isSymbolicLink()) return { ok: false, reason: "symlink_not_allowed" };
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
          return { ok: false, reason: "stat_failed" };
        }
      }
    }
    await mkdir(outDir, { recursive: true });
    for (const d of [freepiDir, outDir]) {
      if (lstatSync(d).isSymbolicLink()) return { ok: false, reason: "symlink_not_allowed" };
    }
    const realRoot = realpathSync(root);
    const realOut = realpathSync(outDir);
    if (realOut !== join(realRoot, ".freepi", "screenshots")) return { ok: false, reason: "path_escape" };
    return { ok: true, dir: realOut };
  } catch {
    return { ok: false, reason: "mkdir_failed" };
  }
}

const done = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
const fail = (text: string) => done(text, { ok: false });

function directionToCoords(
  dir: "up" | "down" | "left" | "right",
  size: { width: number; height: number },
): { x1: number; y1: number; x2: number; y2: number } {
  const { width: w, height: h } = size;
  const cx = Math.round(w * 0.5);
  const cy = Math.round(h * 0.5);
  switch (dir) {
    case "up":
      return { x1: cx, y1: Math.round(h * 0.72), x2: cx, y2: Math.round(h * 0.28) };
    case "down":
      return { x1: cx, y1: Math.round(h * 0.28), x2: cx, y2: Math.round(h * 0.72) };
    case "left":
      return { x1: Math.round(w * 0.8), y1: cy, x2: Math.round(w * 0.2), y2: cy };
    case "right":
      return { x1: Math.round(w * 0.2), y1: cy, x2: Math.round(w * 0.8), y2: cy };
  }
}

export function createMobileDeviceToolExtension(opts: CreateMobileDeviceToolOptions = {}): InlineExtension {
  const lastTreeByDevice = new Map<string, UiElement[]>();

  return {
    name: MOBILE_DEVICE_EXT_NAME,
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: MOBILE_DEVICE_TOOL_NAME,
        label: "Mobile Device",
        description:
          "Inspect and control a local iOS Simulator (macOS) or Android Emulator/device: check status, boot, read compact accessibility UI tree, tap/swipe/type/button, capture inline screenshots, open deep links, install/launch apps, and read bounded logs.",
        promptSnippet: "Inspect and drive local iOS Simulator or Android Emulator (ui_tree, tap, swipe, type, screenshot, logs)",
        promptGuidelines: MOBILE_DEVICE_GUIDELINES,
        parameters: Type.Object({
          action: Type.Union([
            Type.Literal("status"),
            Type.Literal("boot"),
            Type.Literal("screenshot"),
            Type.Literal("ui_tree"),
            Type.Literal("tap"),
            Type.Literal("swipe"),
            Type.Literal("type"),
            Type.Literal("button"),
            Type.Literal("open_url"),
            Type.Literal("install"),
            Type.Literal("launch"),
            Type.Literal("logs"),
          ]),
          platform: Type.Optional(Type.Union([Type.Literal("ios"), Type.Literal("android")])),
          device: Type.Optional(Type.String({ description: "Optional simulator UDID, Android serial, or AVD name (auto-selected when 1 device is booted)" })),
          ref: Type.Optional(Type.Integer({ minimum: 1, description: "Element ref from the last ui_tree (for tap)" })),
          label: Type.Optional(Type.String({ description: "Element label substring from last ui_tree (for tap)" })),
          id: Type.Optional(Type.String({ description: "Element accessibility/resource id from last ui_tree (for tap)" })),
          x: Type.Optional(Type.Number({ description: "Logical X coordinate (for tap)" })),
          y: Type.Optional(Type.Number({ description: "Logical Y coordinate (for tap)" })),
          direction: Type.Optional(Type.Union([Type.Literal("up"), Type.Literal("down"), Type.Literal("left"), Type.Literal("right")])),
          x1: Type.Optional(Type.Number()),
          y1: Type.Optional(Type.Number()),
          x2: Type.Optional(Type.Number()),
          y2: Type.Optional(Type.Number()),
          duration_ms: Type.Optional(Type.Integer({ minimum: 50, maximum: 5000 })),
          text: Type.Optional(Type.String({ description: "Text to type (for action 'type')" })),
          button: Type.Optional(Type.Union([Type.Literal("home"), Type.Literal("back"), Type.Literal("lock"), Type.Literal("enter")])),
          url: Type.Optional(Type.String({ description: "URL or deep link (for open_url)" })),
          path: Type.Optional(Type.String({ description: "Path to .app bundle or .apk (for install)" })),
          app_id: Type.Optional(Type.String({ description: "Bundle ID / package name / process filter (for launch or logs)" })),
          lines: Type.Optional(Type.Integer({ minimum: 10, maximum: 200, description: "Number of log lines (default 60)" })),
          open_window: Type.Optional(Type.Boolean({ description: "When booting iOS simulator, also open Simulator.app window" })),
        }),
        async execute(_id, params, _signal, _onUpdate, ctx) {
          const cwd = resolve(opts.cwd ?? (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd());
          const hostPlatform = opts.platform ?? process.platform;
          const exec = opts.execImpl;
          const adbBin = findAndroidBinary("adb");
          const emulatorBin = findAndroidBinary("emulator");
          const modelInput = (ctx as { model?: { input?: readonly string[] } } | undefined)?.model?.input;
          const nativeVision = Array.isArray(modelInput) && modelInput.includes("image");

          const discover = async (): Promise<MobileDeviceInfo[]> => {
            const [ios, android] = await Promise.all([
              params.platform === "android" ? Promise.resolve([]) : listIosDevices(exec, hostPlatform),
              params.platform === "ios" ? Promise.resolve([]) : listAndroidDevices(exec, adbBin, emulatorBin),
            ]);
            return [...ios, ...android];
          };

          if (params.action === "status") {
            const [simctlOk, axeOk, adbOk, devices] = await Promise.all([
              isSimctlAvailable(exec, hostPlatform),
              isAxeAvailable(exec, hostPlatform),
              isAdbAvailable(exec, adbBin),
              discover(),
            ]);
            const booted = devices.filter((d) => d.state === "booted");
            const shutdown = devices.filter((d) => d.state === "shutdown").slice(0, 12);
            const lines = [
              `Capabilities: simctl=${simctlOk ? "yes" : "no"}, axe=${axeOk ? "yes" : "no (optional: brew install cameroncooke/axe/axe)"}, adb=${adbOk ? "yes" : "no"}`,
              booted.length > 0
                ? `Booted (${booted.length}):\n${booted.map((d) => `  - [${d.platform}] ${d.name} (${d.id})`).join("\n")}`
                : "Booted: none",
              shutdown.length > 0
                ? `Available to boot (showing ${shutdown.length}):\n${shutdown.map((d) => `  - [${d.platform}] ${d.name} (${d.id})${d.runtime ? ` · ${d.runtime}` : ""}`).join("\n")}`
                : "Available to boot: none",
            ];
            return done(lines.join("\n"), { ok: true, booted: booted.length, total: devices.length });
          }

          if (params.action === "boot") {
            const devices = await discover();
            const target = params.device
              ? devices.find((d) => d.id === params.device || d.avd === params.device || d.name.toLowerCase() === params.device!.toLowerCase())
              : devices.find((d) => d.state === "booted") ?? devices[0];
            if (!target) {
              return fail("No matching iOS simulator or Android AVD found. Run mobile_device with action 'status' to see available devices.");
            }
            if (target.state === "booted") {
              return done(`${target.name} (${target.id}) is already booted.`, { ok: true, device: target });
            }
            const res =
              target.platform === "ios"
                ? await bootIosDevice(target.id, { openSimulatorApp: params.open_window, exec })
                : await bootAndroidAvd(target.id, { exec, adbBin, emulatorBin });
            return res.ok ? done(res.message, { ok: true, device: target }) : fail(res.error);
          }

          // Resolve active booted device for all runtime actions.
          const devices = await discover();
          const booted = devices.filter((d) => d.state === "booted");
          let active: MobileDeviceInfo | undefined;
          if (params.device) {
            active = booted.find((d) => d.id === params.device || d.avd === params.device || d.name.toLowerCase() === params.device!.toLowerCase());
            if (!active) return fail(`Device '${params.device}' is not booted. Boot it first or run action 'status'.`);
          } else if (booted.length === 1) {
            active = booted[0];
          } else if (booted.length === 0) {
            const sample = devices.slice(0, 5).map((d) => `${d.name} (${d.id})`).join(", ");
            return fail(`No booted mobile simulator/emulator found.${sample ? ` Available to boot: ${sample}` : ""}`);
          } else {
            const list = booted.map((d) => `[${d.platform}] ${d.name} (${d.id})`).join(", ");
            return fail(`Multiple devices are booted (${list}). Pass 'platform' or 'device' to choose one.`);
          }

          if (params.action === "screenshot") {
            const safeDir = await ensureSafeScreenshotsDir(cwd);
            if (!safeDir.ok) return fail(`Refused to write screenshot (${safeDir.reason}).`);
            const fileName = `mobile-${active.platform}-${randomBytes(3).toString("hex")}.png`;
            const rel = `${SCREENSHOTS_REL_DIR}/${fileName}`;
            const absOut = join(safeDir.dir, fileName);
            const res =
              active.platform === "ios"
                ? await screenshotIos(active.id, absOut, exec)
                : await screenshotAndroid(active.id, absOut, exec, adbBin);
            if (!res.ok) return fail(res.error);
            const check = validateLocalImage(cwd, rel);
            if (!check.ok) return fail(`Captured mobile screenshot is not a valid PNG (${check.reason}).`);
            const text = nativeVision
              ? `Captured ${active.platform} screenshot from ${active.name} to ${rel} and attached it directly for native vision.`
              : `Captured ${active.platform} screenshot from ${active.name} to ${rel}. Use ui_tree for element refs or look_at_image on ${rel} for visual inspection.`;
            return nativeVision
              ? {
                  content: [
                    { type: "text" as const, text },
                    { type: "image" as const, data: check.data.toString("base64"), mimeType: check.mime },
                  ],
                  details: { ok: true, path: rel, device: active.id, platform: active.platform },
                }
              : done(text, { ok: true, path: rel, device: active.id, platform: active.platform });
          }

          if (params.action === "ui_tree") {
            const res =
              active.platform === "ios"
                ? await uiTreeIos(active.id, exec, hostPlatform)
                : await uiTreeAndroid(active.id, exec, adbBin);
            if (!res.ok) return fail(res.error);
            lastTreeByDevice.set(active.id, res.elements);
            return done(
              `UI tree for ${active.name} [${active.platform}] (${res.elements.length} elements):\n${formatUiTree(res.elements)}`,
              { ok: true, count: res.elements.length, device: active.id },
            );
          }

          if (params.action === "tap") {
            let x = params.x;
            let y = params.y;
            let matchedDesc = "";
            if (params.ref !== undefined || params.id || params.label) {
              const cached = lastTreeByDevice.get(active.id) ?? [];
              const hit = resolveUiTarget(cached, { ref: params.ref, id: params.id, label: params.label });
              if (!hit) {
                return fail("Target element not found in last ui_tree. Call mobile_device with action 'ui_tree' first.");
              }
              x = hit.x;
              y = hit.y;
              matchedDesc = ` (${hit.role}${hit.label ? ` "${hit.label}"` : ""})`;
            }
            if (!Number.isFinite(x) || !Number.isFinite(y)) {
              return fail("tap requires either ref/label/id (from ui_tree) or finite numeric x and y coordinates.");
            }
            const res =
              active.platform === "ios"
                ? await tapIos(active.id, x!, y!, exec, hostPlatform)
                : await tapAndroid(active.id, x!, y!, exec, adbBin);
            return res.ok
              ? done(`Tapped (${Math.round(x!)}, ${Math.round(y!)})${matchedDesc} on ${active.name}.`, { ok: true })
              : fail(res.error);
          }

          if (params.action === "swipe") {
            let coords: { x1: number; y1: number; x2: number; y2: number } | undefined;
            if (params.direction) {
              let size: { width: number; height: number };
              if (active.platform === "android") {
                size = await screenSizeAndroid(active.id, exec, adbBin);
              } else {
                const cached = lastTreeByDevice.get(active.id)?.[0];
                size =
                  cached && cached.width >= 200 && cached.height >= 200
                    ? { width: cached.width, height: cached.height }
                    : { width: 390, height: 844 };
              }
              coords = directionToCoords(params.direction, size);
            } else if (
              Number.isFinite(params.x1) &&
              Number.isFinite(params.y1) &&
              Number.isFinite(params.x2) &&
              Number.isFinite(params.y2)
            ) {
              coords = { x1: params.x1!, y1: params.y1!, x2: params.x2!, y2: params.y2! };
            }
            if (!coords) return fail("swipe requires either 'direction' (up/down/left/right) or x1, y1, x2, y2.");
            const res =
              active.platform === "ios"
                ? await swipeIos(active.id, { ...coords, durationMs: params.duration_ms }, exec, hostPlatform)
                : await swipeAndroid(active.id, { ...coords, durationMs: params.duration_ms }, exec, adbBin);
            return res.ok ? done(`Swiped on ${active.name}.`, { ok: true }) : fail(res.error);
          }

          if (params.action === "type") {
            if (!params.text) return fail("type requires non-empty 'text'.");
            const res =
              active.platform === "ios"
                ? await typeIos(active.id, params.text, exec, hostPlatform)
                : await typeAndroid(active.id, params.text, exec, adbBin);
            return res.ok ? done(`Typed text on ${active.name}.`, { ok: true }) : fail(res.error);
          }

          if (params.action === "button") {
            if (!params.button) return fail("button requires 'button' (home | back | lock | enter).");
            const res =
              active.platform === "ios"
                ? await buttonIos(active.id, params.button, exec, hostPlatform)
                : await buttonAndroid(active.id, params.button, exec, adbBin);
            return res.ok ? done(`Pressed ${params.button} on ${active.name}.`, { ok: true }) : fail(res.error);
          }

          if (params.action === "open_url") {
            if (!params.url) return fail("open_url requires 'url'.");
            const res =
              active.platform === "ios"
                ? await openUrlIos(active.id, params.url, exec)
                : await openUrlAndroid(active.id, params.url, exec, adbBin);
            return res.ok ? done(`Opened ${params.url} on ${active.name}.`, { ok: true }) : fail(res.error);
          }

          if (params.action === "install") {
            if (!params.path) return fail("install requires 'path' to an .app bundle or .apk file.");
            const absInstallPath = resolve(cwd, params.path);
            const res =
              active.platform === "ios"
                ? await installIos(active.id, absInstallPath, exec)
                : await installAndroid(active.id, absInstallPath, exec, adbBin);
            return res.ok ? done(`Installed ${params.path} on ${active.name}.`, { ok: true }) : fail(res.error);
          }

          if (params.action === "launch") {
            if (!params.app_id) return fail("launch requires 'app_id' (bundle ID or Android package name).");
            const res =
              active.platform === "ios"
                ? await launchIos(active.id, params.app_id, exec)
                : await launchAndroid(active.id, params.app_id, exec, adbBin);
            return res.ok ? done(`Launched ${params.app_id} on ${active.name}.`, { ok: true }) : fail(res.error);
          }

          // logs
          const res =
            active.platform === "ios"
              ? await logsIos(active.id, { processName: params.app_id, lines: params.lines, exec })
              : await logsAndroid(active.id, { filter: params.app_id, lines: params.lines, exec, adbBin });
          return res.ok ? done(res.logs, { ok: true }) : fail(res.error);
        },
        renderResult(res, _options, theme, ctx) {
          const d = res.details as { ok?: boolean; path?: string } | undefined;
          const text = res.content.find((c) => c.type === "text")?.text ?? "";
          const textBlock = new Text(theme.fg("toolOutput", text), 0, 0);
          let card: Component | undefined;
          if (d?.ok && d.path && ctx.showImages && getCapabilities().images) {
            const st = ctx.state as { path?: string; card?: Component };
            if (st.path !== d.path) {
              st.path = d.path;
              st.card = createImageCard({
                cwd: opts.cwd ?? ctx.cwd,
                path: d.path,
                showImages: ctx.showImages,
                theme,
              });
            }
            card = st.card;
          }
          return {
            card,
            render: (w: number) => (card ? [...textBlock.render(w), "", ...card.render(w)] : textBlock.render(w)),
            handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => card?.handleMouse?.(event),
            invalidate: () => {
              textBlock.invalidate();
              card?.invalidate();
            },
          };
        },
      });
    },
  };
}
