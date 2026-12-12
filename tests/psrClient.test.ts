import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PsrClient, PsrFixFailed, PsrUnknownFix } from '../src/psrClient.js';

let mockFetch: ReturnType<typeof vi.fn>;
const origFetch = global.fetch;

beforeEach(() => {
  process.env.PSR_BASE_URL = 'http://psr.test';
  process.env.PSR_API_KEY = 'psr-key';
  mockFetch = vi.fn();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = origFetch;
  vi.restoreAllMocks();
});

function _json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PsrClient.getCatalog', () => {
  it('GETs /fix/catalog with X-API-Key', async () => {
    const catalog = [
      {
        id: 'restart_systemd_service',
        description: 'Restart a systemd service',
        category: 'restart',
        params_schema: { host: { type: 'string', required: true }, service: { type: 'string', required: true } },
      },
    ];
    mockFetch.mockResolvedValueOnce(_json(catalog));
    const client = new PsrClient();
    const r = await client.getCatalog();
    expect(r).toHaveLength(1);
    expect(r[0].id).toBe('restart_systemd_service');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://psr.test/fix/catalog');
    expect((init as RequestInit).headers).toMatchObject({ 'X-API-Key': 'psr-key' });
  });
});

describe('PsrClient.invokeFix', () => {
  it('POSTs /fix with the expected body', async () => {
    mockFetch.mockResolvedValueOnce(
      _json({
        fix_id: 'restart_systemd_service',
        status: 'success',
        stdout: 'restarted',
        stderr: '',
        exit_code: 0,
        dry_run_command: null,
      }),
    );
    const client = new PsrClient();
    const r = await client.invokeFix({
      fixId: 'restart_systemd_service',
      params: { host: 'h-1', service: 'nginx' },
      requester: { actor: 'chatbot', tenantId: 't-acme' },
    });
    expect(r.status).toBe('success');
    expect(r.stdout).toBe('restarted');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://psr.test/fix');
    expect((init as RequestInit).method).toBe('POST');
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body).toEqual({
      fix_id: 'restart_systemd_service',
      params: { host: 'h-1', service: 'nginx' },
      requester: { actor: 'chatbot', tenant_id: 't-acme' },
    });
  });

  it('throws PsrUnknownFix on 404', async () => {
    mockFetch.mockResolvedValueOnce(_json({ detail: 'Unknown fix_id: x' }, 404));
    const client = new PsrClient();
    await expect(client.invokeFix({ fixId: 'x', params: {} })).rejects.toBeInstanceOf(PsrUnknownFix);
  });

  it('throws PsrFixFailed on 400 (invalid params)', async () => {
    mockFetch.mockResolvedValueOnce(_json({ detail: "missing required param 'service'" }, 400));
    const client = new PsrClient();
    await expect(client.invokeFix({ fixId: 'restart_systemd_service', params: { host: 'h' } }))
      .rejects.toBeInstanceOf(PsrFixFailed);
  });

  it('throws PsrFixFailed on 422 (executor skipped)', async () => {
    mockFetch.mockResolvedValueOnce(_json({ detail: 'Fix skipped by executor: never_execute category' }, 422));
    const client = new PsrClient();
    await expect(client.invokeFix({ fixId: 'restart_systemd_service', params: { host: 'h', service: 's' } }))
      .rejects.toBeInstanceOf(PsrFixFailed);
  });

  it('returns response unchanged when executor reports FAILED (200 with status field)', async () => {
    mockFetch.mockResolvedValueOnce(
      _json({
        fix_id: 'restart_systemd_service',
        status: 'failed',
        stdout: '',
        stderr: 'connection refused',
        exit_code: 1,
        dry_run_command: null,
      }),
    );
    const client = new PsrClient();
    const r = await client.invokeFix({
      fixId: 'restart_systemd_service',
      params: { host: 'h', service: 's' },
    });
    expect(r.status).toBe('failed');
    expect(r.stderr).toContain('connection refused');
  });

  it('omits requester when not provided', async () => {
    mockFetch.mockResolvedValueOnce(_json({ status: 'success' }));
    const client = new PsrClient();
    await client.invokeFix({ fixId: 'restart_systemd_service', params: { host: 'h', service: 's' } });
    const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body.requester).toBeUndefined();
  });
});
