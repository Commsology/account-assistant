import { isLocalOpen } from './local/openAccess.js';

export type AccessLists = { users: string[]; accounts: string[]; appAccount: string | undefined };

export const NOT_LISTED = 'You are not on the list for this app; ask the account owner.';
export const BUILDS_NOT_AVAILABLE =
  'Builds are not available to you: they run in the account the app belongs to, and your key is from another account.';

const list = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');

/** Who may use the app (AA_ALLOWED_USERS, AA_ALLOWED_ACCOUNTS) and the account it belongs to (AA_APP_ACCOUNT). */
export function accessLists(env: NodeJS.ProcessEnv): AccessLists {
  return { users: list(env.AA_ALLOWED_USERS), accounts: list(env.AA_ALLOWED_ACCOUNTS), appAccount: list(env.AA_APP_ACCOUNT)[0] };
}

/** A service ID or trusted profile: an identity that is not a person. */
const NOT_A_PERSON = /^iam-(serviceid|profile)-/;

/**
 * Whether the caller may use the app. With both lists empty, only the app's own account may. Fails closed. An account
 * lets in its people, not its service IDs or trusted profiles: those only by their own IAM ID in the users list
 * (issue 243), so a read-only service ID's token alone is never a caller.
 */
export function isAllowed(id: { iamId: string; accountId: string }, lists: AccessLists): boolean {
  const account = id.accountId.trim().toLowerCase();
  if (account === '') return false;
  if (isLocalOpen(lists)) return true;
  const iamId = id.iamId.trim().toLowerCase();
  if (NOT_A_PERSON.test(iamId)) return lists.users.includes(iamId);
  if (lists.users.length === 0 && lists.accounts.length === 0) return lists.appAccount !== undefined && account === lists.appAccount;
  return lists.users.includes(iamId) || lists.accounts.includes(account);
}

/** Whether the caller's key is from the account the app builds in. No app account: no one. */
export function canBuild(accountId: string, appAccount: string | undefined): boolean {
  const account = accountId.trim().toLowerCase();
  return account !== '' && appAccount !== undefined && account === appAccount.trim().toLowerCase();
}
