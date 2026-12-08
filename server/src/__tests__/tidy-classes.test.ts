import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TIDY_CLASSES } from '../tidy/classes.js';

const py = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../audit/${rel}`, import.meta.url)), 'utf8');

/** Every class name the Python child can put in a finding. */
function emittedClasses(): string[] {
  const probers = py('vendor/verify_candidates.py').match(/^PROBERS = \{([\s\S]*?)^\}/m)?.[1] ?? '';
  const fromProbers = [...probers.matchAll(/"([a-z-]+)":/g)].map((m) => m[1]);
  const owner = py('tidy_owner.py');
  const fromOwner = ['OWNER_CLASS', 'DEFAULT_CLASS'].map((n) => owner.match(new RegExp(`^${n} = "([a-z-]+)"`, 'm'))?.[1] ?? '');
  return [...fromProbers, ...fromOwner];
}

const TASK_4_KINDS = new Set([
  'delete_security_group', 'delete_service_id', 'delete_access_group', 'delete_resource_group', 'delete_volume',
  'delete_floating_ip', 'delete_ssh_key', 'delete_vpc', 'delete_public_gateway', 'delete_custom_image',
  'delete_subnet', 'delete_file_share', 'delete_dedicated_host', 'delete_load_balancer', 'delete_vpn_gateway',
  'delete_endpoint_gateway', 'tag_resource',
]);

describe('TIDY_CLASSES', () => {
  it('covers every class the Python child can emit', () => {
    const classes = emittedClasses();
    expect(classes.length).toBeGreaterThan(19);
    expect(classes.every(Boolean)).toBe(true);
    for (const c of classes) expect(TIDY_CLASSES[c], c).toBeDefined();
  });

  it('uses only Task 4 kind names, and gives a reason where there is no kind', () => {
    for (const [c, v] of Object.entries(TIDY_CLASSES)) {
      if (v.kind === null) expect(v.reason, c).toBeTruthy();
      else expect(TASK_4_KINDS.has(v.kind), c).toBe(true);
    }
  });

  it('has no class the child never emits', () => {
    const emitted = new Set(emittedClasses());
    for (const c of Object.keys(TIDY_CLASSES)) expect(emitted.has(c), c).toBe(true);
  });
});
