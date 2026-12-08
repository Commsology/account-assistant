import { flavorOf, type Entry } from '../corpus/types.js';
import { groupsWords } from './fence.js';
import { verificationLabel } from '../corpus/marks.js';
import type { EntryMark } from '../store/types.js';
import { HIDDEN_INPUT, isSecretInput } from './service.js';
import type { Deployment } from './types.js';
import { NOT_REPORTED, httpsOnly, renderHtml } from '../docs/html.js';
import type { Block, DocModel } from '../docs/model.js';
import { diagramBlock, plannedScene, planOf } from './scenes.js';
import type { Adr } from './design.js';
import { planParts } from './parts.js';
import { LIST_PRICE_NOTE, priceLinesOf } from './prices.js';
import { viewsOf } from '../design/views.js';
import { layout } from '../docs/diagram/layout.js';
import type { Group, Item } from '../docs/diagram/scene.js';

export { planOf };
import { PRICE_UNREAD } from './cluster/check.js';
import { createdWords, outsideName, priceWords } from './custom/words.js';

export const BUILD_TIME = 'Usually 30 to 45 minutes, sometimes much longer when bare metal is scarce.';
export const ODF_LINE = "OpenShift Data Foundation: no separate charge in IBM's price list.";
export const NOT_BUILT_HEADING = 'Not yet built for real';
const NOT_BUILT_BODY = "The app has not yet built a ROVS cluster in this account. The request and status values come from IBM's API reference; the first real build checks them.";

export const NOT_RECORDED = 'not recorded in this version';

const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** The design as a document model; the HTML page and the Word file are both rendered from it. */
export function sddModel(d: Deployment, v: number, entry: Entry, marks: EntryMark[] = []): DocModel {
  const rec = d.sdd?.find((s) => s.version === v);
  if (!rec) throw new Error(`Deployment ${d.id} has no design version ${v}.`);
  const design = rec.design;
  const flavor = flavorOf(entry, d.flavor);
  const secret = new Set((flavor?.inputs ?? []).filter((i) => i.type === 'password').map((i) => i.name));
  const hidden = (name: string) => secret.has(name) || isSecretInput(name);
  const link = entry.source.kind === 'built-in' ? undefined : (entry.source.page_url ?? entry.source.url);
  const safeLink = httpsOnly(link);
  const why = new Map(design.settings_explained.map((s) => [s.name, s.why]));
  const rows: string[][] = Object.entries(d.inputs).map(([name, value]) => [
    name, hidden(name) ? HIDDEN_INPUT : show(value), why.get(name) ?? '',
  ]);
  for (const s of design.settings_explained) {
    if (!(s.name in d.inputs)) rows.push([s.name, hidden(s.name) ? HIDDEN_INPUT : s.value, s.why]);
  }
  const at: Deployment = { ...d, ...planOf(d, v) };
  const p = at.preview;
  const created: Block[] = p
    ? [{ t: 'p', text: `${p.add} to add, ${p.update} to change, ${p.destroy} to destroy.` }, { t: 'ul', items: p.resources }]
    : [{ t: 'p', text: NOT_REPORTED }];
  const monthly = p?.monthly_cost ? `${`${p.monthly_cost} ${p.currency ?? ''}`.trim()} a month (IBM's starting estimate). ${LIST_PRICE_NOTE}` : undefined;
  const cost: Block = { t: 'p', text: monthly ?? NOT_REPORTED };
  const cs = p?.compliance;
  const compliance: Block = cs ? { t: 'p', text: `${cs.passed} passed, ${cs.failed} failed, ${cs.skipped} skipped.` } : { t: 'p', text: NOT_REPORTED };

  const answeredHere = (d.comments ?? []).filter((c) => c.answered?.version === v);
  const answers: Block[] = answeredHere.length
    ? [{ t: 'h', level: 2, text: 'Answers to your comments' }, { t: 'table', head: ['Section', 'Your comment', 'Answer'], rows: answeredHere.map((c) => [c.section, c.text, c.answered!.reply]) }]
    : [];

  const tabbed = !!(design.components && design.adrs);
  const isRovs = at.engine === 'cluster' && !!at.cluster;
  const isCustom = at.engine === 'custom' && !!at.custom;
  const catalogDiagram = diagramBlock(() => ({ t: 'diagram', scene: plannedScene(at), caption: 'Planned architecture. Zones are not shown because the plan does not set them.' }));
  // With the three tabs, the diagram and the price move into them; every other section stays where it was.
  const planSections: Block[] = isRovs
    ? rovsSection(at, tabbed)
    : isCustom
    ? customSection(at, tabbed)
    : [
        { t: 'h', level: 2, text: 'What will be created' },
        ...created,
        ...(tabbed ? [] : [{ t: 'h', level: 2, text: 'Architecture diagram' } as Block, catalogDiagram, { t: 'h', level: 2, text: 'Cost estimate' } as Block, cost]),
        { t: 'h', level: 2, text: 'Compliance scan result' },
        compliance,
      ];
  const diagram: Block = isRovs ? rovsDiagram(at) : isCustom ? customDiagram(at) : catalogDiagram;
  const priced = priceLinesOf(at);
  const unnamed = priced.lines.filter((l) => l.priced && !(design.sizing ?? []).some((r) => r.price_line === l.item)).map((l) => l.item);
  const tabs: Block[] = tabbed
    ? viewsOf({
        // The app lists the parts from the plan; the assistant supplies only each part's role. A stored design that named no role for a part shows it as not recorded.
        parts: (planParts(at).length ? planParts(at) : design.components!.map((c) => c.name)).map((name) => ({ name, kind: 'component', count: 1, role: design.components!.find((c) => c.name === name)?.role ?? NOT_RECORDED })), // count is not shown: plainParts
        plainParts: true,
        adrs: design.adrs!.map((a): Adr => ({ ...a, status: d.approved?.sdd_version === v ? 'accepted' : 'proposed' })),
        sizing: design.sizing ?? [],
        costHead: ['Item', 'Value', 'Decision'],
        costRows: priced.lines.map((l) => [l.item, l.value, l.priced ? (design.sizing ?? []).find((r) => r.price_line === l.item)?.adr ?? '' : '']),
        costIntro: [
          isRovs || isCustom ? `IBM's price list estimate, read when the plan was checked. ${LIST_PRICE_NOTE}` : monthly,
          ...(unnamed.length ? [`No decision is recorded for: ${unnamed.join(', ')}.`] : []),
        ].filter(Boolean).join(' '),
        costEmpty: priced.note ?? NOT_REPORTED,
        security: design.security_ops,
        diagram,
        diagramHeading: 'Architecture diagram',
        costHeading: isRovs ? 'Price' : 'Cost estimate',
      })
    : [
        { t: 'tab', id: 'components', title: 'Components' }, { t: 'p', text: NOT_RECORDED },
        { t: 'tab', id: 'decisions', title: 'Decisions' }, { t: 'p', text: NOT_RECORDED },
        { t: 'tab', id: 'cost', title: 'Cost' }, { t: 'p', text: NOT_RECORDED },
      ];
  const notBuilt: Block[] = (d.engine === 'cluster' || d.engine === 'custom') && verificationLabel(entry, marks) === 'not yet built for real'
    ? [{ t: 'h', level: 2, text: NOT_BUILT_HEADING }, { t: 'p', text: NOT_BUILT_BODY }]
    : [];

  return {
    title: `Solution Design: ${d.name} (version ${v})`,
    blocks: [
      { t: 'h', level: 1, text: `Solution Design: ${d.name}` },
      { t: 'p', text: `Version ${v}, for plan version ${rec.config_version}, written ${rec.written}. Region ${d.region}, ${groupsWords(d)}.` },
      { t: 'h', level: 2, text: 'Intent and requirements' },
      { t: 'p', text: design.intent },
      { t: 'ul', items: design.requirements },
      { t: 'h', level: 2, text: 'The chosen package' },
      { t: 'p', text: `${entry.title} (corpus entry ${entry.id})` },
      { t: 'p', text: `Flavor ${flavor?.label ?? d.flavor}, version ${flavor?.version ?? 'unknown'}. Verification: ${verificationLabel(entry, marks)}.` },
      ...(safeLink ? [{ t: 'p', text: 'Live catalog page:', link: safeLink } as Block] : []),
      { t: 'h', level: 2, text: 'Settings' },
      { t: 'table', head: ['Setting', 'Value', 'Why'], rows },
      ...planSections,
      ...notBuilt,
      { t: 'h', level: 2, text: 'Security and operations' },
      { t: 'table', head: ['Item', 'Provided', 'Note', 'Decision'], rows: design.security_ops.map((o) => [o.item, o.provided, o.note, o.adr ?? '']), refs: [3] },
      { t: 'h', level: 2, text: 'Day-2 operations' },
      { t: 'ul', items: design.operations },
      ...answers,
      { t: 'h', level: 2, text: 'Decisions I made for you' },
      { t: 'ul', items: design.decisions },
      ...tabs,
    ],
  };
}

export const renderSdd = (d: Deployment, v: number, entry: Entry, marks: EntryMark[] = []): string => renderHtml(sddModel(d, v, entry, marks));

/** The ROVS section: what is created, the price, the build time, the zones and subnets, the VPC deployment and the diagram. */
function rovsSection(d: Deployment, tabbed = false): Block[] {
  const spec = d.cluster!;
  const pre = d.cluster_preview;
  const price = pre?.price;
  const { lines, note } = priceLinesOf(d);
  const priceBlocks: Block[] = price
    ? [{ t: 'table', head: ['Item', 'Value'], rows: lines.map((l) => [l.item, l.value]) }, { t: 'p', text: LIST_PRICE_NOTE }]
    : [{ t: 'p', text: note ?? PRICE_UNREAD }];
  return [
    { t: 'h', level: 2, text: 'ROVS' },
    { t: 'h', level: 3, text: 'What will be created' },
    pre?.creates.length ? { t: 'ul', items: pre.creates } : { t: 'p', text: NOT_REPORTED },
    ...(tabbed ? [] : [{ t: 'h', level: 3, text: 'Price' } as Block, ...priceBlocks]),
    ...(spec.storage === 'odf' ? [{ t: 'p', text: ODF_LINE } as Block] : []),
    { t: 'h', level: 3, text: 'Build time' },
    { t: 'p', text: BUILD_TIME },
    { t: 'h', level: 3, text: 'Zones and subnets' },
    { t: 'table', head: ['Zone', 'Subnet', 'Range', 'Workers'], rows: spec.zones.map((z) => [z.zone, z.subnet_name, z.cidr, String(spec.workers_per_zone)]) },
    { t: 'h', level: 3, text: 'VPC deployment' },
    { t: 'p', text: `The cluster goes on the VPC built by deployment ${spec.vpc_deployment_id} (VPC ${spec.vpc_id}).` },
    ...(tabbed ? [] : [{ t: 'h', level: 2, text: 'Architecture diagram' } as Block, rovsDiagram(d)]),
  ];
}

const rovsDiagram = (d: Deployment): Block =>
  diagramBlock(() => ({ t: 'diagram', scene: plannedScene(d), caption: `Planned architecture of ROVS cluster ${d.cluster!.cluster_name}, with ${d.cluster!.workers_per_zone} workers in each zone.` }));

/** A custom build has no Terraform plan to draw from, so the diagram shows what the plan will create, in the same plain words as the list. */
const customDiagram = (d: Deployment): Block =>
  diagramBlock(() => {
    const names = createdWords(d);
    const kids: Item[] = (names.length ? names : ['Nothing reported by IBM Cloud']).map((label, i) => ({ id: `custom:${i}`, label }));
    const root: Group = { id: 'custom:region', label: `Region ${d.custom!.location ?? d.region}`, children: kids };
    const scene = layout({ title: d.name, status: 'Planned', root, alt: `Planned architecture of ${d.name}: ${kids.map((k) => k.label).join(', ')}. A text description follows.` });
    return { t: 'diagram', scene, caption: `Planned architecture of ${d.name}.` };
  });

/** The custom build section: where the gateway is created, what is created, the outside section (filled from the record, never by the model) and the price. */
function customSection(d: Deployment, tabbed = false): Block[] {
  const c = d.custom!;
  const created = createdWords(d);
  return [
    { t: 'h', level: 2, text: 'What will be created' },
    { t: 'p', text: `The Transit Gateway is created in ${c.location ?? d.region}.` },
    created.length ? { t: 'ul', items: created } : { t: 'p', text: NOT_REPORTED },
    { t: 'h', level: 2, text: "Outside this build's resource group" },
    c.outside.length
      ? { t: 'table', head: ['Resource', 'What happens to it'], rows: c.outside.map((o) => [outsideName(o), o.action]) }
      : { t: 'p', text: 'Nothing outside this resource group is touched.' },
    ...(tabbed ? [] : [{ t: 'h', level: 2, text: 'Cost estimate' } as Block, { t: 'p', text: priceWords(c.price) } as Block]),
  ];
}
