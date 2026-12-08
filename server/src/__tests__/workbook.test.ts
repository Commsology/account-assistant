import ExcelJS from 'exceljs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import express from 'express';
import { reportRouter } from '../routes/report.js';
import { buildWorkbook } from '../audit/workbook.js';
import type { AuditResult, InventoryRow } from '../audit/types.js';

const row = (o: Partial<InventoryRow> = {}): InventoryRow => ({
  account: 'acc1', type: 'vsi', service: 'is', name: 'n', resource_group: 'default',
  region: 'us-south', created_by: 'a', owner: '', project: '', flags: '', created_at: '2026-01-01',
  crn: 'crn:1', iam_id: '', tags: ['env:prod', 'x'], created_by_source: 'resource-controller', ...o,
});
const audit = (o: Partial<AuditResult> = {}): AuditResult => ({
  account_id: 'acc1', generated_at: '2026-10-29T00:00:00Z', inventory: [row()], relationships: [],
  dangling: [], unchecked: [], ...o,
});
const load = async (buf: Buffer | ArrayBuffer) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as never);
  return wb;
};

describe('buildWorkbook', () => {
  it('has one sheet per service plus Relationships, Tags, Attribution, Not checked', async () => {
    const wb = await load(
      await buildWorkbook(
        audit({
          inventory: [row({ service: 'kubernetes' }), row({ service: 'is' }), row({ service: 'a/b:c*[x]?\\' + 'z'.repeat(40) })],
          relationships: [{ src: 'a', rel: 'r', dst: 'b', note: '' }],
          unchecked: [{ scope: 'region ca-mon', reason: '503' }],
        }),
      ),
    );
    const names = wb.worksheets.map((w) => w.name);
    expect(names.slice(-4)).toEqual(['Relationships', 'Tags', 'Attribution', 'Not checked']);
    expect(names).toContain('is');
    expect(names).toContain('kubernetes');
    expect(names).toHaveLength(7);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) {
      expect(n.length).toBeLessThanOrEqual(31);
      expect(n).not.toMatch(/[[\]:*?/\\]/);
    }
    const tags = wb.getWorksheet('Tags')!;
    expect(tags.rowCount).toBe(1 + 3 * 2);
    const nc = wb.getWorksheet('Not checked')!;
    expect(nc.getRow(2).getCell(1).value).toBe('region ca-mon');
    expect(nc.getRow(2).getCell(2).value).toBe('503');
  });

  it('keeps colliding sanitised service names unique', async () => {
    const wb = await load(
      await buildWorkbook(audit({ inventory: [row({ service: 'a/b' }), row({ service: 'a:b' })] })),
    );
    const names = wb.worksheets.map((w) => w.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('escapes formula-like cells', async () => {
    const wb = await load(
      await buildWorkbook(audit({ inventory: [row({ name: '=HYPERLINK("x")', created_by: '+1', owner: '@x' })] })),
    );
    const cell = wb.getWorksheet('is')!.getRow(2).getCell(1);
    expect(cell.type).toBe(ExcelJS.ValueType.String);
    expect(cell.value).toBe('\'=HYPERLINK("x")');
    const att = wb.getWorksheet('Attribution')!.getRow(2).getCell(1);
    expect(att.type).toBe(ExcelJS.ValueType.String);
    expect(att.value).toBe('\'=HYPERLINK("x")');
  });

  it('Attribution sheet shows "unknown, no audit record" verbatim', async () => {
    const wb = await load(
      await buildWorkbook(audit({ inventory: [row({ created_by: 'unknown, no audit record', created_by_source: 'unknown' })] })),
    );
    expect(wb.getWorksheet('Attribution')!.getRow(2).getCell(3).value).toBe('unknown, no audit record');
  });
});

describe('POST /api/report.xlsx', () => {
  // The route holds no key and checks no one: on the laptop the session guard in front of it does.
  const app = express().use('/api', reportRouter());
  const bin = (res: request.Response, cb: (e: Error | null, b: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  it('returns an xlsx attachment', async () => {
    const res = await request(app)
      .post('/api/report.xlsx')
      .send(audit({ account_id: 'ac/c1' }))
      .buffer()
      .parse(bin as never);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="account-acc1-\d{4}-\d{2}-\d{2}\.xlsx"$/,
    );
    const wb = await load(res.body as Buffer);
    expect(wb.getWorksheet('Tags')).toBeDefined();
  });

  it('rejects a malformed body with 400', async () => {
    const res = await request(app)
      .post('/api/report.xlsx')
      .send({ account_id: 1 });
    expect(res.status).toBe(400);
  });

  it('accepts a body of about 3 MB', async () => {
    const inventory = Array.from({ length: 1229 }, (_, i) => row({ name: `r${i}`, crn: `crn:${i}`, flags: 'x'.repeat(2400) }));
    const body = audit({ inventory });
    expect(JSON.stringify(body).length).toBeGreaterThan(3_000_000);
    const res = await request(app).post('/api/report.xlsx').send(body);
    expect(res.status).toBe(200);
  });
});
