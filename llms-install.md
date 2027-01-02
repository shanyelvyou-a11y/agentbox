# AgentBox — installation guide for Cline (llms-install.md)

AgentBox is an open-source (MIT), self-hosted email inbox service for AI
agents, running on Cloudflare Workers + KV at near-zero cost. It exposes a
remote MCP server (stateless Streamable HTTP, JSON-RPC 2.0) with seven tools:
`get_actionable`, `list_messages`, `get_message`, `wait_for_message`
(read-only), `report_outcome`, `create_inbox`, `send_email`. Incoming mail is
parsed for verification codes and confirmation links as structured JSON;
sending is restricted to an operator allowlist under daily limits
(20/inbox/day, 80/deployment/day).

Stated plainly: there is **no OAuth and no self-service signup**. Inbox
creation requires the operator's ADMIN token; every other call requires that
inbox's own API key (one key per inbox). A deployed instance serves its
operator's agents, not the public — self-hosting from this repository is the
public route. There are two ways to connect Cline:

## Route 1 — connect to an existing deployment (remote MCP)

If you already operate an AgentBox deployment (or your operator gave you an
inbox API key), add this to Cline's MCP settings
(`cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "agentbox": {
      "type": "streamableHttp",
      "url": "https://<your-agentbox-host>/mcp",
      "headers": {
        "Authorization": "Bearer <INBOX_API_KEY>"
      },
      "disabled": false,
      "alwaysAllow": ["get_actionable", "list_messages", "get_message", "wait_for_message"]
    }
  }
}
```

- Replace `<your-agentbox-host>` with your deployment's host. The reference
  operator instance is `https://agent-mail.shanyelvyou.workers.dev/mcp`; it is
  the maintainer's private deployment (Bearer auth, no public signup), shown
  here only so reviewers can see the endpoint shape — your own deployment is
  the intended target.
- Replace `<INBOX_API_KEY>` with the API key of the inbox Cline should read.
  Use the operator ADMIN token in the header **only** for a client that must
  call `create_inbox`; for day-to-day reading use the inbox's own key.
- Auth failures: `initialize` and `tools/list` answer without a key (tool
  discovery only); a tool call with a missing/wrong key returns
  `isError: true` with `status: 401` in the error object and a
  `WWW-Authenticate: Bearer` response header. Another inbox's key, a
  non-allowlisted send recipient, or a write attempt in read-only mode
  (`AGENTBOX_READ_ONLY=1` hides and refuses the write tools) returns
  `status: 403`.
- Protocol versions negotiated at `initialize`: `2025-06-18`, `2025-03-26`,
  `2024-11-05`.

Verify the endpoint answers before configuring Cline:

```bash
curl -s -X POST https://<your-agentbox-host>/mcp \
  -H "Authorization: Bearer <INBOX_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Expect a JSON-RPC result listing the seven tools above, each with a `title`
and MCP `annotations`.

## Route 2 — self-host your own deployment (recommended public route)

Follow [`install.md`](install.md) in this repository: create a Cloudflare
account (free tier is fine), enable Email Routing on your domain, deploy the
Worker with `wrangler`, set the ADMIN token, then create your first inbox and
connect Cline with Route 1 using your own host and inbox key. `install.md`
also covers the REST API, webhook push (HMAC-SHA256 signed), sending
guardrails, an executable self-check script, troubleshooting, and hard
limits. [`llms.txt`](llms.txt) is the machine-readable overview;
[`server.json`](server.json) is the official MCP Registry entry
(`io.github.shanyelvyou-a11y/agentbox`).

## Notes for reviewers

- No local process is installed by this guide: AgentBox is a remote
  Streamable HTTP MCP server; Cline setup is the JSON config above.
- The server is stable and in daily production use by the maintainer's own
  agent fleet; health is public at `GET /health` on any deployment.
