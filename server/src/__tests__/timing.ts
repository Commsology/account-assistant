// Helpers for tests about speed. A fixed millisecond limit fails on a busy machine, so these compare the same work
// at two sizes. Linear work takes about 4 times as long on 4 times the input; quadratic work takes about 16 times.
import { expect } from 'vitest';

export const repeatTo = (frag: string, size: number): string => frag.repeat(Math.ceil(size / frag.length));

// CPU time of this process (user + system), in ms. Unlike the clock on the wall, it does not grow when other
// programs take the processor, so a busy machine does not change the ratio between two sizes.
const cpuMs = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

const bestOf = (runs: number, fn: () => void): number => {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t = cpuMs();
    fn();
    best = Math.min(best, cpuMs() - t);
  }
  return best;
};

// Times run(size) and run(4 * size) in CPU time, best of 5 each. The larger may take at most 10 times the smaller (5 ms
// floor on the smaller, for timer noise). The 30 s ceiling is only there so that a hang still fails.
export function expectLinear(run: (size: number) => void, size: number, label?: string): void {
  run(size); // warm up
  const small = bestOf(5, () => run(size));
  const large = bestOf(5, () => run(4 * size));
  expect(large, `${label ?? ''} took ${large.toFixed(1)} ms at 4x the size and ${small.toFixed(1)} ms at 1x`).toBeLessThanOrEqual(Math.max(small, 5) * 10);
  expect(large, label).toBeLessThan(30_000);
}
