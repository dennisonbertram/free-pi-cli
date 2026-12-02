// A fake npm install laid out like a real one, for real-process relaunch tests:
//   POSIX:   <prefix>/bin/node            + <prefix>/lib/node_modules/npm/bin/npx-cli.js
//   Windows: <dir>\node.exe               + <dir>\node_modules\npm\bin\npx-cli.js
// The fake npx-cli.js records what it saw to $REC, touches the ready file and
// exits with $FAKE_EXIT.
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FAKE_NPX_CLI = `
const fs = require("fs");
const e = process.env;
fs.writeFileSync(e.REC, JSON.stringify({
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  nodeOptions: e.NODE_OPTIONS,
  nodePath: e.NODE_PATH,
  npmKeys: Object.keys(e).filter((k) => /^npm_/i.test(k)),
  path: e.PATH ?? e.Path,
  relaunchCwd: e.FREEPI_RELAUNCH_CWD,
  guard: e.FREEPI_AUTO_UPDATED,
  comspec: e.ComSpec ?? e.COMSPEC,
}));
fs.writeFileSync(e.FREEPI_RELAUNCH_READY, "");
process.exit(Number(e.FAKE_EXIT || 0));
`;

/** Returns the path to use as execPath. realNode is a real node binary (copied on Windows, symlinked on POSIX). */
export function installFakeNpm(root: string, realNode: string, win: boolean, npxCliSource = FAKE_NPX_CLI): string {
  const execPath = win ? join(root, "free pi node", "node.exe") : join(root, "prefix", "bin", "node");
  const npxCli = win
    ? join(dirname(execPath), "node_modules", "npm", "bin", "npx-cli.js")
    : join(dirname(dirname(execPath)), "lib", "node_modules", "npm", "bin", "npx-cli.js");
  mkdirSync(dirname(execPath), { recursive: true });
  mkdirSync(dirname(npxCli), { recursive: true });
  if (win) copyFileSync(realNode, execPath);
  else symlinkSync(realNode, execPath);
  writeFileSync(npxCli, npxCliSource);
  // A healthy npm package root also has package.json and lib/cli.js (relaunch checks both).
  const npmRoot = dirname(dirname(npxCli));
  mkdirSync(join(npmRoot, "lib"), { recursive: true });
  writeFileSync(join(npmRoot, "package.json"), "{}");
  writeFileSync(join(npmRoot, "lib", "cli.js"), "");
  return execPath;
}
