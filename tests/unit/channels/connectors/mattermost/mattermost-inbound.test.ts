/**
 * Pure-function tests for the inbound mapping path.
 *
 * Covers:
 * - `parsePostedFrame` accepts well-formed frames and rejects malformed ones.
 * - `projectToInboundEvent` builds `channel_id:root_id` for posts already in
 *   a native thread, and a bare `channel_id` (flat reply) for top-level
 *   posts (empty root_id), populates idempotencyKey/timestamp/raw, and drops
 *   self-echo when `post.user_id === selfUserId`.
 *
 * These tests do not touch fetch / WS / file system.
 */

import { describe, expect, it } from 'vitest';

import {
  parsePostedFrame,
  projectToInboundEvent,
  type ParsedPostedFrame,
} from '../../../../../src/channels/connectors/mattermost/mattermost-inbound.js';

const POST_BASE = {
  id: 'post-1',
  create_at: 1_700_000_000_000,
  user_id: 'user-a',
  channel_id: 'channel-x',
  root_id: '',
  message: 'hi',
};

function postedFrame(
  override: Partial<typeof POST_BASE> = {},
  envelope: Partial<{ channel_type: string; sender_name: string }> = {},
): unknown {
  return {
    event: 'posted',
    data: {
      post: JSON.stringify({ ...POST_BASE, ...override }),
      channel_type: envelope.channel_type ?? 'O',
      sender_name: envelope.sender_name ?? '@user-a-name',
    },
  };
}

describe('parsePostedFrame', () => {
  it('parses a well-formed posted frame', () => {
    const parsed = parsePostedFrame(postedFrame() as never);
    expect(parsed).not.toBeNull();
    expect(parsed!.post.id).toBe('post-1');
    expect(parsed!.channelType).toBe('O');
    expect(parsed!.senderName).toBe('@user-a-name');
  });

  it('returns null for non-posted events', () => {
    expect(parsePostedFrame({ event: 'hello', data: {} } as never)).toBeNull();
    expect(parsePostedFrame({ event: 'post_edited', data: { post: '{}' } } as never)).toBeNull();
  });

  it('returns null when post field is missing', () => {
    expect(parsePostedFrame({ event: 'posted', data: { channel_type: 'O' } } as never)).toBeNull();
  });

  it('returns null when post JSON is malformed', () => {
    expect(
      parsePostedFrame({ event: 'posted', data: { post: 'not-json', channel_type: 'O' } } as never),
    ).toBeNull();
  });

  it('returns null when channel_type is not O/P/D/G', () => {
    expect(parsePostedFrame(postedFrame({}, { channel_type: 'X' }) as never)).toBeNull();
  });

  it('returns null when required post fields are missing', () => {
    const bad = {
      event: 'posted',
      data: {
        post: JSON.stringify({ id: 'a', user_id: 'u', channel_id: 'c' /* message + create_at missing */ }),
        channel_type: 'O',
      },
    };
    expect(parsePostedFrame(bad as never)).toBeNull();
  });
});

describe('projectToInboundEvent', () => {
  function asParsed(post: typeof POST_BASE, envelope: Partial<{ channel_type: 'O' | 'P' | 'D' | 'G'; sender_name: string }> = {}): ParsedPostedFrame {
    return {
      post,
      channelType: envelope.channel_type ?? 'O',
      senderName: envelope.sender_name ?? '@user',
    };
  }

  it('builds externalThreadId = channel_id (flat) for top-level posts', () => {
    const event = projectToInboundEvent(asParsed(POST_BASE), {
      channelType: 'mattermost',
      channelName: 'mm-test',
      selfUserId: 'self-id',
    });
    expect(event).not.toBeNull();
    // Top-level posts key the whole channel/DM as one conversation and reply
    // flat (no `:` → no root_id), so the reply lands in the main feed even
    // when the server forces CollapsedThreads on.
    expect(event!.externalThreadId).toBe('channel-x');
  });

  it('builds externalThreadId = channel_id:root_id for thread replies', () => {
    const event = projectToInboundEvent(
      asParsed({ ...POST_BASE, id: 'post-2', root_id: 'post-1' }),
      { channelType: 'mattermost', channelName: 'mm-test', selfUserId: 'self-id' },
    );
    expect(event!.externalThreadId).toBe('channel-x:post-1');
    expect(event!.idempotencyKey).toBe('post-2');
  });

  it('populates idempotencyKey + timestamp + senderId + raw', () => {
    const event = projectToInboundEvent(asParsed(POST_BASE), {
      channelType: 'mattermost',
      channelName: 'mm-test',
      selfUserId: 'self-id',
    });
    expect(event!.idempotencyKey).toBe('post-1');
    expect(event!.timestamp).toBe(1_700_000_000_000);
    expect(event!.senderId).toBe('user-a');
    expect(event!.content).toBe('hi');
    expect(event!.raw).toEqual({
      post: POST_BASE,
      channelType: 'O',
      senderName: '@user',
    });
  });

  it('drops self-echo (post.user_id === selfUserId)', () => {
    const event = projectToInboundEvent(
      asParsed({ ...POST_BASE, user_id: 'self-id' }),
      { channelType: 'mattermost', channelName: 'mm-test', selfUserId: 'self-id' },
    );
    expect(event).toBeNull();
  });

  it('does not drop when selfUserId is undefined (pre-resolution)', () => {
    const event = projectToInboundEvent(
      asParsed({ ...POST_BASE, user_id: 'someone' }),
      { channelType: 'mattermost', channelName: 'mm-test', selfUserId: undefined },
    );
    expect(event).not.toBeNull();
  });
});
