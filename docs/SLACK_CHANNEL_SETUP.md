# Slack channel setup

Zora joins Slack over **Socket Mode** (outbound WebSocket: no public URL, no webhook route).
Messages go through the same ChannelManager pipeline as Signal/Telegram: identity → policy gate → CaMeL quarantine.

## Slack app (Richard / workspace admin)

1. Create an app, enable **Socket Mode**, create an app-level token with `connections:write` (`xapp-…`).
2. Bot scopes: `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `im:write`.
3. Subscribe to bot events: `app_mention`, `message.im`.
4. Install to the workspace (`xoxb-…`) and invite the bot to `#zora-agents`.
5. Optional: to reply in a thread Zora answered without mentioning her again, add the scope `channels:history` (and `groups:history` for private channels) and the event `message.channels` (`message.groups`), then reinstall. Zora still ignores every other channel message.

## Conversations

Zora keeps the last few turns with each person on each channel (six turns, each cut to 800 characters, forgotten after 30 minutes idle or a daemon restart), so a follow-up such as a bare email address is read as the answer to what she asked. Only senders whose own words reach Zora (`trusted_admin`, `trusted_user`, or `share_original_text = true`) get this, never a team mailbox, and nothing from other people in a channel is included. The history is held in memory only.

Tokens are credentials: provision them through OneCLI as `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`. Never commit them.
The adapter starts only when both are set and `channel-policy.toml` exists.

## Who may talk to Zora

Unknown senders get no reply (INVARIANT-3). Add each Slack **user ID** (`U…`, from the profile's "Copy member ID") to `channel-policy.toml`, using the ID as `phone`:

```toml
[[channel_policy.users]]
phone = "U0123ABCD"
name = "Richard"
channels = ["all"]
role = "trusted_admin"   # the owner: answers approvals and gets connectors (#318)
```

Give `trusted_admin` to the owner only. Anyone else you let talk to Zora gets
`trusted_user`.

The role needs a capability set in the same file. To let Zora remember what
you told it, include the three memory read tools:

```toml
[capability_sets.trusted_admin]
tools = ["read_file", "web_search", "web_fetch",
         "memory_search", "recall_context", "graph_recall"]
destructive_ops = false
action_budget = 30
```

For `trusted_admin` and `trusted_user`, Zora sees your own words, quoted, next
to the goal the quarantine step extracts, so a short chat message gets a real
reply (#277). Set `share_original_text = false` in a capability set to send
only the extracted goal.

Trusted senders can also ask Zora to look around (`ls ~/projects`, `cat`,
`grep`, `find`) without `bash` in their tools: read-only commands run freely,
and anything that writes still needs `bash` (#284). `git` is not included yet,
because even `git status` can run commands from a repository's own config. PolicyEngine's
allowed commands and denied paths still apply. Set `read_commands = false` in a
capability set to turn this off.

### Tools the owner gets without listing them (#318)

`trusted_admin` and `trusted_user` also get Zora's safe-by-default tools, so a
new one works from Slack without editing this file:

- reads: `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`;
- `check_permissions`, `request_permissions`;
- memory: `memory_search`, `recall_context`, `graph_recall`, `memory_save`;
- the browser: every `browser_*` tool;
- `transcribe_audio`.

`trusted_admin` (the owner) also gets the connectors configured under
`[mcp.servers]` in `config.toml`, though not every tool on them. It gets the
tools that read, and the calls that will ask: sends, shares, invites
(including a calendar event with attendees) and deletes. A write the scorer
can't classify, such as creating a Drive file or changing labels, would run
unasked, so it still has to be listed in `tools` (for example
`"mcp__google__*"`). `trusted_user` doesn't get connectors by default, so the
people you add can't read your mail or Drive through Zora.

This only makes them reachable. Risky browser clicks, connector sends and
deletes still ask through the approval prompt. The never list still refuses,
and PolicyEngine's denied paths still apply. Writes and `bash` still need
listing in `tools`, with `destructive_ops = true`. Set `owner_defaults = false`
in a capability set to use only its `tools` list. Set `owner_defaults = true`
to give all of the above, connectors included, to another role.

## Behaviour

- DMs are answered; channel messages are answered only when Zora is @mentioned (reply goes in the thread).
- Bots, edits and Slack redeliveries are ignored.

## Live smoke test

`SLACK_LIVE=1 SLACK_BOT_TOKEN=… SLACK_APP_TOKEN=… SLACK_TEST_CHANNEL=C… npx vitest run tests/integration/slack-live.test.ts`
posts a message as the bot and verifies the Socket Mode connection. Skipped by default.

## Running behind OneCLI (placeholder tokens)

Zora does not need the real Slack tokens in its environment. Create a OneCLI
agent for Zora, assign it the Slack bot and app secrets (host `slack.com`,
header `Authorization`, with the Bearer prefix option on), then start the daemon
with placeholders and the proxy settings OneCLI gives that agent:

```bash
export SLACK_BOT_TOKEN=xoxb-onecli-managed
export SLACK_APP_TOKEN=xapp-onecli-managed
export HTTPS_PROXY=http://x:<agent-token>@<gateway-host>:10255
export NODE_EXTRA_CA_CERTS=<path to the OneCLI gateway CA>
zora-agent start
```

When `HTTPS_PROXY` is set the adapter routes both the Web API and the Socket
Mode WebSocket through it (`slackProxyAgent`). Verified against a real
workspace: `auth.test` and a Socket Mode connection succeed with placeholder
tokens through the gateway.
