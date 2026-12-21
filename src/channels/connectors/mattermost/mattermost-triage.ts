/**
 * Inbound triage for the Mattermost connector (pure functions).
 *
 * The connector runs as a real user account so by default it can see every
 * channel / DM / private group the account is a member of. To avoid the
 * agent "插嘴" everywhere, triage drops inbound events unless at least one
 * of three flags admits them. All flags default off; with everything off
 * the connector emits zero events and warns at startup.
 *
 * Flags (carried on `MattermostChannelConfig`):
 *
 * - `channels: string[]`         — whitelist of channel IDs.
 * - `allowDirectMessages: bool`  — admit anything in a DM channel (type 'D').
 * - `requireMention: bool`       — admit any post whose plain-text body
 *                                  contains `@<myUsername>` at a word
 *                                  boundary. The escape applies in DM and
 *                                  whitelisted channels too, but a match
 *                                  there is moot because they already admit.
 * - `respondToAllChannels: bool` — admit every public/private channel post
 *                                  (`O`/`P`) with no whitelist or mention
 *                                  required ("member = listen"). Direct
 *                                  (`D`) and group (`G`) messages are not
 *                                  admitted by this flag (`D` stays gated by
 *                                  `allowDirectMessages`).
 *
 * Order: whitelist → DM → mention → all-channels. The first admit wins.
 *
 * Decisions are exposed as a typed `MattermostTriageDecision` so callers
 * (connector + tests) can assert on the reason.
 */

import type {
  MattermostChannelConfig,
  MattermostChannelType,
  MattermostTriageDecision,
} from './mattermost-types.js';

export interface TriageInput {
  readonly channelId: string;
  readonly channelType: MattermostChannelType;
  readonly message: string;
}

export interface TriageContext {
  readonly config: Pick<
    MattermostChannelConfig,
    'channels' | 'allowDirectMessages' | 'requireMention' | 'respondToAllChannels'
  >;
  readonly selfUsername: string | undefined;
}

/**
 * Decide whether a parsed `posted` event should be emitted to the pipeline.
 *
 * Order: whitelist → DM → mention. The first admit wins so the `reason` in
 * the decision communicates which flag let the event through. With all
 * three off the decision is `{admit: false, reason: 'all-flags-off'}` and
 * the connector logs that case explicitly at startup.
 */
export function decideTriage(
  input: TriageInput,
  ctx: TriageContext,
): MattermostTriageDecision {
  const whitelist = ctx.config.channels ?? [];
  const allowDm = ctx.config.allowDirectMessages ?? false;
  const requireMention = ctx.config.requireMention ?? false;
  const respondToAllChannels = ctx.config.respondToAllChannels ?? false;

  // Edge: no flag turned on. Always drop with a distinguishable reason so
  // the caller can warn once at startup.
  if (whitelist.length === 0 && !allowDm && !requireMention && !respondToAllChannels) {
    return { admit: false, reason: 'all-flags-off' };
  }

  if (whitelist.length > 0 && whitelist.includes(input.channelId)) {
    return { admit: true, reason: 'whitelisted-channel' };
  }
  if (allowDm && input.channelType === 'D') {
    return { admit: true, reason: 'direct-message' };
  }
  // "Member = listen": admit every public/private channel post (`O`/`P`).
  // Direct (`D`) and group (`G`) messages are DM-family conversations, not
  // channels — `D` stays gated by `allowDirectMessages`, and `G` is not
  // auto-admitted here (whitelist/mention still apply to it).
  if (respondToAllChannels && (input.channelType === 'O' || input.channelType === 'P')) {
    return { admit: true, reason: 'all-channels' };
  }
  if (requireMention && ctx.selfUsername && hasMention(input.message, ctx.selfUsername)) {
    return { admit: true, reason: 'mention' };
  }
  return { admit: false, reason: 'no-match' };
}

/**
 * True iff `body` contains `@<username>` outside of code regions, matched
 * with word boundaries on the username side.
 *
 * Implementation reuses the same "split prose vs code" strategy as
 * `markdownToMattermost`: fenced blocks and inline code are skipped so a
 * mention in a `\`@alice\`` snippet doesn't fire triage.
 */
export function hasMention(body: string, username: string): boolean {
  if (username.length === 0) return false;
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Exclude letters/digits AND `.` / `-` after the username so a query
  // for "alice" doesn't match "@alice.dev" or "@alice-bot".
  const mentionRe = new RegExp(`(^|[^\\w@])@${escaped}(?![\\w.\\-])`, 'i');
  for (const segment of splitCodeRegions(body)) {
    if (segment.isCode) continue;
    if (mentionRe.test(segment.text)) return true;
  }
  return false;
}

interface ProseSegment {
  readonly text: string;
  readonly isCode: boolean;
}

function splitCodeRegions(input: string): readonly ProseSegment[] {
  const segments: ProseSegment[] = [];
  const re = /(```[\s\S]*?```|`[^`\n]*`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: input.slice(lastIndex, match.index), isCode: false });
    }
    segments.push({ text: match[0], isCode: true });
    lastIndex = re.lastIndex;
  }
  if (lastIndex < input.length) {
    segments.push({ text: input.slice(lastIndex), isCode: false });
  }
  return segments;
}
