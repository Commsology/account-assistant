import { describe, expect, it } from 'vitest';
import { clusterIdentity } from '../command/ocSignIn.js';
import { placeDifferences, parseTarget, type Place } from '../command/target.js';

const TARGET = {
  account: { guid: 'acc-1', name: 'Lab account', owner: 'owner@example.com' },
  api_endpoint: 'https://cloud.ibm.com',
  region: { name: 'eu-de' },
  resource_group: { guid: 'rg-1', name: 'lab', state: 'ACTIVE', default: false },
  user: { display_name: 'someone@example.com', user_email: 'someone@example.com' },
};

const place = (over: Partial<Place> = {}): Place => ({
  account: { id: 'acc-1', name: 'Lab account' },
  region: 'eu-de',
  resource_group: { id: 'rg-1', name: 'lab' },
  ...over,
});

describe('parseTarget: where the conversation CLI is pointed, from `ibmcloud target --output json`', () => {
  it('takes the account, region and resource group, and nothing about the user', () => {
    const t = parseTarget(JSON.stringify(TARGET));
    expect(t).toEqual({ account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } });
    expect(JSON.stringify(t)).not.toContain('example.com');
  });

  it('an unset region or resource group is null, not missing', () => {
    const { region: _r, resource_group: _g, ...bare } = TARGET;
    expect(parseTarget(JSON.stringify(bare))).toEqual({ account: { id: 'acc-1', name: 'Lab account' }, region: null, resource_group: null });
  });

  it('output that is not a target with an account is undefined', () => {
    for (const text of ['', 'FAILED\nNot logged in', '[]', JSON.stringify({ region: { name: 'eu-de' } }), JSON.stringify({ account: { name: 'x' } })]) {
      expect(parseTarget(text)).toBeUndefined();
    }
  });
});

describe('clusterIdentity: the cluster name and ID from `ibmcloud oc cluster get --output json`', () => {
  it('takes the id and name the app read itself', () => {
    expect(clusterIdentity(JSON.stringify({ id: 'cl-1', name: 'lab', masterURL: 'https://c1-e.eu-de.containers.cloud.ibm.com:30000' }))).toEqual({ id: 'cl-1', name: 'lab' });
  });
  it('is undefined without an id', () => {
    expect(clusterIdentity(JSON.stringify({ name: 'lab' }))).toBeUndefined();
    expect(clusterIdentity('not json')).toBeUndefined();
  });
});

describe('placeDifferences', () => {
  it('none when the session matches the card', () => {
    expect(placeDifferences(place(), place())).toEqual([]);
  });

  it('names each part that differs, with both values in plain words', () => {
    const now = place({ account: { id: 'acc-2', name: 'Other' }, region: 'us-south', resource_group: { id: 'rg-2', name: 'prod' } });
    expect(placeDifferences(place(), now)).toEqual([
      'account: Lab account (acc-1) on the card, Other (acc-2) in the conversation now',
      'region: eu-de on the card, us-south in the conversation now',
      'resource group: lab on the card, prod in the conversation now',
    ]);
  });

  it('a region or group that was not set on the card and is set now is a difference, and so is the reverse', () => {
    expect(placeDifferences(place({ region: null }), place())).toEqual(['region: not set on the card, eu-de in the conversation now']);
    expect(placeDifferences(place(), place({ resource_group: null }))).toEqual(['resource group: lab on the card, not set in the conversation now']);
  });

  it('compares the cluster by ID only when the card names one', () => {
    const card = place({ cluster: { id: 'cl-1', name: 'lab' } });
    expect(placeDifferences(card, place({ cluster: { id: 'cl-2', name: 'prod-cluster' } }))).toEqual([
      'cluster: lab (cl-1) on the card, prod-cluster (cl-2) in the conversation now',
    ]);
    expect(placeDifferences(card, place())).toEqual(['cluster: lab (cl-1) on the card, no cluster in the conversation now']);
    expect(placeDifferences(place(), place({ cluster: { id: 'cl-2', name: 'x' } }))).toEqual([]);
  });

  it('a region or group the card does not use is not compared', () => {
    const card: Place = { account: { id: 'acc-1', name: 'Lab account' }, cluster: { id: 'cl-1', name: 'lab' } };
    expect(placeDifferences(card, place({ region: 'us-south', cluster: { id: 'cl-1', name: 'lab' } }))).toEqual([]);
  });
});
