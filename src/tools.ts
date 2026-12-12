/**
 * Claude tool definitions + dispatcher for the chatbot tool-calling loop.
 *
 * `buildTools(identity)` produces the Anthropic-compatible tool definitions,
 * tenant-scoped per `identity.permittedBackends`. `dispatchTool(name, input, ctx)`
 * executes a chosen tool against live clients and returns the tool_result string.
 */

import type { IdentityClient, IdentityPayload } from './identity.js';
import { GreylineActionFailed, type GreylineClient } from './greylineClient.js';
import { PsrFixFailed, PsrUnknownFix, type PsrClient } from './psrClient.js';
import type { sendEscalation as _SendEscalation } from './escalate.js';

export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
  };
}

export interface ToolContext {
  identity: IdentityPayload;
  identityClient: IdentityClient;
  greyline: GreylineClient;
  psr: PsrClient;
  sendEscalation: typeof _SendEscalation;
  phone: string;
  conversationLog: Array<{ role: string; content: string }>;
  /** Per-tenant orchestrator token for greyline-monitor, resolved from identity.tenantId. */
  greylineToken?: string;
}

const _GREYLINE_ACTION_TOOL: AnthropicTool = {
  name: 'greyline_action',
  description:
    'Run a remote action on a tenant device via the Greyline endpoint monitor. ' +
    'Diagnostic-first: prefer diagnose (a structured root-cause evidence bundle) to find ' +
    'the actual cause before acting; the raw list_processes / disk_usage / network_diagnostic ' +
    'probes remain available for quick one-off checks. ' +
    'The user describing a problem and asking for help IS implicit consent ' +
    'to act — only ask for confirmation when going beyond what they asked about. ' +
    'EXCEPTION: empty_trash always requires explicit user "yes" with a size+filenames summary first.',
  input_schema: {
    type: 'object',
    properties: {
      clientId: { type: 'string', description: 'Greyline client ID, e.g. c-acme-laptop-1' },
      action: {
        type: 'string',
        enum: [
          'kill_process', 'restart_service', 'reboot', 'list_processes',
          'disk_usage', 'network_diagnostic', 'flush_dns', 'restart_wifi',
          'restart_app', 'clear_app_cache', 'update_app', 'update_all',
          'empty_trash', 'clear_system_caches',
          'reset_printing_system', 'restart_audio', 'diagnose',
        ],
        description:
          'kill_process: terminate by name or pid. ' +
          'restart_service: restart a launchctl/systemd/Windows service by name. ' +
          'reboot: restart the machine. ' +
          'list_processes: show all running processes (read-only). ' +
          'disk_usage: show free/used disk space (read-only). ' +
          'network_diagnostic: ping a host (default 8.8.8.8) and show latency stats. ' +
          'flush_dns: clear the DNS resolver cache. ' +
          'restart_wifi: toggle Wi-Fi off then on. ' +
          'restart_app: graceful quit (and relaunch unless told otherwise) of a named app. Works for ANY app — pass the display name (e.g. "WhatsApp", "Notion", "Spotify"). Pass args.relaunch=false to QUIT-ONLY (use this when the user says "close X" or "shut down X" — they want it gone, not restarted). Default: relaunch=true. The 8 registry apps get curated metadata; everything else uses a best-effort fallback. ' +
          'clear_app_cache: wipe a named app\'s cache (refuses if running — chain restart_app first). REGISTRY APPS ONLY (chrome, firefox, edge, teams, outlook, slack, zoom, onedrive). ' +
          'update_app: update ANY installed app to latest by display name (winget/brew/mas) — not just the registry apps. Reactive: when an app is outdated/buggy. Runs in the BACKGROUND (minutes) and returns {status:"sent"} immediately — tell the user it is updating and will finish shortly; do not wait for it. ' +
          'update_all: update EVERY outdated app on the device at once (EXCLUDES OS/system updates). Use when the user wants everything updated / proactive patching. Background — returns {status:"sent"} immediately. ' +
          'empty_trash: empty user Trash / Recycle Bin (DESTRUCTIVE — confirm with user first). ' +
          'clear_system_caches: wipe user-space caches >7 days old. ' +
          'reset_printing_system: restart print spooler + clear queue. ' +
          'restart_audio: restart the system audio service (fixes "no sound"). ' +
          'diagnose: gather a STRUCTURED root-cause evidence bundle (JSON) to reason over BEFORE acting — ' +
          'pick a focus from the complaint: performance (slow/hot/fans — hogs, uptime, startup items), ' +
          'general (broad health — crashes, stopped services, disk, security), ' +
          'app_crash (a specific app crashing/freezing — needs args.app), ' +
          'network (no/slow internet — interfaces, gateway, DNS, ping). Read-only; returns the bundle synchronously.',
      },
      args: {
        type: 'object',
        description:
          'Action-specific args. ' +
          'kill_process: {name} or {pid}. ' +
          'restart_service: {name}. ' +
          'reboot: {} (optional {delay} seconds). ' +
          'list_processes/disk_usage/flush_dns/empty_trash/clear_system_caches/reset_printing_system/restart_audio: {}. ' +
          'network_diagnostic: {} or {host: "<hostname>"}. ' +
          'restart_wifi: {} or {interface: "en0"} on macOS. ' +
          'restart_app: {app: "<display name>"} for "restart it"; {app: "...", relaunch: false} for "close it / shut it down" (quit without reopening). ' +
          'clear_app_cache: {app: "<registry key>"} where key is one of chrome, firefox, edge, teams, outlook, slack, zoom, onedrive (lowercase, registry-only). ' +
          'update_app: {app: "<display name>"} — any installed app, e.g. "Zoom" or "Google Chrome" (get the exact name from list_installed_apps if unsure). ' +
          'update_all: {}. ' +
          'diagnose: {focus: "performance"|"general"|"app_crash"|"network"}; for app_crash also pass {app: "<display name>"}, e.g. {focus: "app_crash", app: "Zoom"}.',
      },
    },
    required: ['clientId', 'action', 'args'],
  },
};

const _PSR_FIX_TOOL: AnthropicTool = {
  name: 'psr_fix',
  description:
    'Run a named fix on the tenant\'s proprietary software via PSR. Get the catalog of ' +
    'available fixes from the system context.',
  input_schema: {
    type: 'object',
    properties: {
      fix_id: { type: 'string', description: 'Fix id from PSR /fix/catalog' },
      params: { type: 'object', description: 'Params per the fix\'s params_schema' },
    },
    required: ['fix_id', 'params'],
  },
};

const _LOOKUP_IDENTITY_TOOL: AnthropicTool = {
  name: 'lookup_identity',
  description:
    'Look up the tenant + person + devices for a phone number. Identity is auto-loaded ' +
    'into context each turn; use this only to refresh.',
  input_schema: {
    type: 'object',
    properties: {
      phone: { type: 'string', description: 'E.164-normalized phone number' },
    },
    required: ['phone'],
  },
};

const _ESCALATE_TOOL: AnthropicTool = {
  name: 'escalate_to_admin',
  description:
    'Email the operator (alerts@example.com) with a case bundle. Use when ' +
    'you cannot help further, the user requests human help, or any destructive action ' +
    'looks needed but you\'re not confident.',
  input_schema: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: 'Short tag, e.g. unresolved_after_attempts' },
      summary: { type: 'string', description: '1-2 sentences for the operator' },
    },
    required: ['reason', 'summary'],
  },
};

export function buildTools(identity: IdentityPayload): AnthropicTool[] {
  const tools: AnthropicTool[] = [_LOOKUP_IDENTITY_TOOL, _ESCALATE_TOOL];
  if (identity.permittedBackends.includes('greyline')) tools.push(_GREYLINE_ACTION_TOOL);
  if (identity.permittedBackends.includes('psr')) tools.push(_PSR_FIX_TOOL);
  return tools;
}

export async function dispatchTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  try {
    if (name === 'lookup_identity') {
      const refreshed = await ctx.identityClient.lookupByPhone(input.phone as string);
      return _formatIdentity(refreshed);
    }
    if (name === 'greyline_action') {
      // Authorization: the AI supplies clientId, so verify it belongs to the
      // caller's PSR-verified device set (derived from the signature-verified
      // WhatsApp number, not the conversation). Fail-closed; closes the
      // cross-tenant prompt-injection path. See action-authz Phase 1 spec.
      const owned = new Set(ctx.identity.devices.map((d) => d.clientId));
      const target = input.clientId as string | undefined;
      if (!target || !owned.has(target)) {
        console.warn(
          `[security] blocked cross-device action: phone=${ctx.phone} ` +
            `attempted clientId=${target ?? '(none)'} action=${input.action ?? '(none)'} ` +
            `allowed=[${[...owned].join(',')}]`,
        );
        return `Not authorized: that device isn't on this customer's account.`;
      }
      // Per-tenant token: the monitor binds it to this customer's company and
      // enforces ownership server-side. Fail closed if the tenant isn't provisioned.
      if (!ctx.greylineToken) {
        console.warn(
          `[security] no orchestrator token for tenant=${ctx.identity.tenantId} phone=${ctx.phone}`,
        );
        return `Not authorized: this account isn't set up for remote actions yet.`;
      }
      const r = await ctx.greyline.execute({
        clientId: input.clientId as string,
        action: input.action as never,
        args: (input.args as Record<string, unknown>) ?? {},
        token: ctx.greylineToken,
      });
      // Sync mode: greyline-monitor blocks for the actual result. Show Claude what happened.
      // 15000-char cap on stdout — fits comfortably in Claude's context window for any
      // realistic ps/sc output (long enough to include user apps, not just early system PIDs).
      const lines = [
        `Greyline action ${input.action}: status=${r.status}${r.exitCode != null ? `, exitCode=${r.exitCode}` : ''}`,
      ];
      if (r.stdout) {
        // Cap at 150k chars (~37k tokens) — generous headroom for ps axo, sc query, etc.,
        // while leaving plenty of room in Claude's 200k context for the rest of the conversation.
        // Real macOS `ps axo` is ~60k; Windows `tasklist` is similar; sc query small.
        const cap = 150000;
        const truncated = r.stdout.length > cap;
        lines.push(`stdout${truncated ? ` (first ${cap} chars of ${r.stdout.length})` : ''}:\n${r.stdout.slice(0, cap)}`);
      }
      if (r.stderr) lines.push(`stderr (first 500 chars): ${r.stderr.slice(0, 500)}`);
      if (r.actionId) lines.push(`actionId=${r.actionId}`);
      return lines.join('\n');
    }
    if (name === 'psr_fix') {
      const r = await ctx.psr.invokeFix({
        fixId: input.fix_id as string,
        params: (input.params as Record<string, unknown>) ?? {},
        requester: { actor: 'chatbot', tenantId: ctx.identity.tenantId },
      });
      return `PSR fix '${input.fix_id}' returned status=${r.status}${r.exit_code != null ? `, exit_code=${r.exit_code}` : ''}${r.stdout ? `\nstdout: ${r.stdout.slice(0, 500)}` : ''}${r.stderr ? `\nstderr: ${r.stderr.slice(0, 500)}` : ''}`;
    }
    if (name === 'escalate_to_admin') {
      await ctx.sendEscalation({
        tenantName: ctx.identity.tenantName,
        personFullName: ctx.identity.person.fullName,
        phone: ctx.phone,
        conversationLog: ctx.conversationLog,
        reason: input.reason as string,
        summary: input.summary as string,
      });
      return `Escalated to alerts@example.com. The user has been notified that a technician will be in touch.`;
    }
    return `Unknown tool: ${name}`;
  } catch (err) {
    if (err instanceof GreylineActionFailed) return `Greyline error: ${err.message}`;
    if (err instanceof PsrUnknownFix) return `PSR error: ${err.message}`;
    if (err instanceof PsrFixFailed) return `PSR error: ${err.message}`;
    return `Tool ${name} threw: ${(err as Error).message}`;
  }
}

function _formatIdentity(p: IdentityPayload): string {
  const devices = p.devices
    .map((d) => `  - ${d.friendlyName} (${d.clientId}, ${d.online ? 'online' : 'offline'})`)
    .join('\n');
  return [
    `Tenant: ${p.tenantName} (${p.tenantId})`,
    `Person: ${p.person.fullName} (${p.person.id})`,
    `Devices:`,
    devices || '  (none)',
    `Permitted backends: ${p.permittedBackends.join(', ')}`,
  ].join('\n');
}
