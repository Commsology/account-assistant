import type { AccessLists } from '../access.js';

/** Marks an access list as the laptop's own. Only this module makes one; `accessLists(env)` never does. */
export const LOCAL_OPEN: unique symbol = Symbol('aa.local.open');

/** The only caller of the app on a laptop is the owner of the key in its own environment. */
export function localOpenAccess(): AccessLists {
  return Object.assign({ users: [], accounts: [], appAccount: undefined }, { [LOCAL_OPEN]: true as const });
}

export function isLocalOpen(lists: AccessLists): boolean {
  return (lists as { [LOCAL_OPEN]?: true })[LOCAL_OPEN] === true;
}
