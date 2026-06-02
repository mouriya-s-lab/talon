/**
 * WebSocket reconnect / backoff tests for the Mattermost connector.
 *
 * Drives the `MattermostWsClient` directly with a fake WS that fails auth.
 * Verifies:
 *
 * - Initial connect attempt → fail → schedule reconnect with current backoff.
 * - Each failed reconnect cycle doubles backoff up to the configured cap.
 * - `stop()` aborts any pending reconnect timer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';

import {
  MattermostWsClient,
  type WsLike,
  type WsFactory,
} from '../../../../../src/channels/connectors/mattermost/mattermost-ws.js';

const silentLogger = pino({ level: 'silent' });

type AuthMode = 'ack' | 'fail';

class FakeSocket implements WsLike {
  readyState = 1;
  sentPayloads: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(public readonly url: string, public authMode: AuthMode) {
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

  private emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event) ?? [];
    for (const cb of list) cb(...args);
  }
}

/**
 * Drain pending microtasks N times. Auth-challenge → FAIL ack → terminate →
 * close handler → scheduleReconnect chain is multi-tick; six drains is
 * enough for one cycle in practice.
 */
async function drain(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

describe('MattermostWsClient backoff', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('doubles backoff after consecutive failed reconnect cycles, caps at max', async () => {
    const sockets: FakeSocket[] = [];
    const wsFactory: WsFactory = (url) => {
      const s = new FakeSocket(url, 'fail'); // every socket fails auth
      sockets.push(s);
      return s;
    };
    const client = new MattermostWsClient({
      wsUrl: 'wss://mm.example.com/api/v4/websocket',
      auth: { kind: 'pat', token: 'pat-xxx' },
      logger: silentLogger,
      channelName: 'mm-test',
      onFrame: () => undefined,
      wsFactory,
      heartbeatIntervalMs: 0,
      initialBackoffMs: 100,
      maxBackoffMs: 800,
    });

    // start() rejects on first auth FAIL.
    const startP = client.start().catch(() => undefined);
    await drain();
    await startP;
    expect(client.getConnectAttemptsForTesting()).toBe(1);
    // Backoff stays at initial until the timer callback fires.
    expect(client.getCurrentBackoffMsForTesting()).toBe(100);

    // Advance through reconnect cycles. After each timer fires, backoffMs *= 2.
    // Drain microtasks between to settle close/reschedule chain.
    await vi.advanceTimersByTimeAsync(100);
    await drain();
    expect(client.getConnectAttemptsForTesting()).toBe(2);
    expect(client.getCurrentBackoffMsForTesting()).toBe(200);

    await vi.advanceTimersByTimeAsync(200);
    await drain();
    expect(client.getConnectAttemptsForTesting()).toBe(3);
    expect(client.getCurrentBackoffMsForTesting()).toBe(400);

    await vi.advanceTimersByTimeAsync(400);
    await drain();
    expect(client.getConnectAttemptsForTesting()).toBe(4);
    expect(client.getCurrentBackoffMsForTesting()).toBe(800);

    // Next cycle should cap at 800 not 1600.
    await vi.advanceTimersByTimeAsync(800);
    await drain();
    expect(client.getConnectAttemptsForTesting()).toBe(5);
    expect(client.getCurrentBackoffMsForTesting()).toBe(800);

    client.stop();
  });

  it('stop() cancels any pending reconnect timer', async () => {
    const sockets: FakeSocket[] = [];
    const wsFactory: WsFactory = (url) => {
      const s = new FakeSocket(url, 'fail');
      sockets.push(s);
      return s;
    };
    const client = new MattermostWsClient({
      wsUrl: 'wss://mm.example.com/api/v4/websocket',
      auth: { kind: 'pat', token: 'pat-xxx' },
      logger: silentLogger,
      channelName: 'mm-test',
      onFrame: () => undefined,
      wsFactory,
      heartbeatIntervalMs: 0,
      initialBackoffMs: 500,
      maxBackoffMs: 5_000,
    });
    const startP = client.start().catch(() => undefined);
    await drain();
    await startP;
    const attemptsBefore = client.getConnectAttemptsForTesting();

    client.stop();
    await vi.advanceTimersByTimeAsync(1_500);
    await drain();
    expect(client.getConnectAttemptsForTesting()).toBe(attemptsBefore);
  });

  it('resets backoff after a successful auth following failures', async () => {
    let nextAuthMode: AuthMode = 'fail';
    const wsFactory: WsFactory = (url) => {
      const s = new FakeSocket(url, nextAuthMode);
      return s;
    };
    const client = new MattermostWsClient({
      wsUrl: 'wss://mm.example.com/api/v4/websocket',
      auth: { kind: 'pat', token: 'pat-xxx' },
      logger: silentLogger,
      channelName: 'mm-test',
      onFrame: () => undefined,
      wsFactory,
      heartbeatIntervalMs: 0,
      initialBackoffMs: 100,
      maxBackoffMs: 1_000,
    });

    const startP = client.start().catch(() => undefined);
    await drain();
    await startP;
    expect(client.getCurrentBackoffMsForTesting()).toBe(100);

    // First reconnect cycle fails.
    await vi.advanceTimersByTimeAsync(100);
    await drain();
    expect(client.getCurrentBackoffMsForTesting()).toBe(200);

    // Flip to success for the next socket.
    nextAuthMode = 'ack';
    await vi.advanceTimersByTimeAsync(200);
    await drain();
    // Backoff resets to initial on successful auth.
    expect(client.getCurrentBackoffMsForTesting()).toBe(100);

    client.stop();
  });
});
