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
      expect(seenBody.media_type).toBe("image/png");
      expect(seenBody.style).toBe("precise");

      const saved = readFileSync(join(dir, res.details.path), "utf8");
      expect(saved).toContain("<rect");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
