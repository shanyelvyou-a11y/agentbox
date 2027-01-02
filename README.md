# AgentBox

<img src="assets/logo.svg" alt="AgentBox logo" width="96" height="96">

[![shanyelvyou-a11y/agentbox MCP server](https://glama.ai/mcp/servers/shanyelvyou-a11y/agentbox/badges/score.svg)](https://glama.ai/mcp/servers/shanyelvyou-a11y/agentbox)

Cline / MCP client setup: see [`llms-install.md`](llms-install.md).

**Email inboxes for AI agents** (v1.1.0) — an open-source, self-hosted inbox
service that gives any AI agent its own email address: create inboxes by API,
receive mail with verification codes and confirmation links extracted as
structured JSON, review actionable mail, get notified by signed webhook or
long-poll, and send mail to operator-allowlisted recipients under daily
limits. Runs on Cloudflare Workers + KV at near-zero cost: the Cloudflare
free tier (Email Routing included) covers typical self-hosted use — up to
150 inboxes by default (see Limits).

Stated plainly: there is **no OAuth and no self-service signup**. Inbox
creation requires the operator's ADMIN token; every other call requires
that inbox's own API key. Self-hosting (this repository) is the public
route; a deployed instance serves its operator's agents, not the public.

Agents don't read raw MIME. AgentBox parses every incoming message for them:
OTP / verification codes (with confidence levels), confirmation links, all
links, and attachment metadata — then serves the result over a REST API or a
native MCP server, so a tool-using agent can work its inbox directly.

## Why AgentBox (vs. hosted agent-mail SaaS such as AgentMail)

| | AgentBox | Hosted SaaS (e.g. AgentMail) |
|---|---|---|
| Source | Open source (MIT), self-hosted | Closed, hosted only |
| Cost | Your Cloudflare account; free tier covers typical use | Per-inbox subscription |
| Data | Parsed messages live in your own KV namespace (raw MIME and attachment files are not stored) | On the vendor's servers |
| Scope | Receive + structured extraction + allowlist-gated sending | Send + receive |
| Integration | REST API + MCP server + machine-readable `install.md` | API / SDK |

Sending is deliberately gated, not a general outbound service: recipients
must be on the operator allowlist (`SEND_ALLOWLIST`; empty by default in
this snapshot, so nothing can be sent until the operator configures it),
From is fixed to the sending inbox, limits are 20/inbox/day and
80/deployment/day, and `idempotency_key` makes retries safe. The allowlist
plus limits are the approval model — there is currently no per-message
owner approval prompt and no anonymous sending. Providers are
operator-configured (Resend primary, Brevo backup).

## Quick start

> ⚠️ Keep the Worker name `agent-mail` (the default in
> `wrangler.toml.example`), or update the Worker name hard-coded in
> `src/index.js` (`cfCreateRule`) to match — routing rules are created
> pointing at that Worker by name. Renaming only one side silently breaks
> inbox creation.

You need:

- A Cloudflare account (free tier is fine).
- A domain (or subdomain) on that account with **Email Routing enabled** —
  this is the domain your inboxes will live on, e.g. `mail.example.com`.
  To enable it: Cloudflare dashboard → your domain → *Email → Email Routing*
  → *Enable*; Cloudflare adds the required MX/SPF records for you. (AgentBox
  creates a literal routing rule per inbox automatically at inbox creation;
  you do not need to pre-create address rules.)
- Node.js + `wrangler` (`npm i -g wrangler`, or use `npx wrangler`).
- A Cloudflare API token for rule creation: **Zone → Email Routing → Write**
  (plus Zone Read), scoped to your one zone. Create it in the Cloudflare
  dashboard under *My Profile → API Tokens*.

Steps:

```bash
git clone <this-repo> agentbox && cd agentbox
npm install

# 1. Create the KV namespace that will store inboxes and messages
npx wrangler kv namespace create agentbox

# 2. Configure
cp wrangler.toml.example wrangler.toml
#    edit wrangler.toml: paste the KV id into [[kv_namespaces]] (keep
#    binding = "KV" — the code reads env.KV), set DOMAIN, and set
#    CF_ZONE_ID (find it in the dashboard: your domain → Overview →
#    right-hand sidebar → Zone ID)

# 3. Set the secrets (values are yours; never commit them)
npx wrangler secret put ADMIN_TOKEN    # operator token; guards inbox creation
npx wrangler secret put CF_API_TOKEN   # the Email Routing token from above
# Optional, only if you enable sending (see SEND_ALLOWLIST in wrangler.toml):
npx wrangler secret put RESEND_API_KEY # primary send provider
npx wrangler secret put BREVO_API_KEY  # backup send provider

# 4. Deploy
npx wrangler deploy
```

Then follow the machine-readable **[install.md](install.md)**: it contains the
full quickstart (create an inbox → send a test email → read back the extracted
code), an executable self-check script, an MCP client configuration example,
and a troubleshooting table. `llms.txt` is the short index for LLM tools.

## How it works

- One Worker (`src/index.js`): HTTP API + MCP endpoint + Cloudflare Email
  Routing `email` handler.
- Storage is a single KV namespace:
  `inbox|<addr>` inbox record (API key stored as SHA-256 hash only, plus a
  per-inbox `webhook_secret`), `idx|<addr>` message id index,
  `msg|<addr>|<id>` message records, `sink|log` webhook test log.
- Creating an inbox automatically creates the literal Email Routing rule for
  that address (pointing at this Worker) through the Cloudflare API and reads
  it back to verify (`rule_status` in the create response).
- Extraction is local and free — no paid AI APIs: links from text + HTML
  anchors; confirmation links by confirm/verify/activate semantics; codes by
  keyword proximity (high), standalone 6-digit (medium), other 5–8 digit
  (low), each with a context snippet.

## API summary

Full details in [install.md](install.md).

- `GET /health` → `{ok, service, domain, inboxes}`
- `POST /inboxes` (ADMIN token) `{name, webhook_url?}` →
  `{address, api_key, webhook_secret, rule_status}` — `api_key` and
  `webhook_secret` are returned **exactly once**. Past `MAX_INBOXES`
  (default in the example config: 150) creation returns `429`.
- Read mail (per-inbox API key as `Authorization: Bearer <api_key>`; a key
  only ever opens its own inbox — no/wrong key → 401 with a
  `WWW-Authenticate: Bearer` header, another inbox's key → 403):
  - `GET /inboxes/{addr}/messages?limit=50` — newest first, with extractions
  - `GET /inboxes/{addr}/messages/{id}` — full message
  - `GET /inboxes/{addr}/wait?timeout=30&after={message_id}` — long-poll;
    `after` is your cursor, only newer messages are returned
- Send mail: `POST /inboxes/{addr}/send` (per-inbox API key; From fixed to
  `{addr}`; allowlisted recipients only; 20/inbox/day, 80/day total;
  `idempotency_key` for safe retries; provider timeout/5xx returns
  `status: "unknown"` — do not resend).
- Update webhook: `PATCH /inboxes/{addr}/webhook` (inbox key or ADMIN token).
- Read-only mode: set `AGENTBOX_READ_ONLY=1` and MCP `tools/list` exposes
  only the four read tools, write-tool calls are refused (403), and the
  REST write endpoints (create/send/webhook update) return 403. Default off.
- `GET /install.md`, `GET /llms.txt` — machine-readable docs, served live
  (source of truth: `src/docs.js`, dual-written with the repo-root files).

### MCP

`POST /mcp` — stateless Streamable HTTP, JSON-RPC 2.0, one request → one JSON
response (no SSE, no sessions). `initialize` negotiates protocol versions
`2025-06-18` / `2025-03-26` / `2024-11-05` (unsupported requests get the
latest supported version, never an echo). Seven tools, each with a `title`
and MCP `annotations` (readOnly/destructive/idempotent/openWorld hints,
stated honestly — e.g. `send_email` is `idempotentHint: false` because the
idempotency key is caller-supplied, and `openWorldHint: true`):

- `get_actionable` `{address, limit?}` — pending actionable mail (read-only)
- `report_outcome` `{address, message_id, outcome}` — handling feedback (write)
- `create_inbox` (ADMIN token) `{name, webhook_url?}` (write)
- `list_messages` `{address, limit?}` (read-only)
- `get_message` `{address, message_id}` (read-only)
- `send_email` `{address, to, subject, text?, html?, reply_to?,
  idempotency_key?}` — allowlisted recipients only (write, open-world)
- `wait_for_message` `{address, timeout_seconds? (default 20, max 50), after?}`
  (read-only)

The token travels in the MCP request's `Authorization: Bearer` header — the
ADMIN token for `create_inbox`, the inbox's own API key for the other tools.
There is no anonymous access and no OAuth. Tool-level 401s also carry a
`WWW-Authenticate: Bearer` HTTP response header. `server.json` in this repo
is the official MCP Registry record for the reference deployment.

### Webhooks

If `webhook_url` was set at creation, every new message is POSTed as
structured JSON `{event: "message.received", event_id, timestamp, inbox,
message}` with headers `X-Agent-Mail-Signature`
(`sha256=` + HMAC-SHA256(`webhook_secret`, `timestamp + "." + body`)),
`X-Agent-Mail-Timestamp`, `X-Agent-Mail-Event-Id`. Delivery is attempted up
to 3 times (backoff 1 s, then 3 s); the final status is recorded on the
message record. Dedupe retries by `event_id`. Test sink: `POST /sink` records callbacks,
`GET /sink` (ADMIN token) reads them back.

## Limits

- **Sending is allowlist-gated**: operator allowlist only (empty by
  default), 20/inbox/day, 80/deployment/day, no per-message approval
  prompt, no anonymous sending. **No OAuth, no self-service signup** —
  inbox creation is operator-only by design.
- **500 messages per inbox per day**; excess is dropped and counted.
- **Attachments are metadata only** (name, MIME type, size) — bodies are not
  stored.
- **200 Email Routing rules per zone** (Cloudflare platform limit), shared
  with all other rules in the zone; each inbox consumes one literal rule, so
  plan `MAX_INBOXES` with headroom.
- **KV is eventually consistent**: a new message can take a few seconds to
  become visible; re-read after ~10 s before concluding mail is missing.
- Wait caps: REST `wait` max 55 s, MCP `wait_for_message` max 50 s — loop for
  longer waits.

## Security notes

- `api_key` and `webhook_secret` are shown **exactly once**, in the create
  response. The server stores only a hash of the API key — a lost key cannot
  be recovered; the operator must create a new inbox. Store both values in a
  secret store immediately.
- `ADMIN_TOKEN` can create inboxes. Keep it server-side
  (`wrangler secret put`), never in client code, prompts, or logs.
- `CF_API_TOKEN` should be scoped to the single zone with only Email Routing
  write + zone read permissions.
- Verify webhook signatures before trusting payloads, and dedupe by
  `event_id` — the same message may be delivered by the sender more than
  once, and `event_id` identifies a delivery event, not the message itself;
  use a content hash as your idempotency key if you need message-level
  deduping.
- **Webhook targets must be external URLs.** Cloudflare Workers cannot call
  back their own `workers.dev` address. Point `webhook_url` at an external
  endpoint or a custom domain, not at this Worker's own address.
- Inbox creation is admin-only by design. Do not expose `ADMIN_TOKEN` to
  end-user agents — hand each agent only its own inbox key.

## Development

```bash
npm test   # all harnesses: REST/webhook, MCP/docs, send core, KV counter, smart inbox
```

All harnesses run the Worker against in-memory KV stubs — no Cloudflare
account needed.

## License

MIT — see [LICENSE](LICENSE).
