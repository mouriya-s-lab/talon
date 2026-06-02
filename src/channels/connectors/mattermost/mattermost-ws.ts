/**
 * Mattermost WebSocket client.
 *
 * The OpenAPI spec does not describe Mattermost's WebSocket protocol, so
 * this is a small handwritten client targeting MM v4. Protocol shape
 * (from docs.mattermost.com/developer/websocket.html and observed traffic):
 *
 *  1. Connect to `wss://<host>/api/v4/websocket`.
 *  2. Server sends `{event: "hello", ...}`.
 *  3. Client sends `{seq: <n>, action: "authentication_challenge", data: {token}}`.
 *  4. Server replies `{status: "OK", seq_reply: <n>}` on success.
 *  5. Posted / edited / deleted events stream as `{event, data, broadcast, seq}`.
 *  6. Client sends periodic pings to keep the connection alive.
 *
 * Lifecycle:
 * - `start()` resolves once the auth_challenge has been ACKed, or rejects
 *   on auth failure / timeout. After `start()` resolves, events are emitted
 *   via the `onFrame` callback supplied to `WsClientOptions`.
 * - Connection failures and unsolicited closes trigger exponential-backoff
 *   reconnect. Each reconnect re-issues `authentication_challenge`.
 * - `stop()` cancels timers, closes the socket cleanly, and stops the
 *   reconnect loop.
 *
 * Testability: a `wsFactory` hook lets tests inject a fake constructor.
 */

import WebSocket from 'ws';
import type { Logger } from 'pino';

import { ChannelError } from '../../../core/errors/error-types.js';
import type { MattermostAuth, MattermostWsFrame } from './mattermost-types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

function causeMessage(cause: unknown): string | undefined {
  if (cause === undefined || cause === null) return undefined;
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  try {
    return JSON.stringify(cause);
  } catch {
    return '<uncoercible cause>';
  }
}

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const AUTH_CHALLENGE_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** WebSocket-like surface used by the client. Permits injecting a fake. */
export interface WsLike {
  readyState: number;
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (data: Buffer | string) => void): void;
  on(event: 'close', cb: (code: number, reason: Buffer) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  send(payload: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

export type WsFactory = (url: string) => WsLike;

/** Default WebSocket constructor (real `ws` package). */
export const defaultWsFactory: WsFactory = (url: string) =>
  new WebSocket(url) as unknown as WsLike;

export interface WsClientOptions {
  wsUrl: string;
  auth: MattermostAuth;
  logger: Logger;
  channelName: string;
  /** Invoked for each event frame received post-auth. */
  onFrame: (frame: MattermostWsFrame) => void | Promise<void>;
  /** Override for tests. */
  wsFactory?: WsFactory;
  heartbeatIntervalMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class MattermostWsClient {
  private ws?: WsLike;
  private stopRequested = false;
  private running = false;
  /** Monotonic action sequence for outgoing frames. */
  private seq = 0;
  /** Map of seq -> resolver waiting for `{status:"OK", seq_reply: seq}`. */
  private pendingAcks = new Map<number, (ok: boolean, error?: unknown) => void>();
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private backoffMs: number;
  /** Resolved on first successful auth; subsequent reconnects do not re-resolve. */
  private startedResolve?: () => void;
  private startedReject?: (err: Error) => void;

  private readonly heartbeatIntervalMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly wsFactory: WsFactory;

  constructor(private readonly opts: WsClientOptions) {
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.initialBackoffMs = opts.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.wsFactory = opts.wsFactory ?? defaultWsFactory;
    this.backoffMs = this.initialBackoffMs;
  }

  /**
   * Establish the connection and complete `authentication_challenge`.
   * Resolves once the first auth succeeds; later reconnects run in the
   * background without affecting the returned promise.
   */
  start(): Promise<void> {
    if (this.running) return Promise.resolve();
    this.running = true;
    return new Promise((resolve, reject) => {
      this.startedResolve = resolve;
      this.startedReject = reject;
      this.connect();
    });
  }

  stop(): void {
    this.stopRequested = true;
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.clearHeartbeat();
    if (this.ws) {
      try {
        this.ws.close(1000, 'connector stopping');
      } catch {
        // ignore
      }
      this.ws = undefined;
    }
    // Reject any in-flight ack awaiters so caller paths unblock.
    for (const resolver of this.pendingAcks.values()) {
      resolver(false, new ChannelError('mattermost ws: stopped before ack'));
    }
    this.pendingAcks.clear();
  }

  /** Number of `connect()` invocations — visible to tests for backoff assertions. */
  private connectAttempts = 0;

  /** Used by tests to assert exponential backoff. */
  getConnectAttemptsForTesting(): number {
    return this.connectAttempts;
  }

  /** Used by tests to assert current backoff. */
  getCurrentBackoffMsForTesting(): number {
    return this.backoffMs;
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private connect(): void {
    if (this.stopRequested) return;
    this.connectAttempts += 1;
    let ws: WsLike;
    try {
      ws = this.wsFactory(this.opts.wsUrl);
    } catch (e) {
      this.scheduleReconnect(e);
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      this.opts.logger.debug(
        { channelName: this.opts.channelName },
        'mattermost ws: connection open, sending auth_challenge',
      );
      this.sendAuthChallenge().catch((authErr: unknown) => {
        this.opts.logger.warn(
          { channelName: this.opts.channelName, err: authErr },
          'mattermost ws: auth_challenge failed',
        );
        // Terminate and let the close handler schedule a reconnect.
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
    });

    ws.on('message', (data) => {
      const payload = typeof data === 'string' ? data : data.toString('utf8');
      this.handleFrame(payload).catch((err: unknown) => {
        this.opts.logger.error(
          { channelName: this.opts.channelName, err },
          'mattermost ws: frame handler threw',
        );
      });
    });

    ws.on('close', (code, reason) => {
      this.opts.logger.info(
        { channelName: this.opts.channelName, code, reason: reason.toString() },
        'mattermost ws: connection closed',
      );
      this.clearHeartbeat();
      if (this.ws === ws) this.ws = undefined;
      // Fail any pending acks so awaiters unblock.
      for (const resolver of this.pendingAcks.values()) {
        resolver(false, new ChannelError(`mattermost ws: closed (code ${code}) before ack`));
      }
      this.pendingAcks.clear();
      if (!this.stopRequested) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', (err) => {
      this.opts.logger.warn(
        { channelName: this.opts.channelName, err },
        'mattermost ws: socket error',
      );
      // Let the close handler do the reconnect bookkeeping.
    });
  }

  private async sendAuthChallenge(): Promise<void> {
    const seq = ++this.seq;
    const ackP = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(seq);
        reject(new ChannelError('mattermost ws: auth_challenge timed out'));
      }, AUTH_CHALLENGE_TIMEOUT_MS);
      this.pendingAcks.set(seq, (ok, error) => {
        clearTimeout(timer);
        if (ok) resolve();
        else reject(error instanceof Error ? error : new ChannelError('mattermost ws: auth rejected'));
      });
    });
    this.sendJson({
      seq,
      action: 'authentication_challenge',
      data: { token: this.opts.auth.token },
    });
    try {
      await ackP;
    } catch (err) {
      // Wake startedReject only if this is the first connection attempt.
      if (this.startedReject && this.connectAttempts === 1) {
        const reject = this.startedReject;
        this.startedReject = undefined;
        this.startedResolve = undefined;
        reject(err instanceof Error ? err : new ChannelError(String(err)));
      }
      throw err;
    }
    // First auth success: resolve start().
    if (this.startedResolve) {
      const resolve = this.startedResolve;
      this.startedResolve = undefined;
      this.startedReject = undefined;
      resolve();
    }
    // Reset backoff on successful auth.
    this.backoffMs = this.initialBackoffMs;
    this.scheduleHeartbeat();
  }

  private async handleFrame(payload: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      this.opts.logger.debug(
        { channelName: this.opts.channelName, sample: payload.slice(0, 120) },
        'mattermost ws: dropped non-JSON frame',
      );
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const obj = parsed as Record<string, unknown>;

    // Action ACK frame: {status: "OK", seq_reply: <n>} or {status: "FAIL", ...}
    if (typeof obj.seq_reply === 'number') {
      const seq = obj.seq_reply;
      const status = obj.status;
      const resolver = this.pendingAcks.get(seq);
      if (resolver) {
        this.pendingAcks.delete(seq);
        if (status === 'OK') {
          resolver(true);
        } else {
          resolver(
            false,
            new ChannelError(
              `mattermost ws: action ${seq} returned status=${String(status)} error=${JSON.stringify(obj.error ?? null)}`,
            ),
          );
        }
      }
      return;
    }

    if (typeof obj.event === 'string') {
      const frame: MattermostWsFrame = {
        event: obj.event,
        data: (obj.data as Record<string, unknown> | undefined) ?? {},
      } as MattermostWsFrame;
      if (obj.event === 'hello') {
        this.opts.logger.debug(
          { channelName: this.opts.channelName },
          'mattermost ws: hello received',
        );
        return;
      }
      await this.opts.onFrame(frame);
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch (e) {
      this.opts.logger.warn(
        { channelName: this.opts.channelName, err: e },
        'mattermost ws: send failed',
      );
    }
  }

  private scheduleHeartbeat(): void {
    this.clearHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws) return;
      const seq = ++this.seq;
      // Best-effort: send a ping action. We don't track its ACK — the server
      // will close the socket if it's unhealthy, which our close handler
      // already covers with reconnect.
      this.sendJson({ seq, action: 'ping' });
    }, this.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  // Helper kept as a method body so this typing stays close to its caller.
  private scheduleReconnect(cause?: unknown): void {
    if (this.stopRequested) return;
    if (this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.opts.logger.info(
      { channelName: this.opts.channelName, delayMs: delay, cause: causeMessage(cause) },
      'mattermost ws: scheduling reconnect',
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      // Increase backoff for next failure; capped.
      this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      this.connect();
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }
}
