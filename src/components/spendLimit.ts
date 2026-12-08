const KEY = 'aa.spendLimitUsd';
export const DEFAULT_SPEND_LIMIT_USD = 5;

/** Storage can be blocked or hold rubbish. Every access is guarded, and the default applies when the value cannot be used. */
export function getSpendLimit(): number {
  try {
    const n = Number(localStorage.getItem(KEY));
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_SPEND_LIMIT_USD;
  } catch {
    return DEFAULT_SPEND_LIMIT_USD;
  }
}

/** Whole dollars as "$5", otherwise two decimals as "$0.50". */
export function formatUsd(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

export function setSpendLimit(value: number): void {
  try {
    localStorage.setItem(KEY, String(value));
  } catch {
    // The default applies next time. That is acceptable.
  }
}
