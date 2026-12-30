// AgentBox outbound sending (2026-12-29): Resend primary, Brevo backup.
// Secrets (Worker secrets, never in code): RESEND_API_KEY, BREVO_API_KEY.
// If neither is injected, send returns 503 not_configured (no outbox/counter consumed).
//
// Storage (KV):
//   outbox|<addr>|<idempotency_key> -> outbox/audit record (no body stored)
//   sidx|<addr>                     -> JSON array of outbox ids, last 500
//   sendcount|<yyyymmdd>            -> global daily counter (string int)
//   sendhealth|<provider>           -> circuit-breaker state
//   sendcfg|kill                    -> "1"/"on"/"true" = emergency kill switch
//   sendcfg|routes                  -> optional JSON {order:["resend","brevo"],disabled:[]}
// Per-inbox daily counter lives on the inbox record: send_day / send_day_count.
//
// Anti-double-send: outbox record is written BEFORE any provider call.
// Timeout / network error / provider 5xx = outcome unknown -> status "unknown",
// NO failover resend (the mail may already have been accepted). Only definite
// rejections (4xx auth/quota/config, 429) fail over to the next provider.
// Validation 4xx (400/422) does not fail over. Replaying the same
// idempotency_key returns the recorded outcome instead of sending again.

const PER_INBOX_DAILY = 20;
const GLOBAL_DAILY = 80;
const MAX_RECIPIENTS = 5;
const MAX_BODY_BYTES = 100 * 1024;
const PROVIDER_TIMEOUT_MS = 10000;
const CIRCUIT_FAIL_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 30 * 60 * 1000;

// Recipient allowlist = the sending approval model (no per-message prompt).
// Operators override it with SEND_ALLOWLIST (comma-separated addresses);
// the built-in default below is this deployment's phase-1 list. The public
// release snapshot ships an empty default: self-hosters must set
// SEND_ALLOWLIST before anything can be sent.
const DEFAULT_ALLOWLIST = []; // public snapshot: set SEND_ALLOWLIST (comma-separated) to enable sending
function allowlist(env) {
  const raw = String(env.SEND_ALLOWLIST || '').trim();
  if (!raw) return new Set(DEFAULT_ALLOWLIST);
  return new Set(raw.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function randHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function todayUTC() { return new Date().toISOString().slice(0, 10); }

async function getJSON(env, key) {
  const raw = await env.KV.get(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/* ---------- provider calls ---------- */
// Each returns {outcome:'sent'|'definite_fail'|'unknown', http_status, provider_msg_id, error, failover}

async function callProvider(env, provider, msg) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROVIDER_TIMEOUT_MS);
  let res;
  try {
    if (provider === 'resend') {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          authorization: 'Bearer ' + env.RESEND_API_KEY,
          'content-type': 'application/json',
          'idempotency-key': msg.idempotency_key,
        },
        body: JSON.stringify({
          from: msg.from,
          to: msg.to,
          subject: msg.subject,
          ...(msg.text ? { text: msg.text } : {}),
          ...(msg.html ? { html: msg.html } : {}),
          ...(msg.reply_to ? { reply_to: msg.reply_to } : {}),
        }),
      });
    } else { // brevo
      res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'api-key': env.BREVO_API_KEY,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { email: msg.from },
          to: msg.to.map((email) => ({ email })),
          subject: msg.subject,
          ...(msg.text ? { textContent: msg.text } : {}),
          ...(msg.html ? { htmlContent: msg.html } : {}),
          ...(msg.reply_to ? { replyTo: { email: msg.reply_to } } : {}),
        }),
      });
    }
  } catch (e) {
    // Timeout / network: provider may have accepted the mail. Unknown.
    return { outcome: 'unknown', http_status: null, provider_msg_id: null, failover: false,
      error: 'network/timeout: ' + String(e && e.message || e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text().catch(() => '');
  let data = {};
  try { data = JSON.parse(text); } catch { /* keep {} */ }

  if (res.status >= 200 && res.status < 300) {
    const pid = data.id || data.messageId || data.message_id || null;
    return { outcome: 'sent', http_status: res.status, provider_msg_id: pid, failover: false, error: null };
  }
  const errText = String(data.message || data.name || data.code || text || '').slice(0, 200);
  if (res.status >= 500) {
    // Ambiguous: do not resend on the other line.
    return { outcome: 'unknown', http_status: res.status, provider_msg_id: null, failover: false,
      error: 'provider 5xx: ' + errText };
  }
  // Definite rejection (mail was not accepted).
  const validation = res.status === 400 || res.status === 422;
  return { outcome: 'definite_fail', http_status: res.status, provider_msg_id: null,
    failover: !validation, // auth/quota/config errors may succeed on the other line
    error: 'provider ' + res.status + ': ' + errText };
}

/* ---------- circuit breaker ---------- */

async function recordHealth(env, provider, ok) {
  const key = 'sendhealth|' + provider;
  const h = (await getJSON(env, key)) || { consecutive_failures: 0 };
  if (ok) {
    h.consecutive_failures = 0;
    h.last_success_at = new Date().toISOString();
    delete h.circuit_open_until;
  } else {
    h.consecutive_failures = (h.consecutive_failures || 0) + 1;
    h.last_failure_at = new Date().toISOString();
    if (h.consecutive_failures >= CIRCUIT_FAIL_THRESHOLD) {
      h.circuit_open_until = new Date(Date.now() + CIRCUIT_OPEN_MS).toISOString();
    }
  }
  await env.KV.put(key, JSON.stringify(h));
  return h;
}

async function circuitOpen(env, provider) {
  const h = await getJSON(env, 'sendhealth|' + provider);
  return !!(h && h.circuit_open_until && Date.parse(h.circuit_open_until) > Date.now());
}

/* ---------- core ---------- */
// Returns {status, body}. Caller has already authenticated the inbox.
// inboxRec is mutated for counters; persistInbox(env, rec) saves it.
export async function sendEmailCore(env, addr, inboxRec, body, persistInbox) {
  const b = body && typeof body === 'object' ? body : {};

  // --- validate ---
  const toRaw = Array.isArray(b.to) ? b.to : (b.to ? [b.to] : []);
  const to = toRaw.map((t) => String(t).toLowerCase().trim()).filter(Boolean);
  const subject = typeof b.subject === 'string' ? b.subject.trim() : '';
  const text = typeof b.text === 'string' ? b.text : '';
  const html = typeof b.html === 'string' ? b.html : '';
  const replyTo = b.reply_to ? String(b.reply_to).toLowerCase().trim() : null;
  if (!to.length || to.length > MAX_RECIPIENTS) {
    return { status: 400, body: { error: 'to must be 1-' + MAX_RECIPIENTS + ' recipient(s)' } };
  }
  if (to.some((t) => !EMAIL_RE.test(t))) {
    return { status: 400, body: { error: 'invalid recipient address', to } };
  }
  if (!subject || subject.length > 200) {
    return { status: 400, body: { error: 'subject required (max 200 chars)' } };
  }
  if (!text && !html) return { status: 400, body: { error: 'text or html required' } };
  if (new TextEncoder().encode(text + html).length > MAX_BODY_BYTES) {
    return { status: 400, body: { error: 'body too large (max 100KB)' } };
  }
  if (replyTo && !EMAIL_RE.test(replyTo)) {
    return { status: 400, body: { error: 'invalid reply_to address' } };
  }
  let idem = b.idempotency_key ? String(b.idempotency_key) : '';
  if (idem && !/^[A-Za-z0-9_-]{8,128}$/.test(idem)) {
    return { status: 400, body: { error: 'idempotency_key must match ^[A-Za-z0-9_-]{8,128}$' } };
  }
  if (!idem) idem = 'snd_' + randHex(16);

  // --- idempotent replay ---
  const outboxKey = 'outbox|' + addr + '|' + idem;
  const existing = await getJSON(env, outboxKey);
  if (existing && existing.status !== 'failed') {
    const replayStatus = existing.status === 'sent' ? 200 : 409;
    return { status: replayStatus, body: {
      ok: existing.status === 'sent', deduped: true, status: existing.status,
      id: existing.id, idempotency_key: idem, from: addr, to: existing.to,
      provider: existing.provider || null, provider_msg_id: existing.provider_msg_id || null,
      ...(existing.status === 'unknown'
        ? { detail: 'previous attempt outcome unknown; not resent to avoid duplicates, needs reconciliation' } : {}),
    } };
  }

  // --- kill switch ---
  const killKv = await env.KV.get('sendcfg|kill');
  if (['1', 'on', 'true'].includes(String(killKv || '').toLowerCase())
      || ['1', 'on', 'true'].includes(String(env.SEND_KILL_SWITCH || '').toLowerCase())) {
    return { status: 503, body: { error: 'send_disabled', detail: 'emergency kill switch is on' } };
  }

  // --- phase-1 whitelist ---
  const allowed = allowlist(env);
  const blocked = to.filter((t) => !allowed.has(t));
  if (blocked.length) {
    return { status: 403, body: { error: 'recipient_not_allowed', detail: 'recipient allowlist only', blocked } };
  }

  // --- providers configured? ---
  const routesCfg = (await getJSON(env, 'sendcfg|routes')) || {};
  let order = Array.isArray(routesCfg.order) && routesCfg.order.length
    ? routesCfg.order.filter((p) => p === 'resend' || p === 'brevo')
    : ['resend', 'brevo'];
  const disabled = new Set(Array.isArray(routesCfg.disabled) ? routesCfg.disabled : []);
  const configured = order.filter((p) => !disabled.has(p)
    && (p === 'resend' ? !!env.RESEND_API_KEY : !!env.BREVO_API_KEY));
  if (!configured.length) {
    return { status: 503, body: { error: 'not_configured',
      detail: 'no sending provider secret injected yet (RESEND_API_KEY / BREVO_API_KEY)' } };
  }
  const usable = [];
  for (const p of configured) if (!(await circuitOpen(env, p))) usable.push(p);
  if (!usable.length) {
    return { status: 503, body: { error: 'circuit_open', detail: 'all configured providers temporarily circuit-broken' } };
  }

  // --- daily limits (checked before consuming; KV races acceptable in phase 1) ---
  const today = todayUTC();
  if (inboxRec.send_day !== today) { inboxRec.send_day = today; inboxRec.send_day_count = 0; }
  if ((inboxRec.send_day_count || 0) >= PER_INBOX_DAILY) {
    return { status: 429, body: { error: 'daily_limit_reached', scope: 'inbox', limit: PER_INBOX_DAILY } };
  }
  const globalKey = 'sendcount|' + today.replace(/-/g, '');
  const globalCount = parseInt((await env.KV.get(globalKey)) || '0', 10) || 0;
  if (globalCount >= GLOBAL_DAILY) {
    return { status: 429, body: { error: 'daily_limit_reached', scope: 'global', limit: GLOBAL_DAILY } };
  }

  // --- outbox first, then counters, then provider calls ---
  const rec = existing || {
    id: 'out_' + randHex(8),
    idempotency_key: idem,
    from: addr,
    to,
    subject_len: subject.length,
    status: 'pending',
    provider: null,
    provider_msg_id: null,
    attempts: [],
    created_at: new Date().toISOString(),
  };
  rec.status = 'sending';
  rec.to = to;
  rec.updated_at = new Date().toISOString();
  await env.KV.put(outboxKey, JSON.stringify(rec));
  const sidxRaw = await env.KV.get('sidx|' + addr);
  const sidx = sidxRaw ? JSON.parse(sidxRaw) : [];
  if (!sidx.includes(rec.id)) {
    sidx.push(rec.id);
    await env.KV.put('sidx|' + addr, JSON.stringify(sidx.slice(-500)));
  }
  inboxRec.send_day_count = (inboxRec.send_day_count || 0) + 1;
  await persistInbox(env, inboxRec);
  await env.KV.put(globalKey, String(globalCount + 1));

  const msg = { from: addr, to, subject, text, html, reply_to: replyTo, idempotency_key: idem };
  let lastError = null;
  for (const provider of usable) {
    const r = await callProvider(env, provider, msg);
    rec.attempts.push({
      provider, at: new Date().toISOString(), outcome: r.outcome,
      http_status: r.http_status, error: r.error,
    });
    rec.updated_at = new Date().toISOString();
    if (r.outcome === 'sent') {
      rec.status = 'sent';
      rec.provider = provider;
      rec.provider_msg_id = r.provider_msg_id;
      await env.KV.put(outboxKey, JSON.stringify(rec));
      await recordHealth(env, provider, true);
      console.log('[agent-mail] sent id=' + rec.id + ' from=' + addr + ' provider=' + provider);
      return { status: 200, body: { ok: true, status: 'sent', id: rec.id, idempotency_key: idem,
        from: addr, to, provider, provider_msg_id: r.provider_msg_id } };
    }
    await recordHealth(env, provider, false);
    lastError = r.error;
    if (r.outcome === 'unknown') {
      rec.status = 'unknown';
      rec.provider = provider;
      await env.KV.put(outboxKey, JSON.stringify(rec));
      console.log('[agent-mail] send unknown id=' + rec.id + ' from=' + addr + ' provider=' + provider);
      return { status: 502, body: { ok: false, status: 'unknown', id: rec.id, idempotency_key: idem,
        from: addr, to, provider,
        detail: 'provider outcome unknown; not resent on backup line to avoid duplicates, needs reconciliation',
        error: r.error } };
    }
    // definite_fail
    await env.KV.put(outboxKey, JSON.stringify(rec));
    if (!r.failover) break;
    // else fall through to next provider
  }

  rec.status = 'failed';
  rec.updated_at = new Date().toISOString();
  await env.KV.put(outboxKey, JSON.stringify(rec));
  console.log('[agent-mail] send failed id=' + rec.id + ' from=' + addr);
  return { status: 502, body: { ok: false, status: 'failed', id: rec.id, idempotency_key: idem,
    from: addr, to, error: lastError,
    attempts: rec.attempts.map((a) => ({ provider: a.provider, outcome: a.outcome, http_status: a.http_status })) } };
}
