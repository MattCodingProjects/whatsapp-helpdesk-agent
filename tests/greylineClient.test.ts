import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { GreylineClient, GreylineActionFailed } from '../src/greylineClient.js';

let mockFetch: ReturnType<typeof vi.fn>;
const origFetch = global.fetch;

beforeEach(() => {
  process.env.GREYLINE_BASE_URL = 'http://greyline.test';
  process.env.ORCHESTRATOR_TOKEN = 'tok-1';
  mockFetch = vi.fn();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = origFetch;
  delete process.env.CHATBOT_PROVENANCE_SIGNING_KEY;
  delete process.env.CHATBOT_PROVENANCE_KEY_ID;
  vi.restoreAllMocks();
});

function _ok(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GreylineClient.execute', () => {
  it('POSTs the expected body and Authorization header', async () => {
    mockFetch.mockResolvedValueOnce(_ok({ actionId: 'uuid-1', status: 'sent' }));
    const client = new GreylineClient();
    const r = await client.execute({ clientId: 'c-42', action: 'list_processes', args: {} });
    expect(r.actionId).toBe('uuid-1');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://greyline.test/api/actions/');
    expect((init as RequestInit).method).toBe('POST');
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer tok-1',
      'content-type': 'application/json',
    });
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      clientId: 'c-42',
      type: 'list_processes',
      payload: {},
      wait: true,
    });
  });

  it('passes args as payload', async () => {
    mockFetch.mockResolvedValueOnce(_ok({ status: 'sent' }));
    const client = new GreylineClient();
    await client.execute({ clientId: 'c-42', action: 'kill_process', args: { name: 'outlook.exe' } });
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string).payload).toEqual({ name: 'outlook.exe' });
  });

  it('throws GreylineActionFailed on 409 (offline)', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Client is offline' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const client = new GreylineClient();
    await expect(
      client.execute({ clientId: 'c-42', action: 'list_processes', args: {} }),
    ).rejects.toBeInstanceOf(GreylineActionFailed);
  });

  it('throws GreylineActionFailed on 429 (rate limit)', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'rate limit', retryAfterSeconds: 30 }), { status: 429 }),
    );
    const client = new GreylineClient();
    await expect(
      client.execute({ clientId: 'c-42', action: 'list_processes', args: {} }),
    ).rejects.toThrow(/rate|limit/i);
  });

  it('throws GreylineActionFailed on 500', async () => {
    mockFetch.mockResolvedValueOnce(new Response('boom', { status: 500 }));
    const client = new GreylineClient();
    await expect(
      client.execute({ clientId: 'c-42', action: 'list_processes', args: {} }),
    ).rejects.toBeInstanceOf(GreylineActionFailed);
  });

  it('sends wait:false for update_app (async — returns immediately)', async () => {
    mockFetch.mockResolvedValueOnce(_ok({ actionId: 'u1', status: 'sent' }));
    const client = new GreylineClient();
    await client.execute({ clientId: 'c-42', action: 'update_app', args: { app: 'Zoom' } });
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({
      clientId: 'c-42', type: 'update_app', payload: { app: 'Zoom' }, wait: false,
    });
  });

  it('sends wait:false for update_all', async () => {
    mockFetch.mockResolvedValueOnce(_ok({ actionId: 'u2', status: 'sent' }));
    const client = new GreylineClient();
    await client.execute({ clientId: 'c-42', action: 'update_all', args: {} });
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string).wait).toBe(false);
  });

  it('still sends wait:true for fast diagnostics like disk_usage', async () => {
    mockFetch.mockResolvedValueOnce(_ok({ status: 'success', stdout: 'ok' }));
    const client = new GreylineClient();
    await client.execute({ clientId: 'c-42', action: 'disk_usage', args: {} });
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string).wait).toBe(true);
  });

  it('sends wait:true for diagnose (synchronous — the AI reasons over the bundle)', async () => {
    mockFetch.mockResolvedValueOnce(_ok({ status: 'success', stdout: '{"focus":"performance"}' }));
    const client = new GreylineClient();
    await client.execute({ clientId: 'c-42', action: 'diagnose', args: { focus: 'performance' } });
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(body.type).toBe('diagnose');
    expect(body.wait).toBe(true);
  });

  it('attaches actionId + chatbot provenance when a signing key is configured', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    process.env.CHATBOT_PROVENANCE_SIGNING_KEY = (privateKey.export({ format: 'jwk' }) as { d: string }).d;
    process.env.CHATBOT_PROVENANCE_KEY_ID = 'cb1';

    mockFetch.mockResolvedValueOnce(_ok({ actionId: 'ignored', status: 'sent' }));
    const client = new GreylineClient();
    await client.execute({ clientId: 'c-42', action: 'restart_service', args: { name: 'Spooler' } });

    const init = mockFetch.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(typeof body.actionId).toBe('string');
    expect(body.provenance).toMatchObject({ signer: 'chatbot', keyId: 'cb1' });
    expect(typeof body.provenance.sig).toBe('string');
    expect(body.provenance.issuedAt).toBeTypeOf('number');
  });

  it('dispatches unsigned (no provenance) when no signing key is configured', async () => {
    mockFetch.mockResolvedValueOnce(_ok({ status: 'sent' }));
    const client = new GreylineClient();
    await client.execute({ clientId: 'c-42', action: 'flush_dns', args: {} });
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(body.provenance).toBeUndefined();
    expect(body.actionId).toBeUndefined();
  });
});
