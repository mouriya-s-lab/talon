/**
 * Stable interface-level tests for the Mattermost connector.
 *
 * These cover wiring/contract concerns that remain invariant across the
 * REST + WS expansion in child `mouriya-s-lab/talon#3`:
 *
 * - Config schema accepts `type: 'mattermost'`.
 * - Factory returns a `MattermostConnector` (not null).
 * - Placeholder config has the five expected fields.
 * - `parseMattermostAuth` enforces exactly-one-of.
 * - Lifecycle pre-REST guards (empty baseUrl / no token) still throw before
 *   any network IO.
 * - `format()` escape rules.
 *
 * REST + WebSocket inbound flow lives in `mattermost-rest-ws.test.ts`;
 * pure inbound mapping in `mattermost-inbound.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import pino from 'pino';

import { ChannelConfigSchema } from '../../../../../src/core/config/config-schema.js';
import { createConnector } from '../../../../../src/daemon/channel-factory.js';
import { buildPlaceholderConfig } from '../../../../../src/cli/commands/add-channel.js';
import { VALID_CHANNEL_TYPES } from '../../../../../src/cli/config-utils.js';
import {
  MattermostConnector,
} from '../../../../../src/channels/connectors/mattermost/mattermost-connector.js';
import {
  markdownToMattermost,
  parseMattermostAuth,
  type MattermostChannelConfig,
} from '../../../../../src/channels/connectors/mattermost/index.js';

const silentLogger = pino({ level: 'silent' });

describe('mattermost: schema + factory + placeholder wiring', () => {
  it('ChannelConfigSchema accepts type=mattermost', () => {
    const result = ChannelConfigSchema.safeParse({
      type: 'mattermost',
      name: 'mm-test',
      config: { baseUrl: 'https://example.com', token: 'pat' },
      enabled: false,
    });
    expect(result.success).toBe(true);
  });

  it('VALID_CHANNEL_TYPES contains mattermost', () => {
    expect(VALID_CHANNEL_TYPES).toContain('mattermost');
  });

  it('factory returns a MattermostConnector for type=mattermost', () => {
    const connector = createConnector(
      'mattermost',
      'mm-test',
      { baseUrl: 'https://example.com', token: 'pat' },
      silentLogger,
    );
    expect(connector).toBeInstanceOf(MattermostConnector);
    expect(connector?.type).toBe('mattermost');
    expect(connector?.name).toBe('mm-test');
  });

  it('placeholder config has the five expected fields and ${VAR} token', () => {
    const placeholder = buildPlaceholderConfig('mattermost');
    expect(placeholder).toEqual({
      baseUrl: 'https://mattermost.example.com',
      token: '${MATTERMOST_TOKEN}',
      channels: [],
      allowDirectMessages: false,
      requireMention: false,
    });
  });
});

describe('parseMattermostAuth', () => {
  const baseCfg = (cfg: Partial<MattermostChannelConfig>): MattermostChannelConfig => ({
    baseUrl: 'https://example.com',
    ...cfg,
  });

  it('parses PAT', () => {
    const r = parseMattermostAuth(baseCfg({ token: 'pat-xxx' }));
    expect(r.isOk()).toBe(true);
    expect(r._unsafeUnwrap()).toEqual({ kind: 'pat', token: 'pat-xxx' });
  });

  it('parses session token', () => {
    const r = parseMattermostAuth(baseCfg({ sessionToken: 'sess-xxx' }));
    expect(r.isOk()).toBe(true);
    expect(r._unsafeUnwrap()).toEqual({ kind: 'session', token: 'sess-xxx' });
  });

  it('parses bearer token', () => {
    const r = parseMattermostAuth(baseCfg({ bearerToken: 'bear-xxx' }));
    expect(r.isOk()).toBe(true);
    expect(r._unsafeUnwrap()).toEqual({ kind: 'bearer', token: 'bear-xxx' });
  });

  it('rejects when no token is provided', () => {
    const r = parseMattermostAuth(baseCfg({}));
    expect(r.isErr()).toBe(true);
    expect(r._unsafeUnwrapErr().message).toMatch(/none provided/);
  });

  it('rejects when more than one token is provided', () => {
    const r = parseMattermostAuth(baseCfg({ token: 'a', bearerToken: 'b' }));
    expect(r.isErr()).toBe(true);
    expect(r._unsafeUnwrapErr().message).toMatch(/mutually exclusive/);
  });

  it('treats empty-string token as unset', () => {
    const r = parseMattermostAuth(baseCfg({ token: '', sessionToken: 'sess' }));
    expect(r.isOk()).toBe(true);
    expect(r._unsafeUnwrap()).toEqual({ kind: 'session', token: 'sess' });
  });
});

describe('MattermostConnector pre-IO guards', () => {
  it('start() rejects when baseUrl is empty (no REST/WS hooks needed)', async () => {
    const conn = new MattermostConnector(
      { baseUrl: '', token: 'pat-xxx' },
      'mm-test',
      silentLogger,
    );
    await expect(conn.start()).rejects.toThrow(/baseUrl/);
  });

  it('start() rejects when no token is provided (no REST/WS hooks needed)', async () => {
    const conn = new MattermostConnector(
      { baseUrl: 'https://example.com' },
      'mm-test',
      silentLogger,
    );
    await expect(conn.start()).rejects.toThrow(/none provided/);
  });

  it('stop() is idempotent when never started', async () => {
    const conn = new MattermostConnector(
      { baseUrl: 'https://example.com', token: 'pat-xxx' },
      'mm-test',
      silentLogger,
    );
    await expect(conn.stop()).resolves.toBeUndefined();
  });

  it('onMessage() stores a handler that is callable from tests', () => {
    const conn = new MattermostConnector(
      { baseUrl: 'https://example.com', token: 'pat-xxx' },
      'mm-test',
      silentLogger,
    );
    conn.onMessage(() => undefined);
    expect(conn.hasHandlerForTesting()).toBe(true);
  });
});

describe('markdownToMattermost', () => {
  it('escapes plain-text @username with backticks', () => {
    expect(markdownToMattermost('hi @alice and @bob.dev')).toBe(
      'hi `@alice` and `@bob.dev`',
    );
  });

  it('does not escape inside inline code', () => {
    expect(markdownToMattermost('check `@alice` here')).toBe('check `@alice` here');
  });

  it('does not escape inside fenced code blocks', () => {
    const input = '```\nfoo @alice bar\n```\nthen @bob';
    const out = markdownToMattermost(input);
    expect(out).toContain('foo @alice bar');
    expect(out).toContain('`@bob`');
  });

  it('does not escape email addresses', () => {
    expect(markdownToMattermost('contact user@example.com')).toBe(
      'contact user@example.com',
    );
  });

  it('passes through markdown structure', () => {
    const md = '# Title\n\n- item one\n- item two\n\n**bold** and _italic_';
    expect(markdownToMattermost(md)).toBe(md);
  });

  it('escapes @username at start of line', () => {
    expect(markdownToMattermost('@alice ping')).toBe('`@alice` ping');
  });
});
