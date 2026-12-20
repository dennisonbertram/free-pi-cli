import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildRuntimeOptions } from "../src/pi-launch";

test("the CLI exposes one discoverable backend tool without publishing a skill library", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const { tools, resourceLoaderOptions } = buildRuntimeOptions({
    baseUrl: "https://api.test", agentDir: "/tmp/freepi-empty-skill-fixture", jwt: "synthetic",
  }, "test-remote-skills");
  expect(tools.filter(name => name === "find_skill")).toEqual(["find_skill"]);
  expect(resourceLoaderOptions.additionalSkillPaths ?? []).toEqual([]);
  expect(pkg.files.filter((entry: string) => entry.startsWith("skills"))).toEqual([]);
});
