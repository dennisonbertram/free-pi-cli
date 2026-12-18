// Bin entry SHIM. This runs the Node-capability guard BEFORE any static import
// that would load undici.
//
// Why a shim and not a check inside main(): `run.ts` / `pi-launch.ts` do *value*
// imports from `@earendil-works/pi-coding-agent`, which loads undici@8.9.0 at
// module-load time. ES-module imports are hoisted, so on an old Node undici's own
// load crashes (e.g. `webidl.util.markAsUncloneable` on Node 20) — or, one notch
// newer, it loads fine but later crashes on `zlib.createZstdDecompress` — BEFORE
// any guard placed in main() could run. This bit us in 0.2.3, which put the guard
// in main() and so only caught the zstd window, not the older undici-load crash.
//
// This module imports ONLY `node:zlib` + `./node-check` (neither loads undici), so
// it evaluates cleanly on ANY Node. It checks zstd support, prints a friendly
// message and exits on failure, and only then dynamically imports the real CLI —
// which is when undici finally loads, on a runtime we've confirmed can handle it.
import * as zlib from "node:zlib";
import { zstdSupportError } from "./node-check";
import { brandProcessTitle } from "./resume-line";

brandProcessTitle();

const err = zstdSupportError(zlib, process.versions.node);
if (err) {
  console.error(err);
  process.exit(1);
}

// Fast path (#1913): bare --version / --help print without loading the main chunk (~2 s).
// Runs only AFTER the guard above. Anything else (extra args, other flags) goes to main().
const argv = process.argv.slice(2);
if (argv.length === 1 && ["--version", "-v", "--help", "-h", "help"].includes(argv[0] as string)) {
  const { HELP_TEXT, versionLine } = await import("./cli-text");
  console.log(argv[0] === "--version" || argv[0] === "-v" ? versionLine() : HELP_TEXT);
  process.exit(0);
}

// Guard passed: verify externalized SDK + openai entrypoints before loading ./main,
// so partial/corrupted npx or npm installs fail with actionable cache-clear guidance
// instead of an opaque ERR_MODULE_NOT_FOUND stack trace (#2770, #2240, #1957).
const { verifySdkInstall, formatBrokenInstallError, missingModuleDetail } = await import("./install-check");
const installErr = verifySdkInstall();
if (installErr) {
  console.error(installErr);
  process.exit(1);
}

// Guard passed: load the real CLI (this is where undici gets pulled in).
try {
  await import("./main");
} catch (loadErr) {
  const detail = missingModuleDetail(loadErr);
  if (detail) {
    console.error(formatBrokenInstallError(detail));
    process.exit(1);
  }
  throw loadErr;
}
