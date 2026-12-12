/**
 * Wave C chatbot signer. The WhatsApp helpdesk cryptographically signs the
 * remote actions it dispatches so an enforced device can verify them. Mirrors
 * the operator (browser) and PSR signers.
 *
 * canonicalize() MUST stay byte-identical to greyline-monitor's
 * server/provenance.js and client-agent/provenance.py — golden-vector tests
 * guard it. Signature = standard base64; public key = base64url raw 32 bytes.
 *
 * Key material comes from the environment so it is never committed:
 *   CHATBOT_PROVENANCE_SIGNING_KEY = base64url(32-byte Ed25519 seed)  [private]
 *   CHATBOT_PROVENANCE_KEY_ID      = the keyId the monitor knows this key by
 * The monitor is configured with the matching public half in
 * CHATBOT_PROVENANCE_KEYS. Generate a pair with scripts/gen-provenance-key.mjs.
 */
import crypto from 'node:crypto';

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    return Object.keys(v as Record<string, unknown>)
      .sort()
      .reduce((acc: Record<string, unknown>, k) => {
        acc[k] = sortDeep((v as Record<string, unknown>)[k]);
        return acc;
      }, {});
  }
  return v;
}

export function canonicalize(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

// Standard PKCS8 DER prefix for an Ed25519 private key, so we can build a
// KeyObject from just the raw 32-byte seed (Node derives the public half).
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function privateKeyFromSeed(seedB64url: string): crypto.KeyObject {
  const seed = Buffer.from(seedB64url, 'base64url');
  if (seed.length !== 32) {
    throw new Error('CHATBOT_PROVENANCE_SIGNING_KEY must be a base64url-encoded 32-byte Ed25519 seed');
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

export interface ChatbotProvenance {
  signer: 'chatbot';
  keyId: string;
  issuedAt: number;
  sig: string;
}

export interface SignedDispatch {
  actionId: string;
  provenance: ChatbotProvenance;
}

export type ChatbotSigner = (
  clientId: string,
  type: string,
  payload: Record<string, unknown>,
) => SignedDispatch;

/**
 * Returns a signer when a chatbot signing key is configured, else null (so the
 * client dispatches unsigned exactly as before — fail-open for non-enforced
 * devices). Throws only if the configured key material is malformed.
 */
export function getChatbotSigner(): ChatbotSigner | null {
  const seed = process.env.CHATBOT_PROVENANCE_SIGNING_KEY;
  const keyId = process.env.CHATBOT_PROVENANCE_KEY_ID;
  if (!seed || !keyId) return null;
  const priv = privateKeyFromSeed(seed);
  return (clientId, type, payload) => {
    const actionId = crypto.randomUUID();
    const issuedAt = Date.now();
    const env = { actionId, clientId, type, payload: payload ?? {}, issuedAt, keyId };
    const sig = crypto.sign(null, Buffer.from(canonicalize(env), 'utf8'), priv).toString('base64');
    return { actionId, provenance: { signer: 'chatbot', keyId, issuedAt, sig } };
  };
}
