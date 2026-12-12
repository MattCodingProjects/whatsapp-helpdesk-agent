import 'dotenv/config';
import crypto from 'crypto';
import express, { type Request, type Response } from 'express';

import { parseWebhookPayload, sendTextMessage, markAsRead } from './whatsapp.js';
import { IdentityClient, IdentityNotFound, type IdentityPayload } from './identity.js';
import { GreylineClient } from './greylineClient.js';
import { PsrClient } from './psrClient.js';
import { sendEscalation } from './escalate.js';
import { Budget, type BudgetOptions } from './guardrails.js';
import { chat, type ChatResult } from './claude.js';
import type { ToolContext } from './tools.js';
import { retrieveContext } from './rag.js';
import { getHistory, appendHistory, getRedisClient } from './sessions.js';
import { adminRouter } from './admin.js';
import { incr as incrCounter } from './counters.js';

// ─── Module-level singletons ──────────────────────────────────────────────────

const identityClient = new IdentityClient();
const greylineClient = new GreylineClient();
const psrClient = new PsrClient();

// Per-tenant orchestrator tokens: { "<PSR tenantId>": "<monitor token>" }.
// The token scopes the monitor to one customer's devices. Parsed once; a tenant
// with no entry can't dispatch actions (the tool fails closed).
const ORCH_TOKENS: Record<string, string> = (() => {
  try {
    return JSON.parse(process.env.ORCHESTRATOR_TOKENS ?? '{}');
  } catch {
    console.warn('[startup] ORCHESTRATOR_TOKENS is not valid JSON — no tenant can dispatch actions');
    return {};
  }
})();

const app = express();

// ─── Raw body needed for HMAC verification ───────────────────────────────────
app.use(
  express.json({
    verify: (req: Request & { rawBody?: Buffer }, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// ─── Webhook verification (GET) ───────────────────────────────────────────────
app.get('/webhook', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log('[webhook] Verified by Meta');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// ─── Incoming message webhook (POST) ─────────────────────────────────────────
app.post('/webhook', async (req: Request & { rawBody?: Buffer }, res: Response) => {
  // 1. Verify Meta HMAC signature
  if (!verifySignature(req)) {
    console.warn('[webhook] Invalid signature — rejecting request');
    return res.sendStatus(403);
  }

  // Acknowledge immediately — Meta requires a 200 within 5 seconds
  res.sendStatus(200);

  const message = parseWebhookPayload(req.body as Record<string, unknown>);
  if (!message) return; // Not a user text message (status update, etc.)

  // Track inbound volume + last-activity timestamp (best-effort).
  void incrCounter('inbound');
  void (async () => {
    try {
      const redis = await getRedisClient();
      await redis.set('meta:lastInboundAt', String(Date.now()));
    } catch { /* best-effort */ }
  })();

  const { from, messageId, text } = message;
  console.log(`[webhook] inbound from=${from} text=${JSON.stringify(text)}`);

  try {
    await markAsRead(messageId);
    await handleMessage(from, text);
    console.log(`[webhook] handled from=${from}`);
  } catch (err) {
    console.error(`[webhook] Error handling message from ${from}:`, (err as Error).message, (err as Error).stack);
    await sendTextMessage(
      from,
      'Sorry, something went wrong on our end. Please try again in a moment.',
    ).catch(() => {});
  }
});

// ─── Message handling logic ───────────────────────────────────────────────────

const RATE_LIMIT_MAP = new Map<string, number[]>();
const RATE_LIMIT_MAX = 35;     // max messages
const RATE_LIMIT_WINDOW = 2700000; // 45 minutes in ms

function isRateLimited(phoneNumber: string): boolean {
  const now = Date.now();
  const timestamps = (RATE_LIMIT_MAP.get(phoneNumber) ?? []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW,
  );
  timestamps.push(now);
  RATE_LIMIT_MAP.set(phoneNumber, timestamps);
  return timestamps.length > RATE_LIMIT_MAX;
}

async function handleMessage(from: string, text: string): Promise<void> {
  console.log(`[handle] entry from=${from}`);
  if (isRateLimited(from)) {
    console.log(`[handle] rate-limited from=${from}`);
    await sendTextMessage(from, 'You have sent too many messages. Please wait a while before trying again.');
    return;
  }
  console.log(`[handle] passed rate limit, looking up identity...`);

  // 1. Identity
  let identity: IdentityPayload;
  try {
    identity = await identityClient.lookupByPhone(from);
    console.log(`[handle] identity ok: ${identity.tenantName} / ${identity.person.fullName} / devices=${identity.devices.length}`);
  } catch (e) {
    if (e instanceof IdentityNotFound) {
      await sendTextMessage(from, "We don't have you on file. Please ask your IT contact to register your number with Greyline.");
      try {
        await sendEscalation({
          tenantName: 'Unknown',
          personFullName: '(unknown)',
          phone: from,
          conversationLog: [{ role: 'user', content: text }],
          reason: 'unknown_phone',
          summary: 'WhatsApp message from a phone we have no identity for. Either add to PSR identity table or block.',
        });
      } catch (esc) {
        console.warn('[escalate] failed:', (esc as Error).message);
      }
      return;
    }
    throw e;
  }

  // 2. Sessions (composite key)
  const sessionKey = `${from}:${identity.tenantId}`;
  console.log(`[handle] loading history (key=${sessionKey})`);
  const history = await getHistory(sessionKey);
  console.log(`[handle] history loaded (${history.length} messages)`);

  // 3. Optional RAG (best-effort; never blocks the turn).
  // 250ms timeout: if Postgres is unreachable, fail fast — RAG is enrichment, not required.
  const ragContext = await Promise.race<string[]>([
    retrieveContext(text).catch(() => [] as string[]),
    new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 250)),
  ]);

  // 3b. PSR fix catalog (best-effort; only fetched if tenant has the PSR backend)
  console.log(`[handle] fetching psr catalog (perms=${identity.permittedBackends.join(',')})`);
  const psrCatalog = identity.permittedBackends.includes('psr')
    ? await psrClient.getCatalog().catch((e) => {
        console.warn('[psr] catalog fetch failed, proceeding without it:', (e as Error).message);
        return undefined;
      })
    : undefined;
  console.log(`[handle] psr catalog: ${psrCatalog ? psrCatalog.length + ' fixes' : 'skipped'}`);
  console.log(`[handle] calling chat() — Claude...`);

  // 4. Tool context + budget
  const ctx: ToolContext = {
    identity,
    identityClient,
    greyline: greylineClient,
    psr: psrClient,
    sendEscalation,
    phone: from,
    conversationLog: history,
    greylineToken: ORCH_TOKENS[identity.tenantId] ?? '',
  };
  const budget = new Budget();

  // 5. Tool-calling loop. onInterstitial fires when Claude emits text BEFORE
  // a tool call in the same turn — we send that text as an instant
  // acknowledgment so the user doesn't sit through 5-10s of silence waiting
  // for a slow action (restart_app, empty_trash, etc.) to finish.
  const result = await chat({
    identity,
    history,
    userMessage: text,
    toolContext: ctx,
    budget,
    ragContext,
    psrCatalog,
    onInterstitial: async (interstitial) => {
      console.log(`[handle] interstitial → ${from}: ${interstitial.slice(0, 120)}${interstitial.length > 120 ? '...' : ''}`);
      try {
        await sendTextMessage(from, interstitial);
      } catch (e) {
        console.error(`[handle] interstitial send FAILED (continuing):`, (e as Error).message);
      }
    },
  });

  // 6. Reply (Claude may have produced no text if stop_reason was tool_use only — fall back)
  const reply = result.reply || _fallbackReplyFor(result);
  console.log(`[handle] sending reply to ${from} (reason=${result.reason} escalated=${result.escalated} toolCalls=${result.toolCalls.length}): ${reply.slice(0, 120)}${reply.length > 120 ? '...' : ''}`);
  try {
    await sendTextMessage(from, reply);
    console.log(`[handle] sendTextMessage ok`);
  } catch (e) {
    console.error(`[handle] sendTextMessage FAILED:`, (e as Error).message);
    throw e;
  }

  // 7. Persist exchange
  await appendHistory(sessionKey, [
    { role: 'user', content: text },
    { role: 'assistant', content: reply },
  ]);

  // 8. If budget exhausted and we didn't already escalate via tool, escalate now
  if (result.reason === 'budget_exhausted' && !result.escalated) {
    await sendEscalation({
      tenantName: identity.tenantName,
      personFullName: identity.person.fullName,
      phone: from,
      conversationLog: [...history, { role: 'user', content: text }, { role: 'assistant', content: reply }],
      reason: 'budget_exhausted',
      summary: `Bot exhausted budget after ${budget.stats().totalCalls} tool calls (${budget.stats().failedCalls} failed) and ${Math.round(budget.stats().elapsedMs / 1000)}s.`,
    }).catch((e) => console.warn('[escalate] failed:', (e as Error).message));
  }
}

function _fallbackReplyFor(result: ChatResult): string {
  if (result.escalated) return "I've raised this with our IT team — a technician will be in touch shortly.";
  if (result.reason === 'budget_exhausted') return "I'm having trouble resolving this. I'll loop in our IT team — they'll be in touch.";
  return "Sorry, I couldn't come up with a clear next step. Could you describe the issue in more detail?";
}

// ─── Signature verification ───────────────────────────────────────────────────

function verifySignature(req: Request & { rawBody?: Buffer }): boolean {
  const signature = req.headers['x-hub-signature-256'] as string | undefined;
  if (!signature || !req.rawBody) return false;
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appSecret) {
    console.error('[webhook] WHATSAPP_APP_SECRET is not configured');
    return false;
  }

  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', appSecret)
      .update(req.rawBody)
      .digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/admin', adminRouter);

// Meta silently subscribes only its 1P WA DevX app to new WABAs; if our app's
// subscription gets reset, inbound webhooks vanish without any UI signal. Re-POSTing
// /{waba}/subscribed_apps on every startup makes this self-healing.
async function ensureWebhookSubscription() {
  const wabaId = process.env.WHATSAPP_WABA_ID;
  const token = process.env.WHATSAPP_TOKEN;
  if (!wabaId || !token) {
    console.log('[startup] WHATSAPP_WABA_ID not set — skipping subscription self-heal');
    return;
  }
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${wabaId}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.text();
    if (res.ok) {
      console.log(`[startup] WABA ${wabaId} subscription confirmed`);
    } else {
      console.warn(`[startup] WABA subscription self-heal failed (${res.status}): ${body}`);
    }
  } catch (err) {
    console.warn(`[startup] WABA subscription self-heal error: ${(err as Error).message}`);
  }
}

// ─── Start server ─────────────────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'test') {
  const PORT = Number(process.env.PORT ?? 3000);
  const BIND_HOST = process.env.BIND_HOST ?? '0.0.0.0';
  app.listen(PORT, BIND_HOST, () => {
    console.log(`[server] Greyline IT helpdesk bot running on port ${PORT}`);
    ensureWebhookSubscription();
  });
}

// Exported for tests.
export const _testHandleMessage = handleMessage;
