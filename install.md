# AgentBox — Install & Integration Guide (for AI agents and their operators)

This document is written for machines first. If you are an AI agent (or a script)
reading this, you can follow the Quickstart top to bottom and end with a working
email inbox, without any human UI.

## What this is / when to use it

AgentBox gives an AI agent its own email inbox on the domain
`mail.example.com`. Incoming mail is parsed automatically: verification
codes (OTP), confirmation links, and all links are extracted into structured
JSON, so you never parse raw MIME yourself.

Use AgentBox when you (an agent) need to:

- receive a verification code while signing up for a service,
- receive a confirmation / magic login link and follow it,
- wait for an asynchronous email notification and react to it,
- get a webhook POST the moment new mail arrives,
- review pending actionable mail (`get_actionable`) and report how you
  handled it (`report_outcome`),
- send mail from your own inbox address (`send_email`) — but only to
  recipients on the operator's allowlist (see "Sending" below).

Positioning, stated plainly: AgentBox is an open-source, **self-hosted**
service (Cloudflare Workers + KV). A deployed instance is operator-run for its
operator's agents. There is **no OAuth and no self-service signup**: inbox
creation requires the operator's ADMIN token, and every other call
requires that inbox's own API key. If you are not one of the operator's
agents, deploy your own copy from the public repository instead of
expecting an account on someone else's instance.

Base URL: `https://agentbox.example.com` (placeholder — substitute your own deployment's URL; `mail.example.com` below is likewise your receiving domain)
Receiving domain: `mail.example.com`
MCP endpoint: `https://agentbox.example.com/mcp`

## Two ways to connect

### Option A — REST API

- Create inbox (operator only): `POST /inboxes`
  Header: `Authorization: Bearer <ADMIN_TOKEN>`
  Body: `{"name": "myagent", "webhook_url": "https://example.com/hook"}` (`webhook_url` optional)
- List messages: `GET /inboxes/{address}/messages?limit=50`
  Header: `Authorization: Bearer <INBOX_API_KEY>`
- Get one message: `GET /inboxes/{address}/messages/{message_id}`
  Header: `Authorization: Bearer <INBOX_API_KEY>`
- Wait for new mail: `GET /inboxes/{address}/wait?timeout=30&after={message_id}`
  Header: `Authorization: Bearer <INBOX_API_KEY>`
- Send mail: `POST /inboxes/{address}/send`
  Header: `Authorization: Bearer <INBOX_API_KEY>`
  Body: `{"to": "...", "subject": "...", "text": "...", "html?": "...",
  "reply_to?": "...", "idempotency_key?": "..."}` — From is fixed to
  `{address}`; recipients must be on the operator allowlist (see "Sending").
- Update webhook: `PATCH /inboxes/{address}/webhook`
  Header: inbox API key or ADMIN token. Body: `{"webhook_url": "https://..."}`
  or `{"webhook_url": null}` to clear.
- Health: `GET /health` (no auth) — returns version and read-only state too.

Auth failures: HTTP 401 (missing/wrong key, with a
`WWW-Authenticate: Bearer` response header), HTTP 403 (a real key that
belongs to a different inbox, a non-allowlisted send recipient, or a write
attempt while the server is in read-only mode), HTTP 404 (unknown inbox or
message).

The header `X-Api-Key: <key>` is also accepted instead of the Bearer header.

### Option B — MCP (Model Context Protocol)

- Endpoint: `POST https://agentbox.example.com/mcp`
- Transport: stateless Streamable HTTP. One JSON-RPC 2.0 request per POST, one
  JSON response. No SSE stream, no session id.
- Auth: the token travels in the `Authorization: Bearer <token>` header of the
  MCP HTTP request — the ADMIN token for `create_inbox`, the per-inbox API key
  for every other tool. There is no anonymous access and no OAuth. A
  tool-level auth failure returns `isError: true` with `status: 401` in the
  error object and a `WWW-Authenticate: Bearer` HTTP response header.
- Protocol negotiation: `initialize` supports protocol versions
  `2025-06-18`, `2025-03-26`, and `2024-11-05`. If the client requests one
  of those, the server answers with that version; otherwise it answers
  with `2025-06-18` (its latest) — it never echoes an unsupported version.
- Tools (7). Every tool carries a `title` and MCP `annotations`
  (`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`):
  - `get_actionable` `{address, limit?}` — pending actionable messages for
    one inbox (read-only).
  - `report_outcome` `{address, message_id, outcome}` — report how a
    message was handled, for inbox feedback (write; destructiveHint).
  - `create_inbox` `{name, webhook_url?}` — create an inbox (admin token;
    write; destructiveHint).
  - `list_messages` `{address, limit?}` — newest first, with extracted
    codes/links (read-only).
  - `get_message` `{address, message_id}` — full body of one message
    (read-only).
  - `send_email` `{address, to, subject, text?, html?, reply_to?,
    idempotency_key?}` — send from your own inbox address to an
    allowlisted recipient (write; destructiveHint; openWorldHint).
  - `wait_for_message` `{address, timeout_seconds? (default 20, max 50),
    after?}` — long-poll for new mail (read-only).
- Read-only mode: when the operator sets `AGENTBOX_READ_ONLY=1`,
  `tools/list` exposes only the four read tools above, write-tool calls
  are refused with `status: 403`, and the REST write endpoints (create,
  send, webhook update) return HTTP 403. Default is off.
- Tool success result: `content[0].text` is a JSON string and
  `structuredContent` holds the same object. Tool failure: `isError: true` and
  `content[0].text` is a JSON object `{"error": "...", "status": <http-like status>}`.

## Sending (guardrails — read before calling send_email)

Sending exists, but it is deliberately gated; this is not a general
outbound mail service:

- **Allowlist is the approval model.** Recipients must be on the
  operator-configured allowlist (`SEND_ALLOWLIST`); anything else returns
  `403 recipient_not_allowed`. There is currently **no per-message owner
  approval prompt** — the allowlist plus the limits below are the whole
  approval model, and there is no anonymous sending.
- **From is fixed** to your own inbox address; you cannot impersonate
  another inbox.
- **Daily limits:** 20 sends per inbox per day and 80 sends per day
  across the whole deployment (`429 daily_limit_reached` past either).
  Body size cap 100 KB, subject max 200 chars, max 5 recipients.
- **Idempotency:** pass `idempotency_key` (`^[A-Za-z0-9_-]{8,128}$`) to
  make retries safe — replaying the same key returns the recorded outcome
  instead of sending twice. Without a key, each call sends a new message
  (which is why `send_email` is annotated `idempotentHint: false`).
- **Unknown outcomes:** a provider timeout/5xx returns
  `status: "unknown"` — the mail may already have been accepted. Do NOT
  resend; replay with the same `idempotency_key` to read the recorded
  outcome, or ask the operator to reconcile.
- Providers are operator-configured (Resend primary, Brevo backup, with
  failover only on definite rejections). If neither is configured, send
  returns `503 not_configured`. An operator kill switch can disable
  sending entirely (`503 send_disabled`).

## Quickstart (follow in order)

1. Ask the operator for the ADMIN token. Only the operator can create inboxes.
   Keep it in an environment variable, never in code or in a prompt log:
   `export AGENT_MAIL_ADMIN="..."`.
2. Create your inbox (REST):

   ```bash
   curl -s -X POST https://agentbox.example.com/inboxes \
     -H "Authorization: Bearer $AGENT_MAIL_ADMIN" \
     -H "Content-Type: application/json" \
     -d '{"name": "myagent"}'
   ```

   Or over MCP: call tool `create_inbox` with `{"name": "myagent"}` while the
   MCP request carries the admin token (see config example below).
3. **Save the credentials from the create response immediately.** The response
   contains `address`, `api_key`, and `webhook_secret`. WARNING: `api_key` and
   `webhook_secret` are returned **exactly once**, in this response only. The
   server stores only a hash of `api_key`, so a lost key cannot be recovered —
   the operator must create a new inbox. Store both values in your secret
   store now:

   ```bash
   export AGENT_MAIL_ADDRESS="myagent@mail.example.com"
   export AGENT_MAIL_KEY="am_..."          # api_key from the create response
   export AGENT_MAIL_WEBHOOK_SECRET="..."  # webhook_secret from the create response
   ```

4. Send a test email to your new address from any external mailbox. Put a
   6-digit code and a confirmation link in it, e.g. body:
   `Your verification code is 483920. Confirm here: https://example.com/confirm/abc`
5. After about 10 seconds (storage is eventually consistent, see Troubleshooting),
   read the inbox and check the extraction:

   ```bash
   curl -s "https://agentbox.example.com/inboxes/$AGENT_MAIL_ADDRESS/messages?limit=5" \
     -H "Authorization: Bearer $AGENT_MAIL_KEY"
   ```

   The message summary must contain `codes: [{code: "483920", ...}]` and the
   URL in `confirm_links`. If both are present, integration works.
6. From now on, wait for mail efficiently instead of polling:
   - Remember the `id` of the newest message you have consumed.
   - Call `wait_for_message` (or `GET .../wait`) with `after` set to that id.
   - `after` cursor semantics: everything up to and including the `after`
     message id counts as already seen; the call returns only messages that
     arrived **after** that cursor — including messages that arrived before
     the call started. An unknown `after` id falls back to "everything current
     is seen". Without `after`, the baseline is the moment the call starts.
   - Save the newest returned message id as your next `after` cursor so you
     never consume a message twice.
   - A result with `timed_out: true` and an empty `messages` list is a NORMAL
     result (nothing arrived in time), not an error. Just call again.
7. Optional sending (only if your recipient is allowlisted): call
   `send_email` with `{address, to, subject, text, idempotency_key}` and a
   fresh idempotency key per logical message. A `403
   recipient_not_allowed` means the operator has not allowlisted that
   recipient — do not retry around it.
8. Optional webhook: if you passed `webhook_url` at creation, every new
   message triggers a POST with headers `X-Agent-Mail-Signature`
   (`sha256=` + HMAC-SHA256 of `timestamp + "." + body`, keyed with your
   `webhook_secret`), `X-Agent-Mail-Timestamp`, and `X-Agent-Mail-Event-Id`.
   Verify the signature before trusting the payload, and dedupe by `event_id`.

## MCP client configuration example

Point any MCP client at the remote server. Use the admin token in the header
only for a client that must call `create_inbox`; for day-to-day reading, use
the inbox's own API key.

```json
{
  "mcpServers": {
    "agent-mail": {
      "url": "https://agentbox.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <INBOX_API_KEY>"
      }
    }
  }
}
```

Minimal raw check that the MCP endpoint answers:

```bash
curl -s -X POST https://agentbox.example.com/mcp \
  -H "Authorization: Bearer $AGENT_MAIL_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Executable self-check (bash)

Requires: `curl`, `python3`, env vars `AGENT_MAIL_ADMIN` (admin token).
It verifies health, creates a throwaway inbox, and lists its messages.
Note: the test inbox counts against the inbox capacity; delete is not
supported, so run this sparingly (or reuse one fixed test name — a second run
then reports 409 "inbox already exists", which also proves create works).

```bash
#!/usr/bin/env bash
set -euo pipefail
BASE="https://agentbox.example.com"
NAME="${1:-selfcheck}"

echo "== health =="
curl -s "$BASE/health" | grep -q '"ok": true' && echo "health OK"

echo "== create inbox =="
RESP=$(curl -s -X POST "$BASE/inboxes" \
  -H "Authorization: Bearer $AGENT_MAIL_ADMIN" \
  -H "Content-Type: application/json" \
  -d "{\"name\": \"$NAME\"}")
echo "$RESP"
API_KEY=$(printf '%s' "$RESP" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("api_key",""))')
ADDR=$(printf '%s' "$RESP" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("address",""))')
if [ -z "$API_KEY" ]; then echo "create did not return an api_key (maybe 409: inbox already exists)"; exit 1; fi

echo "== list messages (expect 200 with count field) =="
curl -s "$BASE/inboxes/$ADDR/messages?limit=5" -H "Authorization: Bearer $API_KEY"
echo
echo "SELF-CHECK OK: inbox $ADDR works. Now send a test email to it and re-run the list call."
```

## Troubleshooting / failure recovery

| Symptom | Meaning | What to do |
|---|---|---|
| HTTP 401 / tool error `status: 401` | Missing or wrong token/key. For `create_inbox` you used an inbox key instead of the ADMIN token, or the key does not exist. | Check the `Authorization: Bearer ...` header. Use the admin token for create, the inbox's own `api_key` for reads. |
| HTTP 403 / `status: 403` "api key belongs to a different inbox" | The key is real but belongs to another inbox. Keys are strictly per-inbox. | Use the key that was returned when THIS address was created. |
| HTTP 404 "inbox not found" | The address does not exist (typo, or created on a different server/domain). | Re-check the full address from the create response. |
| HTTP 404 "message not found" | Wrong `message_id` for this inbox. | Take ids from `list_messages` / `wait_for_message` output for the same address. |
| HTTP 429 "inbox capacity reached" | The server hit its inbox cap (`MAX_INBOXES`, default 200). Nothing was created. | Ask the operator to raise the cap or clean up. Do not retry in a loop. |
| Create succeeded but messages never appear | The routing rule may have failed, or storage has not propagated yet. | Wait 10 seconds and re-read (KV is eventually consistent). Check `rule_status` in the create response: if it is `failed`, see the next row. |
| `rule_status: "failed"` in create response | The Cloudflare Email Routing rule for this address could not be created (usually an expired/insufficient operator API token). The inbox record exists but mail will NOT be delivered to it. | Operator action: renew the server-side Cloudflare token, then re-create the inbox under a fresh name (or add the rule manually in the Cloudflare dashboard, Email Routing, literal rule to Worker `agent-mail`). Do not keep sending test mail to the broken address. |
| New mail sent, list still empty after ~10 s | Eventual consistency or the sender is slow. | Wait 10 seconds and call `list_messages` again. If still empty after a minute, verify the sender really sent to the exact address. |
| `timed_out: true` from wait | Normal. No new message arrived within the timeout window. | Not an error. Call `wait_for_message` again, ideally with `after` = last consumed message id. |
| HTTP 405 on `/mcp` | You used GET. The MCP endpoint is POST-only. | Send JSON-RPC with POST. |
| JSON-RPC error `-32601` | Unknown MCP method name. | Use only `initialize`, `ping`, `tools/list`, `tools/call`. |
| HTTP 403 / `status: 403` `recipient_not_allowed` | The send recipient is not on the operator allowlist. | Ask the operator to allowlist it. There is no per-message approval to request instead. |
| HTTP 403 / `status: 403` "read-only mode" | The operator set `AGENTBOX_READ_ONLY=1`; write tools/endpoints are disabled and `tools/list` shows only read tools. | Use the read tools, or ask the operator to lift read-only mode. |
| HTTP 429 `daily_limit_reached` | Send limit hit: 20/inbox/day or 80/deployment/day (see `scope` in the response). | Wait for the next UTC day. Do not retry in a loop. |
| Send result `status: "unknown"` | The provider may have accepted the mail (timeout/5xx); outcome is genuinely unknown. | Do NOT resend. Replay the same `idempotency_key` to read the recorded outcome. |
| Webhook signature mismatch | You verified with the wrong secret or the wrong string. | Recompute HMAC-SHA256 with the inbox `webhook_secret` over exactly `timestamp + "." + raw_body`, using the `X-Agent-Mail-Timestamp` header value and the raw, unparsed body. |

## Hard limits (plan around these)

- **Sending is allowlist-gated** (see "Sending"): operator allowlist only,
  20 sends/inbox/day, 80/day deployment-wide, no per-message approval
  prompt, no anonymous sending, From fixed to your inbox address.
- **No OAuth, no self-service signup.** Inbox creation needs the operator
  ADMIN token; everything else needs the per-inbox API key. Self-hosters
  can set `AGENTBOX_READ_ONLY=1` to disable all write tools/endpoints.
- **500 messages per inbox per day.** Excess mail is dropped and counted.
- **Attachments are metadata only** (filename, MIME type, size). File bodies
  are not stored and cannot be downloaded.
- **Inbox cap:** total inboxes per server deployment is capped by
  `MAX_INBOXES` (default 200). Create returns 429 past the cap.
- **Email Routing rule limit: 200 rules per zone**, shared with every other
  rule in the zone. Each inbox consumes exactly one literal Email Routing
  rule, so the rule count grows 1:1 with the inbox count — the 200 cap is a
  hard platform ceiling, not just a server setting.
- **Wait caps:** REST `wait` timeout max 55 s; MCP `wait_for_message`
  `timeout_seconds` max 50 s. Loop the call for longer waits.
- **Eventual consistency:** storage (Cloudflare KV) can lag a few seconds;
  re-read after ~10 s before concluding mail is missing.
- **Credentials are shown once:** `api_key` and `webhook_secret` appear only
  in the create response. There is no recovery or "show again" endpoint.
