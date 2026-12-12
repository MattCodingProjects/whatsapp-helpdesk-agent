import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const redisMock = {
  ping: vi.fn(),
  get: vi.fn(),
  incr: vi.fn(),
  expire: vi.fn(),
  scanIterator: vi.fn(),
  mGet: vi.fn(),
};

vi.mock('../src/sessions.js', () => ({
  getRedisClient: vi.fn(async () => redisMock),
  getHistory: vi.fn(async () => []),
  listActiveConversations: vi.fn(async () => []),
}));

const identityMock = {
  lookupByPhone: vi.fn(),
};

vi.mock('../src/identity.js', () => ({
  IdentityClient: vi.fn(function() { return identityMock; }),
}));

vi.mock('../src/whatsapp.js', () => ({
  sendTextMessage: vi.fn(async () => undefined),
}));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ORCHESTRATOR_TOKEN = 'test-secret';
  delete process.env.CHATBOT_ADMIN_TOKEN;
  redisMock.ping.mockResolvedValue('PONG');
  redisMock.get.mockResolvedValue(null);
});

async function buildApp(): Promise<Express> {
  const { adminRouter } = await import('../src/admin.js');
  const app = express();
  app.use(express.json());
  app.use('/admin', adminRouter);
  return app;
}

describe('admin router auth', () => {
  it('rejects requests with no Authorization header (401)', async () => {
    const app = await buildApp();
    const res = await request(app).get('/admin/health');
    expect(res.status).toBe(401);
  });

  it('rejects requests with wrong Bearer token (401)', async () => {
    const app = await buildApp();
    const res = await request(app).get('/admin/health').set('Authorization', 'Bearer wrong');
    expect(res.status).toBe(401);
  });

  it('accepts requests with correct Bearer token', async () => {
    const app = await buildApp();
    const res = await request(app).get('/admin/health').set('Authorization', 'Bearer test-secret');
    expect(res.status).toBe(200);
  });

  it('rejects a wrong token of a different length without throwing (constant-time path)', async () => {
    const app = await buildApp();
    const res = await request(app).get('/admin/health').set('Authorization', 'Bearer ' + 'x'.repeat(200));
    expect(res.status).toBe(401);
  });
});

describe('admin token separation (CHATBOT_ADMIN_TOKEN)', () => {
  it('requires CHATBOT_ADMIN_TOKEN when set; the dispatch ORCHESTRATOR_TOKEN no longer grants admin', async () => {
    process.env.CHATBOT_ADMIN_TOKEN = 'admin-secret';
    process.env.ORCHESTRATOR_TOKEN = 'dispatch-secret';
    const app = await buildApp();

    const ok = await request(app).get('/admin/health').set('Authorization', 'Bearer admin-secret');
    expect(ok.status).toBe(200);

    const denied = await request(app).get('/admin/health').set('Authorization', 'Bearer dispatch-secret');
    expect(denied.status).toBe(401);
  });

  it('falls back to ORCHESTRATOR_TOKEN for admin auth when CHATBOT_ADMIN_TOKEN is unset (back-compat)', async () => {
    delete process.env.CHATBOT_ADMIN_TOKEN;
    process.env.ORCHESTRATOR_TOKEN = 'dispatch-secret';
    const app = await buildApp();

    const res = await request(app).get('/admin/health').set('Authorization', 'Bearer dispatch-secret');
    expect(res.status).toBe(200);
  });
});

describe('GET /admin/health', () => {
  it('returns uptime + lastInboundAt + webhookUrl + redisHealthy', async () => {
    redisMock.get.mockResolvedValueOnce('1700000000000');
    const app = await buildApp();
    const res = await request(app).get('/admin/health').set('Authorization', 'Bearer test-secret');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      uptime: expect.any(Number),
      lastInboundAt: 1700000000000,
      webhookUrl: expect.any(String),
      redisHealthy: true,
    });
  });

  it('returns lastInboundAt: null when meta key is missing', async () => {
    redisMock.get.mockResolvedValueOnce(null);
    const app = await buildApp();
    const res = await request(app).get('/admin/health').set('Authorization', 'Bearer test-secret');
    expect(res.body.lastInboundAt).toBeNull();
  });

  it('returns redisHealthy: false when ping fails', async () => {
    redisMock.ping.mockRejectedValueOnce(new Error('connection refused'));
    const app = await buildApp();
    const res = await request(app).get('/admin/health').set('Authorization', 'Bearer test-secret');
    expect(res.body.redisHealthy).toBe(false);
  });
});

describe('GET /admin/volume', () => {
  it('returns today + last24h for inbound/outbound/escalated', async () => {
    redisMock.get
      .mockResolvedValueOnce('10')   // inbound today
      .mockResolvedValueOnce('5')    // inbound yesterday
      .mockResolvedValueOnce('15')   // outbound today
      .mockResolvedValueOnce('7')    // outbound yesterday
      .mockResolvedValueOnce('2')    // escalated today
      .mockResolvedValueOnce('1');   // escalated yesterday
    const app = await buildApp();
    const res = await request(app).get('/admin/volume').set('Authorization', 'Bearer test-secret');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      today:   { inbound: 10, outbound: 15, escalated: 2 },
      last24h: { inbound: 15, outbound: 22, escalated: 3 },
    });
  });
});

describe('GET /admin/conversations', () => {
  it('returns summaries with identity resolved + sorted by lastActivityAt desc', async () => {
    const { listActiveConversations } = await import('../src/sessions.js');
    (listActiveConversations as any).mockResolvedValueOnce([
      { phoneNumber: '+27821234567', messageCount: 14, lastActivityAt: 1_700_000_500 },
      { phoneNumber: '+27821111111', messageCount: 8,  lastActivityAt: 1_700_000_300 },
    ]);
    identityMock.lookupByPhone.mockImplementation(async (phone: string) => {
      if (phone === '+27821234567') {
        return { tenantName: 'Acme Bank', tenantId: 't-acme', person: { fullName: 'Matt Jacobson' } } as any;
      }
      throw new Error('not found');
    });

    const app = await buildApp();
    const res = await request(app).get('/admin/conversations').set('Authorization', 'Bearer test-secret');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toMatchObject({
      phoneNumber: '+27821234567',
      messageCount: 14,
      lastActivityAt: 1_700_000_500,
      identity: { fullName: 'Matt Jacobson', tenantName: 'Acme Bank' },
    });
    expect(res.body[1].identity).toBeNull();
  });
});

describe('GET /admin/conversations/:phone', () => {
  it('returns history for known phone', async () => {
    const { getHistory } = await import('../src/sessions.js');
    identityMock.lookupByPhone.mockResolvedValueOnce({
      tenantName: 'Acme Bank', tenantId: 't-acme', person: { fullName: 'Matt' },
    } as any);
    (getHistory as any).mockResolvedValueOnce([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]);
    const app = await buildApp();
    const res = await request(app)
      .get('/admin/conversations/' + encodeURIComponent('+27821234567'))
      .set('Authorization', 'Bearer test-secret');
    expect(res.status).toBe(200);
    expect(res.body.phoneNumber).toBe('+27821234567');
    expect(res.body.messages).toHaveLength(2);
  });

  it('returns 404 when identity is unknown', async () => {
    identityMock.lookupByPhone.mockRejectedValueOnce(new Error('not found'));
    const app = await buildApp();
    const res = await request(app)
      .get('/admin/conversations/' + encodeURIComponent('+27000000000'))
      .set('Authorization', 'Bearer test-secret');
    expect(res.status).toBe(404);
  });

  it('returns 404 when history is empty', async () => {
    const { getHistory } = await import('../src/sessions.js');
    identityMock.lookupByPhone.mockResolvedValueOnce({
      tenantName: 'Acme', tenantId: 't-acme', person: { fullName: 'Matt' },
    } as any);
    (getHistory as any).mockResolvedValueOnce([]);
    const app = await buildApp();
    const res = await request(app)
      .get('/admin/conversations/' + encodeURIComponent('+27821234567'))
      .set('Authorization', 'Bearer test-secret');
    expect(res.status).toBe(404);
  });
});

describe('POST /admin/send-test', () => {
  it('rejects malformed phone (400)', async () => {
    const app = await buildApp();
    const res = await request(app)
      .post('/admin/send-test')
      .set('Authorization', 'Bearer test-secret')
      .send({ to: '12345', text: 'hello' });
    expect(res.status).toBe(400);
  });

  it('rejects empty text (400)', async () => {
    const app = await buildApp();
    const res = await request(app)
      .post('/admin/send-test')
      .set('Authorization', 'Bearer test-secret')
      .send({ to: '+27821234567', text: '' });
    expect(res.status).toBe(400);
  });

  it('rejects text > 1000 chars (400)', async () => {
    const app = await buildApp();
    const res = await request(app)
      .post('/admin/send-test')
      .set('Authorization', 'Bearer test-secret')
      .send({ to: '+27821234567', text: 'a'.repeat(1001) });
    expect(res.status).toBe(400);
  });

  it('calls sendTextMessage on valid input', async () => {
    const { sendTextMessage } = await import('../src/whatsapp.js');
    (sendTextMessage as any).mockResolvedValueOnce(undefined);
    const app = await buildApp();
    const res = await request(app)
      .post('/admin/send-test')
      .set('Authorization', 'Bearer test-secret')
      .send({ to: '+27821234567', text: 'Test message' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(sendTextMessage).toHaveBeenCalledWith('+27821234567', 'Test message');
  });
});
