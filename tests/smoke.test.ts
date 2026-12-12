import { describe, it, expect } from 'vitest';

describe('test infrastructure', () => {
  it('runs vitest in node env', () => {
    expect(1 + 1).toBe(2);
  });
});
