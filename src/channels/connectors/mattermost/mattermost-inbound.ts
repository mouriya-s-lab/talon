/**
 * Mattermost inbound event mapping (pure functions).
 *
 * Splits the WS `posted` frame into:
 * - Parse: turn the raw `{post: <json-string>, channel_type, ...}` payload
 *   into a typed `MattermostPost` + channel metadata.
 * - Self-echo filter: drop posts whose `user_id === selfUserId`.
 * - Project to `InboundEvent`: assemble the canonical talon event with
 *   thread mapping (`channel_id:root_id || post_id`).
 *
 * Kept pure so tests can drive them with synthetic frames without spinning
 * up a WS server. Triage (white-list / DM-only / mention) lands in #4.
 */

import type { InboundEvent } from '../../channel-types.js';
import type {
  MattermostChannelType,
  MattermostPost,
  MattermostWsFrame,
} from './mattermost-types.js';

/**
 * Parsed `posted` frame ready for downstream consumption.
 *
 * Mattermost serializes the `post` field as a JSON string inside the WS
 * payload, hence the parse step.
 */
export interface ParsedPostedFrame {
  readonly post: MattermostPost;
  readonly channelType: MattermostChannelType;
  readonly senderName: string;
}

/**
 * Attempt to parse a `posted` frame. Returns null if the event is not
 * `posted`, the post payload is malformed, or required fields are missing.
 */
export function parsePostedFrame(frame: MattermostWsFrame): ParsedPostedFrame | null {
  if (frame.event !== 'posted') return null;
  const data = frame.data as Record<string, unknown> | undefined;
  if (!data) return null;
  const postRaw = data['post'];
  if (typeof postRaw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(postRaw);
  } catch {
    return null;
  }
  if (!isPost(parsed)) return null;
  const channelType = data['channel_type'];
  if (!isChannelType(channelType)) return null;
  const senderName = typeof data['sender_name'] === 'string' ? data['sender_name'] : '';
  return { post: parsed, channelType, senderName };
}

/**
 * Build an `InboundEvent` from a parsed posted frame.
 *
 * Thread mapping:
 * - `externalThreadId = "{channel_id}:{root_id || post_id}"`
 *   so top-level posts seed a new thread keyed by their own id, and replies
 *   inherit the root.
 *
 * Self-echo filter:
 * - When `post.user_id === selfUserId`, returns null. The caller drops.
 */
export function projectToInboundEvent(
  parsed: ParsedPostedFrame,
  ctx: {
    channelType: string;
    channelName: string;
    selfUserId: string | undefined;
  },
): InboundEvent | null {
  if (ctx.selfUserId && parsed.post.user_id === ctx.selfUserId) {
    return null;
  }
  const root = parsed.post.root_id && parsed.post.root_id.length > 0
    ? parsed.post.root_id
    : parsed.post.id;
  return {
    channelType: ctx.channelType,
    channelName: ctx.channelName,
    externalThreadId: `${parsed.post.channel_id}:${root}`,
    senderId: parsed.post.user_id,
    idempotencyKey: parsed.post.id,
    content: parsed.post.message,
    timestamp: parsed.post.create_at,
    raw: { post: parsed.post, channelType: parsed.channelType, senderName: parsed.senderName },
  };
}

// ---------------------------------------------------------------------------
// Narrow-cast guards
// ---------------------------------------------------------------------------

function isChannelType(v: unknown): v is MattermostChannelType {
  return v === 'O' || v === 'P' || v === 'D' || v === 'G';
}

function isPost(v: unknown): v is MattermostPost {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o['id'] !== 'string') return false;
  if (typeof o['user_id'] !== 'string') return false;
  if (typeof o['channel_id'] !== 'string') return false;
  if (typeof o['message'] !== 'string') return false;
  if (typeof o['create_at'] !== 'number') return false;
  // Mattermost always sends root_id as a string (empty for top-level posts).
  if (typeof o['root_id'] !== 'string') return false;
  return true;
}
