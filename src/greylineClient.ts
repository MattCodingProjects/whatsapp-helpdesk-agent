/**
 * HTTP client for greyline-monitor's /api/actions/ endpoint.
 *
 * Used by the chatbot tool-calling loop to actually perform a remote action
 * on a tenant device after Claude has chosen which one. Authenticates via the
 * shared ORCHESTRATOR_TOKEN bearer scope (see greyline-monitor server Plan 3b).
 */

import { getChatbotSigner, type ChatbotSigner } from './provenanceSigner.js';

export class GreylineActionFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GreylineActionFailed';
  }
}

export type GreylineAction =
  | 'kill_process' | 'restart_service' | 'reboot' | 'list_processes'
  | 'disk_usage' | 'network_diagnostic' | 'flush_dns' | 'restart_wifi'
  | 'restart_app' | 'clear_app_cache' | 'update_app' | 'update_all'
  | 'empty_trash' | 'clear_system_caches'
  | 'reset_printing_system' | 'restart_audio' | 'diagnose';

export interface ExecuteRequest {
  clientId: string;
  action: GreylineAction;
  args: Record<string, unknown>;
  /** Per-request bearer token (per-tenant). Falls back to the client's default token. */
  token?: string;
}

export interface ExecuteResponse {
  actionId?: string;
  status: string;          // 'sent' (async) | 'success' | 'error' | 'timeout' | 'failed'
  stdout?: string;         // populated when wait=true and action completed
  stderr?: string;
  exitCode?: number;
  timestamp?: number;
}

export interface GreylineClientOptions {
  baseUrl?: string;
  token?: string;
}

const ASYNC_ACTIONS = new Set<GreylineAction>(['update_app', 'update_all']);

export class GreylineClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly sign: ChatbotSigner | null;

  constructor(opts: GreylineClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.GREYLINE_BASE_URL ?? '').replace(/\/$/, '');
    this.token = opts.token ?? process.env.ORCHESTRATOR_TOKEN ?? '';
    // Null unless CHATBOT_PROVENANCE_SIGNING_KEY + _KEY_ID are configured, in
    // which case every dispatch is Ed25519-signed so enforced devices accept it.
    this.sign = getChatbotSigner();
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResponse> {
    // App updates run for minutes on the agent (async). Don't block the WhatsApp
    // reply waiting for them — fire and let the agent report to the monitor's
    // action log. Fast diagnostics still wait for their real output.
    const wait = !ASYNC_ACTIONS.has(req.action);
    const token = req.token ?? this.token;
    const payload = req.args ?? {};
    const bodyObj: Record<string, unknown> = { clientId: req.clientId, type: req.action, payload, wait };
    if (this.sign) {
      const { actionId, provenance } = this.sign(req.clientId, req.action, payload);
      bodyObj.actionId = actionId;
      bodyObj.provenance = provenance;
    }
    const body = JSON.stringify(bodyObj);
    const r = await fetch(`${this.baseUrl}/api/actions/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body,
    });
    if (r.status !== 200) {
      let detail = `${r.status}`;
      try {
        const b = (await r.json()) as { error?: string };
        if (b.error) detail = `${r.status}: ${b.error}`;
      } catch {
        /* ignore non-JSON bodies */
      }
      throw new GreylineActionFailed(`Greyline /api/actions returned ${detail}`);
    }
    return (await r.json()) as ExecuteResponse;
  }
}
