import ExcelJS from 'exceljs';
import type { AuditResult, InventoryRow } from './types.js';

/** A cell that starts like a formula is stored as text with a leading quote. */
export function safeCell(v: string): string {
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

function sheetName(raw: string, used: Set<string>): string {
  const base = (raw.replace(/[[\]:*?/\\]/g, '_').replace(/^'+|'+$/g, '').trim() || 'service').slice(0, 31);
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) {
    const suffix = `_${i}`;
    name = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name.toLowerCase());
  return name;
}

function addSheet(wb: ExcelJS.Workbook, name: string, header: string[], rows: string[][]): void {
  const ws = wb.addWorksheet(name);
  ws.addRow(header);
  for (const r of rows) ws.addRow(r.map(safeCell));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F62FE' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  header.forEach((h, i) => {
    const longest = rows.reduce((m, r) => Math.max(m, (r[i] ?? '').length), h.length);
    ws.getColumn(i + 1).width = Math.min(Math.max(longest, 10), 60) + 2;
  });
}

const INV_HEAD = [
  'Name', 'Type', 'Region', 'Resource group', 'Created by', 'Owner', 'Project', 'Flags',
  'Created at', 'CRN', 'IAM ID', 'Tags',
];
const invRow = (r: InventoryRow): string[] => [
  r.name, r.type, r.region, r.resource_group, r.created_by, r.owner, r.project, r.flags,
  r.created_at, r.crn, r.iam_id, r.tags.join(', '),
];

export async function buildWorkbook(a: AuditResult): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Account Assistant';
  wb.created = new Date();
  const used = new Set<string>(['relationships', 'tags', 'attribution', 'not checked']);

  const byService = new Map<string, InventoryRow[]>();
  for (const r of a.inventory) {
    const list = byService.get(r.service) ?? [];
    list.push(r);
    byService.set(r.service, list);
  }
  for (const service of [...byService.keys()].sort()) {
    addSheet(wb, sheetName(service, used), INV_HEAD, byService.get(service)!.map(invRow));
  }

  addSheet(
    wb, 'Relationships', ['Source', 'Relationship', 'Destination', 'Note'],
    a.relationships.map((r) => [r.src, r.rel, r.dst, r.note]),
  );
  addSheet(
    wb, 'Tags', ['Resource', 'CRN', 'Tag'],
    a.inventory.flatMap((r) => r.tags.map((t) => [r.name, r.crn, t])),
  );
  addSheet(
    wb, 'Attribution', ['Name', 'CRN', 'Created by', 'Source', 'Created at'],
    a.inventory.map((r) => [r.name, r.crn, r.created_by, r.created_by_source, r.created_at]),
  );
  addSheet(wb, 'Not checked', ['Scope', 'Reason'], a.unchecked.map((u) => [u.scope, u.reason]));

  return Buffer.from(await wb.xlsx.writeBuffer());
}
