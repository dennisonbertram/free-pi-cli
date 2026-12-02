// The server's completions gate and CLI startup check share this comparator. The browser plugin module keeps matching
// behavior, with its comparator covered by parity tests against these server results.

/** Compares X.Y.Z versions, including SemVer prerelease precedence. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  // Keep the established numeric-core behavior for existing non-SemVer callers
  // unless a prerelease is present. The version gate needs real prerelease
  // ordering; desktop/web continue to strip their suffix before reaching here.
  if (a.includes("-") || b.includes("-") || a.includes("+") || b.includes("+")) return comparePrereleaseVersions(a, b);
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  if (pa.length < 3 || pb.length < 3) return null;
  for (let i = 0; i < 3; i++) {
    if (Number.isNaN(pa[i]) || Number.isNaN(pb[i])) return null;
    if (pa[i]! < pb[i]!) return -1;
    if (pa[i]! > pb[i]!) return 1;
  }
  return 0;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function comparePrereleaseVersions(a: string, b: string): -1 | 0 | 1 | null {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const left = pa[i]!.replace(/^0+(?=\d)/, "");
    const right = pb[i]!.replace(/^0+(?=\d)/, "");
    const order = compareNumericIdentifiers(left, right);
    if (order !== 0) return order;
  }
  const leftPre = pa[4]?.split(".");
  const rightPre = pb[4]?.split(".");
  if (!leftPre && !rightPre) return 0;
  if (!leftPre) return 1;
  if (!rightPre) return -1;
  for (let i = 0; i < Math.max(leftPre.length, rightPre.length); i++) {
    const left = leftPre[i];
    const right = rightPre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return compareNumericIdentifiers(left, right);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

function compareNumericIdentifiers(a: string, b: string): -1 | 0 | 1 {
  const left = a.replace(/^0+(?=\d)/, "");
  const right = b.replace(/^0+(?=\d)/, "");
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}
