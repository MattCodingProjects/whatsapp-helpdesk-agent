import { describe, it, expect } from 'vitest';
import { Budget } from '../src/guardrails.js';

describe('Budget', () => {
  it('does not escalate at start', () => {
    expect(new Budget().shouldEscalate().yes).toBe(false);
  });

  it('escalates after 2 failed tool calls', () => {
    const b = new Budget();
    b.recordToolCall(false);
    b.recordToolCall(false);
    const e = b.shouldEscalate();
    expect(e.yes).toBe(true);
    expect(e.reason).toMatch(/failed/i);
  });

  it('does not escalate at 1 failure', () => {
    const b = new Budget();
    b.recordToolCall(false);
    expect(b.shouldEscalate().yes).toBe(false);
  });

  it('escalates after 5 total tool calls regardless of success', () => {
    const b = new Budget();
    for (let i = 0; i < 5; i++) b.recordToolCall(true);
    const e = b.shouldEscalate();
    expect(e.yes).toBe(true);
    expect(e.reason).toMatch(/limit|max/i);
  });

  it('escalates after wall-clock budget exhausted', async () => {
    const b = new Budget({ wallClockMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const e = b.shouldEscalate();
    expect(e.yes).toBe(true);
    expect(e.reason).toMatch(/wall-clock|time|min/i);
  });

  it('reports counts via stats()', () => {
    const b = new Budget();
    b.recordToolCall(true);
    b.recordToolCall(false);
    const s = b.stats();
    expect(s.totalCalls).toBe(2);
    expect(s.failedCalls).toBe(1);
    expect(typeof s.elapsedMs).toBe('number');
  });
});
