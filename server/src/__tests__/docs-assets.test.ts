import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { describe, expect, it } from 'vitest';
import { defaultIcons, loadIcons } from '../docs/icons.js';
import { resvgOptions, svgToPng } from '../docs/png.js';

function tmpFile(content: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'aa-icons-')), 'icons.json');
  writeFileSync(file, content);
  return file;
}

describe('loadIcons', () => {
  it('drops bad entries', () => {
    const file = tmpFile(JSON.stringify({ vpc: 'data:image/svg+xml;base64,PHN2Zy8+', x: 'http://evil', y: 3 }));
    expect(loadIcons(file)).toEqual({ vpc: 'data:image/svg+xml;base64,PHN2Zy8+' });
  });

  it('survives a missing file and invalid JSON', () => {
    expect(loadIcons(join(tmpdir(), 'aa-does-not-exist.json'))).toEqual({});
    expect(loadIcons(tmpFile('{not json'))).toEqual({});
  });

  it('the shipped ibm2.json is well formed', () => {
    const icons = defaultIcons();
    for (const key of ['vpc', 'subnet', 'virtual_server']) expect(icons).toHaveProperty(key);
    for (const key of ['region', 'availability_zone', 'resource_group']) expect(icons).not.toHaveProperty(key);
    for (const value of Object.values(icons)) {
      const text = Buffer.from(value.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
      expect(text.startsWith('<svg') || text.startsWith('<?xml')).toBe(true);
    }
  });
});

describe('svgToPng', () => {
  const open = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="40"><rect width="200" height="40" fill="#fff"/>';
  const text = '<text x="8" y="26" font-family="IBM Plex Sans" font-size="16">Region eu-de</text>';

  function inkedPixels(svg: string): number {
    const pixels = new Resvg(svg, resvgOptions(400)).render().pixels;
    let n = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] !== 255 || pixels[i + 1] !== 255 || pixels[i + 2] !== 255) n++;
    return n;
  }

  it('draws text with the bundled font', async () => {
    const png = await svgToPng(`${open}${text}</svg>`, 400);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(inkedPixels(`${open}${text}</svg>`)).toBeGreaterThan(50);
    expect(inkedPixels(`${open}</svg>`)).toBe(0);
    expect(png.equals(await svgToPng(`${open}</svg>`, 400))).toBe(false);
  });

  it('scales down to at most 4,000,000 pixels', async () => {
    const big = '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="4000"><rect width="4000" height="4000" fill="#fff"/></svg>';
    const png = await svgToPng(big, 4000, 4000);
    const w = png.readUInt32BE(16);
    const h = png.readUInt32BE(20);
    expect(w * h).toBeLessThanOrEqual(4_000_000);
    expect(w).toBeGreaterThan(1500);
  });

  it('uses only the bundled fonts', () => {
    const font = resvgOptions(400).font;
    expect(font?.loadSystemFonts).toBe(false);
    expect(font?.defaultFontFamily).toBe('IBM Plex Sans');
    expect(font?.fontFiles).toHaveLength(2);
  });
});
