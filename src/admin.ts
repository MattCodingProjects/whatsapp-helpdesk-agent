import crypto from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { getRedisClient, getHistory, listActiveConversations } from './sessions.js';
import { read as readCounter } from './counters.js';
import { IdentityClient } from './identity.js';
import { sendTextMessage } from './whatsapp.js';

const identityClient = new IdentityClient();

const PHONE_RE = /^\+[1-9]\d{6,14}$/;


export const adminRouter = Router();

// The token that gates the admin API. Prefer a dedicated CHATBOT_ADMIN_TOKEN so
// the Bot-panel admin surface is not authorized by the same secret used to
// dispatch remote actions to the monitor (ORCHESTRATOR_TOKEN). Falls back to
// ORCHESTRATOR_TOKEN for back-compat with deploys that have not provisioned a
// dedicated admin token yet (the monitor's bot.js proxy must send the matching
// token once CHATBOT_ADMIN_TOKEN is set).
function adminToken(): string | undefined {
  return process.env.CHATBOT_ADMIN_TOKEN || process.env.ORCHESTRATOR_TOKEN;
}

// Constant-time string compare. timingSafeEqual throws on length mismatch, so we
// short-circuit unequal lengths (token length is not a meaningful secret here).
function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function requireBearer(req: Request, res: Response, next: NextFunction): void {
  const expected = adminToken();
  const auth = req.headers.authorization;
  if (!expected || !auth || !auth.startsWith('Bearer ')) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }
  const presented = auth.slice('Bearer '.length).trim();
  if (!timingSafeEqualStr(presented, expected)) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }
  next();
}

adminRouter.use(requireBearer);

adminRouter.get('/health', async (_req, res) => {
  const uptime = Math.round(process.uptime());
  let lastInboundAt: number | null = null;
  let redisHealthy = false;
  try {
    const redis = await getRedisClient();
    const v = await redis.get('meta:lastInboundAt');
    const parsed = v ? Number(v) : null;
    lastInboundAt = parsed !== null && Number.isFinite(parsed) ? parsed : null;
    const pong = await redis.ping();
    redisHealthy = String(pong).toUpperCase() === 'PONG';
  } catch {
    redisHealthy = false;
  }
  const webhookUrl = process.env.WHATSAPP_WEBHOOK_URL || 'unconfigured';
  res.json({ uptime, lastInboundAt, webhookUrl, redisHealthy });
});

adminRouter.get('/volume', async (_req, res) => {
  const inbound = await readCounter('inbound');
  const outbound = await readCounter('outbound');
  const escalated = await readCounter('escalated');
  res.json({
    today: {
      inbound: inbound.today,
      outbound: outbound.today,
      escalated: escalated.today,
    },
    last24h: {
      inbound: inbound.last24h,
      outbound: outbound.last24h,
      escalated: escalated.last24h,
    },
  });
});

adminRouter.get('/conversations', async (_req, res) => {
  const summaries = await listActiveConversations();
  const enriched = await Promise.all(summaries.map(async (s) => {
    try {
      const id = await identityClient.lookupByPhone(s.phoneNumber);
      return {
        ...s,
        identity: { fullName: id.person.fullName, tenantName: id.tenantName },
      };
    } catch {
      return { ...s, identity: null };
    }
  }));
  enriched.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  res.json(enriched);
});

adminRouter.get('/conversations/:phone', async (req, res) => {
  const phoneNumber = decodeURIComponent(req.params.phone);
  let tenantId: string | null = null;
  try {
    const id = await identityClient.lookupByPhone(phoneNumber);
    tenantId = id.tenantId;
  } catch {
    res.status(404).json({ error: 'unknown identity' });
    return;
  }
  if (!tenantId) {
    res.status(404).json({ error: 'unknown identity' });
    return;
  }
  const messages = await getHistory(`${phoneNumber}:${tenantId}`);
  if (messages.length === 0) {
    res.status(404).json({ error: 'no conversation history' });
    return;
  }
  res.json({ phoneNumber, messages });
});

adminRouter.post('/send-test', async (req, res) => {
  const { to, text } = (req.body ?? {}) as { to?: unknown; text?: unknown };
  if (typeof to !== 'string' || !PHONE_RE.test(to)) {
    res.status(400).json({ error: 'phone must match E.164 (+CCNNNNNNNN…)' });
    return;
  }
  if (typeof text !== 'string' || text.length === 0 || text.length > 1000) {
    res.status(400).json({ error: 'text required, 1-1000 chars' });
    return;
  }
  try {
    await sendTextMessage(to, text);
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});
