---
name: add-mattermost
description: |
  Add Mattermost as a channel using a real user account (not a bot integration).
  Use when the user says "add mattermost", "connect mattermost",
  "set up mattermost", or "mattermost channel".
triggers:
  - "add mattermost"
  - "connect mattermost"
  - "mattermost channel"
  - "mattermost user account"
---

# Add Mattermost Channel (user-account form)

Walk the user through adding a Mattermost channel to Talon. Unlike Slack /
Discord / Telegram which use bot integrations, Talon's Mattermost connector
runs as a **real Mattermost user account** so the agent has full user
permissions: it can read any channel it's a member of, send DMs, and post
in private channels. This form trades the bot's "obviously not a human"
signal for a much larger permission surface — see "身份风险" below before
proceeding.

One question at a time. Never assume the user already has the right
account; ask first.

## Phase 1: 身份风险 — 必读

Ask, exactly:

> **重要：你是要让 Talon 用一个**专用 agent 账户**登录，还是用你本人的
> Mattermost 账户？强烈建议创建一个**专用 agent 账户**（用户名比如
> `talon-<persona>`），不要用你本人账户。原因：Talon 发的每一条消息在
> Mattermost 审计日志、其他成员的视角里都会归属于 token 持有者本人——
> agent 误发等于本人误发，事后无法挽回。**

If the user wants to use their own account anyway, document the decision
explicitly in the channel config (e.g. via a comment in `talond.yaml`) so
future operators see it. Default to refusing to proceed until they
confirm.

Wait for the user's choice.

## Phase 2: Pre-flight

Check if a mattermost channel already exists:

```bash
npx talonctl list-channels
```

If one exists, ask whether to add another (multi-account / multi-instance)
or reconfigure.

Confirm Mattermost server version:

```bash
curl -s "${MATTERMOST_BASE_URL}/api/v4/system/ping" | jq
```

Talon requires Mattermost v6+ (we test against v7+ and v11+). If the
server is older, surface the version and ask the user how they want to
proceed — older versions may lack `authentication_challenge` WebSocket
support or the `/api/v4/files` two-step upload semantics this connector
depends on.

## Phase 3: Create the dedicated agent account

If the user confirmed Phase 1 wants a dedicated account, walk them through:

> ### 1. Create the user
>
> A system admin must create the account (Mattermost typically disables
> open signup after the first user). In the Mattermost system console:
>
> - **System Console** → **User Management** → **Users**
> - **Add User** → fill in email, username (suggest `talon-<persona>`),
>   strong password
> - Sign in as that user once to accept the welcome workflow
>
> ### 2. Enable Personal Access Tokens (system-wide)
>
> PAT issuance is off by default. In the system console:
>
> - **System Console** → **Integrations** → **Integration Management**
> - Set **Enable Personal Access Tokens** to `true`, save
>
> ### 3. Issue a PAT for the agent user
>
> Two paths — the system admin can do this on the user's behalf:
>
> - **System Console** → **User Management** → **Users** → click the agent
>   user → **Manage Tokens** → **Create New Token** → copy the displayed
>   token (it is shown ONCE).
>
> Or the agent user can do it themselves once logged in:
>
> - Click their avatar → **Profile** → **Security** → **Personal Access
>   Tokens** → **Create Token** → copy.
>
> ### 4. Invite the agent user into relevant teams
>
> The user account only sees teams it has joined. Invite the agent to
> each team where it should listen.

Wait for the user to provide:

- `MATTERMOST_BASE_URL` (server URL, with or without `/api/v4`)
- `MATTERMOST_TOKEN` (the PAT)
- The agent's username (used for `@mention` triage)

## Phase 4: Pick triage flags

Talon's Mattermost connector defaults to **drop everything** because a
user account can see every channel and DM in every team it has joined.
You must explicitly opt in to at least one of four triage flags before
the connector emits any inbound event:

| Flag | Effect |
|------|--------|
| `channels: [<id>, ...]` | Admit `posted` events from these channel IDs |
| `allowDirectMessages: true` | Admit any DM (channel type `D`) sent to the agent account |
| `requireMention: true` | Admit any post whose body contains `@<agent-username>` (plain text, not in code) |
| `respondToAllChannels: true` | "Member = listen": admit every post in any non-DM channel the agent account is a member of, no whitelist/mention needed. Scope is controlled by which channels the account is added to. |

Multiple flags can be combined — admit if ANY flag matches. Mattermost
`system_*` posts (joins/leaves/header changes) are always dropped, so the
agent never replies to "X joined the channel" noise.

**Reply placement:** replies to a top-level message are posted **flat** in
the channel/DM main feed (no `root_id`) so they're visible even when the
server forces `CollapsedThreads` on; only a message already inside a native
Mattermost thread gets a threaded reply.

Ask the user the triage questions, one at a time (the fourth only if they
want "respond to everything in joined channels"):

1. **"Do you want the agent to respond in specific channels (whitelist)?
   If yes, give me the channel IDs."**

   To find a channel ID: in the Mattermost web client, open the channel →
   click the channel name → **View Info** → the ID is at the bottom. Or
   via API:

   ```bash
   curl -s -H "Authorization: Bearer $MATTERMOST_TOKEN" \
     "${MATTERMOST_BASE_URL}/api/v4/teams/<team-id>/channels/name/<channel-name>" \
     | jq '{id, name, type}'
   ```

2. **"Do you want the agent to respond to all DMs sent to its account?"**

3. **"Do you want the agent to respond only when @-mentioned in shared
   channels? If yes, what is the agent's username?"**

4. **"Or do you want the agent to respond to *every* message in *any*
   channel it's added to (no @ needed)?"** — if yes, set
   `respondToAllChannels: true` and control scope purely by channel
   membership.

If the user answers "no" to all four, refuse to continue — the connector
would warn-and-drop everything at runtime. Loop back to question 1.

## Phase 5: Add the channel

```bash
npx talonctl add-channel --name <name> --type mattermost
```

Then edit `talond.yaml` to set the config. **Never inline the token**;
always use a `${VAR}` reference.

Example — whitelist channels only:

```yaml
config:
  baseUrl: ${MATTERMOST_BASE_URL}
  token: ${MATTERMOST_TOKEN}
  channels:
    - "channel-id-1"
    - "channel-id-2"
  allowDirectMessages: false
  requireMention: false
```

Example — DM + mention combined:

```yaml
config:
  baseUrl: ${MATTERMOST_BASE_URL}
  token: ${MATTERMOST_TOKEN}
  channels: []
  allowDirectMessages: true
  requireMention: true
```

Example — broad mention-gated:

```yaml
config:
  baseUrl: ${MATTERMOST_BASE_URL}
  token: ${MATTERMOST_TOKEN}
  channels: []
  allowDirectMessages: false
  requireMention: true
```

Example — respond to everything in any joined channel + DMs (no @ needed):

```yaml
config:
  baseUrl: ${MATTERMOST_BASE_URL}
  token: ${MATTERMOST_TOKEN}
  channels: []
  allowDirectMessages: true
  requireMention: false
  respondToAllChannels: true
```

Tell the user to add to `.env`:

```
MATTERMOST_BASE_URL=https://mattermost.example.com
MATTERMOST_TOKEN=<the PAT or session token>
```

## Phase 6: Bind a Persona

```bash
npx talonctl list-personas
npx talonctl bind --persona <name> --channel <channel-name>
```

## Phase 7: Validate

```bash
npx talonctl env-check
npx talonctl doctor
```

Confirm logs show `mattermost: self identity resolved` with the agent
user's id + username; if not, the PAT is bad or the base URL is wrong.

## Phase 8: Verify

Tell the user:

> 1. Make sure talond is running (or restart it).
> 2. From a **different account**, send a message that matches your
>    triage rule:
>    - For `channels` whitelist: post in a whitelisted channel.
>    - For `allowDirectMessages`: DM the agent user.
>    - For `requireMention`: include `@<agent-username>` in a non-DM
>      channel that the agent is a member of.
> 3. You should see the agent reply within a few seconds.
>
> If you post **from the agent's own account**, nothing happens — that's
> the self-echo filter doing its job.

If it doesn't work:

```bash
# Check logs
journalctl --user -u talond -f
# (or `docker logs talond`)
```

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `triage flags all off` warning at startup | Add at least one of `channels` / `allowDirectMessages` / `requireMention` / `respondToAllChannels` (Phase 4). |
| Agent never responds in a channel it should | Confirm the agent account is a **member** of the channel (the WS only delivers posts for member channels). Then check the channel ID is in `channels` (case-sensitive), or set `respondToAllChannels: true`, or rely on `requireMention` with `@<exact-agent-username>` outside code blocks. |
| Reply landed in a thread / not visible in the channel | The server forces `CollapsedThreads` on and the post was inside a native thread. Top-level messages get flat replies; this only affects messages already in a thread. |
| `/users/me failed` at startup | PAT is invalid or expired, or `baseUrl` is wrong. Reissue token; verify base URL matches the server. |
| `WebSocket auth FAIL` at startup | PAT is rejected by WS auth. Often means PAT was revoked or the user account was disabled. |
| Repeated reconnects in logs | Server cuts WS — usually network or server-side. The connector backs off exponentially up to 60s. |
| Agent floods replies because of self echo | Should not happen — self-echo is filtered. Check logs for `mattermost: dropped self-echo`; if missing, the connector may have an old config without the self filter. |
| Agent posts look like the operator | Phase 1 was skipped. Either switch to a dedicated agent account, or accept that the operator owns every reply Talon makes. |

## Config Reference

```yaml
channels:
  - name: my-mattermost
    type: mattermost
    config:
      baseUrl: ${MATTERMOST_BASE_URL}     # Required, http(s)://host (with or without /api/v4)
      token: ${MATTERMOST_TOKEN}          # Personal access token (recommended)
      # sessionToken: ${MATTERMOST_SESSION_TOKEN}  # Alternative: session from /users/login
      # bearerToken:  ${MATTERMOST_BEARER}         # Alternative: OAuth bearer
      channels: []                        # Whitelist channel IDs
      allowDirectMessages: false          # Admit all DMs to the agent account
      requireMention: false               # Admit non-DM posts that @-mention the agent
      respondToAllChannels: false         # Admit every post in any member channel (no @ needed)
      heartbeatIntervalMs: 30000          # Optional WS heartbeat (default 30s)
      reconnectInitialBackoffMs: 1000     # Optional reconnect tuning
      reconnectMaxBackoffMs: 60000
```

`token` / `sessionToken` / `bearerToken` are mutually exclusive — set
exactly one. Empty strings are treated as unset.

## How It Works

- Talon connects to `wss://<host>/api/v4/websocket`, sends
  `authentication_challenge` carrying your token, and subscribes to
  `posted` events. REST writes go through `/api/v4/posts` and
  `/api/v4/files` (two-step upload).
- Self-echo filter: `GET /users/me` is called at startup and the user id
  is cached; any inbound post with `user_id === self_id` is dropped
  before triage runs.
- Mattermost `system_*` posts (joins/leaves/header changes) are dropped
  right after parsing, before self-echo and triage.
- Triage runs after self-echo. With all four flags off the connector
  drops everything and warns once at startup. Multiple flags are OR'd.
  `respondToAllChannels` admits every non-DM member-channel post; DMs stay
  gated by `allowDirectMessages`.
- Outbound `send()` decodes the pipeline's `externalThreadId`: a bare
  `channel_id` posts a **flat** reply into the channel/DM main feed, while
  `channel_id:root_id` threads the reply inside a native Mattermost thread.
  Top-level inbound messages produce the flat form so replies stay visible
  even when the server forces `CollapsedThreads` on.
- Markdown is mostly passthrough; plain-text `@username` is wrapped in
  backticks to avoid accidentally paging real users. Mentions inside
  code regions are left alone.
- The connector runs as a real user account by design. Do not point it at
  your personal account in production.
