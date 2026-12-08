import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import SettingsPage from './SettingsPage';
import { ThemeProvider } from '../state/theme';

afterEach(cleanup);

describe('SettingsPage', () => {
  it('groups the fields under labelled sections', () => {
    render(<ThemeProvider><SettingsPage /></ThemeProvider>);
    const heads = screen.getAllByRole('heading', { level: 2 });
    expect(heads.map((h) => h.textContent)).toEqual(['Spending', 'Appearance']);
    const section = (name: string) => screen.getByRole('heading', { name }).closest('.cds--tile') as HTMLElement;
    expect(section('Spending').contains(screen.getByLabelText(/Spending limit/))).toBe(true);
    expect(section('Appearance').contains(screen.getByRole('radio', { name: 'Dark' }))).toBe(true);
  });
});
