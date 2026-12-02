import { z } from "zod";
import { AdCreativeSchema } from "./api";

// Hive mode wire contract.
// One zod union per direction, discriminated on `type`. The server parses what
// it receives (guest frames, host frames); the CLI and the web room import the
// same schemas to parse what the server sends them.

export const HIVE_MAX_CHAT_CHARS = 2048;
export const HIVE_MAX_PROMPT_CHARS = 8192;
export const HIVE_MAX_ASSISTANT_CHARS = 4096;
export const HIVE_TRANSCRIPT_LIMIT = 200;
export const HIVE_MAX_FRAME_BYTES = 64 * 1024;
/** `driver` is the literal "host" or a guest connection id. */
const DriverSchema = z.string().min(1).max(64);

/** Transcript entry. Tool entries carry the tool name and outcome only: never arguments or results. */
export const HiveEntrySchema = z.discriminatedUnion("kind", [
  // `handle` is stamped by the server from the verified identity; whatever the sender puts there is ignored.
  z.object({ kind: z.literal("prompt"), handle: z.string().max(64).optional(), text: z.string().max(HIVE_MAX_PROMPT_CHARS) }),
  z.object({ kind: z.literal("assistant"), text: z.string().max(HIVE_MAX_ASSISTANT_CHARS) }),
  z.object({ kind: z.literal("tool"), name: z.string().max(128), is_error: z.boolean() }),
  z.object({ kind: z.literal("blocked"), name: z.string().max(128), reason: z.string().max(500) }),
  z.object({ kind: z.literal("settled") }),
]);
export type HiveEntry = z.infer<typeof HiveEntrySchema>;

export const HiveMemberSchema = z.object({
  conn_id: z.string(),
  provider_id: z.string(),
  handle: z.string(),
});
export type HiveMember = z.infer<typeof HiveMemberSchema>;

// ---- Both directions: the first frame on every socket ----

export const HiveAuthFrameSchema = z.object({ type: z.literal("auth"), token: z.string().min(1).max(4096) });

// ---- Guest -> server ----

export const HiveGuestFrameSchema = z.discriminatedUnion("type", [
  HiveAuthFrameSchema,
  z.object({ type: z.literal("chat"), text: z.string().min(1).max(HIVE_MAX_CHAT_CHARS) }),
  z.object({ type: z.literal("prompt"), text: z.string().min(1).max(HIVE_MAX_PROMPT_CHARS) }),
  z.object({ type: z.literal("request_control") }),
  z.object({ type: z.literal("release_control") }),
  z.object({ type: z.literal("ad_shown"), click_token: z.string().min(1).max(100) }),
]);
export type HiveGuestFrame = z.infer<typeof HiveGuestFrameSchema>;

// ---- Host -> server ----

export const HiveHostFrameSchema = z.discriminatedUnion("type", [
  HiveAuthFrameSchema,
  z.object({ type: z.literal("entry"), entry: HiveEntrySchema }),
  z.object({ type: z.literal("busy"), settled: z.boolean() }),
  z.object({
    type: z.literal("prompt_result"),
    prompt_id: z.string(),
    revision: z.number().int(),
    accepted: z.boolean(),
    reason: z.string().max(100).optional(),
  }),
  z.object({ type: z.literal("control_result"), request_id: z.string(), revision: z.number().int(), granted: z.boolean() }),
  z.object({ type: z.literal("set_driver"), driver: DriverSchema, revision: z.number().int() }),
  z.object({ type: z.literal("kick"), provider_id: z.string().max(64) }),
  z.object({ type: z.literal("end") }),
]);
export type HiveHostFrame = z.infer<typeof HiveHostFrameSchema>;

// ---- Server -> guest / host ----

const StateSchema = z.object({
  type: z.literal("state"),
  room_id: z.string(),
  host_handle: z.string(),
  /** The receiving connection's own id (guests compare it with `driver`); "host" for the host. */
  conn_id: z.string(),
  members: z.array(HiveMemberSchema),
  driver: DriverSchema,
  revision: z.number().int(),
  settled: z.boolean(),
  pending_prompt_id: z.string().optional(),
  transcript: z.array(HiveEntrySchema),
});
const ErrorSchema = z.object({ type: z.literal("error"), code: z.string() });
const ClosedSchema = z.object({ type: z.literal("closed"), reason: z.string() });
const MembersSchema = z.object({ type: z.literal("members"), members: z.array(HiveMemberSchema) });
const DriverUpdateSchema = z.object({ type: z.literal("driver"), driver: DriverSchema, revision: z.number().int() });

export const HiveServerToGuestSchema = z.discriminatedUnion("type", [
  StateSchema,
  z.object({ type: z.literal("entry"), entry: HiveEntrySchema }),
  z.object({ type: z.literal("chat"), handle: z.string(), text: z.string() }),
  MembersSchema,
  DriverUpdateSchema,
  z.object({ type: z.literal("busy"), settled: z.boolean() }),
  z.object({ type: z.literal("prompt_result"), prompt_id: z.string(), accepted: z.boolean(), reason: z.string().optional() }),
  z.object({ type: z.literal("control_result"), request_id: z.string(), granted: z.boolean() }),
  z.object({
    type: z.literal("ad"),
    ad_id: z.string(),
    click_token: z.string(),
    creative: AdCreativeSchema,
    click_url: z.string(),
  }),
  ErrorSchema,
  ClosedSchema,
]);
export type HiveServerToGuest = z.infer<typeof HiveServerToGuestSchema>;

export const HiveServerToHostSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("room"), id: z.string(), url: z.string() }),
  StateSchema,
  DriverUpdateSchema,
  z.object({
    type: z.literal("prompt"),
    prompt_id: z.string(),
    provider_id: z.string(),
    handle: z.string(),
    text: z.string(),
    revision: z.number().int(),
  }),
  z.object({
    type: z.literal("control_requested"),
    request_id: z.string(),
    conn_id: z.string(),
    provider_id: z.string(),
    handle: z.string(),
    revision: z.number().int(),
  }),
  MembersSchema,
  ErrorSchema,
  ClosedSchema,
]);
export type HiveServerToHost = z.infer<typeof HiveServerToHostSchema>;

// ---- HTTP: POST /hive/classify (host session JWT) ----

export const HiveClassifyRequestSchema = z.object({
  tool: z.enum(["bash", "write", "edit"]),
  input: z.record(z.string(), z.unknown()),
});
export type HiveClassifyRequest = z.infer<typeof HiveClassifyRequestSchema>;

export const HiveClassifyResponseSchema = z.object({
  decision: z.enum(["allow", "ask"]),
  reason: z.string(),
});
export type HiveClassifyResponse = z.infer<typeof HiveClassifyResponseSchema>;
