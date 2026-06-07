#!/usr/bin/env node
/**
 * End-to-end smoke against a live `mattermost-preview` container.
 *
 * Drives the actual `MattermostConnector` class (compiled from src/),
 * not a fake — so we get real REST + WS protocol exercise. Verifies:
 *
 *   1. `start()` resolves: REST `/users/me` succeeds, WS auth_challenge ACKed.
 *   2. A real post from a DIFFERENT user surfaces as an `InboundEvent`.
 *   3. A post from the agent's own account is dropped by the self-echo filter.
 *
 * Requires:
 *   - `docker run -d --platform linux/amd64 --name mm-spike -p 8065:8065 \
 *      mattermost/mattermost-preview` running and reachable on :8065.
 *   - `npm run build` against the current branch.
 */

import pino from 'pino';
import { MattermostConnector } from '../dist/channels/connectors/mattermost/mattermost-connector.js';

const baseUrl = 'http://localhost:8065';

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

  // First user (no adminToken) uses open-signup; subsequent users go through
  // the system-admin POST /users with auth (preview disables open signup after
  // the first user lands).
  const create = await postJson(
    `${baseUrl}/api/v4/users`,
    { email, username, password },
    adminToken,
  );
  if (!create.ok) {
    throw new Error(`POST /users (${label}) failed HTTP ${create.status}: ${JSON.stringify(create.body)}`);
  }
  const login = await postJson(`${baseUrl}/api/v4/users/login`, {
    login_id: username,
    password,
  });
  if (!login.ok) {
    throw new Error(`POST /users/login (${label}) failed HTTP ${login.status}: ${JSON.stringify(login.body)}`);
  }
  const token = login.headers.get('Token');
  if (!token) throw new Error(`login (${label}) succeeded but no Token header`);
  return { token, user: login.body, password };
}

const log = (...args) => console.log('[e2e]', ...args);

log('bootstrap agent user (first user → system admin)');
const agent = await createUserAndLogin('agent');
log(`agent user: ${agent.user.username} id=${agent.user.id}`);

log('bootstrap human user (via agent admin token, since open signup is now closed)');
const human = await createUserAndLogin('human', agent.token);
log(`human user: ${human.user.username} id=${human.user.id}`);

log('creating team (agent owner)');
const teamCreate = await postJson(
  `${baseUrl}/api/v4/teams`,
  { name: `e2e-${Math.random().toString(36).slice(2, 10)}`, display_name: 'e2e', type: 'O' },
  agent.token,
);
if (!teamCreate.ok) {
  throw new Error(`POST /teams failed HTTP ${teamCreate.status}: ${JSON.stringify(teamCreate.body)}`);
}
const team = teamCreate.body;
log(`team: ${team.name} id=${team.id}`);

log('adding human to team');
const addHuman = await postJson(
  `${baseUrl}/api/v4/teams/${team.id}/members`,
  { team_id: team.id, user_id: human.user.id },
  agent.token,
);
if (!addHuman.ok) {
  throw new Error(`POST /teams/.../members failed HTTP ${addHuman.status}: ${JSON.stringify(addHuman.body)}`);
}

const tsResp = await getJson(`${baseUrl}/api/v4/teams/${team.id}/channels/name/town-square`, agent.token);
if (!tsResp.ok) {
  throw new Error(`GET town-square failed HTTP ${tsResp.status}: ${JSON.stringify(tsResp.body)}`);
}
const channel = tsResp.body;
log(`channel: ${channel.name} id=${channel.id} type=${channel.type}`);

const events = [];
const logger = pino({ level: 'warn' });
const connector = new MattermostConnector(
  {
    baseUrl,
    sessionToken: agent.token,
    // Triage: whitelist town-square so the human post admits. Without this
    // the connector would drop everything (default-deny since #4).
    channels: [channel.id],
  },
  'e2e-mm',
  logger,
);
connector.onMessage((ev) => {
  events.push(ev);
  log(`InboundEvent: thread=${ev.externalThreadId} sender=${ev.senderId} content="${ev.content}"`);
});

await connector.start();
log(`connector started selfUserId=${connector.getSelfUserIdForTesting()}`);
if (connector.getSelfUserIdForTesting() !== agent.user.id) {
  throw new Error(`selfUserId mismatch: ${connector.getSelfUserIdForTesting()} != ${agent.user.id}`);
}

const humanMsg = `hello from human ${Math.random().toString(36).slice(2, 8)}`;
const humanPost = await postJson(
  `${baseUrl}/api/v4/posts`,
  { channel_id: channel.id, message: humanMsg },
  human.token,
);
if (!humanPost.ok) throw new Error(`human post failed: ${JSON.stringify(humanPost.body)}`);
log(`human posted id=${humanPost.body.id}`);

const humanDeadline = Date.now() + 8_000;
while (Date.now() < humanDeadline && !events.some((e) => e.idempotencyKey === humanPost.body.id)) {
  await new Promise((r) => setTimeout(r, 200));
}

const humanInbound = events.find((e) => e.idempotencyKey === humanPost.body.id);
if (!humanInbound) {
  console.error('[e2e] FAIL: human post did not surface as InboundEvent within 8s');
  await connector.stop();
  process.exit(1);
}

// Reply via connector.send() — this is the #4 outbound path. Should land
// as a real Mattermost post visible from a fresh GET against the API.
const replyBody = `agent reply to ${humanPost.body.id.slice(0, 6)} — cc @${human.user.username} please`;
const replyResult = await connector.send(humanInbound.externalThreadId, { body: replyBody });
if (replyResult.isErr?.()) {
  console.error(`[e2e] FAIL: connector.send() returned error: ${replyResult.error?.message ?? replyResult}`);
  await connector.stop();
  process.exit(1);
}
log('connector.send() ok');

// Read the channel posts back. The human post is top-level, so the reply
// is posted FLAT (no root_id, externalThreadId = bare channel id) and lands
// in the channel main feed — visible even when the server forces
// CollapsedThreads on.
await new Promise((r) => setTimeout(r, 1_000));
const channelPostsResp = await getJson(
  `${baseUrl}/api/v4/channels/${channel.id}/posts?per_page=20`,
  agent.token,
);
if (!channelPostsResp.ok) {
  throw new Error(`GET channel posts failed: ${JSON.stringify(channelPostsResp.body)}`);
}
const postsMap = channelPostsResp.body.posts ?? {};
const allPosts = Object.values(postsMap);
const agentReply = allPosts.find(
  (p) => p.user_id === agent.user.id && p.message.includes(replyBody.split(' — ')[0]),
);
if (!agentReply) {
  console.error('[e2e] FAIL: agent reply not found in channel posts after send()');
  console.error('  posts in channel:', allPosts.map((p) => ({ id: p.id, user_id: p.user_id, root_id: p.root_id, message: p.message })));
  await connector.stop();
  process.exit(1);
}
log(`agent reply found: id=${agentReply.id} root_id=${agentReply.root_id} message="${agentReply.message}"`);
if (agentReply.root_id) {
  console.error(`[e2e] FAIL: agent reply to top-level post should be flat (empty root_id) but was root_id=${agentReply.root_id}`);
  await connector.stop();
  process.exit(1);
}
// format() should have escaped the @<human-username> mention.
if (!agentReply.message.includes('`@' + human.user.username + '`')) {
  console.error(`[e2e] FAIL: agent reply did not escape @${human.user.username}: "${agentReply.message}"`);
  await connector.stop();
  process.exit(1);
}

// Also confirm the agent's own self-echo (the reply we just sent) does
// NOT surface as InboundEvent — the WS would re-deliver it, and the self
// filter must drop it.
await new Promise((r) => setTimeout(r, 2_000));
const selfEchoSeen = events.filter((e) => e.idempotencyKey === agentReply.id);

await connector.stop();

log(`summary: total_inbound=${events.length} human_inbound=1 self_echo_inbound=${selfEchoSeen.length}`);

if (selfEchoSeen.length !== 0) {
  console.error(`[e2e] FAIL: self-echo leaked, saw ${selfEchoSeen.length} event(s) for agent's own reply`);
  process.exit(1);
}
console.log('[e2e] PASS: triage admitted whitelisted human post; agent reply landed flat in the channel main feed with @-escape; self-echo dropped.');
