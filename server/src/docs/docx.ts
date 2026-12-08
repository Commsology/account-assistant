import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, HeadingLevel, ImageRun, LevelFormat, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx';
import { describeScene } from './diagram/describe.js';
import { sceneToSvg } from './diagram/svg.js';
import { httpsOnly } from './html.js';
import { defaultIcons, type IconSet } from './icons.js';
import type { Block, DocModel } from './model.js';
import { svgToPng } from './png.js';

const CREATOR = 'Account Assistant';
/** A4 with 1-inch margins: 11906 - 2 * 1440 twips of text width, at 15 twips per pixel. */
const TEXT_WIDTH_PX = Math.floor((11906 - 2 * 1440) / 15);
const FONT = 'Arial';
const MONO = 'Consolas';
const BULLETS = 'aa-bullets';
const DIAGRAM_FAILED = 'The diagram could not be drawn for this document.';
const HEADINGS = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 } as const;

/** Text with the characters XML 1.0 forbids removed: control characters except tab and newline, U+FFFE, U+FFFF and lone surrogates. */
export const xmlSafe = (s: string): string =>
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');

const run = (text: string, o: { bold?: boolean; mono?: boolean } = {}) =>
  new TextRun({ text: xmlSafe(text), ...(o.bold ? { bold: true } : {}), ...(o.mono ? { font: MONO } : {}) });

const bullets = (items: string[]) => items.map((t) => new Paragraph({ children: [run(t)], numbering: { reference: BULLETS, level: 0 } }));

const border = { style: BorderStyle.SINGLE, size: 4, color: '999999' };
const borders = { top: border, bottom: border, left: border, right: border };

function table(b: Extract<Block, { t: 'table' }>): (Table | Paragraph)[] {
  const cols = b.head.length || Math.max(0, ...b.rows.map((r) => r.length));
  if (!cols) return [];
  const mono = new Set(b.mono ?? []);
  const cell = (text: string, header: boolean, col: number) =>
    new TableCell({
      borders,
      children: [new Paragraph({ children: [run(text, { bold: header, mono: !header && mono.has(col) })] })],
      ...(header ? { shading: { fill: 'E8E8E8' } } : {}),
    });
  const rows = [
    ...(b.head.length ? [new TableRow({ tableHeader: true, children: b.head.map((h, i) => cell(h, true, i)) })] : []),
    ...b.rows.map((r) => new TableRow({ children: Array.from({ length: cols }, (_, i) => cell(r[i] ?? '', false, i)) })),
  ];
  return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows }), new Paragraph({ children: [] })];
}

async function diagram(b: Extract<Block, { t: 'diagram' }>, icons: IconSet): Promise<(Paragraph | Table)[]> {
  const { scene } = b;
  let image: ImageRun;
  try {
    const svg = sceneToSvg(scene, icons, { source: false });
    image = new ImageRun({
      type: 'svg',
      data: Buffer.from(svg, 'utf8'),
      fallback: { type: 'png', data: await svgToPng(svg, scene.width, scene.height) },
      transformation: { width: TEXT_WIDTH_PX, height: Math.round((TEXT_WIDTH_PX * scene.height) / scene.width) },
      altText: { name: 'Architecture diagram', title: xmlSafe(scene.title), description: xmlSafe(scene.alt) },
    });
  } catch {
    return [new Paragraph({ children: [run(DIAGRAM_FAILED)] })];
  }
  return [
    new Paragraph({ alignment: AlignmentType.CENTER, children: [image] }),
    new Paragraph({ alignment: AlignmentType.CENTER, children: [run(b.caption)] }),
    new Paragraph({ heading: HeadingLevel.HEADING_3, children: [run('Text equivalent of the diagram')] }),
    ...bullets(describeScene(scene)),
  ];
}

async function blockToWord(b: Block, icons: IconSet): Promise<(Paragraph | Table)[]> {
  switch (b.t) {
    case 'h':
      return [new Paragraph({ heading: HEADINGS[b.level], children: [run(b.text)] })];
    case 'tab':
      return [new Paragraph({ heading: HEADINGS[2], children: [run(b.title)] })];
    case 'p': {
      const link = httpsOnly(b.link);
      const children = link
        ? [run(`${b.text} `), new ExternalHyperlink({ link, children: [new TextRun({ text: xmlSafe(link), style: 'Hyperlink' })] })]
        : [run(b.text)];
      return [new Paragraph({ children })];
    }
    case 'ul':
      return bullets(b.items);
    case 'table':
      return table(b);
    case 'diagram':
      return diagram(b, icons);
  }
}

/** The document model as a Word file. A diagram that cannot be drawn becomes one line of text. */
export async function renderDocx(m: DocModel, icons: IconSet = defaultIcons()): Promise<Buffer> {
  const doc = new Document({
    title: xmlSafe(m.title),
    creator: CREATOR,
    styles: {
      default: {
        document: { run: { font: FONT, size: 22 } },
        heading1: { run: { font: FONT } },
        heading2: { run: { font: FONT } },
        heading3: { run: { font: FONT } },
      },
    },
    numbering: {
      config: [{ reference: BULLETS, levels: [{ level: 0, format: LevelFormat.BULLET, text: '•', alignment: AlignmentType.LEFT }] }],
    },
    sections: [{ children: (await Promise.all(m.blocks.map((b) => blockToWord(b, icons)))).flat() }],
  });
  return Packer.toBuffer(doc);
}
