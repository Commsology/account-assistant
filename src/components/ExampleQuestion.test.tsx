import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ExampleQuestion from './ExampleQuestion';

afterEach(cleanup);

describe('ExampleQuestion', () => {
  it('is a Carbon clickable tile that a keyboard can reach and press', () => {
    const onPick = vi.fn();
    render(<ExampleQuestion question="List the VPCs." onPick={onPick} />);
    const tile = screen.getByRole('button', { name: 'List the VPCs.' });
    expect(tile.className).toContain('cds--tile--clickable');
    expect(tile.getAttribute('tabindex')).toBe('0');
    fireEvent.click(tile);
    fireEvent.keyDown(tile, { key: 'Enter' });
    fireEvent.keyDown(tile, { key: ' ' });
    expect(onPick).toHaveBeenCalledTimes(3);
    expect(onPick).toHaveBeenCalledWith('List the VPCs.');
  });
});
