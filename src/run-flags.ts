export function userArgv(argv: readonly string[]): readonly string[] {
  // process.argv[0] is the runtime: node, node.exe, bun, with / or \\ separators.
  if (/(^|[\\/])(node|bun)(\.exe)?$/i.test(argv[0] ?? "")) return argv.slice(2);
  return argv;
}
