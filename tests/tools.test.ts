import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { IdentityPayload } from '../src/identity.js';
import { buildTools, dispatchTool, type ToolContext } from '../src/tools.js';
import { GreylineActionFailed } from '../src/greylineClient.js';
import { PsrUnknownFix } from '../src/psrClient.js';

const _identity = (overrides: Partial<IdentityPayload> = {}): IdentityPayload => ({
  tenantId: 't-acme',
  tenantName: 'Acme Bank',
  person: { id: 'p-1', fullName: 'Sipho', role: null },
  devices: [{ clientId: 'c-42', friendlyName: 'Laptop', online: true }],
  psrAccount: 'acme',
  permittedBackends: ['greyline', 'psr'],
  ...overrides,
});

describe('buildTools', () => {
  it('includes lookup_identity and escalate_to_admin always', () => {
    const tools = buildTools(_identity({ permittedBackends: [] }));
    const names = tools.map((t) => t.name);
    expect(names).toContain('lookup_identity');
    expect(names).toContain('escalate_to_admin');
  });

  it('includes greyline_action only when greyline backend permitted', () => {
    const without = buildTools(_identity({ permittedBackends: ['psr'] }));
    expect(without.map((t) => t.name)).not.toContain('greyline_action');

    const withIt = buildTools(_identity({ permittedBackends: ['greyline'] }));
    expect(withIt.map((t) => t.name)).toContain('greyline_action');
  });

  it('includes psr_fix only when psr backend permitted', () => {
    const without = buildTools(_identity({ permittedBackends: ['greyline'] }));
    expect(without.map((t) => t.name)).not.toContain('psr_fix');

    const withIt = buildTools(_identity({ permittedBackends: ['psr'] }));
    expect(withIt.map((t) => t.name)).toContain('psr_fix');
  });

  it('greyline_action input_schema includes all 17 actual action types', () => {
    const tools = buildTools(_identity());
    const greyline = tools.find((t) => t.name === 'greyline_action')!;
    const enumValues = (greyline.input_schema.properties as Record<string, { enum?: string[] }>).action.enum;
    expect(enumValues).toEqual([
      'kill_process', 'restart_service', 'reboot', 'list_processes',
      'disk_usage', 'network_diagnostic', 'flush_dns', 'restart_wifi',
      'restart_app', 'clear_app_cache', 'update_app', 'update_all',
      'empty_trash', 'clear_system_caches',
      'reset_printing_system', 'restart_audio', 'diagnose',
    ]);
  });
});

describe('dispatchTool', () => {
  function _ctx(overrides: Partial<ToolContext> = {}): ToolContext {
    const greyline = { execute: vi.fn() };
    const psr = { invokeFix: vi.fn(), getCatalog: vi.fn() };
    const identityClient = {
      lookupByPhone: vi.fn().mockResolvedValue(_identity()),
      lookupByClientId: vi.fn(),
    };
    return {
      identity: _identity(),
      identityClient: identityClient as unknown as ToolContext['identityClient'],
      greyline: greyline as unknown as ToolContext['greyline'],
      psr: psr as unknown as ToolContext['psr'],
      sendEscalation: vi.fn().mockResolvedValue(undefined),
      phone: '+27821234567',
      conversationLog: [],
      greylineToken: 'test-orch-token',
      ...overrides,
    };
  }

  it('greyline_action calls greyline.execute and returns success summary', async () => {
    const greyline = { execute: vi.fn().mockResolvedValue({ actionId: 'uuid-1', status: 'sent' }) };
    const ctx = _ctx({ greyline: greyline as unknown as ToolContext['greyline'] });
    const out = await dispatchTool(
      'greyline_action',
      { clientId: 'c-42', action: 'list_processes', args: {} },
      ctx,
    );
    expect(greyline.execute).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'c-42', action: 'list_processes', args: {} }),
    );
    expect(out).toMatch(/sent|uuid-1/);
  });

  it('greyline_action BLOCKS a clientId not owned by the caller', async () => {
    const greyline = { execute: vi.fn() };
    const ctx = _ctx({ greyline: greyline as unknown as ToolContext['greyline'] });
    const out = await dispatchTool(
      'greyline_action',
      { clientId: 'c-someone-else', action: 'reboot', args: {} },
      ctx,
    );
    expect(greyline.execute).not.toHaveBeenCalled();
    expect(out.toLowerCase()).toContain('not authorized');
  });

  it('greyline_action fails closed when clientId is missing', async () => {
    const greyline = { execute: vi.fn() };
    const ctx = _ctx({ greyline: greyline as unknown as ToolContext['greyline'] });
    const out = await dispatchTool(
      'greyline_action',
      { action: 'reboot', args: {} },
      ctx,
    );
    expect(greyline.execute).not.toHaveBeenCalled();
    expect(out.toLowerCase()).toContain('not authorized');
  });

  it('greyline_action logs a [security] warning on a blocked attempt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = _ctx();
    await dispatchTool('greyline_action', { clientId: 'c-evil', action: 'reboot', args: {} }, ctx);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[security]'));
    warn.mockRestore();
  });

  it('greyline_action forwards the per-tenant token to execute', async () => {
    const greyline = { execute: vi.fn().mockResolvedValue({ status: 'sent' }) };
    const ctx = _ctx({
      greyline: greyline as unknown as ToolContext['greyline'],
      greylineToken: 'tok-acme',
    } as Partial<ToolContext>);
    await dispatchTool('greyline_action', { clientId: 'c-42', action: 'list_processes', args: {} }, ctx);
    expect(greyline.execute).toHaveBeenCalledWith(expect.objectContaining({ token: 'tok-acme' }));
  });

  it('greyline_action fails closed when no tenant token is configured', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const greyline = { execute: vi.fn() };
    const ctx = _ctx({
      greyline: greyline as unknown as ToolContext['greyline'],
      greylineToken: '',
    } as Partial<ToolContext>);
    const out = await dispatchTool('greyline_action', { clientId: 'c-42', action: 'reboot', args: {} }, ctx);
    expect(greyline.execute).not.toHaveBeenCalled();
    expect(out.toLowerCase()).toContain('not authorized');
    warn.mockRestore();
  });

  it('greyline_action surfaces GreylineActionFailed message as tool result', async () => {
    const greyline = { execute: vi.fn().mockRejectedValue(new GreylineActionFailed('Client is offline')) };
    const ctx = _ctx({ greyline: greyline as unknown as ToolContext['greyline'] });
    const out = await dispatchTool(
      'greyline_action',
      { clientId: 'c-42', action: 'restart_service', args: { service: 'Spooler' } },
      ctx,
    );
    expect(out).toMatch(/error|fail|offline/i);
    expect(out).toContain('Client is offline');
  });

  it('psr_fix calls psr.invokeFix and returns status', async () => {
    const psr = {
      invokeFix: vi.fn().mockResolvedValue({ status: 'success', stdout: 'restarted' }),
      getCatalog: vi.fn(),
    };
    const ctx = _ctx({ psr: psr as unknown as ToolContext['psr'] });
    const out = await dispatchTool(
      'psr_fix',
      { fix_id: 'restart_systemd_service', params: { host: 'h', service: 's' } },
      ctx,
    );
    expect(psr.invokeFix).toHaveBeenCalledWith({
      fixId: 'restart_systemd_service',
      params: { host: 'h', service: 's' },
      requester: { actor: 'chatbot', tenantId: 't-acme' },
    });
    expect(out).toMatch(/success/);
  });

  it('psr_fix surfaces PsrUnknownFix as tool result', async () => {
    const psr = {
      invokeFix: vi.fn().mockRejectedValue(new PsrUnknownFix('Unknown fix_id: nope')),
      getCatalog: vi.fn(),
    };
    const ctx = _ctx({ psr: psr as unknown as ToolContext['psr'] });
    const out = await dispatchTool(
      'psr_fix',
      { fix_id: 'nope', params: {} },
      ctx,
    );
    expect(out).toMatch(/unknown|fix_id/i);
  });

  it('lookup_identity refreshes identity via the client', async () => {
    const identityClient = {
      lookupByPhone: vi.fn().mockResolvedValue(_identity({ tenantName: 'Acme Bank Refreshed' })),
      lookupByClientId: vi.fn(),
    };
    const ctx = _ctx({ identityClient: identityClient as unknown as ToolContext['identityClient'] });
    const out = await dispatchTool('lookup_identity', { phone: '+27821234567' }, ctx);
    expect(identityClient.lookupByPhone).toHaveBeenCalledWith('+27821234567');
    expect(out).toContain('Acme Bank Refreshed');
  });

  it('escalate_to_admin sends email and returns confirmation', async () => {
    const sendEscalation = vi.fn().mockResolvedValue(undefined);
    const ctx = _ctx({ sendEscalation });
    const out = await dispatchTool(
      'escalate_to_admin',
      { reason: 'unresolved', summary: 'help still broken' },
      ctx,
    );
    expect(sendEscalation).toHaveBeenCalledWith(expect.objectContaining({
      tenantName: 'Acme Bank',
      personFullName: 'Sipho',
      phone: '+27821234567',
      reason: 'unresolved',
      summary: 'help still broken',
    }));
    expect(out).toMatch(/escalat/i);
  });

  it('rejects an unknown tool name', async () => {
    const ctx = _ctx();
    const out = await dispatchTool('made_up_tool', {}, ctx);
    expect(out).toMatch(/unknown tool/i);
  });
});
