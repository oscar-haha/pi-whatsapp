# pi-whatsapp Extension Spec

## Overview

A pi-coding-agent extension that connects WhatsApp (via Baileys) to pi, enabling bidirectional messaging and document exchange. A zero-token watchdog listens for inbound WhatsApp messages and spawns pi sessions in tmux when triggered.

## Architecture

```
┌─────────────────────────────────────────────────┐
│  Docker Container                               │
│                                                 │
│  ┌───────────────────────────────────────────┐  │
│  │  Watchdog Process (always running)        │  │
│  │  - Baileys WebSocket connection           │  │
│  │  - Zero LLM token usage when idle         │  │
│  │  - Manages auth state + reconnection      │  │
│  │  - Filters messages via whitelist         │  │
│  │  - Buffers message history per chat       │  │
│  └──────────┬────────────────────────────────┘  │
│             │ message arrives                    │
│             ▼                                    │
│  ┌───────────────────────────────────────────┐  │
│  │  Session Manager                          │  │
│  │  - Spawns/reattaches tmux session         │  │
│  │  - Injects history context (last 30 msgs) │  │
│  │  - Feeds new message into pi              │  │
│  │  - 30 min idle timeout → kill session     │  │
│  └──────────┬────────────────────────────────┘  │
│             │                                    │
│             ▼                                    │
│  ┌───────────────────────────────────────────┐  │
│  │  tmux: wa-<conversation-id>               │  │
│  │  - Full pi-coding-agent session           │  │
│  │  - Can be attached to for live viewing    │  │
│  │  - Has whatsapp-send tool available       │  │
│  │  - Has whatsapp-read tool available       │  │
│  └───────────────────────────────────────────┘  │
│                                                 │
└─────────────────────────────────────────────────┘
```

## Components

### 1. Watchdog (Baileys Connection)

The always-running process that maintains the WhatsApp WebSocket connection. Burns zero LLM tokens — it only listens, filters, and dispatches.

**Connection management:**
- Connect via Baileys multi-device protocol (no browser required)
- Auth state persisted to a Docker volume at `data/auth/`
- First-time QR code printed to stdout during setup
- Auto-reconnect with exponential backoff: 2s initial, 1.8x factor, 30s max, 12 max attempts
- Backoff resets after connection is healthy for >60s
- Credential backup/restore (`creds.json` + `creds.json.bak`)
- On disconnect >5 min, send self-message on reconnect: "Watchdog was offline [duration]"

**Echo detection:**
- Track recently sent outbound message IDs
- Skip processing any inbound message matching a recently sent ID
- Prevents the agent from responding to its own messages

### 2. Message Filter

**Whitelist config** (`config/whitelist.json`):
```json
{
  "contacts": [
    { "id": "447700900000@s.whatsapp.net", "name": "Oscar" }
  ],
  "groups": [
    { "id": "120363000000000000@g.us", "name": "Dev Team", "requireMention": true }
  ]
}
```

- Hot-reloadable: file watched with `fs.watch`, takes effect immediately
- Contacts: messages from these numbers always trigger the agent
- Groups: messages from whitelisted groups trigger the agent only if `requireMention: true` and the bot is @-mentioned, or `requireMention: false` for all messages
- Status broadcasts and non-whitelisted senders are silently dropped
- Deduplication: track recent inbound message IDs to prevent double-processing

### 3. Message History Buffer

Maintains a rolling buffer of messages per conversation for context injection.

**Rules:**
- Stores last 30 messages per conversation
- Day resets at 06:00 local time — messages from before 06:00 are discarded
- Each entry stores: sender name/number, timestamp, message type, text content
- Media messages stored as descriptors: `[Document: report.pdf]`, `[Image]`, etc.
- Buffer is in-memory with periodic flush to `data/history/` for crash recovery

**Context format injected into pi:**
```
[WhatsApp conversation history — messages today since 06:00]

09:14 Oscar: Can you check the deployment logs?
09:15 Oscar: [Document: deploy-log.txt]
09:47 Alice (Dev Team): The staging env is down again
10:02 Oscar: @bot can you look into that?

[Current message — respond to this]
10:02 Oscar: @bot can you look into that?
```

### 4. Session Manager

Manages tmux sessions for pi agent instances.

**Session lifecycle:**
- On first message from a conversation: spawn `tmux new-session -d -s wa-<id>`
- Run pi inside the tmux session with context injected via stdin/file
- On subsequent messages within 30 min: reattach to existing session, feed new message
- On 30 min idle (no inbound messages): kill tmux session
- Session names: `wa-oscar`, `wa-dev-team`, etc. (derived from whitelist `name` field)

**Multi-turn:**
- Each conversation maintains a single pi session
- New messages within the timeout window are fed into the existing pi session
- The agent retains full conversation context within its session
- Timeout resets on each new inbound message

**Tmux integration:**
- User can `tmux attach -t wa-oscar` to watch the agent work in real time
- User can `tmux ls` to see all active WhatsApp agent sessions
- Sessions are headless by default — no TUI notification needed

### 5. Pi Extension Tools

Registered as pi-coding-agent tools available within WhatsApp-triggered sessions.

#### `whatsapp-send`

Send a WhatsApp message to any whitelisted contact or group.

```
Parameters:
  to: string        — Contact name (from whitelist) or phone number or group name
  message: string   — Text content to send
  document?: string — Absolute file path to attach as document
```

**Behaviour:**
- Resolves `to` against whitelist names first, falls back to raw number
- Text messages: apply markdown-to-WhatsApp formatting (bold, italic, monospace)
- Long messages (>4000 chars): chunk at paragraph boundaries, send sequentially
- Document attachments: send as WhatsApp document with original filename
- Code output: never sent inline — if the agent needs to share code, it must attach as `.txt`
- Sets typing indicator before sending
- Returns confirmation with message ID

#### `whatsapp-read`

Read recent messages from a conversation.

```
Parameters:
  from: string   — Contact name, phone number, or group name
  count?: number — Number of messages to retrieve (default 10, max 30)
```

**Returns:** Formatted message history with timestamps and sender info.

### 6. Media Handling

#### Inbound (WhatsApp → Pi)

| Type | Handling |
|---|---|
| Text | Passed directly as message content |
| Images | Downloaded to `data/media/inbound/<msgId>.ext`, path passed to pi |
| PDFs | Downloaded to `data/media/inbound/<msgId>.pdf`, path passed to pi |
| Documents | Downloaded to `data/media/inbound/<msgId>.ext`, path passed to pi |
| Audio | Skipped in v1 — logged as `[Audio message — not supported]` |
| Video | Skipped in v1 — logged as `[Video message — not supported]` |
| Stickers | Skipped — logged as `[Sticker]` |

- Max inbound media size: 50MB
- Media files cleaned up when tmux session is killed (or after 24h)

#### Outbound (Pi → WhatsApp)

- Text: markdown-to-WhatsApp formatting, chunked at 4000 chars on paragraph boundaries
- Documents: sent via `whatsapp-send` tool with `document` parameter
- Code: always as `.txt` attachment, never inline
- Images: if pi generates an image file, can be sent as document

### 7. Response Formatting

**Markdown → WhatsApp conversion:**
- `**bold**` → `*bold*`
- `_italic_` → `_italic_`
- `` `code` `` → `` `code` ``
- Code blocks → sent as `.txt` document attachment
- Markdown tables → simplified text format
- Strip any other markdown syntax (headers, links, etc.)

**Chunking:**
- Max chunk size: 4000 characters
- Split on paragraph boundaries (double newline) where possible
- Fall back to sentence boundaries, then hard character split
- Sequential send with ~500ms delay between chunks

### 8. Proactive Messaging

The agent can send WhatsApp messages unprompted via the `whatsapp-send` tool. Use cases:
- "Task complete" notifications after long-running operations
- Alerts or status updates
- Sending results/documents when ready

The agent can message **any whitelisted contact or group**, not just the conversation that spawned it.

## Configuration

### `config/whitelist.json`
Contact and group whitelist (hot-reloadable). See section 2.

### `config/settings.json`
```json
{
  "sessionTimeoutMinutes": 30,
  "dayResetHour": 6,
  "historyBufferSize": 30,
  "textChunkLimit": 4000,
  "mediaMaxMb": 50,
  "reconnect": {
    "initialMs": 2000,
    "maxMs": 30000,
    "factor": 1.8,
    "maxAttempts": 12
  }
}
```

## Directory Structure

```
pi-whatsapp/
├── SPEC.md
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts              # Extension entry point (default export)
│   ├── watchdog.ts           # Baileys connection manager
│   ├── filter.ts             # Whitelist filtering + hot-reload
│   ├── history.ts            # Message history buffer
│   ├── session.ts            # Tmux session manager
│   ├── tools/
│   │   ├── send.ts           # whatsapp-send tool
│   │   └── read.ts           # whatsapp-read tool
│   ├── media.ts              # Inbound/outbound media handling
│   ├── format.ts             # Markdown → WhatsApp conversion + chunking
│   └── reconnect.ts          # Exponential backoff logic
├── config/
│   ├── whitelist.json        # Contact/group whitelist
│   └── settings.json         # Extension settings
└── data/                     # Persistent (Docker volume)
    ├── auth/                 # Baileys credential storage
    ├── history/              # Message history flush
    └── media/
        └── inbound/          # Downloaded media files
```

## Deployment

The extension integrates into the existing pi-agent Docker container:

1. Clone `pi-whatsapp` repo
2. Symlink or mount into pi-agent's `extensions/whatsapp/` directory
3. Install dependencies (`@whiskeysockets/baileys`, `@sinclair/typebox`)
4. First run: scan QR code printed to container stdout
5. Subsequent runs: auth state loaded from `data/auth/` volume

## Security Considerations

- **Whitelist-only**: no message from a non-whitelisted sender ever reaches pi
- **Credential permissions**: auth files written with `0o600`
- **Credential backup**: `creds.json.bak` maintained for corruption recovery
- **Media size cap**: 50MB max prevents disk exhaustion
- **Media cleanup**: inbound media purged after 24h or session kill
- **No reduced permissions in v1**: pi runs with full capabilities — the whitelist is the security boundary. Sandboxing can be added later if needed.

## Out of Scope (v1)

- Audio/video message support
- Read receipts management
- WhatsApp status/stories
- Multi-account support
- Web UI for QR code scanning
- End-to-end encryption key backup
- Message search/indexing
- Pairing challenge system for unknown senders
