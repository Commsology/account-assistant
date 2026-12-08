// Where a card's lines will run (issue 219). The app reads it itself, never from the model's words: the account,
// region and resource group from `ibmcloud target --output json` in the conversation's CLI session, and the cluster
// from the `ibmcloud oc cluster get` the app ran when it signed oc in. The card carries it inside its signature, and
// Approve compares it with the session again before each line.

export type Named = { id: string; name: string };

/** What `ibmcloud target` says. null means not set. */
export type SessionTarget = { account: Named; region: string | null; resource_group: Named | null };

/**
 * The place pinned on a card. A field that is absent is not used by the card's lines, so it is not compared: region
 * and resource group are pinned only for `ibmcloud` lines, the cluster only for oc, kubectl and virtctl lines.
 */
export type Place = { account: Named; region?: string | null; resource_group?: Named | null; cluster?: Named };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The account, region and resource group from `ibmcloud target --output json`; undefined when it names no account. */
export function parseTarget(json: string): SessionTarget | undefined {
  let d: { account?: { guid?: unknown; name?: unknown }; region?: { name?: unknown }; resource_group?: { guid?: unknown; id?: unknown; name?: unknown } };
  try {
    d = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return undefined;
  const accountId = str(d.account?.guid);
  if (accountId === undefined) return undefined;
  const groupId = str(d.resource_group?.guid) ?? str(d.resource_group?.id);
  return {
    account: { id: accountId, name: str(d.account?.name) ?? accountId },
    region: str(d.region?.name) ?? null,
    resource_group: groupId === undefined ? null : { id: groupId, name: str(d.resource_group?.name) ?? groupId },
  };
}

const NOT_SET = 'not set';
const withId = (n: Named | undefined, none: string): string => (n ? `${n.name} (${n.id})` : none);
const say = (what: string, card: string, now: string): string => `${what}: ${card} on the card, ${now} in the conversation now`;

/** Each part of the card's place that the session no longer matches, in plain words. Empty when they match. */
export function placeDifferences(card: Place, now: Place): string[] {
  const out: string[] = [];
  if (card.account.id !== now.account.id) out.push(say('account', withId(card.account, NOT_SET), withId(now.account, NOT_SET)));
  if (card.region !== undefined && card.region !== (now.region ?? null)) {
    out.push(say('region', card.region ?? NOT_SET, now.region ?? NOT_SET));
  }
  if (card.resource_group !== undefined && (card.resource_group?.id ?? null) !== (now.resource_group?.id ?? null)) {
    out.push(say('resource group', card.resource_group?.name ?? NOT_SET, now.resource_group?.name ?? NOT_SET));
  }
  if (card.cluster !== undefined && card.cluster.id !== now.cluster?.id) {
    out.push(say('cluster', withId(card.cluster, 'no cluster'), withId(now.cluster, 'no cluster')));
  }
  return out;
}

/** The plain message for a card the session no longer matches. */
export const MOVED = (diffs: string[]): string =>
  `The conversation is no longer pointed where this card says (${diffs.join('; ')}). Nothing ran. Ask the agent for a new card for the place you want.`;

/** The plain start of the message when the app cannot read the session's target. */
export const UNREAD = 'The app could not read which account, region and resource group the conversation is set to';
