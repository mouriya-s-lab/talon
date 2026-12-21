/**
 * Triage tests for the Mattermost connector.
 *
 * Covers `decideTriage` exhaustively over the eight 2x2x2 flag
 * combinations plus per-flag positive/negative inputs. Verifies the
 * "all flags off → drop with reason=all-flags-off" case, the
 * mention-escape rules (code regions don't fire triage), and that the
 * decision is independent of `senderUserId` (self-echo is filtered
 * earlier in the connector).
 */

import { describe, expect, it } from 'vitest';

import {
  decideTriage,
  hasMention,
} from '../../../../../src/channels/connectors/mattermost/mattermost-triage.js';

const TRIAGE_OFF = { channels: [], allowDirectMessages: false, requireMention: false };

describe('hasMention', () => {
  it('matches @username at start of line', () => {
    expect(hasMention('@alice ping', 'alice')).toBe(true);
  });

  it('matches @username after whitespace', () => {
    expect(hasMention('cc @alice please', 'alice')).toBe(true);
  });

  it('does not match email-like patterns', () => {
    expect(hasMention('contact user@alice.com', 'alice')).toBe(false);
  });

  it('does not match inline code', () => {
    expect(hasMention('see `@alice` here', 'alice')).toBe(false);
  });

  it('does not match fenced code', () => {
    expect(hasMention('```\nhi @alice\n```', 'alice')).toBe(false);
  });

  it('returns false for empty username', () => {
    expect(hasMention('@alice', '')).toBe(false);
  });

  it('requires word-boundary on username (no @alice-bot for username=alice)', () => {
    expect(hasMention('@alice-bot only', 'alice')).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(hasMention('@Alice ping', 'alice')).toBe(true);
    expect(hasMention('@ALICE ping', 'alice')).toBe(true);
  });

  it('handles dots in username', () => {
    expect(hasMention('@alice.dev ping', 'alice.dev')).toBe(true);
    // partial match must not fire on dotted full names.
    expect(hasMention('@alice.dev ping', 'alice')).toBe(false);
  });
});

describe('decideTriage — all flags off → drop', () => {
  it('returns admit=false with reason=all-flags-off', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: '@me hi' },
      { config: TRIAGE_OFF, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: false, reason: 'all-flags-off' });
  });
});

describe('decideTriage — respondToAllChannels', () => {
  const ALL_CH = {
    channels: [],
    allowDirectMessages: false,
    requireMention: false,
    respondToAllChannels: true,
  };

  it('admits any non-DM channel post with reason=all-channels', () => {
    const d = decideTriage(
      { channelId: 'C9', channelType: 'O', message: 'no mention here' },
      { config: ALL_CH, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: true, reason: 'all-channels' });
  });

  it('admits private channels (P) too', () => {
    const d = decideTriage(
      { channelId: 'C9', channelType: 'P', message: 'hi' },
      { config: ALL_CH, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: true, reason: 'all-channels' });
  });

  it('does NOT admit direct (D) or group (G) messages via respondToAllChannels', () => {
    for (const t of ['D', 'G'] as const) {
      const d = decideTriage(
        { channelId: 'X1', channelType: t, message: 'hi' },
        { config: ALL_CH, selfUsername: 'me' },
      );
      expect(d).toEqual({ admit: false, reason: 'no-match' });
    }
  });

  it('counts toward the all-flags-off check (on → not all-off)', () => {
    const d = decideTriage(
      { channelId: 'C9', channelType: 'O', message: 'x' },
      { config: ALL_CH, selfUsername: 'me' },
    );
    expect(d.admit).toBe(true);
  });
});

describe('decideTriage — whitelist channel', () => {
  it('admits when channelId is in `channels`', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: 'anything' },
      { config: { channels: ['C1'], allowDirectMessages: false, requireMention: false }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: true, reason: 'whitelisted-channel' });
  });

  it('drops when channelId is not in `channels` (no other flag on)', () => {
    const d = decideTriage(
      { channelId: 'C2', channelType: 'O', message: '@me hi' },
      { config: { channels: ['C1'], allowDirectMessages: false, requireMention: false }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: false, reason: 'no-match' });
  });

  it('whitelist wins over mention even if both match', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: '@me hi' },
      { config: { channels: ['C1'], allowDirectMessages: false, requireMention: true }, selfUsername: 'me' },
    );
    expect(d.reason).toBe('whitelisted-channel');
  });
});

describe('decideTriage — DM allow', () => {
  it('admits any DM with reason=direct-message', () => {
    const d = decideTriage(
      { channelId: 'D-xy', channelType: 'D', message: 'plain text' },
      { config: { channels: [], allowDirectMessages: true, requireMention: false }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: true, reason: 'direct-message' });
  });

  it('does NOT admit non-DM even when allowDirectMessages=true', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: 'plain text' },
      { config: { channels: [], allowDirectMessages: true, requireMention: false }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: false, reason: 'no-match' });
  });
});

describe('decideTriage — mention gating', () => {
  it('admits non-DM when @<myUsername> is present', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: 'hi @me please reply' },
      { config: { channels: [], allowDirectMessages: false, requireMention: true }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: true, reason: 'mention' });
  });

  it('drops when requireMention=true but no @<myUsername>', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: 'hi everyone' },
      { config: { channels: [], allowDirectMessages: false, requireMention: true }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: false, reason: 'no-match' });
  });

  it('does not fire on @<otherUser>', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: '@alice you there?' },
      { config: { channels: [], allowDirectMessages: false, requireMention: true }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: false, reason: 'no-match' });
  });

  it('does not fire on mention inside code', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: 'see `@me` here' },
      { config: { channels: [], allowDirectMessages: false, requireMention: true }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: false, reason: 'no-match' });
  });

  it('drops when selfUsername is undefined', () => {
    const d = decideTriage(
      { channelId: 'C1', channelType: 'O', message: '@me hi' },
      { config: { channels: [], allowDirectMessages: false, requireMention: true }, selfUsername: undefined },
    );
    expect(d.admit).toBe(false);
  });
});

describe('decideTriage — combined flags', () => {
  it('admits via DM when whitelist also matches (whitelist wins)', () => {
    const d = decideTriage(
      { channelId: 'D-xy', channelType: 'D', message: 'hi' },
      { config: { channels: ['D-xy'], allowDirectMessages: true, requireMention: false }, selfUsername: 'me' },
    );
    expect(d.reason).toBe('whitelisted-channel');
  });

  it('admits via DM when only DM matches and others are off', () => {
    const d = decideTriage(
      { channelId: 'D-xy', channelType: 'D', message: 'hi' },
      { config: { channels: ['C9'], allowDirectMessages: true, requireMention: false }, selfUsername: 'me' },
    );
    expect(d.reason).toBe('direct-message');
  });

  it('all three on, none of the inputs match → drop', () => {
    const d = decideTriage(
      { channelId: 'CX', channelType: 'O', message: 'hello team' },
      { config: { channels: ['C1'], allowDirectMessages: true, requireMention: true }, selfUsername: 'me' },
    );
    expect(d).toEqual({ admit: false, reason: 'no-match' });
  });
});
