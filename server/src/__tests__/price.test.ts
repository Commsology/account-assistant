// Task 22 round 4: finding a price in command output must stay fast on hostile output and read the usual labels.
import { describe, expect, it, vi } from 'vitest';
import { expectLinear } from './timing.js';
import { isPriceKey, priceFound } from '../design/price.js';

// A busy machine makes every spawn and every timed run slow, so no test in this file may rely on the 5 s default.
vi.setConfig({ testTimeout: 120_000 });

// Each case is built from a count n and timed at n/4 and n, so the check does not depend on how fast the machine is.
const fast = (build: (n: number) => string, n: number) => expectLinear((k) => priceFound(build(k), 'price', 3), Math.floor(n / 4), build(1).slice(0, 20));

describe('priceFound stays fast on hostile output', () => {
  it('thousands of lines that start a JSON document', () => {
    fast((n) => '[\n'.repeat(n), 32_768);
    fast((n) => '{"a":\n'.repeat(n), 10_900);
    fast((n) => '[{"price":\n'.repeat(n), 5_900);
    fast((n) => `${'['.repeat(n)}\n{"price":3}`, 30_000);
  });
  it('long runs of spaces and tabs around a label', () => {
    fast((n) => `price${' '.repeat(n)}x`, 65_000);
    fast((n) => `price${'\t'.repeat(n)}x`, 65_000);
    fast((n) => `price${' \t'.repeat(n)}$${' '.repeat(100)}x`, 30_000);
    fast((n) => 'price : '.repeat(n), 8_000);
    fast((n) => 'price'.repeat(n), 13_000);
  });
  it('still finds a price after a few non-JSON lines that start with a bracket', () => {
    expect(priceFound('[x] banner\n{"memory":16,"price":3}', 'price', 3)).toBe(true);
    expect(priceFound('[x] banner\n{"memory":16,"price":3}', 'price', 16)).toBe(false);
  });
});

describe('the number must be on the label line', () => {
  it('a number on the next line is not the price', () => {
    expect(priceFound('Price:\n12.5', 'price', 12.5)).toBe(false);
    expect(priceFound('Price:   \t 12.5', 'price', 12.5)).toBe(true);
  });
});

describe('usual labels and keys', () => {
  it('text labels with a unit in brackets or "per hour"', () => {
    expect(priceFound('Price (USD): 0.5', 'price', 0.5)).toBe(true);
    expect(priceFound('Price per hour: $0.0042', 'price', 0.0042)).toBe(true);
    expect(priceFound('Price per hour: $0.0042', 'price_per_hour', 0.0042)).toBe(true);
    expect(priceFound('Price (USD): 0.5 memory 16', 'price', 16)).toBe(false);
  });
  it('keys ending price_per_hour or cost_per_month are prices; rate_limit, cost_center, charge_code are not', () => {
    for (const k of ['price_per_hour', 'cost_per_month', 'unit_price_per_hour', 'unitPricePerHour', 'price_usd_per_hour']) expect(isPriceKey(k), k).toBe(true);
    for (const k of ['rate_limit', 'cost_center', 'charge_code', 'per_hour', 'price_per']) expect(isPriceKey(k), k).toBe(false);
    expect(priceFound('{"unit_price_per_hour":0.096,"memory":16}', 'unit_price_per_hour', 0.096)).toBe(true);
  });
});
