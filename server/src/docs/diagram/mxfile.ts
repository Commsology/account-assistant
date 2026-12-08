import type { IconSet } from '../icons.js';
import { wrapLabel } from './layout.js';
import { type Scene, ICON_SIZE, ICON_SQUARE, LEGEND_W, MARGIN, cleanText, escapeXml, groupLabel, iconUri } from './scene.js';

const PREFIX = 'data:image/svg+xml;base64,';
const INK = '#161616';
const FONT = 'fontFamily=IBM Plex Sans;';

// draw.io separates style keys with ';', so the ';base64' part must go.
function imageStyle(uri: string): string {
  return `shape=image;aspect=fixed;image=data:image/svg+xml,${uri.slice(PREFIX.length)};`;
}

const geometry = (x: number, y: number, w: number, h: number): string =>
  `<mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry"/>`;

function pageXml(scene: Scene, icons: IconSet): string {
  const cells: string[] = [];
  const byId = new Map(scene.boxes.map((b) => [b.id, b]));
  // Children are placed relative to the group box that holds them; escaped is true when the value is already XML.
  const cell = (id: string, value: string, style: string, g: string, parent = '1', escaped = false): void => {
    cells.push(`<mxCell id="${escapeXml(id)}" value="${escaped ? value : escapeXml(value)}" style="${style}" parent="${escapeXml(parent)}" vertex="1">${g}</mxCell>`);
  };
  cell(
    'legend',
    scene.status,
    `text;html=0;align=right;verticalAlign=middle;fontStyle=1;${FONT}fontSize=14;fontColor=${INK};`,
    geometry(scene.width - MARGIN - LEGEND_W, MARGIN + 10, LEGEND_W - 24, 20),
  );
  for (const b of scene.boxes) {
    const uri = iconUri(icons, b.icon);
    const pb = b.parent === undefined ? undefined : byId.get(b.parent);
    const parent = pb ? `g-${pb.id}` : '1';
    const ox = pb ? pb.x : 0;
    const oy = pb ? pb.y : 0;
    const bx = b.x - ox;
    const by = b.y - oy;
    if (b.kind === 'group') {
      const dash = b.dashed ? 'dashed=1;' : '';
      cell(
        `g-${b.id}`,
        groupLabel(b),
        `rounded=0;whiteSpace=wrap;html=0;container=1;collapsible=0;fillColor=none;strokeColor=${INK};strokeWidth=1;${dash}verticalAlign=top;align=left;spacingLeft=${uri ? 56 : 24};spacingTop=14;${FONT}fontSize=14;fontColor=${INK};`,
        geometry(bx, by, b.w, b.h),
        parent,
      );
      if (uri) cell(`i-${b.id}`, '', imageStyle(uri), geometry(bx + 24, by + 12, ICON_SIZE, ICON_SIZE), parent);
      continue;
    }
    const sx = bx + (b.w - ICON_SQUARE) / 2;
    cell(
      `n-${b.id}`,
      wrapLabel(b.label).map(escapeXml).join('&#10;'),
      `rounded=0;html=0;fillColor=#FFFFFF;strokeColor=${INK};strokeWidth=1;verticalLabelPosition=bottom;labelPosition=center;align=center;verticalAlign=top;${FONT}fontSize=12;fontColor=${INK};`,
      geometry(sx, by, ICON_SQUARE, ICON_SQUARE),
      parent,
      true,
    );
    if (uri) cell(`i-${b.id}`, '', imageStyle(uri), geometry(sx + 12, by + 12, ICON_SIZE, ICON_SIZE), parent);
    else cell(`i-${b.id}`, Array.from(cleanText(b.label)).slice(0, 2).join(''), `text;html=0;align=center;verticalAlign=middle;${FONT}fontSize=14;fontColor=${INK};`, geometry(sx, by, ICON_SQUARE, ICON_SQUARE), parent);
  }
  scene.edges.forEach((e, i) => {
    cells.push(
      `<mxCell id="e-${i + 1}" value="" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=0;endArrow=block;endFill=1;strokeColor=${INK};strokeWidth=1;" parent="1" edge="1" source="${escapeXml(`n-${e.from}`)}" target="${escapeXml(`n-${e.to}`)}"><mxGeometry relative="1" as="geometry"/></mxCell>`,
    );
  });
  return `<mxGraphModel dx="0" dy="0" grid="0" gridSize="8" guides="1" tooltips="1" connect="1" arrows="1" fold="0" page="0" pageScale="1" pageWidth="${scene.width}" pageHeight="${scene.height}" background="#FFFFFF" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`;
}

// Cell ids are prefixed by role (n- node, g- group, i- icon or letters, e- edge), so they
// stay unique and never collide with the root cells 0 and 1. Each page is its own id space.
export function scenesToMxfile(pages: { name: string; scene: Scene }[], icons: IconSet): string {
  const diagrams = pages.map((p, i) => `<diagram id="page-${i + 1}" name="${escapeXml(p.name)}">${pageXml(p.scene, icons)}</diagram>`);
  return `<mxfile host="Electron" version="27.0.9">${diagrams.join('')}</mxfile>`;
}

export function sceneToMxfile(scene: Scene, icons: IconSet): string {
  return scenesToMxfile([{ name: scene.title, scene }], icons);
}
