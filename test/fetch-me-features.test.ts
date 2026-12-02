import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchMe } from "../src/auth-flow";

async function seenHeader(env: Record<string, string | undefined>, config?: string): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "fme-"));
  const configPath = join(dir, "config.json");
  if (config !== undefined) writeFileSync(configPath, config);
  let seen: string | null = "unset";
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      seen = req.headers.get("x-freepi-features");
      return Response.json({});
    },
  });
  try {
    await fetchMe(`http://127.0.0.1:${server.port}`, "jwt", { env, configPath });
    return seen;
  } finally {
    server.stop(true);
  }
}

test("fetchMe declares choice-prompts support", async () => {
  expect(await seenHeader({})).toBe("choice-prompts");
  expect(await seenHeader({}, '{"choicePrompts":true}')).toBe("choice-prompts");
});

test("fetchMe omits the header when FREEPI_NO_CHOICE=1", async () => {
  expect(await seenHeader({ FREEPI_NO_CHOICE: "1" })).toBeNull();
});

test("fetchMe omits the header when config has choicePrompts:false", async () => {
  expect(await seenHeader({}, '{"choicePrompts":false}')).toBeNull();
});
