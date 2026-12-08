const KEY = 'aa.helpSeen';

/** Storage can be blocked or missing. Every access is guarded, and the help shows when it cannot be read. */
export function hasSeenHelp(iamId: string | undefined): boolean {
  if (!iamId) return false;
  try {
    return localStorage.getItem(KEY) === iamId;
  } catch {
    return false;
  }
}

export function markHelpSeen(iamId: string | undefined): void {
  if (!iamId) return;
  try {
    localStorage.setItem(KEY, iamId);
  } catch {
    // The help will show again next time. That is acceptable.
  }
}
