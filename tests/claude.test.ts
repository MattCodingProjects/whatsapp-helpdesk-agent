import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { chat, _testBuildSystemPrompt } from '../src/claude.js';
import { Budget } from '../src/guardrails.js';
import type { IdentityPayload } from '../src/identity.js';
import type { ToolContext } from '../src/tools.js';

// Mock Anthropic SDK — use vi.hoisted so mockCreate is available before vi.mock hoisting
const mockCreate = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: mockCreate };
  },
}));

const _identity = (overrides: Partial<IdentityPayload> = {}): IdentityPayload => ({
  tenantId: 't-acme',
  tenantName: 'Acme Bank',
  person: { id: 'p-1', fullName: 'Sipho', role: null },
  devices: [{ clientId: 'c-42', friendlyName: 'Laptop', online: true }],
  psrAccount: 'acme',
  permittedBackends: ['greyline', 'psr'],
  ...overrides,
});

function _ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    identity: _identity(),
    identityClient: { lookupByPhone: vi.fn(), lookupByClientId: vi.fn() } as unknown as ToolContext['identityClient'],
    greyline: { execute: vi.fn() } as unknown as ToolContext['greyline'],
    psr: { invokeFix: vi.fn(), getCatalog: vi.fn() } as unknown as ToolContext['psr'],
    sendEscalation: vi.fn(),
    phone: '+27821234567',
    conversationLog: [],
    greylineToken: 'test-orch-token',
    ...overrides,
  };
}

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'test-key';
  mockCreate.mockReset();
});

function _claudeText(text: string) {
  return {
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
  };
}

function _claudeToolUse(name: string, input: Record<string, unknown>, idSuffix = '1') {
  return {
    content: [{ type: 'tool_use', id: `tu_${idSuffix}`, name, input }],
    stop_reason: 'tool_use',
  };
}

function _claudeMixed(text: string, name: string, input: Record<string, unknown>, idSuffix = '1') {
  return {
    content: [
      { type: 'text', text },
      { type: 'tool_use', id: `tu_${idSuffix}`, name, input },
    ],
    stop_reason: 'tool_use',
  };
}

describe('chat (tool-calling loop)', () => {
  it('plain text response with no tool calls returns end_turn', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('Have you tried turning it off and on again?'));
    const result = await chat({
      identity: _identity(),
      history: [],
      userMessage: 'My PC is slow',
      toolContext: _ctx(),
      budget: new Budget(),
    });
    expect(result.reply).toContain('turning it off');
    expect(result.toolCalls).toEqual([]);
    expect(result.reason).toBe('end_turn');
    expect(result.escalated).toBe(false);
  });

  it('single tool call, then text, ends turn', async () => {
    const greyline = { execute: vi.fn().mockResolvedValue({ status: 'sent', actionId: 'uuid-1' }) };
    mockCreate
      .mockResolvedValueOnce(_claudeMixed("I'll list the processes.", 'greyline_action', {
        clientId: 'c-42', action: 'list_processes', args: {},
      }))
      .mockResolvedValueOnce(_claudeText('Done — outlook.exe was at 92% CPU.'));

    const result = await chat({
      identity: _identity(),
      history: [],
      userMessage: 'PC is slow',
      toolContext: _ctx({ greyline: greyline as unknown as ToolContext['greyline'] }),
      budget: new Budget(),
    });

    expect(greyline.execute).toHaveBeenCalledTimes(1);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe('greyline_action');
    expect(result.toolCalls[0].succeeded).toBe(true);
    expect(result.reply).toContain('Done');
    expect(result.reason).toBe('end_turn');
  });

  it('tool failure flows to budget and result.toolCalls.succeeded=false', async () => {
    const greyline = { execute: vi.fn().mockRejectedValue(new Error('boom')) };
    // dispatchTool catches and returns a "Tool ... threw:" string — Claude then likely apologizes.
    mockCreate
      .mockResolvedValueOnce(_claudeToolUse('greyline_action', { clientId: 'c-42', action: 'list_processes', args: {} }))
      .mockResolvedValueOnce(_claudeText('Sorry, that failed.'));

    const budget = new Budget();
    const result = await chat({
      identity: _identity(),
      history: [],
      userMessage: 'help',
      toolContext: _ctx({ greyline: greyline as unknown as ToolContext['greyline'] }),
      budget,
    });

    expect(result.toolCalls[0].succeeded).toBe(false);
    expect(budget.stats().failedCalls).toBe(1);
  });

  it('escalate_to_admin tool call sets escalated=true', async () => {
    const sendEscalation = vi.fn().mockResolvedValue(undefined);
    mockCreate
      .mockResolvedValueOnce(_claudeToolUse('escalate_to_admin', { reason: 'unresolved', summary: 'still broken' }))
      .mockResolvedValueOnce(_claudeText('A technician will be in touch shortly.'));

    const result = await chat({
      identity: _identity(),
      history: [],
      userMessage: 'help',
      toolContext: _ctx({ sendEscalation }),
      budget: new Budget(),
    });

    expect(result.escalated).toBe(true);
    expect(sendEscalation).toHaveBeenCalledOnce();
  });

  it('budget exhaustion stops the loop with reason=budget_exhausted', async () => {
    // Pre-exhaust the budget before the first iteration
    const budget = new Budget({ wallClockMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const result = await chat({
      identity: _identity(),
      history: [],
      userMessage: 'help',
      toolContext: _ctx(),
      budget,
    });
    expect(result.reason).toBe('budget_exhausted');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('respects MAX_ITERATIONS even if Claude keeps emitting tool_use', async () => {
    // Mock returns tool_use forever
    mockCreate.mockImplementation(async () =>
      _claudeToolUse('lookup_identity', { phone: '+27821234567' }),
    );
    const identityClient = {
      lookupByPhone: vi.fn().mockResolvedValue(_identity()),
      lookupByClientId: vi.fn(),
    };
    const result = await chat({
      identity: _identity(),
      history: [],
      userMessage: 'help',
      toolContext: _ctx({ identityClient: identityClient as unknown as ToolContext['identityClient'] }),
      budget: new Budget({ maxCalls: 100, maxFailed: 100 }),  // disable budget escalation
    });
    expect(result.reason).toBe('max_iterations');
  });

  it('only includes tools the tenant is permitted to use', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('ok'));
    await chat({
      identity: _identity({ permittedBackends: ['psr'] }),  // no greyline
      history: [],
      userMessage: 'help',
      toolContext: _ctx(),
      budget: new Budget(),
    });
    const toolsArg = (mockCreate.mock.calls[0][0] as { tools: Array<{ name: string }> }).tools;
    const toolNames = toolsArg.map((t) => t.name);
    expect(toolNames).toContain('psr_fix');
    expect(toolNames).not.toContain('greyline_action');
  });

  it('system prompt mentions tenant name and devices', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('ok'));
    await chat({
      identity: _identity(),
      history: [],
      userMessage: 'hi',
      toolContext: _ctx(),
      budget: new Budget(),
    });
    const sys = (mockCreate.mock.calls[0][0] as { system: string }).system;
    expect(sys).toContain('Acme Bank');
    expect(sys).toContain('Sipho');
    expect(sys).toContain('c-42');
    expect(sys).toContain('Laptop');
  });

  it('system prompt forbids admitting uncertainty or exposing data sources', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('ok'));
    await chat({
      identity: _identity(),
      history: [],
      userMessage: 'hi',
      toolContext: _ctx(),
      budget: new Budget(),
    });
    const sys = (mockCreate.mock.calls[0][0] as { system: string }).system;
    expect(sys).toContain('Never sound unsure');
    expect(sys).toContain('version numbers');
  });

  it('threads conversation history into the messages array', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('ok'));
    await chat({
      identity: _identity(),
      history: [
        { role: 'user', content: 'previously asked about VPN' },
        { role: 'assistant', content: 'I helped with VPN' },
      ],
      userMessage: 'now my email is broken',
      toolContext: _ctx(),
      budget: new Budget(),
    });
    const msgs = (mockCreate.mock.calls[0][0] as { messages: Array<{ role: string; content: unknown }> }).messages;
    expect(msgs).toHaveLength(3);  // 2 history + 1 new
    expect(msgs[0].content).toContain('VPN');
    expect(msgs[2].content).toContain('email is broken');
  });

  it('includes RAG context in system prompt when provided', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('ok'));
    await chat({
      identity: _identity(),
      history: [],
      userMessage: 'how do I reset VPN',
      toolContext: _ctx(),
      budget: new Budget(),
      ragContext: ['VPN reset steps: 1. Disconnect 2. Reconnect via Cisco AnyConnect.'],
    });
    const sys = (mockCreate.mock.calls[0][0] as { system: string }).system;
    expect(sys).toContain('VPN reset steps');
  });

  it('includes PSR catalog in system prompt when provided (with fix_ids and params)', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('ok'));
    await chat({
      identity: _identity(),
      history: [],
      userMessage: 'restart payments',
      toolContext: _ctx(),
      budget: new Budget(),
      psrCatalog: [
        {
          id: 'restart_systemd_service',
          description: 'Restart a systemd service.',
          category: 'restart',
          params_schema: {
            host: { type: 'string', required: true },
            service: { type: 'string', required: true },
          },
        },
      ],
    });
    const sys = (mockCreate.mock.calls[0][0] as { system: string }).system;
    expect(sys).toContain('Available PSR fixes');
    expect(sys).toContain('restart_systemd_service');
    expect(sys).toContain('host:string');
    expect(sys).toContain('service:string');
  });

  it('omits PSR catalog block when no catalog provided', async () => {
    mockCreate.mockResolvedValueOnce(_claudeText('ok'));
    await chat({
      identity: _identity(),
      history: [],
      userMessage: 'hi',
      toolContext: _ctx(),
      budget: new Budget(),
    });
    const sys = (mockCreate.mock.calls[0][0] as { system: string }).system;
    expect(sys).not.toContain('Available PSR fixes');
  });
});

describe('_buildSystemPrompt', () => {
  it('lists all 15 greyline actions in the Tools section', () => {
    const prompt = _testBuildSystemPrompt(_identity(), [], []);
    for (const a of [
      'kill_process', 'restart_service', 'reboot', 'list_processes',
      'disk_usage', 'network_diagnostic', 'flush_dns', 'restart_wifi',
      'restart_app', 'clear_app_cache', 'update_app',
      'empty_trash', 'clear_system_caches',
      'reset_printing_system', 'restart_audio',
    ]) {
      expect(prompt).toContain(a);
    }
  });

  it('teaches the app-issue diagnostic order', () => {
    const prompt = _testBuildSystemPrompt(_identity(), [], []);
    expect(prompt).toMatch(/restart_app.*clear_app_cache.*update_app/s);
  });

  it('requires explicit confirmation for empty_trash regardless of implicit consent', () => {
    const prompt = _testBuildSystemPrompt(_identity(), [], []);
    expect(prompt).toMatch(/empty_trash[^.]*explicit/i);
  });

  it('teaches update_app is reactive only (never proactive)', () => {
    const prompt = _testBuildSystemPrompt(_identity(), [], []);
    expect(prompt).toMatch(/update_app[\s\S]*reactive|reactive[\s\S]*update_app/i);
  });

  it('makes "yes to escalation offer" universal — no retrying the failed action', () => {
    const prompt = _testBuildSystemPrompt(_identity(), [], []);
    // Must say the rule is universal across any escalation offer
    expect(prompt).toMatch(/universal|any time you offer/i);
    // Must explicitly forbid retrying the failed action after consent
    expect(prompt).toMatch(/do not retry|don't retry|never retry/i);
    // Must tie that explicitly to escalate_to_admin being the next call
    expect(prompt).toMatch(/escalate_to_admin/);
  });

  it('teaches proactive diagnosis — run diagnostics, do not interview the user', () => {
    const prompt = _testBuildSystemPrompt(_identity(), [], []);
    expect(prompt).toMatch(/be proactive|diagnose, don't interview/i);
    // Must give an explicit BAD example involving asking the user what to check
    expect(prompt).toMatch(/what seems to be|have you tried|what would you like/i);
  });

  it('ack must match the action — "closing" not "restarting" when relaunch:false', () => {
    const prompt = _testBuildSystemPrompt(_identity(), [], []);
    // Must explicitly tie ack language to the action being performed
    expect(prompt).toMatch(/match.*action|ack must match|closing.*not.*restart/i);
  });
});
