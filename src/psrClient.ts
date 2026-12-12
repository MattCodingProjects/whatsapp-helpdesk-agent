/**
 * HTTP client for PSR's /fix/catalog (GET) and /fix (POST) endpoints.
 *
 * Authenticates via X-API-Key (same PSR API as the identity client; same key).
 */

export class PsrFixFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PsrFixFailed';
  }
}

export class PsrUnknownFix extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PsrUnknownFix';
  }
}

export interface PsrCatalogEntry {
  id: string;
  description: string;
  category: string;
  params_schema: Record<string, { type: string; required: boolean }>;
}

export interface InvokeFixRequest {
  fixId: string;
  params: Record<string, unknown>;
  requester?: { actor?: string; tenantId?: string };
}

export interface InvokeFixResponse {
  fix_id?: string;
  status: string;
  stdout?: string;
  stderr?: string;
  exit_code?: number;
  dry_run_command?: string | null;
}

export interface PsrClientOptions {
  baseUrl?: string;
  apiKey?: string;
}

export class PsrClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts: PsrClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.PSR_BASE_URL ?? '').replace(/\/$/, '');
    this.apiKey = opts.apiKey ?? process.env.PSR_API_KEY ?? '';
  }

  async getCatalog(): Promise<PsrCatalogEntry[]> {
    const r = await fetch(`${this.baseUrl}/fix/catalog`, {
      method: 'GET',
      headers: { 'X-API-Key': this.apiKey },
    });
    if (!r.ok) {
      throw new PsrFixFailed(`PSR /fix/catalog returned ${r.status}`);
    }
    return (await r.json()) as PsrCatalogEntry[];
  }

  async invokeFix(req: InvokeFixRequest): Promise<InvokeFixResponse> {
    const body: Record<string, unknown> = { fix_id: req.fixId, params: req.params ?? {} };
    if (req.requester) {
      body.requester = { actor: req.requester.actor, tenant_id: req.requester.tenantId };
    }
    const r = await fetch(`${this.baseUrl}/fix`, {
      method: 'POST',
      headers: { 'X-API-Key': this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (r.status === 404) {
      let detail = '404';
      try {
        const b = (await r.json()) as { detail?: string };
        if (b.detail) detail = b.detail;
      } catch { /* ignore */ }
      throw new PsrUnknownFix(detail);
    }
    if (r.status === 400 || r.status === 422) {
      let detail = String(r.status);
      try {
        const b = (await r.json()) as { detail?: string };
        if (b.detail) detail = b.detail;
      } catch { /* ignore */ }
      throw new PsrFixFailed(`PSR /fix returned ${r.status}: ${detail}`);
    }
    if (!r.ok) {
      throw new PsrFixFailed(`PSR /fix returned ${r.status}`);
    }
    return (await r.json()) as InvokeFixResponse;
  }
}
