export type Item = { id: string; label: string; icon?: string };

export type Group = {
  id: string;
  label: string;
  icon?: string;
  dashed?: boolean;
  flow?: 'row' | 'column';
  children: (Group | Item)[];
};

export type Box = {
  id: string;
  kind: 'group' | 'node';
  label: string;
  icon?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  parent?: string;
  dashed?: boolean;
};

export type Edge = { from: string; to: string };

export type Scene = {
  title: string;
  status: 'Planned' | 'As built';
  width: number;
  height: number;
  boxes: Box[];
  edges: Edge[];
  alt: string;
};

export const NODE_W = 128;
export const NODE_H = 112;
export const ICON_SQUARE = 48;
export const ICON_SIZE = 24;
export const GAP = 24;
export const PAD = 24;
export const HEADER = 48;
export const MARGIN = 24;
export const LINE_H = 16;

export const LEGEND_W = 260;
export const CHAR_W = 8;

const ICON_URI = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+=*$/;

// Returns the icon's data URI only when it is a well-formed base64 SVG; anything else counts as missing.
export function iconUri(icons: Record<string, string>, key: string | undefined): string | undefined {
  if (key === undefined || !Object.hasOwn(icons, key)) return undefined;
  const uri = icons[key];
  return typeof uri === 'string' && ICON_URI.test(uri) ? uri : undefined;
}

const UNSAFE = new RegExp(
  '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\uFFFE\\uFFFF]' +
    '|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]',
  'g',
);

// Strips characters that XML 1.0 cannot carry (control characters, U+FFFE/U+FFFF, lone surrogates).
export function cleanText(s: string): string {
  return s.replace(UNSAFE, '').replace(/[\r\n\t]+/g, ' ');
}

// Cuts by code points, never inside a surrogate pair.
export function cutText(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length <= max ? s : `${cps.slice(0, Math.max(0, max - 1)).join('')}…`;
}

export function escapeXml(s: string): string {
  return cleanText(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// A group's label as drawn: cut with an ellipsis to fit inside the group (the root also leaves room for the legend).
export function groupLabel(b: Box): string {
  const room = b.w - PAD * 2 - (b.icon ? 32 : 0) - (b.parent === undefined ? LEGEND_W : 0);
  return cutText(cleanText(b.label), Math.max(1, Math.floor(room / CHAR_W)));
}
