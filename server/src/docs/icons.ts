import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type IconSet = Record<string, string>;

const PREFIX = 'data:image/svg+xml;base64,';

export function loadIcons(file: string = join(dirname(fileURLToPath(import.meta.url)), 'icons', 'ibm2.json')): IconSet {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const icons: IconSet = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string' && value.startsWith(PREFIX)) icons[key] = value;
  }
  return icons;
}

let cached: IconSet | undefined;

export function defaultIcons(): IconSet {
  cached ??= loadIcons();
  return cached;
}
