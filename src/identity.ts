/**
 * HTTP client for PSR's /identity/lookup endpoint, with a small TTL cache.
 *
 * Resolves phone or Greyline clientId → tenant info. Used by the chatbot's
 * tool-calling loop (Plan 5b) to scope which backends each turn can call.
 */

export class IdentityNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityNotFound';
  }
}

export interface IdentityPayload {
  tenantId: string;
  tenantName: string;
  person: { id: string; fullName: string; role: string | null };
  devices: Array<{ clientId: string; friendlyName: string; online: boolean | null }>;
  psrAccount: string | null;
  permittedBackends: string[];
}

export interface IdentityClientOptions {
  baseUrl?: string;
  apiKey?: string;
  cacheTtlMs?: number;
}

export class IdentityClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, { insertedAt: number; payload: IdentityPayload }>();

  constructor(opts: IdentityClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.PSR_BASE_URL ?? '').replace(/\/$/, '');
    this.apiKey = opts.apiKey ?? process.env.PSR_API_KEY ?? '';
    this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60 * 1000;
  }

  async lookupByPhone(phone: string): Promise<IdentityPayload> {
    return this._lookup(`phone:${phone}`, { phone });
  }

  async lookupByClientId(clientId: string): Promise<IdentityPayload> {
    return this._lookup(`client:${clientId}`, { clientId });
  }

  private async _lookup(cacheKey: string, params: Record<string, string>): Promise<IdentityPayload> {
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && now - cached.insertedAt < this.cacheTtlMs) {
      return cached.payload;
    }

    const qs = new URLSearchParams(params).toString();
    const url = `${this.baseUrl}/identity/lookup?${qs}`;
    const r = await fetch(url, {
      method: 'GET',
      headers: { 'X-API-Key': this.apiKey },
    });

    if (r.status === 404) {
      let detail = `No identity (status 404): ${url}`;
      try {
        const body = (await r.json()) as { detail?: string };
        if (body.detail) detail = body.detail;
      } catch {
        /* ignore non-JSON 404 bodies */
      }
      throw new IdentityNotFound(detail);
    }
    if (!r.ok) {
      throw new Error(`PSR /identity/lookup returned ${r.status}: ${await r.text().catch(() => '')}`);
    }

    const payload = (await r.json()) as IdentityPayload;
    this.cache.set(cacheKey, { insertedAt: now, payload });
    return payload;
  }
}
