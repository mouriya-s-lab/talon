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
  { baseUrl, sessionToken: agent.token },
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

const selfMsg = `agent self-echo ${Math.random().toString(36).slice(2, 8)}`;
const selfPost = await postJson(
  `${baseUrl}/api/v4/posts`,
  { channel_id: channel.id, message: selfMsg },
  agent.token,
);
if (!selfPost.ok) throw new Error(`agent self-post failed: ${JSON.stringify(selfPost.body)}`);
log(`agent self-posted id=${selfPost.body.id}`);

await new Promise((r) => setTimeout(r, 2_000));

await connector.stop();

const humanSeen = events.filter((e) => e.idempotencyKey === humanPost.body.id);
const selfSeen = events.filter((e) => e.idempotencyKey === selfPost.body.id);
log(`summary: total=${events.length} human_seen=${humanSeen.length} self_seen=${selfSeen.length}`);

if (humanSeen.length !== 1) {
  console.error(`[e2e] FAIL: expected exactly 1 InboundEvent for human post, got ${humanSeen.length}`);
  process.exit(1);
}
if (selfSeen.length !== 0) {
  console.error(`[e2e] FAIL: self-echo leaked, saw ${selfSeen.length} event(s) for agent's own post`);
  process.exit(1);
}
console.log('[e2e] PASS: human post surfaced; agent self-echo dropped');
