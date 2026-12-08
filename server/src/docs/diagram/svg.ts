import type { IconSet } from '../icons.js';
import { wrapLabel } from './layout.js';
import { sceneToMxfile } from './mxfile.js';
import { type Box, type Scene, GAP, ICON_SIZE, ICON_SQUARE, LINE_H, MARGIN, cleanText, escapeXml, groupLabel, iconUri } from './scene.js';

const FONT = 'IBM Plex Sans, sans-serif';
const INK = '#161616';

function contentAttr(xml: string): string {
  return xml
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

const text = (x: number, y: number, s: string, size: number, extra = ''): string =>
  `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" fill="${INK}"${extra}>${escapeXml(s)}</text>`;

function image(icons: IconSet, key: string | undefined, x: number, y: number, size: number): string | undefined {
  const uri = iconUri(icons, key);
  if (!uri) return undefined;
  return `<image x="${x}" y="${y}" width="${size}" height="${size}" xlink:href="${uri}"/>`;
}

function drawGroup(b: Box, icons: IconSet, out: string[]): void {
  const dash = b.dashed ? ' stroke-dasharray="6 4"' : '';
  out.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="none" stroke="${INK}" stroke-width="1"${dash}/>`);
  const img = image(icons, b.icon, b.x + 24, b.y + 12, ICON_SIZE);
  if (img) out.push(img);
  out.push(text(b.x + (img ? 56 : 24), b.y + 30, groupLabel(b), 14));
}

function drawNode(b: Box, icons: IconSet, out: string[]): void {
  const sx = b.x + (b.w - ICON_SQUARE) / 2;
  out.push(`<rect x="${sx}" y="${b.y}" width="${ICON_SQUARE}" height="${ICON_SQUARE}" fill="#FFFFFF" stroke="${INK}" stroke-width="1"/>`);
  const img = image(icons, b.icon, sx + 12, b.y + 12, ICON_SIZE);
  if (img) out.push(img);
  else out.push(text(sx + 24, b.y + 29, Array.from(cleanText(b.label)).slice(0, 2).join(''), 14, ' text-anchor="middle"'));
  wrapLabel(b.label).forEach((line, i) => {
    out.push(text(b.x + b.w / 2, b.y + ICON_SQUARE + 14 + i * LINE_H, line, 12, ' text-anchor="middle"'));
  });
}

type Pt = [number, number];

function head([x, y]: Pt, westward: boolean): string {
  const d = westward ? 8 : -8;
  return `<polygon points="${x},${y} ${x + d},${y - 4} ${x + d},${y + 4}" fill="${INK}"/>`;
}

// True when an axis-aligned segment passes through the inside of a box.
function hits(a: Pt, b: Pt, n: Box): boolean {
  const [x1, x2] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
  const [y1, y2] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  return x1 < n.x + n.w && x2 > n.x && y1 < n.y + n.h && y2 > n.y;
}

const length = (p: Pt[]): number => p.slice(1).reduce((s, q, i) => s + Math.abs(q[0] - p[i][0]) + Math.abs(q[1] - p[i][1]), 0);

// Edges leave and enter the icon square from the side. Two nodes in the same row with nothing between
// them get a straight line. Otherwise the shortest route through the gaps that crosses no other node
// is used: out sideways, along a gap row, in sideways. If none is clear, the shortest route is used anyway.
function drawEdge(from: Box, to: Box, nodes: Box[], out: string[]): void {
  const half = ICON_SQUARE / 2;
  const fcx = from.x + from.w / 2;
  const tcx = to.x + to.w / 2;
  const fy = from.y + half;
  const ty = to.y + half;
  const others = nodes.filter((n) => n.id !== from.id && n.id !== to.id);
  const free = (p: Pt[]): boolean => !p.slice(1).some((q, i) => others.some((n) => hits(p[i], q, n)));
  const east = tcx >= fcx;
  let pts: Pt[] | undefined;
  if (fy === ty) {
    const straight: Pt[] = [[fcx + (east ? half : -half), fy], [tcx + (east ? -half : half), ty]];
    if (free(straight)) pts = straight;
  }
  if (!pts) {
    const ys = new Set<number>();
    for (const n of nodes) ys.add(n.y + n.h + GAP / 2).add(n.y - GAP / 2);
    const mid = (fy + ty) / 2;
    const cys = [...ys].sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid)).slice(0, 60);
    const routes: Pt[][] = [];
    for (const cy of cys) {
      for (const outEast of [true, false]) {
        for (const inEast of [true, false]) {
          const ox = outEast ? from.x + from.w + GAP / 2 : from.x - GAP / 2;
          const ix = inEast ? to.x + to.w + GAP / 2 : to.x - GAP / 2;
          routes.push([[fcx + (outEast ? half : -half), fy], [ox, fy], [ox, cy], [ix, cy], [ix, ty], [tcx + (inEast ? half : -half), ty]]);
        }
      }
    }
    routes.sort((a, b) => length(a) - length(b));
    pts = routes.find(free) ?? routes[0];
  }
  const end = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  out.push(`<path d="M${pts.map((p) => p.join(',')).join(' L')}" fill="none" stroke="${INK}" stroke-width="1"/>`, head(end, end[0] < prev[0]));
}

export function sceneToSvg(scene: Scene, icons: IconSet, opts?: { source?: boolean }): string {
  const out: string[] = [];
  out.push(`<title>${escapeXml(scene.title)}</title>`, `<desc>${escapeXml(scene.alt)}</desc>`);
  out.push(`<rect x="0" y="0" width="${scene.width}" height="${scene.height}" fill="#FFFFFF"/>`);
  for (const b of scene.boxes) if (b.kind === 'group') drawGroup(b, icons, out);
  const byId = new Map(scene.boxes.map((b) => [b.id, b]));
  const nodes = scene.boxes.filter((b) => b.kind === 'node');
  for (const e of scene.edges) {
    const f = byId.get(e.from);
    const t = byId.get(e.to);
    if (f && t) drawEdge(f, t, nodes, out);
  }
  for (const b of scene.boxes) if (b.kind === 'node') drawNode(b, icons, out);
  const lx = scene.width - MARGIN - 24;
  out.push(
    text(lx, MARGIN + 24, scene.status, 14, ' font-weight="600" text-anchor="end"'),
    text(lx, MARGIN + 42, 'Solid line: direct relationship', 12, ' text-anchor="end"'),
  );
  const content = opts?.source ? ` content="${contentAttr(sceneToMxfile(scene, icons))}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}"${content}>${out.join('')}</svg>`;
}
