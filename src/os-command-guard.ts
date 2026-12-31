// High-impact local OS command guardrails. Normal developer workflows (git, npm, bun,
// pytest, cargo, docker ps/build/logs, local file edits) pass friction-free; destructive
// machine/device administration commands require explicit interactive confirmation and
// fail closed in non-interactive sessions.

export interface DestructiveOsCommandMatch {
  reason: string;
  matchedCommand: string;
}

const MAX_WRAPPER_DEPTH = 4;

/** Split a shell command into segments on unquoted `;`, `&&`, `||`, `|`, `&`, and newlines. */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && command[i + 1] === '"') {
        current += '\\"';
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      current += ch + (command[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\r" || ch === "\n" || ch === ";") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "&" || ch === "|") {
      const next = command[i + 1];
      if (current.trim()) segments.push(current.trim());
      current = "";
      if (next === ch) i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

/** Tokenize a single command segment, stripping outer quotes while preserving Windows backslashes. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && segment[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\") {
      current += ch + (segment[i + 1] ?? "");
      i++;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function commandBasename(token: string): string {
  const parts = token.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? token).toLowerCase();
}

function normalizeCommandName(token: string): string {
  return commandBasename(token).replace(/\.(?:exe|com|bat|cmd)$/, "");
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function skipFlagsWithValues(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < args.length) {
    const tok = args[i]!;
    if (tok === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (tok.startsWith("-")) {
      if (valueFlags.has(tok) && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    out.push(...args.slice(i));
    break;
  }
  return out;
}

function unwrapPrefixTokens(tokens: readonly string[]): string[] {
  let cur = [...tokens];
  for (let steps = 0; steps < 8 && cur.length > 0; steps++) {
    while (cur.length > 0 && ENV_ASSIGNMENT_RE.test(cur[0]!)) {
      cur.shift();
    }
    if (cur.length === 0) break;
    const head = normalizeCommandName(cur[0]!);
    if (head === "sudo" || head === "doas") {
      cur = skipFlagsWithValues(cur.slice(1), new Set(["-u", "-g", "-p", "-C", "-h", "-r", "-t", "-D"]));
      continue;
    }
    if (head === "env") {
      cur = skipFlagsWithValues(cur.slice(1), new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]));
      continue;
    }
    if (head === "command" || head === "exec" || head === "nohup" || head === "time") {
      cur = skipFlagsWithValues(cur.slice(1), head === "exec" ? new Set(["-a"]) : new Set());
      continue;
    }
    if (head === "nice") {
      const rest = skipFlagsWithValues(cur.slice(1), new Set(["-n", "--adjustment"]));
      if (rest[0] && /^-\d+$/.test(rest[0])) rest.shift();
      cur = rest;
      continue;
    }
    if (head === "ionice") {
      cur = skipFlagsWithValues(cur.slice(1), new Set(["-c", "-n", "-p", "-P", "-u"]));
      continue;
    }
    if (head === "timeout") {
      const rest = skipFlagsWithValues(cur.slice(1), new Set(["-k", "-s", "--kill-after", "--signal"]));
      if (rest.length > 1 && /^\d+(?:\.\d+)?[smhd]?$/.test(rest[0]!)) rest.shift();
      cur = rest;
      continue;
    }
    if (head === "wsl") {
      cur = skipFlagsWithValues(cur.slice(1), new Set(["-d", "--distribution", "-u", "--user", "--cd"]));
      continue;
    }
    break;
  }
  while (cur.length > 0 && ENV_ASSIGNMENT_RE.test(cur[0]!)) {
    cur.shift();
  }
  return cur;
}

const HELP_ONLY_FLAGS = new Set(["-h", "--help", "/?", "/help"]);

function isHelpOnly(args: readonly string[]): boolean {
  return args.length > 0 && args.every((a) => HELP_ONLY_FLAGS.has(a.toLowerCase()));
}

const DANGEROUS_RM_TARGETS = new Set([
  "/",
  "/*",
  "~",
  "~/",
  "~/*",
  "$home",
  "${home}",
  "$home/*",
  "${home}/*",
  "%userprofile%",
  "$env:userprofile",
  "c:",
  "c:/",
  "c:\\",
  "c:/*",
  "c:\\*",
  "/system",
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/var",
  "/boot",
  "/users",
  "/home",
  "/applications",
  "/library",
  "/opt",
  "c:\\windows",
  "c:/windows",
  "c:\\program files",
  "c:/program files",
]);

function normalizeRmTarget(arg: string): string {
  const lower = arg.toLowerCase();
  if (lower === "/" || lower === "c:\\" || lower === "c:/" || lower === "~/") return lower;
  if (/^\/+$/.test(lower)) return "/";
  return lower.replace(/[\\/]+$/, "");
}

function isRecursiveRm(args: readonly string[]): boolean {
  return args.some((a) => a === "--recursive" || /^-[^-]*r/i.test(a));
}

function isWindowsRecursiveDelete(args: readonly string[]): boolean {
  return args.some((a) => /^-r(?:ecurse)?$/i.test(a) || /^-[^-]*r/i.test(a) || /^\/s$/i.test(a));
}

function matchDocker(args: readonly string[]): DestructiveOsCommandMatch | undefined {
  const rest = skipFlagsWithValues(
    args,
    new Set(["-H", "--host", "-c", "--context", "--config", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"]),
  );
  const sub = rest[0]?.toLowerCase();
  const sub2 = rest[1]?.toLowerCase();
  if (sub === "system" && sub2 === "prune") {
    const flags = rest.slice(2).map((a) => a.toLowerCase());
    if (flags.some((f) => f === "-a" || f === "--all" || f === "--volumes" || /^-[^-]*a/.test(f))) {
      return {
        reason: "permanently deletes unused Docker images, containers, or volumes",
        matchedCommand: `docker ${rest.join(" ")}`,
      };
    }
  }
  if (sub === "volume" && sub2 === "prune") {
    return {
      reason: "permanently deletes unused Docker volumes",
      matchedCommand: `docker ${rest.join(" ")}`,
    };
  }
  return undefined;
}

function matchPm(args: readonly string[], viaAdb: boolean): DestructiveOsCommandMatch | undefined {
  const sub = args[0]?.toLowerCase();
  if (sub && ["disable-user", "disable", "uninstall", "clear", "hide"].includes(sub)) {
    return {
      reason: viaAdb
        ? "modifies or uninstalls an Android package via adb shell pm"
        : "disables or uninstalls an Android package",
      matchedCommand: `${viaAdb ? "adb shell pm" : "pm"} ${args.join(" ")}`.trim(),
    };
  }
  return undefined;
}

function matchAdb(args: readonly string[], depth: number): DestructiveOsCommandMatch | undefined {
  const rest = skipFlagsWithValues(args, new Set(["-s", "-t", "-H", "-P", "-L"]));
  const sub = rest[0]?.toLowerCase();
  const tail = rest.slice(1);
  if (sub === "uninstall") {
    return {
      reason: "uninstalls an Android package via adb",
      matchedCommand: `adb ${rest.join(" ")}`,
    };
  }
  if (sub === "reboot" && (tail[0]?.toLowerCase() === "bootloader" || tail[0]?.toLowerCase() === "recovery")) {
    return {
      reason: "reboots an Android device into bootloader or recovery",
      matchedCommand: `adb ${rest.join(" ")}`,
    };
  }
  if (sub === "shell" && tail.length > 0) {
    const innerScript = tail.length === 1 ? tail[0]! : tail.join(" ");
    const innerTokens = tail.length === 1 ? tokenizeSegment(tail[0]!) : tail;
    const head = innerTokens[0] ? normalizeCommandName(innerTokens[0]) : "";
    if (head === "pm") return matchPm(innerTokens.slice(1), true);
    if (head === "cmd" && innerTokens[1]?.toLowerCase() === "package") return matchPm(innerTokens.slice(2), true);
    return inspectCommand(innerScript, depth + 1);
  }
  return undefined;
}

function matchSegmentTokens(tokens: readonly string[], segment: string, depth: number): DestructiveOsCommandMatch | undefined {
  const clean = unwrapPrefixTokens(tokens);
  if (clean.length === 0) return undefined;

  const cmdName = normalizeCommandName(clean[0]!);
  const args = clean.slice(1);

  // Unwrap nested shell / interpreter invocations (`bash -c "..."`, `cmd /c ...`, `powershell -Command ...`).
  if (depth < MAX_WRAPPER_DEPTH) {
    if (cmdName === "sh" || cmdName === "bash" || cmdName === "zsh" || cmdName === "dash" || cmdName === "ash" || cmdName === "ksh") {
      const cIdx = args.findIndex((a) => a === "-c" || /^-[a-zA-Z]*c$/.test(a));
      if (cIdx !== -1 && args[cIdx + 1]) {
        return inspectCommand(args[cIdx + 1]!, depth + 1);
      }
    }
    if (cmdName === "cmd") {
      const cIdx = args.findIndex((a) => /^\/[ck]$/i.test(a));
      if (cIdx !== -1 && cIdx + 1 < args.length) {
        return inspectCommand(args.slice(cIdx + 1).join(" "), depth + 1);
      }
    }
    if (cmdName === "powershell" || cmdName === "pwsh") {
      const cIdx = args.findIndex((a) => /^-c(?:ommand)?$/i.test(a));
      if (cIdx !== -1 && cIdx + 1 < args.length) {
        return inspectCommand(args.slice(cIdx + 1).join(" "), depth + 1);
      }
    }
  }

  if (cmdName === "reg") {
    const sub = args[0]?.toLowerCase();
    if (sub === "delete" || sub === "add" || sub === "import" || sub === "restore") {
      return { reason: "modifies or deletes Windows Registry keys", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "regedit" && args.some((a) => /^\/s$/i.test(a) || /\.reg$/i.test(a))) {
    return { reason: "imports Windows Registry entries", matchedCommand: segment };
  }

  if (
    (cmdName === "remove-item" || cmdName === "remove-itemproperty" || cmdName === "set-itemproperty" || cmdName === "new-item") &&
    args.some((a) => /^(?:hklm|hkcu|hkcr|hku|hkcc|registry):/i.test(a))
  ) {
    return { reason: "modifies or deletes Windows Registry keys", matchedCommand: segment };
  }

  if (cmdName === "bcdedit") {
    if (!isHelpOnly(args) && args[0]?.toLowerCase() !== "/enum") {
      return { reason: "modifies Windows boot configuration (BCD)", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "bootrec" || cmdName === "bootsect") {
    if (!isHelpOnly(args)) {
      return { reason: "modifies master boot record or boot sector", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "diskpart") {
    return { reason: "runs diskpart disk partitioning utility", matchedCommand: segment };
  }

  if (cmdName === "fdisk" || cmdName === "parted" || cmdName === "gdisk" || cmdName === "sfdisk" || cmdName === "cfdisk" || cmdName === "wipefs") {
    const isReadOnlyList =
      args.some((a) => a === "-l" || a === "--list" || a === "--version" || a === "-v") ||
      (cmdName === "parted" && args.some((a) => a.toLowerCase() === "print"));
    if (!isHelpOnly(args) && !isReadOnlyList) {
      return { reason: "modifies or wipes disk partitions", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "diskutil") {
    const sub = args[0]?.toLowerCase();
    const sub2 = args[1]?.toLowerCase();
    if (
      (sub && ["erasedisk", "erasevolume", "partitiondisk", "zerodisk", "randomdisk", "secureerase"].includes(sub)) ||
      (sub === "apfs" && sub2 && ["deletecontainer", "deletevolume", "erasevolume"].includes(sub2))
    ) {
      return { reason: "erases or repartitions a disk or volume", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "clear-disk" || cmdName === "initialize-disk" || cmdName === "remove-partition" || cmdName === "format-volume") {
    return { reason: "modifies, formats, or wipes a disk or volume", matchedCommand: segment };
  }

  if (cmdName === "format") {
    if (
      args.some(
        (a) =>
          /^[a-z]:[\\/]?$/i.test(a) ||
          /^\/dev\//i.test(a) ||
          /^\/(?:fs|q|v|y|x|p|a|c)(?::|$)/i.test(a),
      )
    ) {
      return { reason: "formats a disk or drive, erasing its data", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "mkfs" || cmdName.startsWith("mkfs.") || cmdName === "mke2fs" || cmdName.startsWith("newfs_")) {
    if (!isHelpOnly(args)) {
      return { reason: "creates a filesystem and erases existing data on the target device", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "dd" && args.some((a) => /^of=\/dev\/(?!null$|zero$|stdout$|stderr$)/i.test(a))) {
    return { reason: "performs raw block-level disk write (dd)", matchedCommand: segment };
  }

  if (cmdName === "adb") return matchAdb(args, depth);
  if (cmdName === "pm") return matchPm(args, false);

  if (cmdName === "fastboot") {
    const sub = args[0]?.toLowerCase();
    if (sub && ["flash", "erase", "format", "oem", "flashing", "update"].includes(sub)) {
      return { reason: "flashes, erases, or unlocks an Android device via fastboot", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "docker") return matchDocker(args);

  if (cmdName === "iptables" || cmdName === "ip6tables") {
    if (args.some((a) => a === "-F" || a === "--flush" || a === "-X" || a === "--delete-chain")) {
      return { reason: "flushes or deletes host firewall rules", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "nft") {
    const lower = args.map((a) => a.toLowerCase());
    const idx = lower.indexOf("flush");
    if (idx !== -1 && lower[idx + 1] === "ruleset") {
      return { reason: "flushes host nftables firewall rules", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "ufw") {
    const sub = args[0]?.toLowerCase();
    if (sub === "reset" || sub === "disable") {
      return { reason: "resets or disables ufw firewall", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "pfctl" && args.some((a) => /^-[^-]*F/.test(a))) {
    return { reason: "flushes pf firewall rules", matchedCommand: segment };
  }

  if (cmdName === "netsh") {
    const joined = args.join(" ").toLowerCase();
    if ((joined.includes("advfirewall") && (joined.includes("state off") || joined.includes("reset"))) || joined.includes("int ip reset")) {
      return { reason: "disables or resets Windows firewall or network stack", matchedCommand: segment };
    }
    return undefined;
  }

  if (
    cmdName === "shutdown" ||
    cmdName === "reboot" ||
    cmdName === "poweroff" ||
    cmdName === "halt" ||
    cmdName === "stop-computer" ||
    cmdName === "restart-computer"
  ) {
    const skipPower =
      args.some((a) => a === "--help" || a === "/?" || a.toLowerCase() === "/help") ||
      (cmdName === "shutdown" && args.some((a) => a.toLowerCase() === "/a" || a === "-c"));
    if (!skipPower) {
      return { reason: "shuts down or reboots the local machine", matchedCommand: segment };
    }
    return undefined;
  }

  if (cmdName === "systemctl") {
    const sub = args[0]?.toLowerCase();
    if (sub && ["poweroff", "reboot", "halt", "kexec"].includes(sub)) {
      return { reason: "shuts down or reboots the local machine", matchedCommand: segment };
    }
    return undefined;
  }

  if ((cmdName === "init" || cmdName === "telinit") && (args[0] === "0" || args[0] === "6")) {
    return { reason: "shuts down or reboots the local machine", matchedCommand: segment };
  }

  if (cmdName === "rm" && isRecursiveRm(args)) {
    const targets = args.filter((a) => a && !a.startsWith("-"));
    if (targets.some((t) => DANGEROUS_RM_TARGETS.has(normalizeRmTarget(t)))) {
      return { reason: "recursively deletes system or home root files", matchedCommand: segment };
    }
  }

  if (
    (cmdName === "remove-item" || cmdName === "ri" || cmdName === "rd" || cmdName === "rmdir" || cmdName === "del") &&
    isWindowsRecursiveDelete(args)
  ) {
    const targets = args.filter((a) => a && !a.startsWith("-"));
    if (targets.some((t) => DANGEROUS_RM_TARGETS.has(normalizeRmTarget(t)))) {
      return { reason: "recursively deletes system or home root files", matchedCommand: segment };
    }
  }

  return undefined;
}

function inspectCommand(command: string, depth: number): DestructiveOsCommandMatch | undefined {
  if (!command.trim() || depth > MAX_WRAPPER_DEPTH) return undefined;
  for (const segment of splitShellSegments(command)) {
    const tokens = tokenizeSegment(segment);
    const match = matchSegmentTokens(tokens, segment, depth);
    if (match) return match;
  }
  return undefined;
}

/**
 * Returns a brief risk reason when a shell command performs a high-impact local OS or device
 * administration action (registry, boot, disk/partition, firewall, power, Android pm/adb,
 * docker system/volume prune, catastrophic root rm). Returns undefined for normal dev commands.
 */
export function destructiveOsCommandReason(command: string): DestructiveOsCommandMatch | undefined {
  if (!command || typeof command !== "string") return undefined;
  return inspectCommand(command, 0);
}
