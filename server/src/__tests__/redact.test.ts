import { describe, it, expect } from 'vitest';
import { redactAndCut, redactSecrets } from '../deploy/redact.js';

describe('redactSecrets', () => {
  it('removes a PEM private key block', () => {
    const out = redactSecrets('bad key -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAx\n-----END RSA PRIVATE KEY----- end');
    expect(out).not.toContain('MIIEpAIBAAKCAQEAx');
    expect(out).toContain('end');
  });
  it('removes values of *_key, *pass*, credential* names', () => {
    const out = redactSecrets('ssh_key = "abc123" db_passphrase: hunter2 credentials=xyz789');
    expect(out).not.toMatch(/abc123|hunter2|xyz789/);
  });
  it('removes long base64 runs with + / =', () => {
    const out = redactSecrets('value YWJjZGVmZ2hpams+bG1ub3BxcnN0dXZ3eHl6/ABCDEFGHIJ== here');
    expect(out).not.toContain('YWJjZGVmZ2hpams');
  });
  it('keeps ordinary error text', () => {
    expect(redactSecrets('Error: quota exceeded for vpc in us-south')).toBe('Error: quota exceeded for vpc in us-south');
  });
  it('removes the value of a key name that starts after a hyphen', () => {
    expect(redactSecrets('my-apikey: hunter2xyz and foo=api_key=s3cr3tvalue')).not.toMatch(/hunter2xyz|s3cr3tvalue/);
  });
  it('takes linear time on a 1 MB run of word characters and hyphens', () => {
    for (const run of ['a-'.repeat(500_000), 'a'.repeat(1_000_000), 'apikey'.repeat(170_000)]) {
      const t = Date.now();
      redactSecrets(run);
      expect(Date.now() - t).toBeLessThan(1000);
    }
  });
});

// An unlabelled token, so only the length patterns of redactSecrets can catch it.
const TOKEN44 = 'Qw3rTy7UiOp9AsDfGh2JkLzXcVbNm4QwErTyUiOp5AsD';

describe('redactAndCut', () => {
  it('cuts a 5 MB text quickly and keeps no part of a key that crosses the margin, even when keys before it shrink the text', () => {
    // 37 keys (45 characters each) shrink to "[redacted]", so text from far past 1500 moves into the kept part.
    const keys = `${TOKEN44} `.repeat(37);
    const text = `${keys}${TOKEN44} ${'a-'.repeat(2_500_000)}`;
    const t = Date.now();
    const out = redactAndCut(text, 1500);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(out.length).toBeLessThanOrEqual(1500);
    expect(out).not.toContain(TOKEN44.slice(0, 20));
    expect(out).not.toMatch(/[A-Za-z0-9]{20}/);
  });
  it('keeps no part of a key that crosses the cut', () => {
    const out = redactAndCut(`${'word '.repeat(296)}${TOKEN44} end`, 1500);
    expect(out.length).toBeLessThanOrEqual(1500);
    expect(out).not.toContain(TOKEN44.slice(0, 20));
  });
  it('keeps short text as it is apart from keys', () => {
    expect(redactAndCut(`Error: quota exceeded. apikey: ${TOKEN44}`, 1500)).toBe('Error: quota exceeded. apikey: [redacted]');
  });
});
