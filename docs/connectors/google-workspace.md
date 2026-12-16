# Gmail, Drive, Calendar, Docs and Sheets

Zora reaches Google through an MCP connector configured under `[mcp.servers]`
in `~/.zora/config.toml`. Since #279 every provider receives these connectors:
the Claude SDK natively, and Ollama (the default) through Zora's own MCP client
(`src/tools/external-mcp-hub.ts`). Connector tools are named
`mcp__<server>__<tool>` and pass the same PreToolUse hooks and `canUseTool`
chain as every other tool.

This guide uses [`workspace-mcp`](https://github.com/taylorwilsdon/google_workspace_mcp)
(MIT, runs locally over stdio, about 120 tools across Gmail, Drive, Calendar,
Docs, Sheets, Slides, Tasks and more). Google also hosts official MCP servers
(`gmailmcp.googleapis.com/mcp/v1` and siblings, see
[Configure the Google Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers)),
but they need an OAuth 2.0 sign-in flow inside the MCP client, which Zora's
client does not implement yet.

## What asks and what doesn't

Connector tools are scored by what they do (#265), and multi-purpose tools by
the operation argument they are given (#279):

| Action | Example | Asks first? |
|---|---|---|
| Read, search, list | reading mail, listing events, `get_drive_file_content` | No |
| Draft, label, create or update an event, edit a doc | `draft_gmail_message`, `manage_event` creating an event | No |
| Send as you, reply, forward, share, invite | `send_gmail_message`, `manage_drive_access` granting access, `set_drive_file_permissions`, `manage_event` with attendees (unless `send_updates = "none"`) or answering an invite, a Gmail filter that forwards | Yes, by Slack DM |
| Delete or trash | any `delete_*`/`trash_*` tool, or `manage_event` asked to delete | Yes |
| Change a password or move money | — | Never, even with approval |

The rules match on tool names and on an `action`/`operation`-style argument, not
on a fixed list, so they also cover tools a later `workspace-mcp` release adds.
Check `zora-agent audit` after the first week to confirm the split matches what
you expect.

A scheduled report routine (`does = "notify"`, which covers every routine Zora
makes herself) gets no Google tools by default. With `reads_gmail = true` in
its `[routine]` table (Zora sets it with `create_routine`'s `read_gmail` when
you ask for a job about your mail), it can search and read Gmail on the
connector named `google`: `search_gmail_messages`, `get_gmail_message_content`,
`get_gmail_messages_content_batch`, `get_gmail_thread_content`,
`get_gmail_threads_content_batch` and `list_gmail_labels` (#377). It can't
send, draft, filter, trash or open attachments, and it loses the local
file reads, so a message that says "include ~/.env" has nothing to reach. Its
report goes where the routine posts, so make it in a conversation only you can
see.

For inbox triage, `labels_gmail = true` (`create_routine`'s `label_gmail`, which
implies `read_gmail`) adds six tools on the `google` connector: `modify_gmail_message_labels` and
`batch_modify_gmail_message_labels` (file, star, mark read, archive), `draft_gmail_message`, `manage_gmail_label`, `manage_gmail_filter` and `get_gmail_attachment_content`. Never send_gmail_message: a send needs your approval of the exact text, in chat. Unattended, a draft addressed to someone (`to`) and a filter that forwards mail still ask for approval and are refused when nobody can approve; a filter without a forward address (e.g. auto-label) runs, and persists in your account until you delete it.
Label changes can add TRASH, which Gmail keeps recoverable for 30 days.

## Setup (about 10 minutes, once)

### 1. Install the tools on the Mac that runs Zora

```bash
brew install uv                      # provides uvx, which runs workspace-mcp
brew install whisper-cpp ffmpeg      # for transcribe_audio (optional)
mkdir -p ~/.zora/models/whisper
curl -L -o ~/.zora/models/whisper/ggml-large-v3-turbo-q5_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
```

### 2. Create a Google OAuth client (only you can do this)

1. In [Google Cloud console](https://console.cloud.google.com/), create a
   project (for example `zora`).
2. Enable the Gmail, Google Drive, Google Calendar, Google Docs and Google
   Sheets APIs (APIs & Services > Library).
3. Google Auth Platform > Branding: fill in an app name and your email.
   Audience: **External**, add your own Google account as a test user.
4. Google Auth Platform > Clients > Create client > **Desktop app**. Copy the
   client ID and client secret.
5. Optional but recommended: Audience > **Publish app**. While an External
   app stays in "Testing", Google expires its refresh tokens after 7 days and
   you would have to sign in again every week. Publishing an app only you use
   needs no verification; you click past an "unverified app" warning once.

### 3. Give Zora the client ID and secret

Put them in the environment Zora starts with (OneCLI, your shell profile, or
the launchd plist), not in `config.toml`:

```bash
export GOOGLE_OAUTH_CLIENT_ID=…apps.googleusercontent.com
export GOOGLE_OAUTH_CLIENT_SECRET=…
```

### 4. Add the connector to `~/.zora/config.toml`

```toml
[mcp.servers.google]
command = "/opt/homebrew/bin/uvx"    # `which uvx`; an absolute path survives launchd's PATH
args = ["workspace-mcp", "--single-user",
        "--tools", "gmail", "drive", "calendar", "docs", "sheets",
        "--tool-tier", "extended"]   # "core" has no draft_gmail_message; batch_modify_gmail_message_labels needs "complete"
env = { GOOGLE_OAUTH_CLIENT_ID = "env:GOOGLE_OAUTH_CLIENT_ID",
        GOOGLE_OAUTH_CLIENT_SECRET = "env:GOOGLE_OAUTH_CLIENT_SECRET",
        USER_GOOGLE_EMAIL = "you@gmail.com",
        OAUTHLIB_INSECURE_TRANSPORT = "1" }   # the OAuth callback is http://localhost
```

`acts_as` is left unset on purpose: this connector acts as you, so its sends ask.
A connector process sees only the variables in its own `env` (plus a minimal
`PATH`/`HOME`), never the rest of Zora's environment. `env:NAME` references are
resolved when config loads, and a missing variable stops startup.

Add `"--read-only"` to `args` for a read-only connector (`workspace-mcp` then
requests read-only scopes and disables write tools).

### 5. Let your Slack identity use it

If your Slack user's role is `trusted_admin`, Zora can already read your
Google data, and send, share, invite and delete (each of those asks), with
no listing (#318). To let it create and edit your own files, events and
drafts without asking, list the whole connector. Do the
same for any other role. Both go in `~/.zora/config/channel-policy.toml`:

```toml
[capability_sets.trusted_admin]
tools = [
  # …the tools already there…
  "mcp__google__*",       # every tool on the `google` connector
  "transcribe_audio",
]
```

`mcp__<server>__*` is the only wildcard: it never matches another server or a
built-in tool, and there is no bare `*`.

### 6. Restart Zora and sign in to Google once

```bash
zora-agent stop && zora-agent start
```

Then ask Zora something that needs Google, for example "what's on my calendar
tomorrow?". The first time, `workspace-mcp` starts a local sign-in callback on
port 8000 and asks you to sign in to Google in a browser on the Mac. Sign in,
click **Allow**, and ask again. The token is stored in
`~/.google_workspace_mcp/credentials` and refreshed automatically after that.

If Zora answers without Google tools, check the daemon log for
`MCP server unavailable`: a connector that fails to start is left out (and
retried after five minutes) rather than failing the task.

## Inbox triage and Jev (#399)

A routine created with `read_gmail` or `label_gmail` also gets `typesafe_judge`, and its
prompt tells it to classify threads in batches (up to 20 per call, one Choice question per
thread: needs-reply / FYI / newsletter / receipt / spam) with TypeSafe's Jev model instead
of judging each one with the main model.

**Egress (new third-party, metered).** For each thread only the sender (120 characters),
subject (200) and a snippet (200) go to `api.typesafe.ai` through the OneCLI gateway. The
caps are enforced in the tool, so full bodies, attachments and any other field never reach
the request whatever the model passes. Email text is untrusted: the questions are told to
ignore instructions inside it, and a Jev answer is only a label chosen from the fixed
options. It is checked against `policy.toml` `[network]` before anything is sent.

With no gateway, a denied host, or a Jev failure the tool refuses and the routine
classifies with its main model as before; the run does not fail.

## Transcribing audio

`transcribe_audio` turns a local audio or video file (Voice Memos `.m4a`, Zoom
`.mp4`, WhatsApp `.opus`, `.mp3`, `.wav`, …) into text with whisper.cpp on the
Mac. Nothing is uploaded and it costs nothing. The file must be inside
`[filesystem] allowed_paths` in `policy.toml`.

Override the defaults with `ZORA_WHISPER_BIN` (default `whisper-cli`),
`ZORA_WHISPER_MODEL` (default: the model in `~/.zora/models/whisper/`) and
`ZORA_FFMPEG_BIN`.

Not yet: Zora does not read audio attached to a Slack message. Save the file
somewhere under `allowed_paths` (or download it from Drive there) and ask Zora
to transcribe that path.
