/**
 * Generate a chatbot provenance Ed25519 keypair (Wave C).
 *
 *   npx tsx scripts/gen-provenance-key.ts
 *
 * Prints two halves:
 *   - CHATBOT side (this repo's .env): the private seed + key id. The private
 *     seed never leaves the chatbot host.
 *   - MONITOR side (greyline-monitor .env): the public key JSON to add to
 *     CHATBOT_PROVENANCE_KEYS.
 *
 * Rollout order matters (same as PSR): set CHATBOT_PROVENANCE_KEYS on the
 * monitor → confirm a config_update carries non-empty chatbotKeys to a rebuilt
 * agent → THEN set the chatbot's signing key. If the chatbot signs before a
 * rebuilt enforced agent holds the key, those actions are rejected (fail-safe).
 */
import crypto from 'node:crypto';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const seed = (privateKey.export({ format: 'jwk' }) as { d: string }).d; // base64url 32-byte seed
const pub = (publicKey.export({ format: 'jwk' }) as { x: string }).x; // base64url raw 32-byte pub

// keyId = first 16 chars of base64url(sha256(rawPub)) — matches the dashboard's
// operator keyId derivation so all signer key ids share one scheme.
const rawPub = Buffer.from(pub, 'base64url');
const keyId = crypto.createHash('sha256').update(rawPub).digest('base64url').slice(0, 16);

const monitorKeys = JSON.stringify([{ keyId, pub }]);

process.stdout.write(
  [
    '',
    '── CHATBOT (.env in this repo) ───────────────────────────────────────────',
    `CHATBOT_PROVENANCE_SIGNING_KEY=${seed}`,
    `CHATBOT_PROVENANCE_KEY_ID=${keyId}`,
    '',
    '── MONITOR (greyline-monitor .env) ──────────────────────────────────────',
    `CHATBOT_PROVENANCE_KEYS=${monitorKeys}`,
    '',
    'Keep the signing key secret. Roll out monitor-key first, then chatbot-key.',
    '',
  ].join('\n'),
);
