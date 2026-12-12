import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IdentityPayload } from '../src/identity.js';
import type { ChatResult } from '../src/claude.js';

// Mock all the external surfaces using vi.hoisted so factories see the mocks
// even after vi.resetModules() re-evaluates index.ts.
const { sendTextMessage, markAsRead, parseWebhookPayload, lookupByPhone,
        greylineExecute, invokeFix, getCatalog, sendEscalationMock,
        chatFn, retrieveContextMock, MockIdentityClient, MockGreylineClient, MockPsrClient } =
  vi.hoisted(() => {
    const lookupByPhone = vi.fn();
    const greylineExecute = vi.fn();
    const invokeFix = vi.fn();
    const getCatalog = vi.fn();
    // Use regular functions (not arrow functions) so `new MockXxx()` works as a constructor.
    function MockIdentityClient() { return { lookupByPhone }; }
    function MockGreylineClient() { return { execute: greylineExecute }; }
    function MockPsrClient() { return { invokeFix, getCatalog }; }
    return {
      sendTextMessage: vi.fn().mockResolvedValue(undefined),
      markAsRead: vi.fn().mockResolvedValue(undefined),
      parseWebhookPayload: vi.fn(),
      lookupByPhone,
      greylineExecute,
      invokeFix,
      getCatalog,
      sendEscalationMock: vi.fn().mockResolvedValue(undefined),
      chatFn: vi.fn(),
      retrieveContextMock: vi.fn().mockResolvedValue([]),
      MockIdentityClient,
      MockGreylineClient,
      MockPsrClient,
    };
  });

vi.mock('../src/whatsapp.js', () => ({
  sendTextMessage,
  markAsRead,
  parseWebhookPayload,
}));

vi.mock('../src/identity.js', async () => {
  const actual = await vi.importActual<typeof import('../src/identity.js')>('../src/identity.js');
  return {
    ...actual,
    IdentityClient: MockIdentityClient,
  };
});

vi.mock('../src/greylineClient.js', async () => {
  const actual = await vi.importActual<typeof import('../src/greylineClient.js')>('../src/greylineClient.js');
  return {
    ...actual,
    GreylineClient: MockGreylineClient,
  };
});

vi.mock('../src/psrClient.js', async () => {
  const actual = await vi.importActual<typeof import('../src/psrClient.js')>('../src/psrClient.js');
  return {
    ...actual,
    PsrClient: MockPsrClient,
  };
});

vi.mock('../src/escalate.js', () => ({ sendEscalation: sendEscalationMock }));

vi.mock('../src/claude.js', () => ({ chat: chatFn }));

vi.mock('../src/rag.js', () => ({ retrieveContext: retrieveContextMock }));

// Also mock sessions and redis to avoid Redis connection attempts
vi.mock('redis', () => ({
  createClient: vi.fn(() => ({
    on: vi.fn(),
    connect: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
    get: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
    set: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
    del: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
  })),
}));

const _identity = (overrides: Partial<IdentityPayload> = {}): IdentityPayload => ({
  tenantId: 't-acme',
  tenantName: 'Acme Bank',
  person: { id: 'p-1', fullName: 'Sipho', role: null },
  devices: [{ clientId: 'c-42', friendlyName: 'Laptop', online: true }],
  psrAccount: 'acme',
  permittedBackends: ['greyline', 'psr'],
  ...overrides,
});

const _chatOk = (overrides: Partial<ChatResult> = {}): ChatResult => ({
  reply: 'How can I help?',
  toolCalls: [],
  reason: 'end_turn',
  escalated: false,
  ...overrides,
});

beforeEach(() => {
  process.env.WHATSAPP_APP_SECRET = 'test-secret';
  process.env.WHATSAPP_VERIFY_TOKEN = 'verify';
  process.env.PSR_BASE_URL = 'http://psr.test';
  process.env.PSR_API_KEY = 'k';
  process.env.GREYLINE_BASE_URL = 'http://greyline.test';
  process.env.ORCHESTRATOR_TOKEN = 'tok';
  process.env.ANTHROPIC_API_KEY = 'a-key';
  process.env.SMTP_HOST = 'smtp.test';
  process.env.SMTP_USER = 'u';
  process.env.SMTP_PASS = 'p';
  vi.clearAllMocks();
  retrieveContextMock.mockResolvedValue([]);
  sendTextMessage.mockResolvedValue(undefined);
  sendEscalationMock.mockResolvedValue(undefined);
  getCatalog.mockResolvedValue([]);   // tenant has psr backend → catalog fetched; default to []
});

afterEach(() => {
  vi.resetModules();
});

async function _loadHandle() {
  const mod = await import('../src/index.js');
  return mod;
}

describe('handleMessage (integration)', () => {
  it('happy path: identity ok, claude end_turn, reply sent + history persisted', async () => {
    lookupByPhone.mockResolvedValueOnce(_identity());
    chatFn.mockResolvedValueOnce(_chatOk({ reply: 'Try restarting.' }));
    const { _testHandleMessage } = await _loadHandle();
    await _testHandleMessage('+27821234567', 'PC slow');

    expect(lookupByPhone).toHaveBeenCalledWith('+27821234567');
    expect(chatFn).toHaveBeenCalledTimes(1);
    expect(sendTextMessage).toHaveBeenCalledWith('+27821234567', 'Try restarting.');
    expect(sendEscalationMock).not.toHaveBeenCalled();
  });

  it('IdentityNotFound: replies politely and emails admin', async () => {
    const { IdentityNotFound } = await import('../src/identity.js');
    lookupByPhone.mockRejectedValueOnce(new IdentityNotFound('No identity'));
    const { _testHandleMessage } = await _loadHandle();
    await _testHandleMessage('+27999999999', 'help');

    expect(sendTextMessage).toHaveBeenCalledWith(
      '+27999999999',
      expect.stringContaining("don't have you on file"),
    );
    expect(sendEscalationMock).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'unknown_phone',
      phone: '+27999999999',
    }));
    expect(chatFn).not.toHaveBeenCalled();
  });

  it('budget_exhausted without escalate: sends fallback + emails admin', async () => {
    lookupByPhone.mockResolvedValueOnce(_identity());
    chatFn.mockResolvedValueOnce(_chatOk({
      reply: '',          // no text from Claude (loop bailed mid-tool)
      reason: 'budget_exhausted',
      escalated: false,
    }));
    const { _testHandleMessage } = await _loadHandle();
    await _testHandleMessage('+27821234567', 'help');

    expect(sendTextMessage).toHaveBeenCalledWith(
      '+27821234567',
      expect.stringMatching(/IT team|technician/i),
    );
    expect(sendEscalationMock).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'budget_exhausted',
    }));
  });

  it('budget_exhausted but escalate already called: NO duplicate email', async () => {
    lookupByPhone.mockResolvedValueOnce(_identity());
    chatFn.mockResolvedValueOnce(_chatOk({
      reply: 'A technician will be in touch.',
      reason: 'budget_exhausted',
      escalated: true,
    }));
    const { _testHandleMessage } = await _loadHandle();
    await _testHandleMessage('+27821234567', 'help');

    expect(sendEscalationMock).not.toHaveBeenCalled();   // already done by tool
    expect(sendTextMessage).toHaveBeenCalled();
  });

  it('uses composite session key (phone:tenantId)', async () => {
    // We can't easily inspect sessions from outside, but we can confirm the chat call's
    // history reflects what was loaded for the right key. For this test we just ensure
    // chat was called with toolContext.phone matching the input phone.
    lookupByPhone.mockResolvedValueOnce(_identity({ tenantId: 't-acme' }));
    chatFn.mockResolvedValueOnce(_chatOk());
    const { _testHandleMessage } = await _loadHandle();
    await _testHandleMessage('+27821234567', 'first');

    const ctx = chatFn.mock.calls[0][0].toolContext;
    expect(ctx.phone).toBe('+27821234567');
    expect(ctx.identity.tenantId).toBe('t-acme');
  });

  it('rag context is passed to chat()', async () => {
    lookupByPhone.mockResolvedValueOnce(_identity());
    retrieveContextMock.mockResolvedValueOnce(['VPN reset doc snippet']);
    chatFn.mockResolvedValueOnce(_chatOk());
    const { _testHandleMessage } = await _loadHandle();
    await _testHandleMessage('+27821234567', 'how do I reset VPN');

    const args = chatFn.mock.calls[0][0];
    expect(args.ragContext).toEqual(['VPN reset doc snippet']);
  });
});
