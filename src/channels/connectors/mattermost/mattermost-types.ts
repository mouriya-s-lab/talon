/**
 * Mattermost channel connector types.
 *
 * The Mattermost connector targets the user-account form factor: the token
 * holder is a real Mattermost user (a dedicated agent user is recommended),
 * not a bot integration. This shapes the auth model and the inbound triage
 * surface defined here.
 *
 * Auth: PAT / session token / bearer are mutually exclusive — exactly one
 * must be provided in yaml. `parseMattermostAuth` validates this at the
 * connector boundary and returns a discriminated union for internal use.
 */

import { ConfigError } from '../../../core/errors/error-types.js';
import { ok, err } from '../../../core/types/result.js';
import type { Result } from '../../../core/types/result.js';

// ---------------------------------------------------------------------------
// yaml-shaped config (raw)
// ---------------------------------------------------------------------------

/**
 * Raw Mattermost connector config as it appears in talond.yaml.
 *
 * Note the three token fields are mutually exclusive; exactly one must be
 * set. The connector parses this at start() into a typed `MattermostAuth`.
 *
 * The three triage flags are independent and can be combined — each event
 * passes if any one of them admits it. Default for all three is "off"; with
 * all three off the connector will drop every inbound event (and warn at
 * startup).
 */
export interface MattermostChannelConfig {
  /** e.g. "https://mattermost.example.com" (with or without trailing "/api/v4"). */
  baseUrl: string;
  /** Personal Access Token. Mutually exclusive with sessionToken / bearerToken. */
  token?: string;
  /** Session token from /users/login. Mutually exclusive. */
  sessionToken?: string;
  /** OAuth bearer token. Mutually exclusive. */
  bearerToken?: string;

  /** Whitelisted channel IDs — `posted` events from these channels admit. */
  channels?: readonly string[];
  /** When true, all DMs (channel.type === 'D') to this account admit. */
  allowDirectMessages?: boolean;
  /**
   * When true, any non-DM post whose message contains `@<myUsername>`
   * (word-boundary, plain text only) admits, regardless of channel.
   */
  requireMention?: boolean;
  /**
   * When true, every post in any public/private channel (`O`/`P`) the
   * account is a member of admits, with no whitelist or mention required
   * ("member = listen"). The WebSocket only delivers `posted` events for
   * member channels, so this effectively means "respond to everything in
   * every channel I'm in". Direct (`D`) and group (`G`) messages are NOT
   * admitted by this flag — `D` stays gated by `allowDirectMessages`.
   * Self-echo and `system_*` posts are still filtered before triage. Use
   * with care: the agent will reply to every human (and bot) message in
   * those channels.
   */
  respondToAllChannels?: boolean;

  /**
   * Optional WebSocket heartbeat interval in ms. Default 30000.
   * Bounded between 5000 and 300000 by the WS client.
   */
  heartbeatIntervalMs?: number;
  /**
   * Optional initial reconnect backoff in ms. Default 1000.
   * Doubles up to `reconnectMaxBackoffMs` on consecutive failures.
   */
  reconnectInitialBackoffMs?: number;
  /** Optional cap for reconnect backoff in ms. Default 60000. */
  reconnectMaxBackoffMs?: number;
}

// ---------------------------------------------------------------------------
// Internal discriminated-union auth model
// ---------------------------------------------------------------------------

/**
 * Internal auth representation — produced by `parseMattermostAuth` after
 * boundary validation. All three variants carry an Authorization Bearer
 * token at the HTTP layer; the discriminant preserves intent for logging
 * and downstream session-refresh logic.
 */
export type MattermostAuth =
  | { readonly kind: 'pat'; readonly token: string }
  | { readonly kind: 'session'; readonly token: string }
  | { readonly kind: 'bearer'; readonly token: string };

/**
 * Validate that exactly one auth field is set and produce the typed auth.
 * Returns ConfigError on zero or multiple fields set.
 */
export function parseMattermostAuth(
  cfg: MattermostChannelConfig,
): Result<MattermostAuth, ConfigError> {
  const setKinds: Array<MattermostAuth['kind']> = [];
  if (cfg.token !== undefined && cfg.token.length > 0) setKinds.push('pat');
  if (cfg.sessionToken !== undefined && cfg.sessionToken.length > 0) setKinds.push('session');
  if (cfg.bearerToken !== undefined && cfg.bearerToken.length > 0) setKinds.push('bearer');

  if (setKinds.length === 0) {
    return err(
      new ConfigError(
        'mattermost: exactly one of `token` / `sessionToken` / `bearerToken` must be set (none provided).',
      ),
    );
  }
  if (setKinds.length > 1) {
    return err(
      new ConfigError(
        `mattermost: \`token\` / \`sessionToken\` / \`bearerToken\` are mutually exclusive — got ${setKinds.join(', ')}.`,
      ),
    );
  }

  switch (setKinds[0]) {
    case 'pat':
      return ok({ kind: 'pat', token: cfg.token! });
    case 'session':
      return ok({ kind: 'session', token: cfg.sessionToken! });
    case 'bearer':
      return ok({ kind: 'bearer', token: cfg.bearerToken! });
  }
}

// ---------------------------------------------------------------------------
// Triage decision model
// ---------------------------------------------------------------------------

/**
 * Reason an inbound `posted` event was admitted to or dropped from the
 * pipeline. Carried in debug logs and assertable from tests.
 */
export type MattermostTriageDecision =
  | {
      readonly admit: true;
      readonly reason: 'whitelisted-channel' | 'direct-message' | 'mention' | 'all-channels';
    }
  | { readonly admit: false; readonly reason: 'all-flags-off' | 'no-match' | 'self-echo' };

// ---------------------------------------------------------------------------
// Mattermost API shapes (only the fields the connector consumes)
// ---------------------------------------------------------------------------

/**
 * Mattermost channel type discriminant.
 * - `O` open (public channel)
 * - `P` private channel
 * - `D` direct message
 * - `G` group message
 */
export type MattermostChannelType = 'O' | 'P' | 'D' | 'G';

/** Subset of `Post` we read off `posted` WS events and REST responses. */
export interface MattermostPost {
  readonly id: string;
  readonly create_at: number;
  readonly user_id: string;
  readonly channel_id: string;
  readonly root_id: string;
  readonly message: string;
  readonly file_ids?: readonly string[];
  /**
   * Post type. Empty string for normal user messages; `system_*` for
   * channel system events (joins, leaves, header changes, …). The connector
   * drops `system_*` posts so the agent doesn't reply to "X joined the
   * channel" noise.
   */
  readonly type?: string;
}

/** Subset of `User` returned by /users/me. */
export interface MattermostUser {
  readonly id: string;
  readonly username: string;
}

/** Subset of `Channel` metadata used by triage. */
export interface MattermostChannelMeta {
  readonly id: string;
  readonly type: MattermostChannelType;
  readonly team_id: string;
}

/** WS frame shapes we care about — narrowed at runtime. */
export type MattermostWsFrame =
  | { readonly event: 'posted'; readonly data: { post: string; channel_type: MattermostChannelType; sender_name: string } }
  | { readonly event: 'hello'; readonly data: Record<string, unknown> }
  | { readonly event: string; readonly data?: Record<string, unknown> };
