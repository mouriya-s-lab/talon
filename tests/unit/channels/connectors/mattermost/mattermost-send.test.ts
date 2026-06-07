/**
 * `send()` and triage-integration tests for `MattermostConnector`.
 *
 * Covers child `mouriya-s-lab/talon#4`:
 *
 *  - `send()` decodes `channel_id:root_id`, posts via REST with `root_id`.
 *  - Attachments: two-step `POST /files` then `POST /posts` with file_ids.
 *  - `send()` rejects malformed externalThreadId with a `ChannelError`.
 *  - `send()` rejects when called before `start()`.
 *  - Inbound triage gating: with `channels` whitelist set, only matching
 *    posts surface; with `requireMention`, only `@<me>` surfaces.
 */

import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';

import { MattermostConnector } from '../../../../../src/channels/connectors/mattermost/mattermost-connector.js';
import type {
  MattermostRestClient,
  CreatePostInput,
  UploadFileInput,
} from '../../../../../src/channels/connectors/mattermost/mattermost-rest.js';
import type { WsLike } from '../../../../../src/channels/connectors/mattermost/mattermost-ws.js';
import type {
  Attachment,
  InboundEvent,
} from '../../../../../src/channels/channel-types.js';

const silentLogger = pino({ level: 'silent' });

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeWebSocket implements WsLike {
  readyState = 1;
  sentPayloads: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(public readonly url: string) {
    queueMicrotask(() => {
      this.emit('open');
      this.emit('message', JSON.stringify({ event: 'hello', data: {} }));
    });
  }
  on(event: string, cb: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }
  send(payload: string): void {
    this.sentPayloads.push(payload);
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>).action === 'authentication_challenge'
    ) {
      const seq = (parsed as Record<string, unknown>).seq;
      queueMicrotask(() => {
        this.emit('message', JSON.stringify({ status: 'OK', seq_reply: seq }));
      });
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.emit('close', 1000, Buffer.from('')));
  }
  terminate(): void {
    this.close();
  }
  injectMessage(payload: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(payload));
  }
  private emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event) ?? [];
    for (const cb of list) cb(...args);
  }
}

interface RestRecorder {
  createPostCalls: CreatePostInput[];
  uploadCalls: Array<{ channelId: string; files: readonly UploadFileInput[] }>;
}

function makeRest(
  selfUserId: string,
  selfUsername: string,
  uploadFileIds: readonly string[] = [],
): { client: MattermostRestClient; recorder: RestRecorder } {
  const recorder: RestRecorder = { createPostCalls: [], uploadCalls: [] };
  const client: MattermostRestClient = {
    getMe: () => Promise.resolve({ id: selfUserId, username: selfUsername }),
    getChannel: () => Promise.reject(new Error('not used')),
    createPost: (input) => {
      recorder.createPostCalls.push(input);
      return Promise.resolve({
        id: 'returned-post-id',
        create_at: 1_700_000_000_000,
        user_id: selfUserId,
        channel_id: input.channel_id,
        root_id: input.root_id ?? '',
        message: input.message,
        file_ids: input.file_ids,
      });
    },
    uploadFiles: (channelId, files) => {
      recorder.uploadCalls.push({ channelId, files });
      if (uploadFileIds.length === 0 && files.length > 0) {
        return Promise.resolve(files.map((_, i) => `uploaded-${i}`));
      }
      return Promise.resolve(uploadFileIds);
    },
  };
  return { client, recorder };
}

interface Harness {
  conn: MattermostConnector;
  ws: FakeWebSocket;
  rest: RestRecorder;
  inbound: InboundEvent[];
}

async function makeStartedHarness(
  cfg: Partial<{
    channels: string[];
    allowDirectMessages: boolean;
    requireMention: boolean;
    selfUserId: string;
    selfUsername: string;
    uploadFileIds: readonly string[];
  }> = {},
): Promise<Harness> {
  const inbound: InboundEvent[] = [];
  let fake!: FakeWebSocket;
  const { client, recorder } = makeRest(
    cfg.selfUserId ?? 'self-id',
    cfg.selfUsername ?? 'me',
    cfg.uploadFileIds ?? [],
  );
  const conn = new MattermostConnector(
    {
      baseUrl: 'https://mm.example.com',
      token: 'pat-xxx',
      channels: cfg.channels,
      allowDirectMessages: cfg.allowDirectMessages,
      requireMention: cfg.requireMention,
    },
    'mm-test',
    silentLogger,
    {
      restFactory: () => client,
      wsFactory: (url: string) => {
        fake = new FakeWebSocket(url);
        return fake;
      },
    },
  );
  conn.onMessage((e) => inbound.push(e));
  await conn.start();
  return { conn, ws: fake, rest: recorder, inbound };
}

const POST_BASE = {
  id: 'post-from-human',
  create_at: 1_700_000_000_000,
  user_id: 'human-user',
  channel_id: 'channel-x',
  root_id: '',
  message: 'hi agent',
};

function postedFrame(
  override: Partial<typeof POST_BASE> = {},
  envelope: Partial<{ channel_type: 'O' | 'P' | 'D' | 'G'; sender_name: string }> = {},
): Record<string, unknown> {
  return {
    event: 'posted',
    data: {
      post: JSON.stringify({ ...POST_BASE, ...override }),
      channel_type: envelope.channel_type ?? 'O',
      sender_name: envelope.sender_name ?? '@user',
    },
  };
}

// ---------------------------------------------------------------------------
// Tests — send()
// ---------------------------------------------------------------------------

describe('MattermostConnector.send()', () => {
  it('posts to channel_id with root_id parsed from externalThreadId', async () => {
    const h = await makeStartedHarness({ channels: ['channel-x'] });
    const r = await h.conn.send('channel-x:root-id-7', { body: 'hello' });
    expect(r.isOk()).toBe(true);
    expect(h.rest.createPostCalls.length).toBe(1);
    expect(h.rest.createPostCalls[0]).toEqual({
      channel_id: 'channel-x',
      message: 'hello',
      root_id: 'root-id-7',
      file_ids: undefined,
    });
    await h.conn.stop();
  });

  it('uploads attachments first, then references file_ids on the post', async () => {
    const h = await makeStartedHarness({
      channels: ['channel-x'],
      uploadFileIds: ['f-1', 'f-2'],
    });
    const attachments: Attachment[] = [
      { filename: 'a.png', mimeType: 'image/png', data: Buffer.from('a'), size: 1 },
      { filename: 'b.png', mimeType: 'image/png', data: Buffer.from('b'), size: 1 },
    ];
    const r = await h.conn.send('channel-x:r1', { body: 'with files', attachments });
    expect(r.isOk()).toBe(true);
    expect(h.rest.uploadCalls.length).toBe(1);
    expect(h.rest.uploadCalls[0].channelId).toBe('channel-x');
    expect(h.rest.uploadCalls[0].files.length).toBe(2);
    expect(h.rest.createPostCalls[0]).toEqual({
      channel_id: 'channel-x',
      message: 'with files',
      root_id: 'r1',
      file_ids: ['f-1', 'f-2'],
    });
    await h.conn.stop();
  });

  it('posts flat (no root_id) for a bare channel_id externalThreadId', async () => {
    const h = await makeStartedHarness({ channels: ['channel-x'] });
    const r = await h.conn.send('channel-x', { body: 'hello' });
    expect(r.isOk()).toBe(true);
    expect(h.rest.createPostCalls.length).toBe(1);
    expect(h.rest.createPostCalls[0]).toEqual({
      channel_id: 'channel-x',
      message: 'hello',
      root_id: undefined,
      file_ids: undefined,
    });
    await h.conn.stop();
  });

  it('rejects malformed externalThreadId (empty channel id)', async () => {
    const h = await makeStartedHarness({ channels: ['c'] });
    const r = await h.conn.send(':root-only', { body: 'x' });
    expect(r.isErr()).toBe(true);
    expect(r._unsafeUnwrapErr().message).toMatch(/malformed externalThreadId/);
    expect(h.rest.createPostCalls.length).toBe(0);
    await h.conn.stop();
  });

  it('rejects send() before start()', async () => {
    const conn = new MattermostConnector(
      { baseUrl: 'https://mm.example.com', token: 'pat' },
      'mm-test',
      silentLogger,
    );
    const r = await conn.send('c:r', { body: 'x' });
    expect(r.isErr()).toBe(true);
    expect(r._unsafeUnwrapErr().message).toMatch(/before start/);
  });

  it('rejects when REST createPost throws', async () => {
    const conn = new MattermostConnector(
      { baseUrl: 'https://mm.example.com', token: 'pat', channels: ['c'] },
      'mm-test',
      silentLogger,
      {
        restFactory: () => ({
          getMe: () => Promise.resolve({ id: 's', username: 'me' }),
          getChannel: () => Promise.reject(new Error('not used')),
          createPost: () => Promise.reject(new Error('boom')),
          uploadFiles: () => Promise.resolve([]),
        }),
        wsFactory: (url: string) => new FakeWebSocket(url),
      },
    );
    await conn.start();
    const r = await conn.send('c:r', { body: 'x' });
    expect(r.isErr()).toBe(true);
    expect(r._unsafeUnwrapErr().message).toMatch(/createPost failed/);
    await conn.stop();
  });

  it('escapes @username in body via format() before posting', async () => {
    const h = await makeStartedHarness({ channels: ['channel-x'] });
    const r = await h.conn.send('channel-x:r', { body: 'cc @bob here' });
    expect(r.isOk()).toBe(true);
    expect(h.rest.createPostCalls[0].message).toBe('cc `@bob` here');
    await h.conn.stop();
  });
});

// ---------------------------------------------------------------------------
// Tests — triage integration
// ---------------------------------------------------------------------------

describe('MattermostConnector — triage integration', () => {
  it('with channels whitelist only, matching posts surface', async () => {
    const h = await makeStartedHarness({ channels: ['channel-x'] });
    h.ws.injectMessage(postedFrame());
    await drain();
    expect(h.inbound.length).toBe(1);
    // Top-level human post (empty root_id) → flat per-channel key.
    expect(h.inbound[0].externalThreadId).toBe('channel-x');
    await h.conn.stop();
  });

  it('with channels whitelist only, non-matching posts drop', async () => {
    const h = await makeStartedHarness({ channels: ['some-other-channel'] });
    h.ws.injectMessage(postedFrame());
    await drain();
    expect(h.inbound.length).toBe(0);
    await h.conn.stop();
  });

  it('with allowDirectMessages only, DM posts surface but public ones drop', async () => {
    const h = await makeStartedHarness({ allowDirectMessages: true });
    h.ws.injectMessage(postedFrame({ id: 'dm-1', channel_id: 'd-1' }, { channel_type: 'D' }));
    h.ws.injectMessage(postedFrame({ id: 'pub-1' }, { channel_type: 'O' }));
    await drain();
    expect(h.inbound.map((e) => e.idempotencyKey)).toEqual(['dm-1']);
    await h.conn.stop();
  });

  it('with requireMention only, only @<me> surfaces', async () => {
    const h = await makeStartedHarness({ requireMention: true });
    h.ws.injectMessage(postedFrame({ id: 'no-mention', message: 'hi team' }));
    h.ws.injectMessage(postedFrame({ id: 'has-mention', message: 'cc @me please' }));
    await drain();
    expect(h.inbound.map((e) => e.idempotencyKey)).toEqual(['has-mention']);
    await h.conn.stop();
  });

  it('with no triage flag on, every post drops', async () => {
    const h = await makeStartedHarness();
    h.ws.injectMessage(postedFrame({ id: 'p1', message: '@me cc' }));
    h.ws.injectMessage(postedFrame({ id: 'p2', channel_id: 'd-1' }, { channel_type: 'D' }));
    await drain();
    expect(h.inbound.length).toBe(0);
    await h.conn.stop();
  });

  it('self-echo drops before triage runs (no triage log for own posts)', async () => {
    const h = await makeStartedHarness({ channels: ['channel-x'] });
    h.ws.injectMessage(
      postedFrame({ id: 'self-post', user_id: 'self-id' }, { channel_type: 'O' }),
    );
    await drain();
    expect(h.inbound.length).toBe(0);
    await h.conn.stop();
  });
});

// ---------------------------------------------------------------------------
// Tests — startup warn when triage all off
// ---------------------------------------------------------------------------

describe('MattermostConnector — startup warn when triage all off', () => {
  it('warns once when no triage flag is set', async () => {
    const warnSpy = vi.fn();
    const logger = pino({ level: 'silent' }, { write: () => undefined });
    // Replace `warn` on the logger child returned to the connector.
    const warningLogger = Object.assign(Object.create(logger), {
      warn: warnSpy,
      info: () => undefined,
      debug: () => undefined,
      error: () => undefined,
      child: () => warningLogger,
    });

    const conn = new MattermostConnector(
      { baseUrl: 'https://mm.example.com', token: 'pat-xxx' },
      'mm-warn',
      warningLogger as unknown as pino.Logger,
      {
        restFactory: () => ({
          getMe: () => Promise.resolve({ id: 's', username: 'me' }),
          getChannel: () => Promise.reject(new Error('not used')),
          createPost: () => Promise.reject(new Error('not used')),
          uploadFiles: () => Promise.resolve([]),
        }),
        wsFactory: (url: string) => new FakeWebSocket(url),
      },
    );
    await conn.start();
    const calls = warnSpy.mock.calls.flat().filter((arg) => typeof arg === 'string');
    expect(calls.some((s) => /triage flags all off/.test(s))).toBe(true);
    await conn.stop();
  });
});

async function drain(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}
