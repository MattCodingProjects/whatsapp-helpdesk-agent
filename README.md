# WhatsApp Helpdesk Agent

A WhatsApp IT helpdesk agent built for Greyline Group's managed IT service. A user messages the bot, it resolves who they are and which devices they own, and a Claude tool-calling loop diagnoses the problem and fixes it on their machine through the Greyline endpoint monitor, or hands off to a human.

> Public snapshot of a private repository. Internal planning docs, runbooks and deployment details were removed, and personal and client details were replaced with placeholders.

## What it does

- **WhatsApp in and out:** receives Meta WhatsApp Cloud API webhooks on `POST /webhook` and replies through the Cloud API, including short interim messages while a fix is running.
- **Identity first:** every message is resolved by phone number against an identity service to get the tenant, the person and their devices. Unknown numbers get a polite refusal and an escalation email.
- **Tool-calling agent:** Claude chooses from four tools, filtered per tenant by `permittedBackends`:
  - `greyline_action`: run a remote action on the user's device through the monitor's `/api/actions/` (diagnose, list processes, disk usage, network diagnostic, flush DNS, restart app or service, clear caches, update apps and more). Calls use `wait: true` so Claude reasons over the real command output.
  - `psr_fix`: run a named fix from the identity/fix service's catalog.
  - `lookup_identity`: refresh tenant details.
  - `escalate_to_admin`: email a human with the conversation log.
- **Guardrails on the loop:** at most 6 model turns, and a per-conversation budget of 5 tool calls, 2 failed calls or 5 minutes. When the budget runs out the bot escalates automatically.
- **Conversation memory:** the last 20 messages per user and tenant are kept in Redis with a 4 hour inactivity TTL, with an in-memory fallback if Redis is down.
- **Optional RAG:** pgvector similarity search over ingested IT docs, capped at 250 ms so a slow or absent database never delays a reply.
- **Admin API:** bearer-protected `/admin` routes for health, message volume, active conversations and a test-send, used by the monitor dashboard's Bot page.

## Architecture

```
 WhatsApp user
      |
 Meta Cloud API --POST /webhook (X-Hub-Signature-256)--> Express server (src/index.ts)
                                                           | verify HMAC, ack 200
                                                           | per-phone rate limit
                                                           v
                    identity service <-- lookup --  handleMessage()
                                                           | history (Redis), RAG (pgvector)
                                                           v
                                                   Claude tool loop (src/claude.ts)
                                            +--------------+---------------+
                                            v              v               v
                                 Greyline monitor   identity/fix svc   SMTP escalation
                                 /api/actions/      /fix
                                 (Ed25519-signed, optional)
```

| File | Role |
|---|---|
| `src/index.ts` | Webhook verify and receive, rate limit, message handling |
| `src/claude.ts` | System prompt and the tool-calling loop |
| `src/tools.ts` | Tool definitions, per-tenant filtering, dispatch |
| `src/guardrails.ts` | Call, failure and wall-clock budget |
| `src/greylineClient.ts`, `src/psrClient.ts`, `src/identity.ts` | HTTP clients for the backend services |
| `src/provenanceSigner.ts` | Ed25519 signing of dispatched actions |
| `src/sessions.ts`, `src/counters.ts` | Redis history, pending-escalation flags, volume counters |
| `src/admin.ts` | Admin API |
| `src/rag.ts`, `scripts/ingest.ts` | Retrieval and document ingestion |

## Stack

TypeScript on Node.js 20+, Express 4, Anthropic SDK (`@anthropic-ai/sdk`), Redis 4 client, PostgreSQL with pgvector (`pg`), Nodemailer. Vitest and Supertest for tests. `docker-compose.yml` provides Postgres (pgvector, pg16) and Redis 7 for local development.

## How it ran in production

This repo ships no deployment config of its own. The production build is `npm run build` (tsc) and `npm start` (`node dist/index.js`); the server listens on `PORT` and `BIND_HOST`. The companion monitor repo's deployment docs describe it running on the same Linux VPS as a systemd service behind a Caddy TLS proxy, with Meta's webhook pointed at its public hostname. Local development used a Cloudflare tunnel to expose the webhook.

## Security notes

- **Webhook authenticity:** `X-Hub-Signature-256` is checked with HMAC-SHA256 over the raw body using a timing-safe compare, and the check fails closed if `WHATSAPP_APP_SECRET` is unset. `npm run security:check` guards against regressing this.
- **Signed actions:** when a signing key is configured, every dispatch to the monitor carries an Ed25519 signature over a canonical envelope (action id, client, type, payload, issue time). The monitor and the endpoint agent verify it and reject stale or replayed actions.
- **Least privilege:** monitor calls use a per-tenant bearer token (`ORCHESTRATOR_TOKENS`), and the admin API uses its own token (`CHATBOT_ADMIN_TOKEN`) with a constant-time compare.
- **Abuse limits:** 35 messages per phone number per 45 minutes, plus the tool-call budget above.
- Destructive actions such as emptying the trash require an explicit "yes" from the user, enforced in the tool descriptions and system prompt.

## Testing

Vitest, 13 test files in `tests/` covering the tool loop, tool dispatch, guardrails, identity, sessions, the admin API, escalation, provenance signing and the backend clients.

```bash
npm test
npm run build          # type-check
npm run security:check
```

## Run it locally

```bash
npm install
cp .env.example .env
docker-compose up -d     # Postgres + pgvector, Redis; applies sql/schema.sql
npm run dev              # tsx watch on port 3000
npm run ingest -- --dir ./your-docs/   # optional: load IT docs for RAG
```

Env vars (see `.env.example`): `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `ANTHROPIC_API_KEY`, `DATABASE_URL`, `REDIS_URL`, `PORT`, `BIND_HOST`, `NODE_ENV`, `PSR_BASE_URL`, `PSR_API_KEY`, `GREYLINE_BASE_URL`, `ORCHESTRATOR_TOKENS` (JSON map of tenant id to token), `CHATBOT_ADMIN_TOKEN`, `CHATBOT_PROVENANCE_SIGNING_KEY`, `CHATBOT_PROVENANCE_KEY_ID`, `ADMIN_ESCALATION_EMAIL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`.

`npx tsx scripts/gen-provenance-key.ts` generates a signing keypair. To receive real WhatsApp traffic, expose port 3000 over HTTPS and register `https://<your-host>/webhook` with the verify token in Meta for Developers.
