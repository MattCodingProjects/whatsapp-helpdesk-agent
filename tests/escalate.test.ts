import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const sendMail = vi.fn();
const createTransport = vi.fn(() => ({ sendMail }));

vi.mock('nodemailer', () => ({
  default: { createTransport },
}));

beforeEach(() => {
  process.env.SMTP_HOST = 'smtp.test';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_USER = 'alerts@test.com';
  process.env.SMTP_PASS = 'pw';
  process.env.ADMIN_ESCALATION_EMAIL = 'admin@example.com';
  sendMail.mockReset();
  sendMail.mockResolvedValue({ messageId: '<m-1>' });
  createTransport.mockClear();
});

afterEach(() => { vi.restoreAllMocks(); });

describe('sendEscalation', () => {
  it('uses SMTP env settings', async () => {
    const { sendEscalation } = await import('../src/escalate.js');
    await sendEscalation({
      tenantName: 'Acme Bank',
      personFullName: 'Sipho Dlamini',
      phone: '+27821234567',
      conversationLog: [{ role: 'user', content: 'help' }, { role: 'assistant', content: 'sure' }],
      reason: 'unresolved_after_attempts',
      summary: 'Outlook still crashing after restart_service',
    });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.test',
      port: 587,
      auth: { user: 'alerts@test.com', pass: 'pw' },
    }));
    expect(sendMail).toHaveBeenCalledTimes(1);
    const msg = sendMail.mock.calls[0][0];
    expect(msg.to).toBe('admin@example.com');
    expect(msg.subject).toMatch(/Acme Bank/);
    expect(msg.subject).toMatch(/unresolved_after_attempts/i);
    expect(msg.text).toContain('Sipho Dlamini');
    expect(msg.text).toContain('+27821234567');
    expect(msg.text).toContain('Outlook still crashing');
    expect(msg.text).toContain('user: help');
    expect(msg.text).toContain('assistant: sure');
  });

  it('throws when SMTP env is missing', async () => {
    delete process.env.SMTP_HOST;
    const { sendEscalation } = await import('../src/escalate.js');
    await expect(
      sendEscalation({
        tenantName: 'X',
        personFullName: 'Y',
        phone: '+27',
        conversationLog: [],
        reason: 'r',
        summary: 's',
      }),
    ).rejects.toThrow(/SMTP/i);
  });

  it('defaults destination to alerts@example.com when ADMIN_ESCALATION_EMAIL unset', async () => {
    delete process.env.ADMIN_ESCALATION_EMAIL;
    const { sendEscalation } = await import('../src/escalate.js');
    await sendEscalation({
      tenantName: 'X',
      personFullName: 'Y',
      phone: '+27',
      conversationLog: [],
      reason: 'r',
      summary: 's',
    });
    const msg = sendMail.mock.calls[0][0];
    expect(msg.to).toBe('alerts@example.com');
  });
});
