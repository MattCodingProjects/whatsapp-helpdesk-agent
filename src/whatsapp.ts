/**
 * Meta WhatsApp Cloud API client.
 * Docs: https://developers.facebook.com/docs/whatsapp/cloud-api
 */

import { incr as incrCounter } from './counters.js';

const BASE_URL = 'https://graph.facebook.com/v19.0';

export interface IncomingMessage {
  from: string;       // sender's WhatsApp number (E.164, e.g. "27821234567")
  messageId: string;
  text: string;
  timestamp: number;
}

/**
 * Parse a raw Meta webhook payload into a flat IncomingMessage.
 * Returns null if the payload doesn't contain a user text message.
 */
export function parseWebhookPayload(body: Record<string, unknown>): IncomingMessage | null {
  try {
    const entry = (body.entry as Array<Record<string, unknown>>)?.[0];
    const change = (entry?.changes as Array<Record<string, unknown>>)?.[0];
    const value = change?.value as Record<string, unknown>;
    const message = (value?.messages as Array<Record<string, unknown>>)?.[0];

    if (!message || message.type !== 'text') return null;

    const text = (message.text as Record<string, unknown>)?.body as string;
    if (!text?.trim()) return null;

    return {
      from: message.from as string,
      messageId: message.id as string,
      text: text.trim(),
      timestamp: Number(message.timestamp),
    };
  } catch {
    return null;
  }
}

/**
 * Send a plain text reply to a WhatsApp number.
 */
export async function sendTextMessage(to: string, text: string): Promise<void> {
  const url = `${BASE_URL}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text },
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`WhatsApp send failed [${response.status}]: ${err}`);
  }

  void incrCounter('outbound');
}

/**
 * Mark an incoming message as read (shows double blue tick to user).
 */
export async function markAsRead(messageId: string): Promise<void> {
  const url = `${BASE_URL}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

  await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
    }),
  });
}
