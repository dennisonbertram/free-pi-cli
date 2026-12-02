// Credential patterns refused at upload: the single detector shared by the CLI publish check
// (packages/cli/src/sites/publish.ts, which redacts session text through the same code) and the
// server's sites MCP scan (apps/server/src/routes/sites.ts), so a secret a CLI publish refuses is
// a secret the MCP path refuses too. Keys, tokens and passwords only: emails and IPs are left
// alone. Runs everywhere (Bun, Node, browser, workerd): pure string and RegExp, no built-ins.
//
// Every pattern must stay LINEAR in the input length: these run on each file of an anonymous
// publish inside the request handler, so a pathological upload is an event-loop stall, not a
// slow log line. The publish paths also bound the work — each scanned text is capped at
// SECRET_SCAN_CAP bytes and the scan stops at the first hit.

/** Bytes of each file the publish scans inspect; both callers slice to this before detecting. */
export const SECRET_SCAN_CAP = 512 * 1024;

// A third tuple slot is a required literal: the engine does not prefilter inner literals, so
// without the gate the pattern pays its full scan even on text that cannot match.
const SECRET_PATTERNS: [string, RegExp, string?][] = [
  // A PEM body is base64, whitespace, and (inside JSON strings) escaped `\n` sequences — so a
  // structured character class covers it. The class CANNOT match '-', which is what keeps this
  // linear: the engine stops at the first dash of the END marker, checks the literal once, and
  // never rescans the tail. The previous lazy [\s\S] allowed the marker text itself inside the
  // body, so N repeated `-----BEGIN PRIVATE KEY` fragments cost N x input-length work.
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\sA-Za-z0-9+/=\\]{0,20000}-----END [A-Z ]*PRIVATE KEY-----/g],
  // The BEGIN marker also counts by itself when a body follows — an open fragment can still leak
  // key material even with the END marker trimmed away.
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\sA-Za-z0-9+/=\\]{20,20000}/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,255}/g],
  ["openrouter_key", /\bsk-or-v1-[A-Za-z0-9]{32,255}/g],
  ["api_key", /\bsk-[A-Za-z0-9_-]{20,255}/g],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ["stripe_secret", /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,255}/g],
  ["github_token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}/g],
  ["github_token", /\bgithub_pat_[A-Za-z0-9_]{22,255}/g],
  ["gitlab_token", /\bglpat-[A-Za-z0-9_-]{20,255}/g],
  ["aws_key_id", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{10,255}/g],
  // The boundary is a consumed char, not \b: '-' is a non-word char, so \beyJ made every
  // '-eyJ' inside one giant run a fresh candidate start (~750K starts x ~500 give-backs =
  // ~0.5s per 5 MB). Consuming the boundary lets the engine fail each position on one char.
  ["jwt", /(?:^|[^\w-])eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,1024}(?![A-Za-z0-9_-])/g],
  ["url_credentials", /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s\/:@]{0,100}:[^\s\/@]{3,200}@/gi, "://"],
  ["basic_auth", /\bBasic\s+[A-Za-z0-9+\/=]{8,}/g],
  ["hf_token", /\bhf_[A-Za-z0-9]{30,}/g],
  ["discord_webhook", /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/g],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,512}/gi],
];
// NAME=value, name: "value", "name": "value", 'name': 'value with spaces'. A quoted value is
// redacted whatever it contains; a bare value needs 8+ characters.
// The name must itself contain a secret-sounding word — the same set the old SECRET_NAME test
// applied — inlined here for two reasons:
//  - a match is then always a redaction, so the callback fires once per real secret instead of
//    once per `name:"value"` pair (dense non-secret pairs like k:"k:" no longer buy a callback
//    per match), and the recursion into non-secret quoted values disappears — a quoted value's
//    contents are scanned by this same regex as ordinary text anyway;
//  - the word must sit within 64 chars of either end of the name, so one long identifier run
//    cannot make the engine enumerate every split of it (the start position is already pinned
//    by the boundary char — each attempted match explores a bounded ~130-char window).
const ASSIGNMENT =
  /(?:^|[^A-Za-z0-9_.-])(["']?)([A-Za-z0-9_.-]{0,64}(?:api[_-]?key|secret|token|passwd|password|private[_-]?key|authorization)[A-Za-z0-9_.-]{0,64})\1?(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']{8,})/gi;

export function redactSecrets(text: string): string {
  let out = text;
  for (const [type, re, lit] of SECRET_PATTERNS) if (!lit || out.includes(lit)) out = out.replace(re, `[REDACTED:${type}]`);
  return out.replace(ASSIGNMENT, (m: string, _q: string, _name: string, _sep: string, value: string) => {
    const head = m.slice(0, m.length - value.length);
    const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
    return `${head}${q}[REDACTED:secret]${q}`;
  });
}

// Detection without building the redacted copy: non-global copies compiled from the same
// sources (the shared `g` regexes are stateful under .test()), stopping at the first hit.
// `i` is preserved — dropping it (a bare `new RegExp(re.source)` did) made detection disagree
// with redaction on the case-insensitive patterns.
const SECRET_TESTS = SECRET_PATTERNS.map(([, re, lit]) => ({ re: new RegExp(re.source, re.ignoreCase ? "i" : ""), lit }));
const ASSIGNMENT_TEST = new RegExp(ASSIGNMENT.source, "i");

/**
 * True when the text contains a credential (a known token format or a secret-like assignment).
 * Equivalent to `redactSecrets(text) !== text`, but cheap enough for the per-request publish
 * scan: no allocation, early exit on the first match.
 */
export function hasCredential(text: string): boolean {
  for (const { re, lit } of SECRET_TESTS) if ((!lit || text.includes(lit)) && re.test(text)) return true;
  return ASSIGNMENT_TEST.test(text);
}
