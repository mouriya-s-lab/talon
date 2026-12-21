/**
 * Mattermost channel connector.
 *
 * Child `mouriya-s-lab/talon#4` adds:
 *  - Inbound triage (whitelist / DM-only / mention) — see
 *    `mattermost-triage.ts`. All three flags default off; with every flag
 *    off the connector emits zero events and logs a one-shot warning on
 *    `start()` so the operator notices.
 *  - Real outbound `send()`:
 *      1. Decode `externalThreadId` — `channel_id` (flat reply) or
 *         `channel_id:root_id` (threaded reply inside a native thread).
 *      2. If `output.attachments`, upload via `POST /files`, gather file_ids.
 *      3. `POST /posts` with `channel_id` / `message` / optional `root_id`
 *         (omitted for flat replies) / `file_ids`.
 *
 * Inbound REST + WS handshake came from `#3`. Skeleton + trunk-patches
 * came from `#2`.
 */

import { readFile } from 'node:fs/promises';

import type pino from 'pino';

import type {
  Attachment,
  ChannelConnector,
  InboundEvent,
  AgentOutput,
} from '../../channel-types.js';
import type { Result } from '../../../core/types/result.js';
import { err, ok } from '../../../core/types/result.js';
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
  type UploadFileInput,
} from './mattermost-rest.js';
import { decideTriage } from './mattermost-triage.js';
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
}

export class MattermostConnector implements ChannelConnector {
  readonly type = 'mattermost';
  readonly name: string;

  private handler?: (event: InboundEvent) => void | Promise<void>;
  private running = false;
  private auth?: MattermostAuth;
  private rest?: MattermostRestClient;
  private wsClient?: MattermostWsClient;
  private selfUserId?: string;
  private selfUsername?: string;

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
    this.selfUsername = me.username ?? '';

    this.warnIfTriageAllOff();

    this.logger.info(
      {
        channelName: this.name,
        selfUserId: me.id,
        selfUsername: me.username,
        authKind: this.auth.kind,
      },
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
      this.selfUsername = undefined;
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
    this.selfUsername = undefined;
    await Promise.resolve();
    this.logger.info({ channelName: this.name }, 'mattermost connector stopped');
  }

  onMessage(handler: (event: InboundEvent) => void | Promise<void>): void {
    this.handler = handler;
  }

  /**
   * Send an `AgentOutput` to a Mattermost channel / thread.
   *
   * `externalThreadId` is either `channel_id` (flat reply into the channel /
   * DM main feed) or `channel_id:root_id` (threaded reply inside a native
   * thread) — see `projectToInboundEvent` / `decodeExternalThreadId`. When a
   * `root_id` is present it threads the reply; otherwise the post is flat.
   *
   * Returns `ok` when the post lands, otherwise an `Err(ChannelError)`
   * carrying the HTTP error or attachment-upload failure.
   */
  async send(
    externalThreadId: string,
    output: AgentOutput,
  ): Promise<Result<void, ChannelError>> {
    if (!this.running || !this.rest) {
      return err(new ChannelError('mattermost: send() called before start() / after stop().'));
    }

    const decoded = decodeExternalThreadId(externalThreadId);
    if (!decoded) {
      return err(
        new ChannelError(
          `mattermost: malformed externalThreadId "${externalThreadId}" — expected "channel_id:root_or_post_id".`,
        ),
      );
    }

    let fileIds: readonly string[] = [];
    if (output.attachments && output.attachments.length > 0) {
      try {
        const uploads = await this.prepareUploads(output.attachments);
        fileIds = await this.rest.uploadFiles(decoded.channelId, uploads);
      } catch (uploadErr) {
        return err(
          uploadErr instanceof ChannelError
            ? uploadErr
            : new ChannelError(`mattermost: attachment upload failed: ${String(uploadErr)}`),
        );
      }
    }

    const message = this.format(output.body);
    try {
      await this.rest.createPost({
        channel_id: decoded.channelId,
        message,
        root_id: decoded.rootId,
        file_ids: fileIds.length > 0 ? fileIds : undefined,
      });
    } catch (postErr) {
      return err(
        postErr instanceof ChannelError
          ? postErr
          : new ChannelError(`mattermost: createPost failed: ${String(postErr)}`),
      );
    }
    return ok(undefined);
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

  getSelfUsernameForTesting(): string | undefined {
    return this.selfUsername;
  }

  async feedFrameForTesting(frame: MattermostWsFrame): Promise<void> {
    await this.handleWsFrame(frame);
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private async handleWsFrame(frame: MattermostWsFrame): Promise<void> {
    const parsed = parsePostedFrame(frame);
    if (!parsed) return;

    // Drop Mattermost system posts (joins, leaves, header/purpose changes,
    // …). They carry a `system_*` type and are not human messages, so the
    // agent must not reply to them even in "respond to all" mode.
    if (parsed.post.type && parsed.post.type.startsWith('system_')) {
      this.logger.debug(
        { channelName: this.name, postId: parsed.post.id, postType: parsed.post.type },
        'mattermost: dropped system post',
      );
      return;
    }

    if (parsed.post.user_id === this.selfUserId) {
      // Self-echo: drop before triage runs so we don't even log a triage
      // decision for our own posts.
      this.logger.debug(
        { channelName: this.name, postId: parsed.post.id },
        'mattermost: dropped self-echo',
      );
      return;
    }

    const decision = decideTriage(
      {
        channelId: parsed.post.channel_id,
        channelType: parsed.channelType,
        message: parsed.post.message,
      },
      { config: this.config, selfUsername: this.selfUsername },
    );
    if (!decision.admit) {
      this.logger.debug(
        {
          channelName: this.name,
          postId: parsed.post.id,
          channelId: parsed.post.channel_id,
          reason: decision.reason,
        },
        'mattermost: triage dropped inbound post',
      );
      return;
    }

    const event = projectToInboundEvent(parsed, {
      channelType: this.type,
      channelName: this.name,
      // selfUserId already used above; pass undefined so projectToInboundEvent
      // doesn't double-check (and we keep the triage decision in the log).
      selfUserId: undefined,
    });
    if (!event) return;

    if (!this.handler) {
      this.logger.warn(
        { channelName: this.name, postId: parsed.post.id, reason: decision.reason },
        'mattermost: inbound event admitted but no handler registered — dropping',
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

  private warnIfTriageAllOff(): void {
    const c = this.config;
    const allOff =
      (!c.channels || c.channels.length === 0) &&
      !c.allowDirectMessages &&
      !c.requireMention &&
      !c.respondToAllChannels;
    if (allOff) {
      this.logger.warn(
        { channelName: this.name },
        'mattermost: triage flags all off — connector will drop EVERY inbound post. ' +
          'Set at least one of `channels` / `allowDirectMessages` / `requireMention` / ' +
          '`respondToAllChannels` to receive any messages.',
      );
    }
  }

  private async prepareUploads(
    attachments: readonly Attachment[],
  ): Promise<readonly UploadFileInput[]> {
    return Promise.all(
      attachments.map(async (a) => ({
        filename: a.filename,
        mimeType: a.mimeType,
        data: Buffer.isBuffer(a.data) ? a.data : await readFile(a.data),
      })),
    );
  }
}

// ---------------------------------------------------------------------------
// thread id codec
// ---------------------------------------------------------------------------

/**
 * Decode an `externalThreadId` into the target channel and optional thread
 * root. Two encodings (see `projectToInboundEvent`):
 *
 * - `"channel_id"` (no `:`)        → `{channelId, rootId: undefined}`.
 *   The reply is posted flat (no `root_id`) into the channel/DM, so it
 *   shows in the main feed even when the server forces CollapsedThreads on.
 * - `"channel_id:root_id"`         → `{channelId, rootId}`.
 *   The reply threads under `root_id` (post originated inside a thread).
 *
 * Returns null when the encoding is malformed (empty channel id, or empty
 * root after a `:`); the caller surfaces this as `ChannelError`.
 *
 * Exported for tests; `:` is the canonical delimiter.
 */
export function decodeExternalThreadId(
  externalThreadId: string,
): { channelId: string; rootId: string | undefined } | null {
  const idx = externalThreadId.indexOf(':');
  if (idx === -1) {
    if (externalThreadId.length === 0) return null;
    return { channelId: externalThreadId, rootId: undefined };
  }
  const channelId = externalThreadId.slice(0, idx);
  const rootId = externalThreadId.slice(idx + 1);
  if (channelId.length === 0 || rootId.length === 0) return null;
  return { channelId, rootId };
}
