import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import DeployInputs, { type InputLine } from './DeployInputs';

afterEach(cleanup);

const lines: InputLine[] = [
  { name: 'prefix', group: 'Set by you', value: 'p' },
  { name: 'enable_platform_metrics', group: 'Set by the app', value: 'false' },
  { name: 'cos_bucket_class', group: 'Package defaults', value: 'standard' },
  { name: 'ibmcloud_api_key', group: 'Set by the app', value: 'set by the app (secret, not shown)' },
  { name: 'existing_cos_instance_crn', group: 'Not set', value: 'not set' },
  { name: 'provider_visibility', group: 'Package defaults', value: 'private', hidden: true as const },
];

describe('DeployInputs', () => {
  it('lists every input with its value under its group, in the order you, app, defaults, not set', () => {
    render(<DeployInputs lines={lines} />);
    const groups = screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent);
    expect(groups).toEqual(['Set by you', 'Set by the app', 'Package defaults', 'Not set']);
    const defaults = screen.getByRole('region', { name: 'Package defaults' });
    expect(within(defaults).getByText('cos_bucket_class')).toBeTruthy();
    expect(within(defaults).getByText('standard')).toBeTruthy();
    expect(screen.getByText('set by the app (secret, not shown)')).toBeTruthy();
    expect(screen.getByText('not set')).toBeTruthy();
    expect(within(defaults).getAllByText('hidden')).toHaveLength(1);
    expect(within(defaults).getByText('provider_visibility').closest('div')?.textContent).toContain('hidden');
  });
});
