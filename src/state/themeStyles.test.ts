import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import * as sass from 'sass';
// @carbon/themes is installed with @carbon/react; the test reads the real token values from it.
import { g10, g100, white } from '@carbon/themes';

const root = resolve(__dirname, '../..');

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const css = sass.compile(resolve(root, 'src/styles.scss'), { loadPaths: [resolve(root, 'node_modules')], quietDeps: true, silenceDeprecations: ['import', 'global-builtin', 'mixed-decls'] }).css;
const own = css.slice(css.lastIndexOf('.app-theme'));

function rule(selector: string): string {
  const m = own.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`));
  expect(m, `${selector} rule`).not.toBeNull();
  return m![1];
}

describe('status text colours', () => {
  it.each(['.tool__unchecked', '.audit__partial', '.audit__unchecked'])('%s uses the primary text token, not the warning yellow', (sel) => {
    const body = rule(sel);
    expect(body).toContain('var(--cds-text-primary');
    expect(body).not.toContain('support-warning');
  });

  it.each([
    ['white', white],
    ['g100', g100],
  ])('primary text meets WCAG AA (4.5:1) on every layer in %s', (_n, t) => {
    for (const layer of [t.background, t.layer01, t.layer02]) expect(contrast(t.textPrimary, layer)).toBeGreaterThanOrEqual(4.5);
  });

  it('shows why the old colour had to go: the warning yellow fails on a light layer', () => {
    expect(contrast(g10.supportWarning, g10.layer01)).toBeLessThan(4.5);
  });
});

describe('own CSS has no hard-coded greys', () => {
  it('uses Carbon tokens for the document frame border', () => {
    expect(rule('.document__frame')).toContain('var(--cds-border-subtle');
  });
});

describe('no flash of the wrong theme', () => {
  const html = readFileSync(resolve(root, 'index.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

  function run(saved: string | null, prefersDark: boolean) {
    const classes = new Set<string>();
    const ctx = {
      localStorage: { getItem: () => saved },
      matchMedia: () => ({ matches: prefersDark }),
      document: { documentElement: { classList: { add: (c: string) => classes.add(c) }, style: {} as Record<string, string> } },
    };
    vm.runInNewContext(script, ctx);
    return { classes, style: ctx.document.documentElement.style };
  }

  it('has an inline script ahead of the app bundle', () => {
    expect(script).not.toBe('');
    expect(html.indexOf('<script>')).toBeLessThan(html.indexOf('type="module"'));
  });

  it.each([
    [null, true, 'cds--g100'],
    [null, false, 'cds--white'],
    ['light', true, 'cds--white'],
    ['dark', false, 'cds--g100'],
    ['system', true, 'cds--g100'],
    ['junk', false, 'cds--white'],
  ])('saved %s, system dark %s gives %s', (saved, dark, cls) => {
    expect(run(saved, dark).classes).toEqual(new Set([cls]));
  });

  it('survives storage that throws', () => {
    const ctx = {
      localStorage: { getItem: () => { throw new Error('blocked'); } },
      matchMedia: () => ({ matches: true }),
      document: { documentElement: { classList: { add: () => {} }, style: {} } },
    };
    expect(() => vm.runInNewContext(script, ctx)).not.toThrow();
  });
});
