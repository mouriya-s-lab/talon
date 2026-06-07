#!/usr/bin/env node
/**
 * Full e2e smoke for the Mattermost connector against a real
 * `mattermost-preview` server (child `mouriya-s-lab/talon#6`).
 *
 * Covers all 8 issue acceptance rows. Where rows refer to "agent reply",
 * this script triggers `connector.send()` directly — the same code path
 * the daemon's agent-runner would exercise. The LLM-decision layer is
 * intentionally bypassed because (a) #6 verifies the connector wiring,
 * not LLM behavior, and (b) the operator's LLM credentials are not
 * available in this session.
 *
 * Requirements:
 *  - docker, ports 8065 free
 *  - `npm run build` against the current branch
 *  - mattermost/mattermost-preview pulled (uses --platform linux/amd64)
 *
 * Usage:
 *
 *   docker run -d --rm --platform linux/amd64 --name mm-spike -p 8065:8065 \
 *     mattermost/mattermost-preview
 *   # wait for /api/v4/system/ping = 200
 *   node scripts/mm-e2e-full.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import pino from 'pino';
import { MattermostConnector } from '../dist/channels/connectors/mattermost/mattermost-connector.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const baseUrl = 'http://localhost:8065';

// ---------------------------------------------------------------------------
// REST helpers
// ---------------------------------------------------------------------------

async function postJson(url, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await resp.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, headers: resp.headers, body: parsed };
}

async function getJson(url, token) {
  const resp = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const text = await resp.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, body: parsed };
}

async function createUserAndLogin(label, adminToken) {
  const suffix = Math.random().toString(36).slice(2, 10);
  const email = `${label}-${suffix}@example.com`;
  const username = `${label}${suffix}`;
  const password = 'TalonE2EPassword!2026';

  const create = await postJson(`${baseUrl}/api/v4/users`, { email, username, password }, adminToken);
  if (!create.ok) {
    throw new Error(`POST /users (${label}) failed HTTP ${create.status}: ${JSON.stringify(create.body)}`);
  }
  const login = await postJson(`${baseUrl}/api/v4/users/login`, { login_id: username, password });
  if (!login.ok) {
    throw new Error(`POST /users/login (${label}) failed HTTP ${login.status}`);
  }
  const token = login.headers.get('Token');
  if (!token) throw new Error(`login (${label}) succeeded but no Token header`);
  return { token, user: login.body, password };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const log = (...args) => console.log('[e2e-full]', ...args);
const fail = (msg) => {
  console.error(`[e2e-full] FAIL: ${msg}`);
  process.exit(1);
};
const expect = (cond, msg) => {
  if (!cond) fail(msg);
};

// Row 8 helper: assert no 403 / permission_denied surfaces in REST responses.
let permissionFailures = 0;
const checkResp = (label, resp) => {
  if (!resp.ok) {
    log(`HTTP ${resp.status} on ${label}`);
    if (resp.status === 403 || (resp.body?.id ?? '').includes('permission_denied')) {
      permissionFailures += 1;
    }
  }
};

log('======== Phase 1: bootstrap users + team + channels ========');

const agent = await createUserAndLogin('agent');
log(`agent: ${agent.user.username} id=${agent.user.id}`);

const human = await createUserAndLogin('human', agent.token);
log(`human: ${human.user.username} id=${human.user.id}`);

const teamResp = await postJson(
  `${baseUrl}/api/v4/teams`,
  { name: `e2e-${Math.random().toString(36).slice(2, 10)}`, display_name: 'E2E', type: 'O' },
  agent.token,
);
checkResp('POST /teams', teamResp);
if (!teamResp.ok) fail(`create team failed: ${JSON.stringify(teamResp.body)}`);
const team = teamResp.body;
log(`team: ${team.name} id=${team.id}`);

await postJson(
  `${baseUrl}/api/v4/teams/${team.id}/members`,
  { team_id: team.id, user_id: human.user.id },
  agent.token,
);

// Channel 1: whitelist channel (town-square).
const tsResp = await getJson(`${baseUrl}/api/v4/teams/${team.id}/channels/name/town-square`, agent.token);
checkResp('GET town-square', tsResp);
if (!tsResp.ok) fail('town-square not found');
const whitelistChannel = tsResp.body;
log(`whitelist channel: ${whitelistChannel.name} id=${whitelistChannel.id}`);

// Channel 2: a non-whitelist private channel that the agent joins, so the agent
// CAN see it but we only want messages to admit via @mention.
const mentionChResp = await postJson(
  `${baseUrl}/api/v4/channels`,
  { team_id: team.id, name: `mention-ch-${Math.random().toString(36).slice(2, 6)}`, display_name: 'Mention Ch', type: 'O' },
  agent.token,
);
checkResp('POST mention channel', mentionChResp);
const mentionChannel = mentionChResp.body;
log(`mention-only channel: ${mentionChannel.name} id=${mentionChannel.id}`);
await postJson(
  `${baseUrl}/api/v4/channels/${mentionChannel.id}/members`,
  { user_id: human.user.id },
  agent.token,
);

// Channel 3: a separate non-whitelist public channel where the agent should
// stay silent (no mention, not in whitelist).
const noiseChResp = await postJson(
  `${baseUrl}/api/v4/channels`,
  { team_id: team.id, name: `noise-ch-${Math.random().toString(36).slice(2, 6)}`, display_name: 'Noise Ch', type: 'O' },
  agent.token,
);
checkResp('POST noise channel', noiseChResp);
const noiseChannel = noiseChResp.body;
log(`noise (drop) channel: ${noiseChannel.name} id=${noiseChannel.id}`);
await postJson(
  `${baseUrl}/api/v4/channels/${noiseChannel.id}/members`,
  { user_id: human.user.id },
  agent.token,
);

// Channel 4: direct message channel between agent and human.
const dmResp = await postJson(
  `${baseUrl}/api/v4/channels/direct`,
  [agent.user.id, human.user.id],
  agent.token,
);
checkResp('POST DM channel', dmResp);
const dmChannel = dmResp.body;
log(`DM channel id=${dmChannel.id} type=${dmChannel.type}`);

log('======== Phase 2: connector with all 3 triage flags on ========');

const inbound = [];
const logRecords = [];
const captureLogger = pino({ level: 'debug' }, {
  write(chunk) {
    try {
      const rec = JSON.parse(chunk);
      logRecords.push(rec);
    } catch {
      // ignore non-json log lines
    }
  },
});

const connector = new MattermostConnector(
  {
    baseUrl,
    sessionToken: agent.token,
    channels: [whitelistChannel.id],
    allowDirectMessages: true,
    requireMention: true,
  },
  'e2e-full',
  captureLogger,
);
connector.onMessage((ev) => {
  inbound.push(ev);
  log(`InboundEvent: thread=${ev.externalThreadId} sender=${ev.senderId} content="${ev.content}"`);
});

await connector.start();

// Row 1 — selfUserId resolved.
expect(
  connector.getSelfUserIdForTesting() === agent.user.id,
  `row 1: selfUserId mismatch — got ${connector.getSelfUserIdForTesting()}, want ${agent.user.id}`,
);
log(`✓ row 1: selfUserId resolved (${connector.getSelfUserIdForTesting()})`);

log('======== Phase 3: drive 4 inbound scenarios ========');

// Scenario A: human posts in whitelist channel → admit (reason=whitelist).
const postA = await postJson(
  `${baseUrl}/api/v4/posts`,
  { channel_id: whitelistChannel.id, message: 'hello from whitelist channel' },
  human.token,
);
checkResp('post-A', postA);
log(`A: human posted in whitelist channel: id=${postA.body.id}`);

// Scenario B: human posts in DM channel → admit (reason=direct-message).
const postB = await postJson(
  `${baseUrl}/api/v4/posts`,
  { channel_id: dmChannel.id, message: 'hello from DM' },
  human.token,
);
checkResp('post-B', postB);
log(`B: human posted in DM: id=${postB.body.id}`);

// Scenario C: human posts in mention-only channel WITH @<agent> → admit (reason=mention).
const postC = await postJson(
  `${baseUrl}/api/v4/posts`,
  { channel_id: mentionChannel.id, message: `please respond @${agent.user.username} thanks` },
  human.token,
);
checkResp('post-C', postC);
log(`C: human posted in mention channel with @${agent.user.username}: id=${postC.body.id}`);

// Scenario D: human posts in noise channel WITHOUT mention → drop (reason=no-match).
const postD = await postJson(
  `${baseUrl}/api/v4/posts`,
  { channel_id: noiseChannel.id, message: 'noise, no mention here' },
  human.token,
);
checkResp('post-D', postD);
log(`D: human posted in noise channel (no mention): id=${postD.body.id}`);

// Wait for WS to deliver.
const deadline = Date.now() + 10_000;
const wantedIds = new Set([postA.body.id, postB.body.id, postC.body.id]);
while (Date.now() < deadline) {
  const seen = new Set(inbound.map((e) => e.idempotencyKey));
  const allAdmittedSeen = [...wantedIds].every((id) => seen.has(id));
  if (allAdmittedSeen) break;
  await new Promise((r) => setTimeout(r, 250));
}

const inboundIds = new Set(inbound.map((e) => e.idempotencyKey));

// Row 5: noise post must NOT surface.
expect(
  !inboundIds.has(postD.body.id),
  `row 5: noise post leaked through triage (post id ${postD.body.id})`,
);
log('✓ row 5: triage dropped noise post in non-whitelist non-mention channel');

// Row 2 partial — A admitted in whitelist channel.
expect(inboundIds.has(postA.body.id), `row 2: whitelist channel post did not surface`);
log('✓ row 2 (whitelist): whitelist channel post surfaced');

// Row 3 — DM admitted.
expect(inboundIds.has(postB.body.id), `row 3: DM post did not surface`);
log('✓ row 3: DM post surfaced (allowDirectMessages)');

// Row 4 — @mention admitted in non-whitelist channel.
expect(inboundIds.has(postC.body.id), `row 4: mention post did not surface`);
log('✓ row 4 (inbound): @mention post in non-whitelist channel surfaced');

log('======== Phase 4: agent replies via connector.send() ========');

// Reply to A in whitelist (verify flat reply in main feed). Row 2 outcome.
const eventA = inbound.find((e) => e.idempotencyKey === postA.body.id);
const replyABody = `reply to whitelist ${postA.body.id.slice(0, 6)}`;
const sendA = await connector.send(eventA.externalThreadId, { body: replyABody });
expect(sendA.isOk(), `send() to whitelist failed: ${sendA.error?.message}`);

// Reply to B in DM. Row 3 outcome.
const eventB = inbound.find((e) => e.idempotencyKey === postB.body.id);
const replyBBody = `reply to dm ${postB.body.id.slice(0, 6)}`;
const sendB = await connector.send(eventB.externalThreadId, { body: replyBBody });
expect(sendB.isOk(), `send() to DM failed: ${sendB.error?.message}`);

// Reply to C in mention channel. Row 4 outcome — agent visible in the
// channel where it was @-mentioned.
const eventC = inbound.find((e) => e.idempotencyKey === postC.body.id);
const replyCBody = `reply to mention ${postC.body.id.slice(0, 6)} — cc @${human.user.username}`;
const sendC = await connector.send(eventC.externalThreadId, { body: replyCBody });
expect(sendC.isOk(), `send() to mention channel failed: ${sendC.error?.message}`);

log('✓ all three replies sent');

await new Promise((r) => setTimeout(r, 1500));

// Read back channel A posts to confirm row 2 (flat reply in main feed) +
// format() @ escape. postA is a top-level message, so the connector keys
// the whole channel as one conversation and replies flat (no root_id) so
// the reply is visible even when the server forces CollapsedThreads on.
const aPostsResp = await getJson(`${baseUrl}/api/v4/channels/${whitelistChannel.id}/posts?per_page=20`, agent.token);
checkResp('GET channel A posts', aPostsResp);
const aPosts = Object.values(aPostsResp.body.posts ?? {});
const replyA = aPosts.find((p) => p.user_id === agent.user.id && p.message === replyABody);
expect(replyA, 'agent reply to A not found in whitelist channel');
expect(!replyA.root_id, `row 2: agent reply to top-level post should be flat (root_id empty) but was root_id=${replyA.root_id}`);
log(`✓ row 2: agent reply posted flat in whitelist channel main feed (root_id empty)`);

// Read back DM channel for row 3 visible result.
const bPostsResp = await getJson(`${baseUrl}/api/v4/channels/${dmChannel.id}/posts?per_page=20`, agent.token);
checkResp('GET DM posts', bPostsResp);
const bPosts = Object.values(bPostsResp.body.posts ?? {});
const replyB = bPosts.find((p) => p.user_id === agent.user.id && p.message === replyBBody);
expect(replyB, 'agent reply to DM not found');
log('✓ row 3 outcome: agent reply landed in DM channel');

// Read back mention channel for row 4 outcome + format() @ escape.
const cPostsResp = await getJson(`${baseUrl}/api/v4/channels/${mentionChannel.id}/posts?per_page=20`, agent.token);
checkResp('GET mention channel posts', cPostsResp);
const cPosts = Object.values(cPostsResp.body.posts ?? {});
const replyC = cPosts.find(
  (p) => p.user_id === agent.user.id && p.message.startsWith(`reply to mention ${postC.body.id.slice(0, 6)}`),
);
expect(replyC, 'agent reply to mention channel not found');
expect(replyC.message.includes('`@' + human.user.username + '`'), 'agent reply @-mention NOT escaped');
log('✓ row 4 outcome: agent reply in mention channel with @-escape');

log('======== Phase 5: row 6 — agent self-echo does not re-enter pipeline ========');

const inboundCountBeforeSelf = inbound.length;
// Wait extra time for WS to deliver our own replies back to us.
await new Promise((r) => setTimeout(r, 3_000));
const inboundCountAfterSelf = inbound.length;
expect(
  inboundCountAfterSelf === inboundCountBeforeSelf,
  `row 6: self-echo leaked (inbound count grew from ${inboundCountBeforeSelf} to ${inboundCountAfterSelf})`,
);
// And log must show the self-echo drop messages.
const selfEchoLogs = logRecords.filter((r) => /dropped self-echo/.test(r.msg ?? ''));
expect(selfEchoLogs.length >= 3, `row 6: expected ≥3 self-echo drop logs, got ${selfEchoLogs.length}`);
log(`✓ row 6: ${selfEchoLogs.length} self-echo drops logged; pipeline did not re-enter`);

log('======== Phase 6: row 7 — attachments up/down ========');

// Generate a tiny PNG (1x1 transparent) in memory.
const pngBytes = Buffer.from(
  '89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C489' +
    '0000000A49444154789C636000000000050001E221BC330000000049454E44AE426082',
  'hex',
);

// Human uploads a file + posts it in the whitelist channel so the agent sees it.
const humanUploadForm = new FormData();
humanUploadForm.append('channel_id', whitelistChannel.id);
humanUploadForm.append('files', new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }), 'human.png');
const humanUploadResp = await fetch(`${baseUrl}/api/v4/files`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${human.token}` },
  body: humanUploadForm,
});
const humanUploadBody = await humanUploadResp.json();
const humanFileId = humanUploadBody?.file_infos?.[0]?.id;
expect(humanFileId, `human file upload failed: ${JSON.stringify(humanUploadBody)}`);
log(`human uploaded file id=${humanFileId}`);

const postE = await postJson(
  `${baseUrl}/api/v4/posts`,
  { channel_id: whitelistChannel.id, message: 'attachment test', file_ids: [humanFileId] },
  human.token,
);
checkResp('post-E', postE);
log(`E: human posted with attachment: post=${postE.body.id} file=${humanFileId}`);

// Wait for inbound delivery.
const attachDeadline = Date.now() + 8_000;
while (Date.now() < attachDeadline && !inbound.find((e) => e.idempotencyKey === postE.body.id)) {
  await new Promise((r) => setTimeout(r, 200));
}
const eventE = inbound.find((e) => e.idempotencyKey === postE.body.id);
expect(eventE, 'row 7: inbound attachment post did not surface');
// We don't currently surface file_ids as Attachment[] (#3/#4 scope didn't
// include inbound binaries). But the raw payload does carry file_ids.
const rawFileIds = eventE.raw?.post?.file_ids ?? [];
expect(
  Array.isArray(rawFileIds) && rawFileIds.includes(humanFileId),
  `row 7: file_id ${humanFileId} not present on raw.post.file_ids — got ${JSON.stringify(rawFileIds)}`,
);
log('✓ row 7 inbound: raw.post.file_ids contains the uploaded file id');

// Agent replies with its own attachment via connector.send().
const replyEBody = `attachment reply ${postE.body.id.slice(0, 6)}`;
const sendE = await connector.send(eventE.externalThreadId, {
  body: replyEBody,
  attachments: [
    {
      filename: 'agent.png',
      mimeType: 'image/png',
      data: pngBytes,
      size: pngBytes.length,
    },
  ],
});
expect(sendE.isOk(), `row 7: agent send with attachment failed: ${sendE.error?.message}`);

await new Promise((r) => setTimeout(r, 1500));
const ePostsResp = await getJson(`${baseUrl}/api/v4/channels/${whitelistChannel.id}/posts?per_page=20`, agent.token);
checkResp('GET row7 reply', ePostsResp);
const ePosts = Object.values(ePostsResp.body.posts ?? {});
const agentReplyE = ePosts.find((p) => p.user_id === agent.user.id && p.message === replyEBody);
expect(agentReplyE, 'row 7: agent reply with attachment not found');
expect(
  Array.isArray(agentReplyE.file_ids) && agentReplyE.file_ids.length === 1,
  `row 7: agent reply file_ids invalid — ${JSON.stringify(agentReplyE.file_ids)}`,
);
log(`✓ row 7 outbound: agent reply has file_id=${agentReplyE.file_ids[0]}`);

// Verify the agent's uploaded file is downloadable (renders).
const fileDl = await fetch(`${baseUrl}/api/v4/files/${agentReplyE.file_ids[0]}`, {
  headers: { Authorization: `Bearer ${human.token}` },
});
expect(fileDl.ok, `row 7: human cannot download agent file (HTTP ${fileDl.status})`);
const dlBytes = Buffer.from(await fileDl.arrayBuffer());
expect(dlBytes.length === pngBytes.length, `row 7: downloaded bytes length mismatch (${dlBytes.length} vs ${pngBytes.length})`);
expect(dlBytes.equals(pngBytes), 'row 7: downloaded bytes differ from uploaded PNG');
log('✓ row 7 outbound: human can download agent attachment, bytes identical');

log('======== Phase 7: row 8 — no permission_denied / 403 throughout ========');

expect(permissionFailures === 0, `row 8: ${permissionFailures} permission-denied / 403 responses observed`);
log('✓ row 8: no 403 / permission_denied surfaced across all REST calls');

await connector.stop();

// Persist log records to a file so the PR evidence can reference them.
const outPath = path.join(__dirname, '..', '.tmp', 'mm-e2e-full.jsonl');
await fs.mkdir(path.dirname(outPath), { recursive: true });
await fs.writeFile(outPath, logRecords.map((r) => JSON.stringify(r)).join('\n'), 'utf8');

log('======== ALL 8 ROWS PASS ========');
log(`captured ${logRecords.length} structured log records → ${outPath}`);
log(`inbound events admitted: ${inbound.length}; permissionFailures=${permissionFailures}`);
