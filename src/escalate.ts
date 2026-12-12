/**
 * SMTP escalation email — case bundle sent to the operator inbox.
 *
 * Replaces the Slack/Postgres ticket flow that lives in tickets.ts (which
 * Plan 5b removes). Mirrors greyline-fixit/escalation.py's body format so
 * an operator sees consistent emails regardless of source.
 */

import nodemailer from 'nodemailer';
import { incr as incrCounter } from './counters.js';

const DEFAULT_TO = 'alerts@example.com';

export interface EscalationInput {
  tenantName: string;
  personFullName: string;
  phone: string;
  conversationLog: Array<{ role: string; content: string }>;
  reason: string;
  summary: string;
  failureDetail?: string;
}

export async function sendEscalation(input: EscalationInput): Promise<void> {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const port = parseInt(process.env.SMTP_PORT ?? '587', 10);
  const to = process.env.ADMIN_ESCALATION_EMAIL ?? DEFAULT_TO;

  if (!host || !user || !pass) {
    throw new Error('SMTP_HOST, SMTP_USER, and SMTP_PASS must be set to send escalation email.');
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  await transporter.sendMail({
    from: user,
    to,
    subject: `[Greyline] ${input.tenantName}: ${input.reason}`,
    text: _formatBody(input),
  });

  void incrCounter('escalated');
}

function _formatBody(input: EscalationInput): string {
  const log = input.conversationLog.map((m) => `  ${m.role}: ${m.content}`).join('\n');
  const lines = [
    `Tenant:    ${input.tenantName}`,
    `Person:    ${input.personFullName}`,
    `Phone:     ${input.phone}`,
    '',
    `Reason:    ${input.reason}`,
    '',
    'Summary:',
    `  ${input.summary}`,
    '',
    'Conversation:',
    log || '  (empty)',
  ];
  if (input.failureDetail) {
    lines.push('', 'Failure detail:', `  ${input.failureDetail}`);
  }
  lines.push('', '— greyline-helpdesk-bot');
  return lines.join('\n');
}
