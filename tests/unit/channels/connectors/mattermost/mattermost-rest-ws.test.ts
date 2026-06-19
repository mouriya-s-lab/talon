/**
 * REST + WebSocket integration tests for the Mattermost connector.
 *
 * Verifies the wiring that lands in child `mouriya-s-lab/talon#3`:
 *
 *  - `start()` calls `GET /users/me` and caches `selfUserId`.
 *  - `start()` opens the WebSocket, completes `authentication_challenge`,
 *    then resolves.
 *  - WS `posted` frames flow through to the registered handler as
 *    `InboundEvent`s.
 *  - Self-echo (`post.user_id === selfUserId`) is dropped before reaching
 *    the handler.
 *  - WS auth failure during `start()` rejects the promise.
 *  - REST `getMe()` failure during `start()` rejects with `ChannelError`.
 *
 * Uses a tiny fake WebSocket (no real network) and a stubbed REST factory.
 */

import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';

import { MattermostConnector } from '../../../../../src/channels/connectors/mattermost/mattermost-connector.js';
import type { MattermostRestClient } from '../../../../../src/channels/connectors/mattermost/mattermost-rest.js';
import type { WsLike } from '../../../../../src/channels/connectors/mattermost/mattermost-ws.js';
import type { InboundEvent } from '../../../../../src/channels/channel-types.js';

const silentLogger = pino({ level: 'silent' });

// ---------------------------------------------------------------------------
// FakeWebSocket — tiny in-memory WS that records sends and emits frames
// ---------------------------------------------------------------------------

type AuthMode = 'ack' | 'fail' | 'silent';

class FakeWebSocket implements WsLike {
  readyState = 1;
  sentPayloads: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(public readonly url: string, public authMode: AuthMode = 'ack') {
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
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as Record<string, unknown>).action !== 'authentication_challenge'
    ) {
      return;
    }
    const seq = (parsed as Record<string, unknown>).seq;
    if (this.authMode === 'silent') return;
    queueMicrotask(() => {
      this.emit(
        'message',
        JSON.stringify(
          this.authMode === 'ack'
            ? { status: 'OK', seq_reply: seq }
            : { status: 'FAIL', seq_reply: seq, error: 'bad token' },
        ),
      );
    });
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.emit('close', code, Buffer.from(reason)));
  }

  terminate(): void {
    this.close(1006, 'terminated');
  }

  injectMessage(payload: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(payload));
  }

  private emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event) ?? [];
    for (const cb of list) cb(...args);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Harness {
  conn: MattermostConnector;
  fakeWs: FakeWebSocket;
  inboundEvents: InboundEvent[];
  restGetMeCalls: number;
}

function makeHarness(
  overrides: Partial<{
    selfUserId: string;
    selfUsername: string;
    restGetMeImpl: () => Promise<{ id: string; username: string }>;
    authMode: AuthMode;
    name: string;
  }> = {},
): Harness {
  const inboundEvents: InboundEvent[] = [];
  let fakeWs!: FakeWebSocket;
  let getMeCallCount = 0;

  const rest: MattermostRestClient = {
    getMe: async () => {
      getMeCallCount += 1;
      if (overrides.restGetMeImpl) return overrides.restGetMeImpl();
      return {
        id: overrides.selfUserId ?? 'self-id',
        username: overrides.selfUsername ?? 'agent',
      };
    },
    getChannel: () => Promise.reject(new Error('not used')),
    createPost: () => Promise.reject(new Error('not used')),
    uploadFiles: () => Promise.reject(new Error('not used')),
  };

  // The triage layer (added by child #4) defaults to "drop everything when
  // no flag is set". These tests focus on the REST + WS handshake and the
  // posted→InboundEvent path, not triage — so they whitelist the channel
  // POST_BASE uses to keep the path exercisable. Triage itself is covered
  // in mattermost-triage.test.ts + mattermost-send.test.ts.
  const conn = new MattermostConnector(
    {
      baseUrl: 'https://mm.example.com',
      token: 'pat-xxx',
      channels: ['channel-x'],
    },
    overrides.name ?? 'mm-test',
    silentLogger,
    {
      restFactory: () => rest,
      wsFactory: (url: string) => {
        fakeWs = new FakeWebSocket(url, overrides.authMode ?? 'ack');
        return fakeWs;
      },
    },
  );
  conn.onMessage((ev) => {
    inboundEvents.push(ev);
  });

  return {
    conn,
    get fakeWs(): FakeWebSocket {
      return fakeWs;
    },
    inboundEvents,
    get restGetMeCalls(): number {
      return getMeCallCount;
    },
  };
}

const POST_BASE = {
  id: 'post-1',
  create_at: 1_700_000_000_000,
  user_id: 'user-other',
  channel_id: 'channel-x',
  root_id: '',
  message: 'hello agent',
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MattermostConnector.start() — REST + WS handshake', () => {
  it('resolves once /users/me succeeds and WS auth_challenge is ACKed', async () => {
    const h = makeHarness();
    await h.conn.start();
    expect(h.conn.getSelfUserIdForTesting()).toBe('self-id');
    expect(h.restGetMeCalls).toBe(1);
    expect(h.fakeWs.url).toBe('wss://mm.example.com/api/v4/websocket');
    const challenges = h.fakeWs.sentPayloads.filter((p) => {
      try {
        return (JSON.parse(p) as { action?: string }).action === 'authentication_challenge';
      } catch {
        return false;
      }
    });
    expect(challenges.length).toBe(1);
    await h.conn.stop();
  });

  it('rejects when /users/me fails', async () => {
    const h = makeHarness({
      restGetMeImpl: () => Promise.reject(new Error('boom')),
    });
    await expect(h.conn.start()).rejects.toThrow(/users\/me failed/);
    expect(h.conn.getSelfUserIdForTesting()).toBeUndefined();
  });

  it('rejects when WS auth_challenge returns FAIL', async () => {
    const h = makeHarness({ authMode: 'fail', name: 'mm-fail' });
    await expect(h.conn.start()).rejects.toThrow(/status=FAIL|auth rejected/);
    expect(h.conn.getSelfUserIdForTesting()).toBeUndefined();
  });
});

describe('MattermostConnector — WS posted → InboundEvent', () => {
  it('emits an InboundEvent for each posted frame', async () => {
    const h = makeHarness();
    await h.conn.start();

    h.fakeWs.injectMessage({
      event: 'posted',
      data: {
        post: JSON.stringify(POST_BASE),
        channel_type: 'O',
        sender_name: '@user-other-name',
      },
    });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(h.inboundEvents.length).toBe(1);
    const event = h.inboundEvents[0];
    // Top-level post (empty root_id) → flat per-channel key (no `:`).
    expect(event.externalThreadId).toBe('channel-x');
    expect(event.senderId).toBe('user-other');
    expect(event.idempotencyKey).toBe('post-1');
    expect(event.content).toBe('hello agent');

    await h.conn.stop();
  });

  it('drops self-echo posts before the handler', async () => {
    const h = makeHarness();
    await h.conn.start();

    h.fakeWs.injectMessage({
      event: 'posted',
      data: {
        post: JSON.stringify({ ...POST_BASE, user_id: 'self-id', id: 'post-self' }),
        channel_type: 'O',
        sender_name: '@self',
      },
    });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(h.inboundEvents.length).toBe(0);

    h.fakeWs.injectMessage({
      event: 'posted',
      data: {
        post: JSON.stringify({ ...POST_BASE, user_id: 'user-other', id: 'post-other' }),
        channel_type: 'O',
        sender_name: '@other',
      },
    });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(h.inboundEvents.length).toBe(1);
    expect(h.inboundEvents[0].senderId).toBe('user-other');

    await h.conn.stop();
  });

  it('drops system_* posts (joins/leaves) before the handler', async () => {
    const h = makeHarness();
    await h.conn.start();

    h.fakeWs.injectMessage({
      event: 'posted',
      data: {
        post: JSON.stringify({
          ...POST_BASE,
          id: 'post-join',
          message: 'user-other joined the channel.',
          type: 'system_join_channel',
        }),
        channel_type: 'O',
        sender_name: '@other',
      },
    });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(h.inboundEvents.length).toBe(0);

    await h.conn.stop();
  });

  it('feedFrameForTesting routes through the same path', async () => {
    const h = makeHarness();
    await h.conn.start();
    const handler = vi.fn();
    h.conn.onMessage(handler);

    await h.conn.feedFrameForTesting({
      event: 'posted',
      data: {
        post: JSON.stringify({ ...POST_BASE, id: 'feed-1' }),
        channel_type: 'O',
        sender_name: '@x',
      },
    } as never);
    expect(handler).toHaveBeenCalledTimes(1);
    await h.conn.stop();
  });
});

describe('MattermostConnector lifecycle', () => {
  it('start() is idempotent', async () => {
    const h = makeHarness();
    await h.conn.start();
    await expect(h.conn.start()).resolves.toBeUndefined();
    expect(h.restGetMeCalls).toBe(1);
    await h.conn.stop();
  });

  it('stop() cleans up internal state', async () => {
    const h = makeHarness();
    await h.conn.start();
    await h.conn.stop();
    expect(h.conn.getSelfUserIdForTesting()).toBeUndefined();
    expect(h.conn.getAuthKindForTesting()).toBeUndefined();
  });

  it('send() rejects when called before start()', async () => {
    const { conn } = await (async (): Promise<{ conn: MattermostConnector }> => {
      const c = new MattermostConnector(
        { baseUrl: 'https://mm.example.com', token: 'pat-xxx' },
        'mm-test-pre-start',
        silentLogger,
      );
      return { conn: c };
    })();
    const r = await conn.send('channel-x:post-1', { body: 'hi' });
    expect(r.isErr()).toBe(true);
    expect(r._unsafeUnwrapErr().message).toMatch(/before start/);
  });
});
