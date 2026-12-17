import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSvgToolExtension, SVG_TOOL_NAME } from "../src/svg-tool";

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

describe("image_to_svg CLI tool", () => {
  test("registers with exposure: 'deferred' and saves sanitized SVG under svgs/", async () => {
    const dir = mkdtempSync(join(tmpdir(), "freepi-svg-cli-"));
    try {
      writeFileSync(join(dir, "logo.png"), TINY_PNG);

      let registered: any = null;
      const fakePi = {
        registerTool(def: any) {
          registered = def;
        },
      } as any;

      let seenBody: any = null;
      const ext = createSvgToolExtension({
        baseUrl: "https://api.freepi.test",
        getToken: () => "jwt-test",
        cwd: dir,
        fetchImpl: (async (url, init) => {
          expect(String(url)).toBe("https://api.freepi.test/tools/svg/jobs?wait=20");
          seenBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response(
            JSON.stringify({
              svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100"/></svg>',
              viewBox: "0 0 100 100",
              elapsed_ms: 4200,
              cost_usd: "0.002710",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      });

      (typeof ext === "function" ? ext : ext.factory)(fakePi);
      expect(registered).not.toBeNull();
      expect(registered.name).toBe(SVG_TOOL_NAME);
      expect(registered.exposure).toBe("deferred");
      expect(registered.defaultActive).toBe(false);

      const res = await registered.execute("call-1", { path: "logo.png", style: "precise" }, undefined);
      expect(res.details.ok).toBe(true);
      expect(res.details.path).toMatch(/^svgs\/logo-[0-9a-f]{6}\.svg$/);
      expect(res.details.absPath).toBe(join(dir, res.details.path));
      expect(res.content[0].text).toContain(res.details.absPath);
      expect(seenBody.media_type).toBe("image/png");
      expect(seenBody.style).toBe("precise");

      const saved = readFileSync(join(dir, res.details.path), "utf8");
      expect(saved).toContain("<rect");
      expect(registered.promptGuidelines.join(" ")).toContain("viewBox");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("open=true opens locally when supported and skips gracefully in headless/SSH sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "freepi-svg-open-"));
    try {
      writeFileSync(join(dir, "logo.png"), TINY_PNG);
      const make = (env: NodeJS.ProcessEnv, opened: string[]) => {
        let registered: any = null;
        const ext = createSvgToolExtension({
          baseUrl: "https://api.freepi.test",
          getToken: () => "jwt-test",
          cwd: dir,
          env,
          platform: "darwin",
          openFile: (p) => { opened.push(p); return true; },
          fetchImpl: (async () =>
            new Response(JSON.stringify({ svg: "<svg viewBox=\"0 0 10 10\"/>", viewBox: "0 0 10 10" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })) as unknown as typeof fetch,
        });
        (typeof ext === "function" ? ext : ext.factory)({ registerTool: (def: any) => { registered = def; } } as any);
        return registered;
      };

      const openedLocal: string[] = [];
      const localTool = make({ DISPLAY: ":0" }, openedLocal);
      const rLocal = await localTool.execute("1", { path: "logo.png", open: true }, undefined, undefined, { hasUI: true });
      expect(rLocal.details.opened).toBe(true);
      expect(openedLocal).toEqual([rLocal.details.absPath]);

      const openedHeadless: string[] = [];
      const headlessTool = make({ CI: "1" }, openedHeadless);
      const rHeadless = await headlessTool.execute("2", { path: "logo.png", open: true }, undefined, undefined, { hasUI: false });
      expect(rHeadless.details.opened).toBe(false);
      expect(openedHeadless).toEqual([]);
      expect(rHeadless.content[0].text).toContain("Skipped opening");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
