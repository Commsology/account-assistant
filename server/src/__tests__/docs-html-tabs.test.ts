import { describe, expect, it } from 'vitest';
import { renderHtml } from '../docs/html.js';
import { anchorId, sectionsOf, type DocModel } from '../docs/model.js';

const HOSTILE = '<img onerror=alert(1)>"\'';

const model = (): DocModel => ({
  title: 'Design',
  blocks: [
    { t: 'h', level: 1, text: 'Design' },
    { t: 'tab', id: 'components', title: 'Components' },
    { t: 'p', text: 'Parts' },
    { t: 'tab', id: 'decisions', title: 'Decisions' },
    { t: 'h', level: 3, text: 'Use eu-de', id: anchorId('ADR-4') },
    { t: 'tab', id: 'cost', title: 'Cost' },
    { t: 'table', head: ['Part', 'Decision'], rows: [['VPC', 'ADR-4']], refs: [1], rowIds: ['row-vpc'] },
  ],
});

describe('tabbed html', () => {
  it('has no script', () => {
    expect(renderHtml(model())).not.toMatch(/<script/i);
  });
  it('has three tab controls and three panels', () => {
    const html = renderHtml(model());
    for (const id of ['components', 'decisions', 'cost']) {
      expect(html).toContain(`<a href="#panel-${id}">`);
      expect(html).toContain(`<section class="panel" id="panel-${id}">`);
    }
    expect(html.match(/<section class="panel"/g)?.length).toBe(3);
  });
  it('links a refs cell to the heading id and gives the row and heading their ids', () => {
    const html = renderHtml(model());
    const id = anchorId('ADR-4');
    expect(html).toContain(`<td><a href="#${id}">ADR-4</a></td>`);
    expect(html).toContain(`<h3 id="${id}">Use eu-de</h3>`);
    expect(html).toContain('<tr id="row-vpc">');
  });
  it('escapes hostile text in titles, part names, ids and hrefs', () => {
    const m: DocModel = { title: 'T', blocks: [
      { t: 'tab', id: 'components', title: HOSTILE },
      { t: 'table', head: ['Part', 'Ref'], rows: [[HOSTILE, HOSTILE]], refs: [1], rowIds: [HOSTILE] },
      { t: 'tab', id: 'decisions', title: 'D' },
      { t: 'h', level: 3, text: HOSTILE, id: HOSTILE },
    ] };
    const html = renderHtml(m);
    expect(html).not.toContain('<img');
    expect(html).toContain('id="&lt;img onerror=alert(1)&gt;&quot;&#39;"');
    expect(html).toContain(`<a href="#${anchorId(HOSTILE)}">&lt;img onerror=alert(1)&gt;&quot;'</a>`);
  });
  it('does not link an empty label', () => {
    const html = renderHtml({ title: 't', blocks: [{ t: 'tab', id: 'cost', title: 'Cost' }, { t: 'table', head: ['A'], rows: [['']], refs: [0] }] });
    expect(html).toContain('<td></td>');
    expect(html).not.toContain('<td><a');
  });
  it('shows panels by target, by a target inside, by default, and in print', () => {
    const html = renderHtml(model());
    expect(html).toContain('.panel:target');
    expect(html).toContain(':has(:target)');
    expect(html).toContain('#panel-components');
    expect(html).toMatch(/@media print\{[^}]*\.panel\{display:block/);
  });
  it('keeps a page with no tab blocks unchanged', () => {
    const html = renderHtml({ title: 't', blocks: [{ t: 'h', level: 2, text: 'x' }] });
    expect(html).not.toContain('panel');
    expect(html).not.toContain('@media print');
  });
  it('anchorId keeps names that differ by case or punctuation apart', () => {
    expect(anchorId('Web Server')).not.toBe(anchorId('web-server'));
    expect(anchorId('Web Server')).toMatch(/^[a-z0-9-]+$/);
    expect(anchorId(HOSTILE)).toMatch(/^[a-z0-9-]+$/);
    expect(anchorId('Web Server')).toBe(anchorId('Web Server'));
  });
  it('sectionsOf ignores tab markers', () => {
    expect(sectionsOf({ title: 't', blocks: [{ t: 'tab', id: 'cost', title: 'Cost' }, { t: 'h', level: 2, text: 'A' }] })).toEqual(['A']);
  });
});
