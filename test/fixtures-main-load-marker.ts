// Preload for version-fast-path.test.ts: prints a marker to stderr if src/main.ts is ever loaded.
import { plugin } from "bun";
plugin({
  name: "main-load-marker",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]main\.ts$/ }, () => {
      console.error("MAIN_CHUNK_LOADED");
      process.exit(97);
    });
  },
});
