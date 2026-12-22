// Build for `free-cli-pi-webui`: the server bin, the headless agent host and
// the React bundle. Kept separate from scripts/build.ts (the mirrored CLI
// build) so the two can evolve independently.
//
// Output:
//   dist/webui-server.js     the free-cli-pi-webui bin
//   dist/webui-agent.js      one child process per open chat
//   dist/webui/index.html    app shell
//   dist/webui/logo.svg
//   dist/webui/assets/app.js, app.css
import { chmodSync, copyFileSync, mkdirSync, rmSync } from "node:fs";

const EXTERNAL = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "@earendil-works/pi-ai"];

rmSync("dist/webui", { recursive: true, force: true });
mkdirSync("dist/webui/assets", { recursive: true });

async function build(label: string, options: Parameters<typeof Bun.build>[0]): Promise<void> {
  const result = await Bun.build(options);
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error(`${label} failed to build`);
  }
}

await build("webui server", {
  entrypoints: ["src/webui/bin.ts"],
  outdir: "dist",
  naming: "webui-server.js",
  target: "node",
  external: EXTERNAL,
  banner: "#!/usr/bin/env node",
});

await build("webui agent host", {
  entrypoints: ["src/webui/agent-host.ts"],
  outdir: "dist",
  naming: "webui-agent.js",
  target: "node",
  external: EXTERNAL,
  banner: "#!/usr/bin/env node",
});

await build("webui app", {
  entrypoints: ["webui/src/main.tsx"],
  outdir: "dist/webui/assets",
  naming: "app.[ext]",
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
});

copyFileSync("webui/index.html", "dist/webui/index.html");
copyFileSync("webui/logo.svg", "dist/webui/logo.svg");
chmodSync("dist/webui/index.html", 0o644);
chmodSync("dist/webui/logo.svg", 0o644);

if (process.platform !== "win32") {
  chmodSync("dist/webui-server.js", 0o755);
  chmodSync("dist/webui-agent.js", 0o755);
}
