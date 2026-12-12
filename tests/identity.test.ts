import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { IdentityClient, IdentityNotFound } from '../src/identity.js';

const PSR_URL = 'http://psr.test';
const API_KEY = 'test-key';

let mockFetch: ReturnType<typeof vi.fn>;
const origFetch = global.fetch;

beforeEach(() => {
  process.env.PSR_BASE_URL = PSR_URL;
  process.env.PSR_API_KEY = API_KEY;
  mockFetch = vi.fn();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = origFetch;
  vi.restoreAllMocks();
});

const _payload = (overrides: Record<string, unknown> = {}) => ({
  tenantId: 't-acme',
  tenantName: 'Acme Bank',
  person: { id: 'p-1', fullName: 'Sipho', role: null },
  devices: [{ clientId: 'c-42', friendlyName: 'Laptop', online: null }],
  psrAccount: 'acme',
  permittedBackends: ['greyline', 'psr'],
  ...overrides,
});

function _ok(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('IdentityClient.lookupByPhone', () => {
  it('returns the full payload on 200', async () => {
    mockFetch.mockResolvedValueOnce(_ok(_payload()));
    const client = new IdentityClient();
    const r = await client.lookupByPhone('+27821234567');
    expect(r.tenantId).toBe('t-acme');
    expect(r.devices).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sends X-API-Key header', async () => {
    mockFetch.mockResolvedValueOnce(_ok(_payload()));
    const client = new IdentityClient();
    await client.lookupByPhone('+27821234567');
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('phone=%2B27821234567');
    expect((init as RequestInit).headers).toMatchObject({ 'X-API-Key': API_KEY });
  });

  it('throws IdentityNotFound on 404', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'No identity for phone +27821234567.' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const client = new IdentityClient();
    await expect(client.lookupByPhone('+27821234567')).rejects.toBeInstanceOf(IdentityNotFound);
  });

  it('caches for 5 minutes (3 calls, 1 fetch)', async () => {
    mockFetch.mockResolvedValueOnce(_ok(_payload()));
    const client = new IdentityClient();
    await client.lookupByPhone('+27821234567');
    await client.lookupByPhone('+27821234567');
    await client.lookupByPhone('+27821234567');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('cache TTL expires (with cacheTtlMs=1)', async () => {
    mockFetch.mockImplementation(async () => _ok(_payload()));
    const client = new IdentityClient({ cacheTtlMs: 1 });
    await client.lookupByPhone('+27821234567');
    await new Promise((r) => setTimeout(r, 5));
    await client.lookupByPhone('+27821234567');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('throws on non-404 error responses', async () => {
    mockFetch.mockResolvedValueOnce(new Response('boom', { status: 500 }));
    const client = new IdentityClient();
    await expect(client.lookupByPhone('+27821234567')).rejects.toThrow(/500|server/i);
  });
});

describe('IdentityClient.lookupByClientId', () => {
  it('hits the same endpoint with clientId param', async () => {
    mockFetch.mockResolvedValueOnce(_ok(_payload()));
    const client = new IdentityClient();
    await client.lookupByClientId('c-42');
    const [url] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('clientId=c-42');
  });
});
