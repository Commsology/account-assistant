import {
  type Box,
  type Edge,
  type Group,
  type Item,
  type Scene,
  GAP,
  HEADER,
  MARGIN,
  NODE_H,
  NODE_W,
  CHAR_W,
  LEGEND_W,
  PAD,
  cleanText,
} from './scene.js';

const MIN_WIDTH = 1056;
const MAX_WIDTH = 2048;
const LABEL_CHARS = 16;
const LABEL_LINES = 3;

const up8 = (n: number): number => Math.ceil(n / 8) * 8;
const isGroup = (c: Group | Item): c is Group => 'children' in c;

// Word-wraps to at most 3 lines of 16 characters (code points); the rest is cut with an ellipsis.
export function wrapLabel(label: string): string[] {
  const words = cleanText(label).split(' ').filter(Boolean);
  const lines: string[] = [];
  let cur: string[] = [];
  let cut = false;
  const push = (line: string[]): void => {
    if (lines.length < LABEL_LINES) lines.push(line.join(''));
    else cut = true;
  };
  for (const w of words) {
    let word = Array.from(w);
    while (word.length > LABEL_CHARS) {
      if (cur.length) {
        push(cur);
        cur = [];
      }
      push(word.slice(0, LABEL_CHARS));
      word = word.slice(LABEL_CHARS);
    }
    if (!cur.length) cur = word;
    else if (cur.length + 1 + word.length <= LABEL_CHARS) cur = [...cur, ' ', ...word];
    else {
      push(cur);
      cur = word;
    }
  }
  if (cur.length) push(cur);
  if (cut) lines[LABEL_LINES - 1] = `${Array.from(lines[LABEL_LINES - 1]).slice(0, LABEL_CHARS - 1).join('')}…`;
  return lines;
}

type Measured = { node: Group | Item; w: number; h: number; kids: Measured[] };

function minGroupWidth(g: Group, isRoot: boolean): number {
  return PAD * 2 + (g.icon ? 32 : 0) + Array.from(cleanText(g.label)).length * CHAR_W + (isRoot ? LEGEND_W : 0);
}

function flowRows(kids: Measured[], column: boolean, avail: number): { rows: Measured[][]; w: number; h: number } {
  const rows: Measured[][] = [];
  let cur: Measured[] = [];
  let curW = 0;
  for (const k of kids) {
    if (column || (cur.length > 0 && curW + GAP + k.w > avail)) {
      if (cur.length) rows.push(cur);
      cur = [];
      curW = 0;
    }
    curW += (cur.length ? GAP : 0) + k.w;
    cur.push(k);
  }
  if (cur.length) rows.push(cur);
  let w = 0;
  let h = 0;
  for (const r of rows) {
    const rw = r.reduce((s, k, i) => s + k.w + (i ? GAP : 0), 0);
    w = Math.max(w, rw);
    h += Math.max(...r.map((k) => k.h)) + (h ? GAP : 0);
  }
  return { rows, w, h };
}

function measure(node: Group | Item, avail: number, isRoot = false): Measured {
  if (!isGroup(node)) return { node, w: NODE_W, h: NODE_H, kids: [] };
  const inner = Math.max(NODE_W, avail - PAD * 2);
  const kids = node.children.map((c) => measure(c, inner));
  const { w, h } = flowRows(kids, node.flow === 'column', inner);
  const hasKids = kids.length > 0;
  return {
    node,
    kids,
    w: Math.max(Math.min(minGroupWidth(node, isRoot), avail), hasKids ? w + PAD * 2 : 0),
    h: HEADER + (hasKids ? h : 0) + PAD,
  };
}

export function layout(input: {
  title: string;
  status: Scene['status'];
  root: Group;
  edges?: Edge[];
  alt: string;
}): Scene {
  const seen = new Set<string>();
  const dup = (id: string): void => {
    if (seen.has(id)) throw new Error(`duplicate box id: ${id}`);
    seen.add(id);
  };
  const walk = (n: Group | Item): void => {
    dup(n.id);
    if (isGroup(n)) n.children.forEach(walk);
  };
  walk(input.root);
  const m = measure(input.root, MAX_WIDTH - MARGIN * 2, true);
  const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, up8(m.w + MARGIN * 2)));
  const height = up8(m.h + MARGIN * 2);
  const boxes: Box[] = [];

  const place = (mm: Measured, x: number, y: number, w: number, h: number, parent?: string): void => {
    const n = mm.node;
    if (!isGroup(n)) {
      boxes.push({ id: n.id, kind: 'node', label: n.label, icon: n.icon, x, y, w: NODE_W, h: NODE_H, parent });
      return;
    }
    boxes.push({ id: n.id, kind: 'group', label: n.label, icon: n.icon, x, y, w, h, parent, dashed: n.dashed });
    const inner = w - PAD * 2;
    const { rows } = flowRows(mm.kids, n.flow === 'column', inner);
    let cy = y + HEADER;
    for (const r of rows) {
      let cx = x + PAD;
      for (const k of r) {
        place(k, cx, cy, k.w, k.h, n.id);
        cx += k.w + GAP;
      }
      cy += Math.max(...r.map((k) => k.h)) + GAP;
    }
  };
  place(m, MARGIN, MARGIN, width - MARGIN * 2, height - MARGIN * 2);

  const nodeIds = new Set(boxes.filter((b) => b.kind === 'node').map((b) => b.id));
  const edges = (input.edges ?? []).filter((e) => e.from !== e.to && nodeIds.has(e.from) && nodeIds.has(e.to));
  return { title: input.title, status: input.status, width, height, boxes, edges, alt: input.alt };
}
