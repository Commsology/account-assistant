import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AuditTiles from '../components/AuditTiles';
import { AUDIT_SUMMARY } from './helpers';

afterEach(cleanup);

describe('AuditTiles', () => {
  it('shows five tiles, the note and Download full report', async () => {
    const onDownload = vi.fn().mockResolvedValue(undefined);
    render(<AuditTiles summary={{ ...AUDIT_SUMMARY, unchecked: [] }} onDownload={onDownload} />);
    expect(screen.getByText(AUDIT_SUMMARY.headline)).toBeTruthy();
    expect(screen.getAllByTestId('audit-tile')).toHaveLength(5);
    expect(screen.getByText('Every figure checked against the IBM Cloud API')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download full report' }));
    await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
  });

  it('lists unchecked scopes', () => {
    render(<AuditTiles summary={AUDIT_SUMMARY} onDownload={vi.fn()} />);
    expect(screen.getByText(/Not checked/)).toBeTruthy();
    expect(screen.getByText(/region ca-mon/)).toBeTruthy();
  });

  it('shows an inline error when the download fails', async () => {
    const onDownload = vi.fn().mockRejectedValue(new Error('Report failed.'));
    render(<AuditTiles summary={AUDIT_SUMMARY} onDownload={onDownload} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download full report' }));
    expect(await screen.findByText('Report failed.')).toBeTruthy();
  });

  it('Global Search failed: tiles say not checked and the note does not claim every figure was checked', () => {
    const summary = {
      headline: 'At least 1 resources in acc-1, across 1 region.',
      tiles: [
        { label: 'Resources', value: 'not checked', source: 's', status: 'not checked' as const, notChecked: 1 },
        { label: 'VPCs', value: 'not checked', source: 's', status: 'not checked' as const, notChecked: 1 },
        { label: 'Clusters', value: 'not checked', source: 's', status: 'not checked' as const, notChecked: 1 },
        { label: 'Unused items', value: 2, source: 's', status: 'checked' as const, notChecked: 0 },
        { label: 'Untagged share', value: 'not checked', source: 's', status: 'not checked' as const, notChecked: 1 },
      ],
      unchecked: [{ scope: 'global search', reason: 'HTTP Error 503' }],
    };
    render(<AuditTiles summary={summary} onDownload={vi.fn()} />);
    expect(screen.queryByText('Every figure checked against the IBM Cloud API')).toBeNull();
    expect(screen.getByText('Some figures could not be checked — see below')).toBeTruthy();
    expect(screen.getAllByText('not checked')).toHaveLength(4);
    for (const el of screen.getAllByText('not checked')) expect(el.closest('.cds--tag')).toBeTruthy();
    expect(screen.getByText('2').closest('.cds--tag')).toBeNull();
    expect(screen.getAllByText('1 scope behind this figure not checked')).toHaveLength(4);
    expect(screen.getByText(/global search: HTTP Error 503/)).toBeTruthy();
  });

  it('shows the checked note only when nothing is unchecked', () => {
    render(<AuditTiles summary={AUDIT_SUMMARY} onDownload={vi.fn()} />);
    expect(screen.queryByText('Every figure checked against the IBM Cloud API')).toBeNull();
    expect(screen.getByText('Some figures could not be checked — see below')).toBeTruthy();
  });

  it('shows the two diagram buttons and calls the handler with the kind', async () => {
    const onDiagram = vi.fn().mockResolvedValue(undefined);
    render(<AuditTiles summary={AUDIT_SUMMARY} onDownload={vi.fn()} onDownloadDiagram={onDiagram} />);
    fireEvent.click(screen.getByRole('button', { name: 'Account diagram (Word)' }));
    await waitFor(() => expect(onDiagram).toHaveBeenCalledWith('docx'));
    fireEvent.click(screen.getByRole('button', { name: 'Account diagram (draw.io)' }));
    await waitFor(() => expect(onDiagram).toHaveBeenCalledWith('drawio'));
  });
});
