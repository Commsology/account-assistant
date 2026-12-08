import { describe, expect, it } from 'vitest';
import { formatTime } from './formatTime';

describe('formatTime', () => {
  it('writes the month as a word so day-first and month-first readers agree', () => {
    expect(formatTime('2026-12-04T14:05:00')).toBe('4 Dec 2026, 14:05');
  });
  it('shows an unreadable value as it came', () => {
    expect(formatTime('not a date')).toBe('not a date');
  });
});
