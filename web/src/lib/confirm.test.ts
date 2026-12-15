import { describe, expect, it } from 'vitest';
import { CONFIRM_BYPASS_HINT, shiftBypassesConfirm } from './confirm';

describe('shiftBypassesConfirm', () => {
  it('returns true only when Shift is held', () => {
    expect(shiftBypassesConfirm({ shiftKey: true })).toBe(true);
    expect(shiftBypassesConfirm({ shiftKey: false })).toBe(false);
  });

  it('tolerates missing events and non-boolean values', () => {
    expect(shiftBypassesConfirm(null)).toBe(false);
    expect(shiftBypassesConfirm(undefined)).toBe(false);
    expect(shiftBypassesConfirm({})).toBe(false);
    expect(shiftBypassesConfirm({ shiftKey: 'true' as unknown as boolean })).toBe(false);
  });

  it('exposes a shared hint for confirmation-gated actions', () => {
    expect(CONFIRM_BYPASS_HINT).toMatch(/shift-click/i);
  });
});
