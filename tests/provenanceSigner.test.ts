import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { canonicalize, getChatbotSigner } from '../src/provenanceSigner.js';

describe('canonicalize', () => {
  it('produces deterministic sorted JSON (golden vector — must match monitor + agent)', () => {
    const env = { type: 'flush_dns', payload: {}, issuedAt: 123, keyId: 'cb1', clientId: 'dev-1', actionId: 'a1' };
    expect(canonicalize(env)).toBe(
      '{"actionId":"a1","clientId":"dev-1","issuedAt":123,"keyId":"cb1","payload":{},"type":"flush_dns"}',
    );
  });

  it('sorts nested object keys recursively', () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
});

describe('getChatbotSigner', () => {
  const orig = { ...process.env };
  afterEach(() => {
    process.env = { ...orig };
  });

  it('returns null when no signing key is configured', () => {
    delete process.env.CHATBOT_PROVENANCE_SIGNING_KEY;
    delete process.env.CHATBOT_PROVENANCE_KEY_ID;
    expect(getChatbotSigner()).toBeNull();
  });

  it('returns null when only one of the two env vars is set', () => {
    process.env.CHATBOT_PROVENANCE_SIGNING_KEY = 'x';
    delete process.env.CHATBOT_PROVENANCE_KEY_ID;
    expect(getChatbotSigner()).toBeNull();
  });

  it('signs an envelope whose signature verifies against the public key (monitor parity)', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const seed = (privateKey.export({ format: 'jwk' }) as { d: string }).d; // base64url 32-byte seed
    const pubB64url = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
    process.env.CHATBOT_PROVENANCE_SIGNING_KEY = seed;
    process.env.CHATBOT_PROVENANCE_KEY_ID = 'cb1';

    const sign = getChatbotSigner();
    expect(sign).not.toBeNull();
    const { actionId, provenance } = sign!('dev-1', 'restart_service', { name: 'Spooler' });

    expect(provenance.signer).toBe('chatbot');
    expect(provenance.keyId).toBe('cb1');
    expect(typeof actionId).toBe('string');
    expect(provenance.issuedAt).toBeTypeOf('number');

    // Rebuild the exact envelope the monitor reconstructs, and verify the sig
    // the way the monitor does (JWK public key, base64 signature).
    const env = { actionId, clientId: 'dev-1', type: 'restart_service', payload: { name: 'Spooler' }, issuedAt: provenance.issuedAt, keyId: 'cb1' };
    const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pubB64url }, format: 'jwk' });
    const ok = crypto.verify(null, Buffer.from(canonicalize(env), 'utf8'), pub, Buffer.from(provenance.sig, 'base64'));
    expect(ok).toBe(true);
  });

  it('throws on a malformed (wrong-length) seed', () => {
    process.env.CHATBOT_PROVENANCE_SIGNING_KEY = Buffer.from('too-short').toString('base64url');
    process.env.CHATBOT_PROVENANCE_KEY_ID = 'cb1';
    expect(() => getChatbotSigner()).toThrow(/32-byte/);
  });
});
