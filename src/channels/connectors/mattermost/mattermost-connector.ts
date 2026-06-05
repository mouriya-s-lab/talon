/**
 * Mattermost channel connector.
 *
 * Child `mouriya-s-lab/talon#3` wires REST + WebSocket inbound on top of
 * the skeleton from `#2`. `start()` now:
 *
 *  1. Validates `baseUrl` + parses auth into a typed `MattermostAuth`.
 *  2. Constructs (or accepts injected) REST + WS clients.
 *  3. Calls `GET /users/me` to resolve and cache `selfUserId`.
 *  4. Opens the WebSocket, completes `authentication_challenge`, then
 *     subscribes to `posted` events.
 *  5. For each `posted` event: parse → self-echo filter (drop if
 *     `post.user_id === selfUserId`) → project to `InboundEvent` →
 *     emit to the registered handler.
 *
 * Triage (`channels` whitelist / `allowDirectMessages` / `requireMention`)
 * and `send()` semantics still land in `#4`. `send()` in this file returns
 * a "not implemented" `ChannelError` as before.
 */

import type pino from 'pino';

import type { ChannelConnector, InboundEvent, AgentOutput } from '../../channel-types.js';
import type { Result } from '../../../core/types/result.js';
import { err } from '../../../core/types/result.js';
import { ChannelError, ConfigError } from '../../../core/errors/error-types.js';

import { markdownToMattermost } from './mattermost-format.js';
import {
  parsePostedFrame,
  projectToInboundEvent,
} from './mattermost-inbound.js';
import {
  createMattermostRestClient,
  deriveWebsocketUrl,
  type MattermostRestClient,
} from './mattermost-rest.js';
import { MattermostWsClient, type WsFactory } from './mattermost-ws.js';
import {
  parseMattermostAuth,
  type MattermostAuth,
  type MattermostChannelConfig,
  type MattermostWsFrame,
} from './mattermost-types.js';

/**
 * Hooks exposed for unit tests to inject fake REST / WS clients.
 * Production paths leave both fields undefined; the connector then
 * constructs real `fetch`-backed REST and real `ws`-backed WebSocket.
 */
export interface MattermostConnectorTestHooks {
  restFactory?: (opts: {
    baseUrl: string;
    auth: MattermostAuth;
  }) => MattermostRestClient;
  wsFactory?: WsFactory;
  /** Override `Date.now()` for deterministic timestamps in tests. */
  now?: () => number;
}

export class MattermostConnector implements ChannelConnector {
  readonly type = 'mattermost';
  readonly name: string;

  private handler?: (event: InboundEvent) => void | Promise<void>;
  private running = false;
  private auth?: MattermostAuth;
  private rest?: MattermostRestClient;
  private wsClient?: MattermostWsClient;
  /** Resolved /users/me ID; cached after start(). */
  private selfUserId?: string;

  constructor(
    private readonly config: MattermostChannelConfig,
    private readonly channelName: string,
    private readonly logger: pino.Logger,
    private readonly hooks: MattermostConnectorTestHooks = {},
  ) {
    this.name = channelName;
  }

  // ---------------------------------------------------------------------------
  // ChannelConnector lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.running) {
      this.logger.debug({ channelName: this.name }, 'mattermost: already running');
      return;
    }

    const baseUrl = (this.config.baseUrl ?? '').trim();
    if (baseUrl.length === 0) {
      throw new ConfigError('mattermost: `baseUrl` must be a non-empty string.');
    }

    const authResult = parseMattermostAuth(this.config);
    if (authResult.isErr()) {
      throw authResult.error;
    }
    this.auth = authResult.value;

    this.rest = this.hooks.restFactory
      ? this.hooks.restFactory({ baseUrl, auth: this.auth })
      : createMattermostRestClient({ baseUrl, auth: this.auth });

    let me;
    try {
      me = await this.rest.getMe();
    } catch (e) {
      this.auth = undefined;
      this.rest = undefined;
      if (e instanceof ChannelError) throw e;
      throw new ChannelError(
        `mattermost: /users/me failed during start: ${String(e)}`,
        e instanceof Error ? e : undefined,
      );
    }
    if (!me.id || me.id.length === 0) {
      this.auth = undefined;
      this.rest = undefined;
      throw new ChannelError('mattermost: /users/me returned empty user id.');
    }
    this.selfUserId = me.id;
    this.logger.info(
      { channelName: this.name, selfUserId: me.id, selfUsername: me.username, authKind: this.auth.kind },
      'mattermost: self identity resolved',
    );

    const wsUrl = deriveWebsocketUrl(baseUrl);
    this.wsClient = new MattermostWsClient({
      wsUrl,
      auth: this.auth,
      logger: this.logger,
      channelName: this.name,
      onFrame: (frame): Promise<void> => this.handleWsFrame(frame),
      wsFactory: this.hooks.wsFactory,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      initialBackoffMs: this.config.reconnectInitialBackoffMs,
      maxBackoffMs: this.config.reconnectMaxBackoffMs,
    });

    try {
      await this.wsClient.start();
    } catch (e) {
      this.logger.error(
        { channelName: this.name, err: e },
        'mattermost: websocket auth failed during start',
      );
      this.wsClient = undefined;
      this.selfUserId = undefined;
      this.auth = undefined;
      this.rest = undefined;
      throw e instanceof Error ? e : new ChannelError(String(e));
    }

    this.running = true;
    this.logger.info(
      { channelName: this.name, wsUrl },
      'mattermost connector started (REST + WS live)',
    );
  }

  async stop(): Promise<void> {
    if (!this.running && !this.wsClient) return;
    this.running = false;
    if (this.wsClient) {
      this.wsClient.stop();
      this.wsClient = undefined;
    }
    this.auth = undefined;
    this.rest = undefined;
    this.selfUserId = undefined;
    // No async work after wsClient.stop; explicit yield satisfies the
    // ChannelConnector Promise<void> return.
    await Promise.resolve();
    this.logger.info({ channelName: this.name }, 'mattermost connector stopped');
  }

  onMessage(handler: (event: InboundEvent) => void | Promise<void>): void {
    this.handler = handler;
  }

  // Outbound `send()` lands in #4. The skeleton response is preserved here
  // so accidental routing in #3 still surfaces a typed ChannelError rather
  // than silently doing nothing.
  // eslint-disable-next-line @typescript-eslint/require-await
  async send(
    _externalThreadId: string,
    _output: AgentOutput,
  ): Promise<Result<void, ChannelError>> {
    return err(
      new ChannelError(
        `mattermost: send() not implemented yet for channel "${this.name}" — lands in mouriya-s-lab/talon#4`,
      ),
    );
  }

  format(markdown: string): string {
    return markdownToMattermost(markdown);
  }

  get botUserId(): string | undefined {
    return this.selfUserId;
  }

  setSiblingBotIds(_ids: Set<string>): void {
    // User-account form has no sibling-bot concept; selfUserId already
    // filters our own echoes.
  }

  // ---------------------------------------------------------------------------
  // Test affordances
  // ---------------------------------------------------------------------------

  getAuthKindForTesting(): MattermostAuth['kind'] | undefined {
    return this.auth?.kind;
  }

  hasHandlerForTesting(): boolean {
    return this.handler !== undefined;
  }

  getSelfUserIdForTesting(): string | undefined {
    return this.selfUserId;
  }

  /**
   * Drive the WS frame path directly from a test. Exposes the same code path
   * the real WS client invokes — bypasses transport so tests don't need a
   * fake socket when they only care about the inbound mapping.
   */
  async feedFrameForTesting(frame: MattermostWsFrame): Promise<void> {
    await this.handleWsFrame(frame);
  }

  // ---------------------------------------------------------------------------
  // Inbound routing
  // ---------------------------------------------------------------------------

  private async handleWsFrame(frame: MattermostWsFrame): Promise<void> {
    const parsed = parsePostedFrame(frame);
    if (!parsed) return;
    const event = projectToInboundEvent(parsed, {
      channelType: this.type,
      channelName: this.name,
      selfUserId: this.selfUserId,
    });
    if (!event) {
      this.logger.debug(
        { channelName: this.name, postId: parsed.post.id },
        'mattermost: dropped self-echo or non-projectable frame',
      );
      return;
    }
    if (!this.handler) {
      this.logger.warn(
        { channelName: this.name, postId: parsed.post.id },
        'mattermost: inbound event without registered handler — dropping',
      );
      return;
    }
    try {
      await this.handler(event);
    } catch (handlerErr) {
      this.logger.error(
        { channelName: this.name, postId: parsed.post.id, err: handlerErr },
        'mattermost: handler threw on inbound event',
      );
    }
  }
}
