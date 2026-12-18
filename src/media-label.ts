export function sanitizeLabel(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}
