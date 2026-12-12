/**
 * Per-ticket budget enforcer for the tool-calling loop.
 *
 * Caps total tool calls, failed tool calls, and wall-clock time.
 * The tool-loop creates one Budget per ticket and asks shouldEscalate()
 * before each tool call AND before each Claude turn.
 */

const DEFAULT_MAX_CALLS = 5;
const DEFAULT_MAX_FAILED = 2;
const DEFAULT_WALL_CLOCK_MS = 5 * 60 * 1000;   // 5 minutes

export interface BudgetOptions {
  maxCalls?: number;
  maxFailed?: number;
  wallClockMs?: number;
}

export interface EscalateDecision {
  yes: boolean;
  reason?: string;
}

export class Budget {
  private readonly start = Date.now();
  private readonly maxCalls: number;
  private readonly maxFailed: number;
  private readonly wallClockMs: number;
  private totalCalls = 0;
  private failedCalls = 0;

  constructor(opts: BudgetOptions = {}) {
    this.maxCalls = opts.maxCalls ?? DEFAULT_MAX_CALLS;
    this.maxFailed = opts.maxFailed ?? DEFAULT_MAX_FAILED;
    this.wallClockMs = opts.wallClockMs ?? DEFAULT_WALL_CLOCK_MS;
  }

  recordToolCall(success: boolean): void {
    this.totalCalls += 1;
    if (!success) this.failedCalls += 1;
  }

  shouldEscalate(): EscalateDecision {
    if (this.failedCalls >= this.maxFailed) {
      return { yes: true, reason: `${this.failedCalls} failed tool calls` };
    }
    if (this.totalCalls >= this.maxCalls) {
      return { yes: true, reason: `tool-call limit (${this.maxCalls}) reached` };
    }
    if (Date.now() - this.start >= this.wallClockMs) {
      return { yes: true, reason: `wall-clock budget (${Math.round(this.wallClockMs / 60000)}min) exhausted` };
    }
    return { yes: false };
  }

  stats(): { totalCalls: number; failedCalls: number; elapsedMs: number } {
    return {
      totalCalls: this.totalCalls,
      failedCalls: this.failedCalls,
      elapsedMs: Date.now() - this.start,
    };
  }
}
