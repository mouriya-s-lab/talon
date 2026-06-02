/**
 * Mattermost channel connector — skeleton.
 *
 * This is the scaffolding child (#2 of umbrella `mouriya-s-lab/talon#1`):
 * it satisfies the `ChannelConnector` interface so the daemon's factory and
 * config layer accept type `'mattermost'`, but it does not yet open a
 * WebSocket or call the REST API. `start()` validates auth + base URL and
 * logs that the connector is in skeleton mode; `send()` returns an error
 * indicating the runtime path is not implemented yet.
 *
 * Real REST + WS wiring lands in child `mouriya-s-lab/talon#3`. Triage and
 * outbound `send()` semantics land in child `mouriya-s-lab/talon#4`.
 */

import type pino from 'pino';

import type { ChannelConnector, InboundEvent, AgentOutput } from '../../channel-types.js';
import type { Result } from '../../../core/types/result.js';
import { err } from '../../../core/types/result.js';
import { ChannelError, ConfigError } from '../../../core/errors/error-types.js';

import { markdownToMattermost } from './mattermost-format.js';
import {
  parseMattermostAuth,
  type MattermostAuth,
  type MattermostChannelConfig,
} from './mattermost-types.js';

/**
 * Channel connector for Mattermost.
 *
 * Lifecycle (skeleton phase):
 * - `start()` — parse auth + baseUrl; if invalid, throw a ConfigError. Log a
 *   "skeleton mode" warning so operators don't believe the connector is live.
 * - `stop()` — no-op.
 * - `send()` — returns `err(ChannelError('not implemented'))`. The pipeline
 *   should never reach this in skeleton mode because no inbound events will
 *   be produced.
 * - `format()` — implemented now (Markdown passthrough + @mention escape) so
 *   downstream tests can rely on a stable transformation.
 */
export class MattermostConnector implements ChannelConnector {
  readonly type = 'mattermost';
  readonly name: string;

  private handler?: (event: InboundEvent) => void | Promise<void>;
  private running = false;
  private auth?: MattermostAuth;
  /** Resolved /users/me ID; set by child #3 when REST wiring lands. */
  private selfUserId?: string;

  constructor(
    private readonly config: MattermostChannelConfig,
    private readonly channelName: string,
    private readonly logger: pino.Logger,
  ) {
    this.name = channelName;
  }

  // ---------------------------------------------------------------------------
  // ChannelConnector
  // ---------------------------------------------------------------------------

  // Skeleton stage: no async work yet (REST handshake lands in #3). The async
  // signature is required by ChannelConnector and preserves rejection semantics
  // for thrown ConfigError so callers' `await` catches it. The require-await
  // disable is intentional and removed once #3 awaits `getMe()`.
  // eslint-disable-next-line @typescript-eslint/require-await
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

    this.running = true;
    this.logger.warn(
      { channelName: this.name, baseUrl, authKind: this.auth.kind },
      'mattermost connector started in skeleton mode — no REST/WS wiring yet (see mouriya-s-lab/talon#3)',
    );
  }

  // Skeleton stop is fully sync; #3 introduces WS teardown that needs await.
  // eslint-disable-next-line @typescript-eslint/require-await
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.auth = undefined;
    this.selfUserId = undefined;
    this.logger.info({ channelName: this.name }, 'mattermost connector stopped');
  }

  onMessage(handler: (event: InboundEvent) => void | Promise<void>): void {
    this.handler = handler;
  }

  // Skeleton send is a Result-wrapped "not implemented"; #4 replaces it with
  // real REST POST + attachment upload, both awaited.
  // eslint-disable-next-line @typescript-eslint/require-await
  async send(
    _externalThreadId: string,
    _output: AgentOutput,
  ): Promise<Result<void, ChannelError>> {
    return err(
      new ChannelError(
        `mattermost: send() not implemented in skeleton (channel "${this.name}") — see mouriya-s-lab/talon#4`,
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
    // Mattermost connector filters self echoes by comparing post.user_id to
    // this.selfUserId (set by child #3). Sibling-bot filtering is not used
    // because user-account form has no bot-fleet concept.
  }

  // ---------------------------------------------------------------------------
  // Test affordances (intentionally minimal)
  // ---------------------------------------------------------------------------

  /** Snapshot of the resolved auth kind, or undefined when not started. */
  getAuthKindForTesting(): MattermostAuth['kind'] | undefined {
    return this.auth?.kind;
  }

  /** Visible to tests so they can assert handler registration. */
  hasHandlerForTesting(): boolean {
    return this.handler !== undefined;
  }
}
