import { z } from "zod";
import { HIVE_MAX_PROMPT_CHARS, HiveAuthFrameSchema, HiveEntrySchema } from "./hive";

// Remote wire contract (docs/plans/2026-11-12-telegram-remote-plan.md).
// A CLI session attaches to the server over /remote/ws so its owner can watch and steer it from
// Telegram. One zod union per direction, discriminated on `type`. Transcript entries reuse Hive's shape.

export const REMOTE_MAX_SESSIONS_PER_USER = 8;
export const REMOTE_MAX_TITLE_CHARS = 80;
export const REMOTE_MAX_COMMAND_CHARS = 2000;

const IdSchema = z.string().min(1).max(64);

export const RemoteChoiceSchema = z.enum(["once", "turn", "deny"]);
export type RemoteChoice = z.infer<typeof RemoteChoiceSchema>;

// ---- Session (CLI) -> server ----

export const RemoteSessionFrameSchema = z.discriminatedUnion("type", [
  HiveAuthFrameSchema,
  /** `reconnect`: the session is coming back after a drop by itself, so it must not displace another attached session. */
  z.object({ type: z.literal("hello"), session_id: IdSchema, title: z.string().max(REMOTE_MAX_TITLE_CHARS), reconnect: z.boolean().optional() }),
  z.object({ type: z.literal("entry"), entry: HiveEntrySchema }),
  z.object({ type: z.literal("busy"), settled: z.boolean() }),
  z.object({ type: z.literal("prompt_result"), prompt_id: IdSchema, accepted: z.boolean(), reason: z.string().max(100).optional() }),
  /** An approval request: the session wants to run `command` in a turn that was started remotely. */
  z.object({ type: z.literal("question"), id: IdSchema, text: z.string().max(500), command: z.string().max(REMOTE_MAX_COMMAND_CHARS) }),
  /** The question is no longer open (answered locally, timed out, or the turn ended). */
  z.object({ type: z.literal("question_closed"), id: IdSchema }),
]);
export type RemoteSessionFrame = z.infer<typeof RemoteSessionFrameSchema>;

// ---- Server -> session (CLI) ----

export const RemoteServerFrameSchema = z.discriminatedUnion("type", [
  /** Sent once after `hello`. `link_url` is present when the account has no Telegram link yet. */
  z.object({ type: z.literal("ready"), linked: z.boolean(), link_url: z.string().optional() }),
  z.object({ type: z.literal("prompt"), prompt_id: IdSchema, text: z.string().min(1).max(HIVE_MAX_PROMPT_CHARS) }),
  z.object({ type: z.literal("answer"), question_id: IdSchema, choice: RemoteChoiceSchema }),
  z.object({ type: z.literal("stop") }),
  z.object({ type: z.literal("error"), code: z.string() }),
  z.object({ type: z.literal("closed"), reason: z.string() }),
]);
export type RemoteServerFrame = z.infer<typeof RemoteServerFrameSchema>;

// ---- HTTP ----

/** POST /remote/link-code (session JWT). */
export const RemoteLinkCodeResponseSchema = z.object({ url: z.string(), expires_at: z.string() });
export type RemoteLinkCodeResponse = z.infer<typeof RemoteLinkCodeResponseSchema>;

/** GET /remote/link (session JWT). */
export const RemoteLinkStatusSchema = z.object({ linked: z.boolean() });
export type RemoteLinkStatus = z.infer<typeof RemoteLinkStatusSchema>;
