#!/usr/bin/env node
/**
 * Spike script — verify that talon's Mattermost WS protocol assumptions
 * (issue #3 row 5: `authentication_challenge` is accepted by a real
 * Mattermost v4 server) hold against a live instance.
 *
 * Usage:
 *
 *   node scripts/spike-mm-ws.mjs \
 *     --base-url http://localhost:8065 \
 *     --token   <pat-or-session-token>
 *
 * Or (one-shot pipeline against `mattermost/mattermost-preview`):
 *
 *   docker run -d --rm --name mm-spike -p 8065:8065 \
 *     mattermost/mattermost-preview
 *   # …wait for server to come up (curl /api/v4/system/ping returns OK)…
 *   node scripts/spike-mm-ws.mjs --bootstrap
 *
 * `--bootstrap` mode creates an admin user, logs in, and uses the session
 * token automatically. Useful for repeatable smoke; not for production.
 */

import http from 'node:http';
import { WebSocket } from 'ws';

const args = parseArgs(process.argv.slice(2));
const baseUrl = (args['base-url'] ?? 'http://localhost:8065').replace(/\/+$/u, '');
const log = (...rest) => console.log('[spike]', ...rest);
const errorAndExit = (msg, code = 1) => {
  console.error(`[spike] FAIL: ${msg}`);
  process.exit(code);
};

let token = args.token;

if (args.bootstrap) {
  log('bootstrap mode: creating throwaway admin + session token');
  token = await bootstrapAdminAndLogin(baseUrl);
}

if (!token) {
  errorAndExit('missing --token (or use --bootstrap against mattermost-preview)');
}

// 1. /users/me — REST sanity check.
const meResp = await fetch(`${baseUrl}/api/v4/users/me`, {
  headers: { Authorization: `Bearer ${token}` },
});
if (!meResp.ok) {
  errorAndExit(`/users/me returned HTTP ${meResp.status}`);
}
const me = await meResp.json();
log(`/users/me OK — id=${me.id} username=${me.username}`);

// 2. WS connect + authentication_challenge.
const wsUrl = baseUrl.replace(/^http/, 'ws') + '/api/v4/websocket';
log(`connecting WS → ${wsUrl}`);
const ws = new WebSocket(wsUrl);

const helloP = new Promise((resolve, reject) => {
  let helloSeen = false;
  let authAcked = false;
  const timer = setTimeout(() => {
    if (!authAcked) reject(new Error('auth_challenge timeout (15s)'));
  }, 15_000);
  ws.on('open', () => {
    log('ws open — sending auth_challenge');
    ws.send(JSON.stringify({ seq: 1, action: 'authentication_challenge', data: { token } }));
  });
  ws.on('message', (raw) => {
    const text = raw.toString('utf8');
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      log(`<non-json frame: ${text.slice(0, 80)}>`);
      return;
    }
    if (frame.event === 'hello') {
      helloSeen = true;
      log(`hello received: server_version=${frame.data?.server_version ?? '<missing>'}`);
    }
    if (frame.status === 'OK' && frame.seq_reply === 1) {
      authAcked = true;
      log('auth_challenge ACK OK (seq_reply=1)');
    }
    if (frame.status === 'FAIL' && frame.seq_reply === 1) {
      clearTimeout(timer);
      reject(new Error(`auth_challenge FAIL: ${JSON.stringify(frame.error ?? null)}`));
      return;
    }
    if (helloSeen && authAcked) {
      clearTimeout(timer);
      resolve();
    }
  });
  ws.on('error', (err) => {
    clearTimeout(timer);
    reject(err);
  });
  ws.on('close', (code, reason) => {
    if (!authAcked) {
      clearTimeout(timer);
      reject(new Error(`ws closed before auth ack (code ${code}, reason=${reason.toString()})`));
    }
  });
});

try {
  await helloP;
  log('PASS — hello + auth_challenge ACK observed against real Mattermost server.');
  ws.close(1000, 'spike done');
  process.exit(0);
} catch (e) {
  errorAndExit(`WS flow failed: ${e.message}`);
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    }
  }
  return out;
}

async function bootstrapAdminAndLogin(baseUrl) {
  const suffix = randomSuffix();
  const email = `spike-${suffix}@example.com`;
  const username = `spike${suffix}`;
  const password = 'SpikePass!123';

  const createResp = await fetch(`${baseUrl}/api/v4/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, username, password }),
  });
  if (!createResp.ok && createResp.status !== 403) {
    errorAndExit(`POST /users returned HTTP ${createResp.status}: ${await createResp.text()}`);
  }
  log(`bootstrap user created: ${username} (${email}); password=${password}`);

  const loginResp = await fetch(`${baseUrl}/api/v4/users/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login_id: username, password }),
  });
  if (!loginResp.ok) {
    errorAndExit(`POST /users/login returned HTTP ${loginResp.status}: ${await loginResp.text()}`);
  }
  const sessionToken = loginResp.headers.get('Token');
  if (!sessionToken) {
    errorAndExit('login succeeded but no `Token` response header');
  }
  log(`bootstrap login OK — using session token (len=${sessionToken.length})`);
  return sessionToken;
}

function randomSuffix() {
  return Math.random().toString(36).slice(2, 10);
}
