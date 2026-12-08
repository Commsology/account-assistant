import { describeScene } from './diagram/describe.js';
import { sceneToSvg } from './diagram/svg.js';
import { defaultIcons, type IconSet } from './icons.js';
import { anchorId, type Block, type DocModel } from './model.js';

export const NOT_REPORTED = 'not reported by IBM Cloud';

export const esc = (s: unknown): string =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Escaping for text between tags: an apostrophe is harmless there, and today's pages show it as typed. */
const escText = (s: unknown): string => esc(s).replace(/&#39;/g, "'");

export const list = (items: string[]): string => (items.length ? `<ul>${items.map((i) => `<li>${escText(i)}</li>`).join('')}</ul>` : '<p>None.</p>');

export const CSS = `body{font-family:system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#161616;line-height:1.5}
h1{font-size:1.6rem}h2{font-size:1.2rem;margin-top:2rem;border-bottom:1px solid #c6c6c6;padding-bottom:.25rem}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #c6c6c6;padding:.35rem .5rem;text-align:left;vertical-align:top}th{background:#f4f4f4}
code{background:#f4f4f4;padding:0 .2rem}
figure{margin:1rem 0}figure img{max-width:100%;height:auto}figcaption{font-size:.9rem;color:#525252}`;

/** Tabs without script: a panel shows when it is the target, when it holds the target, or (components) when nothing is targeted. */
export const TAB_CSS = `.tabs{display:flex;gap:.25rem;border-bottom:1px solid #c6c6c6;margin-top:1rem}
.tabs a{padding:.5rem 1rem;color:#161616;text-decoration:none;border:1px solid transparent}
.tabs a:hover,.tabs a:focus-visible{background:#f4f4f4}
.panel{display:none}
.panel:target,.panel:has(:target){display:block}
.panels:not(:has(:target)) #panel-components{display:block}
body:has(#panel-components:target) .tabs a[href="#panel-components"],body:has(#panel-decisions:target) .tabs a[href="#panel-decisions"],body:has(#panel-cost:target) .tabs a[href="#panel-cost"],body:has(#panel-decisions :target) .tabs a[href="#panel-decisions"],body:has(#panel-cost :target) .tabs a[href="#panel-cost"],body:not(:has(.panel :target)):not(:has(.panel:target)) .tabs a[href="#panel-components"]{border-color:#c6c6c6;border-bottom-color:#fff;font-weight:600}
@media print{.panel{display:block !important}.tabs{display:none}}`;

/** The link if it is https, else nothing. */
export const httpsOnly = (link: string | undefined): string | undefined => (link && /^https:\/\//.test(link) ? link : undefined);

function renderBlock(b: Block, icons: IconSet): string {
  switch (b.t) {
    case 'h':
      return `<h${b.level}${b.id ? ` id="${esc(b.id)}"` : ''}>${escText(b.text)}</h${b.level}>`;
    case 'tab':
      return '';
    case 'p': {
      const link = httpsOnly(b.link);
      return `<p>${escText(b.text)}${link ? ` <a href="${esc(link)}">${esc(link)}</a>` : ''}</p>`;
    }
    case 'ul':
      return list(b.items);
    case 'table': {
      const mono = new Set(b.mono ?? []);
      const head = b.head.map((h) => `<th>${escText(h)}</th>`).join('');
      const refs = new Set(b.refs ?? []);
      const cell = (c: string, i: number) => {
        const text = refs.has(i) && c ? `<a href="#${esc(anchorId(c))}">${escText(c)}</a>` : escText(c);
        return mono.has(i) ? `<td><code>${text}</code></td>` : `<td>${text}</td>`;
      };
      const rows = b.rows.map((r, n) => `<tr${b.rowIds?.[n] ? ` id="${esc(b.rowIds[n])}"` : ''}>${r.map(cell).join('')}</tr>`).join('');
      return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
    }
    case 'diagram': {
      const src = Buffer.from(sceneToSvg(b.scene, icons), 'utf8').toString('base64');
      return `<figure><img alt="${esc(b.scene.alt)}" src="data:image/svg+xml;base64,${src}"><figcaption>${escText(b.caption)}</figcaption></figure>\n<h3>Text equivalent of the diagram</h3>\n${list(describeScene(b.scene))}`;
    }
  }
}

/** A self-contained page: inline CSS, no script, no external resource. All text from the model is escaped. */
export function renderHtml(m: DocModel, icons: IconSet = defaultIcons()): string {
  const first = m.blocks.findIndex((b) => b.t === 'tab');
  if (first >= 0) return renderTabbed(m, first, icons);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escText(m.title)}</title><style>${CSS}</style></head><body>
${m.blocks.map((b) => renderBlock(b, icons)).join('\n')}
</body></html>
`;
}

/** Blocks before the first tab come first, then the tab controls, then one panel per tab. */
function renderTabbed(m: DocModel, first: number, icons: IconSet): string {
  const tabs: { id: string; title: string; blocks: Block[] }[] = [];
  for (const b of m.blocks.slice(first)) {
    if (b.t === 'tab') tabs.push({ id: b.id, title: b.title, blocks: [] });
    else tabs[tabs.length - 1].blocks.push(b);
  }
  const nav = tabs.map((t) => `<a href="#panel-${esc(t.id)}">${escText(t.title)}</a>`).join('');
  const panels = tabs
    .map((t) => `<section class="panel" id="panel-${esc(t.id)}">\n${t.blocks.map((b) => renderBlock(b, icons)).join('\n')}\n</section>`)
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escText(m.title)}</title><style>${CSS}\n${TAB_CSS}</style></head><body>
${m.blocks.slice(0, first).map((b) => renderBlock(b, icons)).join('\n')}
<nav class="tabs">${nav}</nav>
<div class="panels">
${panels}
</div>
</body></html>
`;
}
