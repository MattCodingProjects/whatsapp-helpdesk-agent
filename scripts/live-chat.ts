/**
 * Live chatbot e2e test — exercises the full tool-calling loop against
 * real PSR + greyline-monitor + Claude, without sending a real WhatsApp message.
 *
 * Run: PHONE=+27821234567 MSG="my pc is slow" tsx scripts/live-chat.ts
 */

import 'dotenv/config';
import { IdentityClient, IdentityNotFound } from '../src/identity.js';
import { GreylineClient } from '../src/greylineClient.js';
import { PsrClient } from '../src/psrClient.js';
import { sendEscalation } from '../src/escalate.js';
import { Budget } from '../src/guardrails.js';
import { chat } from '../src/claude.js';
import type { ToolContext } from '../src/tools.js';

const phone = process.env.PHONE ?? '+27821234567';
const msg = process.env.MSG ?? 'My PC is running really slow today.';

async function main() {
  console.log(`\n=== Live chatbot test ===`);
  console.log(`phone: ${phone}`);
  console.log(`msg:   ${msg}\n`);

  const identityClient = new IdentityClient();
  const greyline = new GreylineClient();
  const psr = new PsrClient();

  // 1. Identity
  let identity;
  try {
    console.log('[1/3] identity.lookupByPhone...');
    identity = await identityClient.lookupByPhone(phone);
    console.log(`      tenant: ${identity.tenantName} (${identity.tenantId})`);
    console.log(`      person: ${identity.person.fullName}`);
    console.log(`      devices: ${identity.devices.map((d) => `${d.friendlyName}=${d.clientId}`).join(', ')}`);
    console.log(`      backends: ${identity.permittedBackends.join(', ')}\n`);
  } catch (e) {
    if (e instanceof IdentityNotFound) {
      console.log(`      404 — would reply "we don't have you on file" + email admin`);
      return;
    }
    throw e;
  }

  // 2. chat() loop
  const ctx: ToolContext = {
    identity,
    identityClient,
    greyline,
    psr,
    sendEscalation,
    phone,
    conversationLog: [],
  };
  const budget = new Budget();

  // PSR catalog (best-effort — only if tenant has PSR backend)
  const psrCatalog = identity.permittedBackends.includes('psr')
    ? await psr.getCatalog().catch(() => undefined)
    : undefined;
  if (psrCatalog) {
    console.log(`      PSR catalog: ${psrCatalog.map((f) => f.id).join(', ')}\n`);
  }

  console.log('[2/3] chat() — Claude tool-calling loop...');
  const start = Date.now();
  const result = await chat({
    identity,
    history: [],
    userMessage: msg,
    toolContext: ctx,
    budget,
    psrCatalog,
  });
  const elapsed = Date.now() - start;
  console.log(`      done in ${elapsed}ms`);
  console.log(`      reason: ${result.reason}`);
  console.log(`      escalated: ${result.escalated}`);
  console.log(`      toolCalls: ${result.toolCalls.length}`);
  for (const tc of result.toolCalls) {
    console.log(`        - ${tc.name}(${JSON.stringify(tc.input)}) → ${tc.succeeded ? '✓' : '✗'} ${tc.result.slice(0, 200)}${tc.result.length > 200 ? '...' : ''}`);
  }

  console.log(`\n[3/3] would-send WhatsApp reply (NOT actually sent):`);
  console.log(`---`);
  console.log(result.reply || '(no text from Claude)');
  console.log(`---`);

  console.log(`\nbudget stats: ${JSON.stringify(budget.stats())}`);
}

main().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
