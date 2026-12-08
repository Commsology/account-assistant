import type { Entry } from '../corpus/types.js';
import { groupsOf } from './fence.js';
import type { Found } from './search.js';
import { httpsOnly, renderHtml } from '../docs/html.js';
import type { Block, DocModel } from '../docs/model.js';
import type { AsBuilt, Deployment } from './types.js';
import { asBuiltScene, diagramBlock } from './scenes.js';
import { MAY_HAVE_DISCOUNT } from './cluster/check.js';

const is = (f: Found, re: RegExp) => re.test(`${f.type} ${f.family}`);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The config's resource list keeps naming these two after an undeploy: the existing resource group and
 * the config's own Schematics workspace. Neither is part of the deployment (checked live 2026-11-02).
 */
export const NOT_LEFTOVERS = new Set(['resource-group', 'workspace']);

/** The resource-type segment of a CRN (crn:v1:bluemix:public:service:region:scope:guid:TYPE:id). */
const crnType = (crn: string) => crn.split(':')[8] ?? '';

/** Terraform sub-resources show as "ibm_..." types; readable form is the type and the last id segment. */
const partName = (crn: string) => `${crnType(crn)} ${crn.split(':').slice(9).join(':').split('/').pop()}`;

/**
 * The record of what exists, from what was read back: Projects' own list of the config's resources and the
 * search for the deployment's tag. Nothing here comes from the plan.
 */
export function buildAsBuilt(d: Deployment, found: Found[], projectCrns: string[], written: string): AsBuilt {
  const foundCrns = new Set(found.map((f) => f.crn));
  const inProjects = new Set(projectCrns.filter((c) => c && !NOT_LEFTOVERS.has(crnType(c))));
  const parts = [...inProjects].filter((c) => crnType(c).startsWith('ibm_'));
  for (const c of parts) inProjects.delete(c);
  const resources = found.map((f) => ({
    type: f.type || 'unknown', name: f.name || f.crn.split(':').filter(Boolean).pop() || f.crn, id: f.crn, crn: f.crn,
    region: f.region, resource_group: d.resource_group, tags: f.tags,
  }));

  const guards = found.filter((f) => is(f, /security[-_ ]?group|network[-_ ]?acl|\bacl\b/i));
  const access = [
    `Deployed with the user's own API key, in this build's own resource group ${d.resource_group}`,
    ...guards.map((f) => `${is(f, /acl/i) && !is(f, /security/i) ? 'Network ACL' : 'Security group'} ${f.name || f.crn} controls traffic for this deployment.`),
  ];

  const servers = found.filter((f) => is(f, /instance|virtual[-_ ]?server|bare[-_ ]?metal|cluster|worker/i));
  const stores = found.filter((f) => is(f, /volume|bucket|cloud-object|database|db|snapshot/i));
  const monitors = found.filter((f) => is(f, /monitoring|sysdig|alert/i));
  const logs = found.filter((f) => is(f, /logs|logdna|activity-?tracker|atracker/i));
  const cost = d.preview?.monthly_cost;
  const day2 = [
    monitors.length ? `Monitoring and alerts: ${count(monitors.length, 'monitoring resource')} exist; check that the alert rules suit this deployment.` : 'Monitoring and alerts: none were created, so nothing will warn you if this stops working.',
    logs.length ? `Logs: ${count(logs.length, 'logging resource')} exist for this deployment.` : 'Logs: no logging resource was created, so logs stay with each service.',
    stores.length ? `Backup and restore: ${count(stores.length, 'storage or database resource')} exist; this deployment sets up no backup schedule of its own, so check each one.` : 'Backup and restore: no storage or databases were created, so there is nothing to back up.',
    servers.length ? `Patching and upgrades: ${count(servers.length, 'server')} exist, and their operating systems need regular patching, which this assistant does not do.` : 'Patching and upgrades: no servers were created, so there is nothing to patch.',
    resources.length ? 'Scaling: to change the size, change the settings and deploy again; ask the assistant.' : 'Scaling: nothing was created, so there is nothing to scale.',
    cost ? `Cost: IBM's starting estimate at list price was ${cost} ${d.preview?.currency ?? ''} a month; ${MAY_HAVE_DISCOUNT}, so check Billing for the real figure.`.replace('  ', ' ') : 'Cost: no estimate was reported; check Billing for the real figure.',
    `Ask the assistant to remove ${d.name}; one approval removes everything it created.`,
  ];

  return {
    written,
    state_when_written: d.state,
    resources,
    missing_from_plan: [...inProjects].filter((c) => !foundCrns.has(c)),
    not_in_plan: [...foundCrns].filter((c) => !inProjects.has(c)),
    parts: parts.map(partName),
    access,
    day2,
  };
}

/** The as-built record as a document model. `version` is 1-based; without it, the latest. */
export function asBuiltModel(d: Deployment, entry: Entry, version?: number): DocModel {
  const a = d.as_built?.[(version ?? d.as_built.length) - 1];
  if (!a) throw new Error(version === undefined ? `Deployment ${d.id} has no as-built record.` : `Deployment ${d.id} has no as-built version ${version}.`);
  const link = httpsOnly(entry.source.kind === 'built-in' ? undefined : (entry.source.page_url ?? entry.source.url));
  const what: Block[] = a.resources.length
    ? [{ t: 'table', head: ['Type', 'Name', 'Region', 'Resource group', 'CRN'], rows: a.resources.map((r) => [r.type, r.name, r.region, r.resource_group, r.crn]), mono: [4] }]
    : [{ t: 'p', text: "Nothing was found in IBM Cloud with this deployment's tag." }];
  const n = (version ?? d.as_built!.length);
  const changes: Block[] = n > 1
    ? [
        { t: 'h', level: 2, text: 'Changes since the build' },
        { t: 'p', text: `Compared with version 1, written ${d.as_built![0].written}.` },
        ...(a.changes?.length
          ? [{ t: 'table', head: ['Change', 'Type', 'Name', 'Detail'], rows: a.changes.map((c) => [c.kind, c.type, c.name, c.detail ?? '']) } as Block]
          : [{ t: 'p', text: 'None.' } as Block]),
      ]
    : [];
  const suffix = n > 1 ? ` (version ${n})` : '';
  const regions = [...new Set(a.resources.map((r) => r.region).filter(Boolean))];
  const tags = [...new Set(a.resources.flatMap((r) => r.tags))];
  return {
    title: `As built: ${d.name}${suffix}`,
    blocks: [
      { t: 'h', level: 1, text: `As built: ${d.name}${suffix}` },
      { t: 'p', text: `Written ${a.written} from what IBM Cloud reports, not from the plan. State when written: ${a.state_when_written ?? d.state}. Package: ${entry.title}.` },
      ...(link ? [{ t: 'p', text: 'Catalog page:', link } as Block] : []),
      { t: 'h', level: 2, text: 'What exists' },
      ...what,
      { t: 'h', level: 3, text: 'Differences from what IBM Cloud Projects lists' },
      { t: 'p', text: 'Listed by Projects but not found by the tag search:' },
      { t: 'ul', items: a.missing_from_plan },
      { t: 'p', text: 'Found by the tag search but not listed by Projects:' },
      { t: 'ul', items: a.not_in_plan },
      ...(a.parts?.length ? [{ t: 'p', text: 'Parts of other resources (these cannot carry tags, so the tag search does not find them):' } as Block, { t: 'ul', items: a.parts } as Block] : []),
      ...changes,
      { t: 'h', level: 2, text: 'Architecture diagram' },
      ...(a.placement?.read === false
        ? [{ t: 'p', text: a.placement.failed.length ? `Some placement could not be read from IBM Cloud (${a.placement.failed.join(', ')}); those resources are drawn in the VPC or the region.` : 'Placement could not be read from IBM Cloud; resources are drawn in the VPC or the region.' } as Block]
        : []),
      diagramBlock(() => ({ t: 'diagram', scene: asBuiltScene(d, a), caption: 'As built, from what IBM Cloud reports.' })),
      { t: 'h', level: 2, text: 'Where it is and how it connects' },
      { t: 'p', text: `Region: ${d.region}. ${groupsOf(d).length > 1 ? `Resource groups: ${groupsOf(d).join(', ')} (main group first).` : `Resource group: ${d.resource_group}.`}` },
      { t: 'p', text: 'Regions of the resources found:' },
      { t: 'ul', items: regions },
      { t: 'p', text: 'Tags they carry:' },
      { t: 'ul', items: tags },
      { t: 'h', level: 2, text: 'Access and security in place' },
      { t: 'ul', items: a.access },
      { t: 'h', level: 2, text: 'Day-2 operations' },
      { t: 'ul', items: a.day2 },
    ],
  };
}

export const renderAsBuilt = (d: Deployment, entry: Entry, version?: number): string => renderHtml(asBuiltModel(d, entry, version));
