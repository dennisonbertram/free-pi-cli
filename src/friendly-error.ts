/** Plain-sentence text for failed free-pi requests; never includes String(err) or response bodies. */
export type Audience = "user" | "model";

/** A thrown fetch error: timeout, or any network failure (fetch failed, ECONNREFUSED, ...). */
export function friendlyThrown(e: unknown): string {
  const name = e instanceof Error ? e.name : "";
  if (name === "TimeoutError") return "free-pi took too long to answer. Try again.";
  if (name === "AbortError") return "Cancelled.";
  if (name === "SyntaxError") return "free-pi sent an unexpected reply. Try again.";
  return "Couldn't reach free-pi — check your connection.";
}

/** A non-OK HTTP status. `message` is the server's text, used for any status but 401. */
export function friendlyStatus(status: number, audience: Audience = "user", message?: string): string {
  if (status === 401) {
    return audience === "model"
      ? "The user's free-pi sign-in has expired; tell them to run /login."
      : "Your free-pi sign-in has expired. Run /login.";
  }
  if (message?.trim()) return message.trim(); // e.g. global_cap 503 "Back in 720 min": keep the real wait
  if (status === 499) return audience === "model" ? "The request was interrupted before it finished." : "The request was interrupted before it finished. You can send your message again.";
  if (status >= 500) return `free-pi is having trouble right now (HTTP ${status}). Try again in a minute.`;
  return `free-pi could not complete the request (HTTP ${status}).`;
}
