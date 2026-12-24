import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  ensureHome,
  loadLocalConfig,
  modelsWithKeys,
  scrubKeys,
} from '../local/config.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aa-cfg-'));

describe('local config', () => {
  it('reads the four spec names', () => {
    const c = loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r', ANTHROPIC_API_KEY: 'a', OPENROUTER_API_KEY: 'o', BOB_API_KEY: 'b' });
    expect(c.keys).toEqual({ ibm: 'i', ibmRead: 'r', anthropic: 'a', openrouter: 'o', bob: 'b' });
  });

  it('accepts the old names as fallbacks', () => {
    const c = loadLocalConfig({
      IBMCLOUD_API_KEY: 'i', IC_API_KEY_READ: 'r', AA_MODEL_KEY: 'a', AA_OPENROUTER_KEY: 'o', AA_BOB_KEY: 'b',
    });
    expect(c.keys).toEqual({ ibm: 'i', ibmRead: 'r', anthropic: 'a', openrouter: 'o', bob: 'b' });
    expect(loadLocalConfig({ AA_IBM_API_KEY: 'x', IC_API_KEY_READ: 'r' }).keys.ibm).toBe('x');
    expect(loadLocalConfig({ IC_API_KEY: 'new', IC_API_KEY_READ: 'r', IBMCLOUD_API_KEY: 'old', AA_IBM_API_KEY: 'older' }).keys.ibm).toBe('new');
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r', ANTHROPIC_API_KEY: 'new', AA_MODEL_KEY: 'old' }).keys.anthropic).toBe('new');
  });

  it('reads a named .env file; the environment wins', () => {
    const dir = tmp();
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'IC_API_KEY=f\nANTHROPIC_API_KEY=fa\n');
    const c = loadLocalConfig({ IC_API_KEY: 'e', IC_API_KEY_READ: 'r' }, { envFile });
    expect(c.keys.ibm).toBe('e');
    expect(c.keys.anthropic).toBe('fa');
  });

  it('an unreadable .env file is a ConfigError naming the path', () => {
    const envFile = path.join(tmp(), 'missing.env');
    expect(() => loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r' }, { envFile })).toThrow(envFile);
  });

  it('no IBM key is a ConfigError naming IC_API_KEY', () => {
    let err: unknown;
    try {
      loadLocalConfig({ ANTHROPIC_API_KEY: 'secret-value' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain('IC_API_KEY');
    expect((err as Error).message).not.toContain('secret-value');
  });

  it('no IBM key: the message names aa setup and aa doctor', () => {
    expect(() => loadLocalConfig({})).toThrow(/aa setup/);
    expect(() => loadLocalConfig({})).toThrow(/aa doctor/);
  });

  it('reads a key from the keychain only when the environment and the env file have none (issue 206)', () => {
    const dir = tmp();
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'ANTHROPIC_API_KEY=from-file\n');
    const asked: string[] = [];
    const keychain = (n: string) => {
      asked.push(n);
      return `kc-${n}`;
    };
    const env: Record<string, string | undefined> = { IC_API_KEY: 'from-env' };
    const c = loadLocalConfig(env, { envFile, keychain });
    expect(c.keys).toEqual({ ibm: 'from-env', ibmRead: 'kc-IC_API_KEY_READ', anthropic: 'from-file', openrouter: 'kc-OPENROUTER_API_KEY', bob: 'kc-BOB_API_KEY' });
    expect(asked.sort()).toEqual(['BOB_API_KEY', 'IC_API_KEY_READ', 'OPENROUTER_API_KEY']);
    // A keychain key never enters the environment, so nothing the app starts inherits it.
    expect(env).toEqual({ IC_API_KEY: 'from-env' });
  });

  it('an old variable name in the environment still wins over the keychain', () => {
    const c = loadLocalConfig({ IBMCLOUD_API_KEY: 'old-name', IC_API_KEY_READ: 'r' }, { keychain: () => 'kc' });
    expect(c.keys.ibm).toBe('old-name');
  });

  it('reads the read key from IC_API_KEY_READ, apart from the write key', () => {
    const c = loadLocalConfig({ IC_API_KEY: 'w', IC_API_KEY_READ: 'r' });
    expect(c.keys.ibm).toBe('w');
    expect(c.keys.ibmRead).toBe('r');
  });

  it('no read key is a ConfigError that names IC_API_KEY_READ and aa doctor, and never the write key', () => {
    let err: unknown;
    try {
      loadLocalConfig({ IC_API_KEY: 'write-secret-value' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain('IC_API_KEY_READ');
    expect((err as Error).message).toContain('aa doctor');
    expect((err as Error).message).not.toContain('write-secret-value');
  });

  it('the same key as both read and write key is a ConfigError', () => {
    expect(() => loadLocalConfig({ IC_API_KEY: 'same-value', IC_API_KEY_READ: 'same-value' })).toThrow(/IC_API_KEY_READ/);
  });

  it('scrubKeys removes IC_API_KEY_READ too', () => {
    const env: NodeJS.ProcessEnv = { IC_API_KEY_READ: 'r', KEEP: 'k' };
    scrubKeys(env);
    expect(env).toEqual({ KEEP: 'k' });
  });

  it('serviceUrl is unset unless AA_SERVICE_URL (a test override) sets it', () => {
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r' }).serviceUrl).toBeUndefined();
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r', AA_SERVICE_URL: 'https://x.test' }).serviceUrl).toBe('https://x.test');
  });

  it('home defaults to ~/.aa; AA_HOME overrides', () => {
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r' }).home).toBe(path.join(os.homedir(), '.aa'));
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r', AA_HOME: '/tmp/h' }).home).toBe('/tmp/h');
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r' }, { home: '/tmp/o' }).home).toBe('/tmp/o');
  });

  it('scrubKeys removes every key variable from the env object', () => {
    const env: NodeJS.ProcessEnv = {
      IC_API_KEY: '1', IC_API_KEY_READ: 'r', IBMCLOUD_API_KEY: '2', AA_IBM_API_KEY: '3', ANTHROPIC_API_KEY: '4', AA_MODEL_KEY: '5',
      OPENROUTER_API_KEY: '6', AA_OPENROUTER_KEY: '7', BOB_API_KEY: '8', AA_BOB_KEY: '9', KEEP: 'k',
    };
    scrubKeys(env);
    expect(env).toEqual({ KEEP: 'k' });
  });

  it('ensureHome makes 0700 folders', () => {
    const home = path.join(tmp(), 'aa');
    ensureHome(home);
    for (const d of [home, path.join(home, 'work'), path.join(home, 'sessions'), path.join(home, 'write-sessions')]) {
      expect(fs.statSync(d).mode & 0o777).toBe(0o700);
    }
  });

  it('ensureHome deletes, once, the sign-ins that conversation sessions kept from before the read key (issue 218)', () => {
    const home = path.join(tmp(), 'aa');
    const conv = path.join(home, 'sessions', 'conv-1');
    fs.mkdirSync(path.join(conv, '.kube'), { recursive: true });
    fs.mkdirSync(path.join(conv, '.bluemix'), { recursive: true });
    fs.writeFileSync(path.join(conv, '.kube', 'config'), 'users:\n- name: apikey\n  user:\n    token: "sha256~old-write-token"\n');
    fs.writeFileSync(path.join(conv, '.bluemix', 'config.json'), '{"IAMToken":"old-write"}');
    fs.writeFileSync(path.join(conv, 'keep.txt'), 'x');
    ensureHome(home);
    expect(fs.existsSync(path.join(conv, '.kube', 'config'))).toBe(false);
    expect(fs.existsSync(path.join(conv, '.bluemix', 'config.json'))).toBe(false);
    expect(fs.existsSync(path.join(conv, 'keep.txt'))).toBe(true);
    // Only once: a sign-in made with the read key after that is kept on the next start.
    fs.writeFileSync(path.join(conv, '.bluemix', 'config.json'), '{"IAMToken":"read"}');
    ensureHome(home);
    expect(fs.existsSync(path.join(conv, '.bluemix', 'config.json'))).toBe(true);
  });

  it('the clean-up also deletes every kubeconfig file and the private tmp folder, and runs again for a newer clean-up version (review L4)', () => {
    const home = path.join(tmp(), 'aa');
    const conv = path.join(home, 'sessions', 'conv-2');
    fs.mkdirSync(path.join(conv, '.kube', 'cache'), { recursive: true });
    fs.mkdirSync(path.join(conv, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(conv, '.kube', 'other-config'), 'token: x');
    fs.writeFileSync(path.join(conv, 'tmp', 'curl-auth-0123'), 'Authorization: Bearer x');
    // The marker an earlier version of this clean-up wrote: empty.
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, '.read-key-sessions'), '');
    ensureHome(home);
    expect(fs.existsSync(path.join(conv, '.kube', 'other-config'))).toBe(false);
    expect(fs.existsSync(path.join(conv, 'tmp', 'curl-auth-0123'))).toBe(false);
    expect(fs.readFileSync(path.join(home, '.read-key-sessions'), 'utf8')).not.toBe('');
  });

  it('ensureHome deletes write sessions left by an app that stopped, and keeps conversation sessions', () => {
    const home = path.join(tmp(), 'aa');
    ensureHome(home);
    const left = path.join(home, 'write-sessions', 'conv-1-2147483646-0123456789abcdef', '.bluemix');
    fs.mkdirSync(left, { recursive: true });
    fs.writeFileSync(path.join(left, 'config.json'), '{"refresh":"write"}');
    fs.mkdirSync(path.join(home, 'sessions', 'conv-1'), { recursive: true });
    ensureHome(home);
    expect(fs.readdirSync(path.join(home, 'write-sessions'))).toEqual([]);
    expect(fs.existsSync(path.join(home, 'sessions', 'conv-1'))).toBe(true);
  });

  it('reads the three IBM Cloud inference settings, from the environment or the env file', () => {
    const P = '0b8f6a52-1c3d-4e7a-9f21-3a5c7d9e1b44';
    const base = { IC_API_KEY: 'i', IC_API_KEY_READ: 'r' };
    const c = loadLocalConfig({ ...base, AA_IBM_INFERENCE_KEY: 'k', AA_IBM_INFERENCE_PROJECT: P, AA_IBM_INFERENCE_MODEL: 'gpt-oss-120b' });
    expect(c.keys.ibmInference).toBe('k');
    expect(c.inference).toEqual({ project: P, model: 'gpt-oss-120b' });
    expect(loadLocalConfig({ ...base, AA_IBM_INFERENCE_KEY: 'k', AA_IBM_INFERENCE_PROJECT: P }).inference?.model).toBe('llama-3-3-70b-instruct');
    const file = path.join(tmp(), '.env');
    fs.writeFileSync(file, `AA_IBM_INFERENCE_KEY=fk\nAA_IBM_INFERENCE_PROJECT=${P}\n`);
    const f = loadLocalConfig(base, { envFile: file });
    expect(f.keys.ibmInference).toBe('fk');
    expect(f.inference?.project).toBe(P);
    expect(loadLocalConfig(base).inference).toBeUndefined();
    // Test-only: the model picker never offers it.
    expect(modelsWithKeys(c.keys)).toEqual([]);
  });

  it('refuses a project that is not a UUID, and scrubs the inference key from the environment', () => {
    const base = { IC_API_KEY: 'i', IC_API_KEY_READ: 'r', AA_IBM_INFERENCE_KEY: 'k' };
    expect(() => loadLocalConfig({ ...base, AA_IBM_INFERENCE_PROJECT: 'evil.example.com' })).toThrow(ConfigError);
    expect(() => loadLocalConfig({ ...base, AA_IBM_INFERENCE_PROJECT: '0b8f6a52-1c3d-4e7a-9f21-3a5c7d9e1b44', AA_IBM_INFERENCE_MODEL: 'A/B' })).toThrow(ConfigError);
    const env: NodeJS.ProcessEnv = { AA_IBM_INFERENCE_KEY: 'k', PATH: '/bin' };
    scrubKeys(env);
    expect(env.AA_IBM_INFERENCE_KEY).toBeUndefined();
    expect(env.PATH).toBe('/bin');
  });

  it('modelsWithKeys lists only models with a key', () => {
    expect(modelsWithKeys({ ibm: 'i', ibmRead: 'r', bob: 'b' })).toEqual(['bob']);
    expect(modelsWithKeys({ ibm: 'i', ibmRead: 'r', anthropic: 'a', openrouter: 'o', bob: 'b' })).toEqual(['claude', 'openrouter', 'bob']);
  });

  it('an empty AA_HOME falls back to the default; a relative one becomes absolute', () => {
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r', AA_HOME: '' }).home).toBe(path.join(os.homedir(), '.aa'));
    expect(loadLocalConfig({ IC_API_KEY: 'i', IC_API_KEY_READ: 'r', AA_HOME: 'rel/h' }).home).toBe(path.resolve('rel/h'));
  });

  it('an empty env value does not hide the file value', () => {
    const envFile = path.join(tmp(), '.env');
    fs.writeFileSync(envFile, 'IC_API_KEY=f\n');
    expect(loadLocalConfig({ IC_API_KEY: '', IC_API_KEY_READ: 'r' }, { envFile }).keys.ibm).toBe('f');
  });

  it('ensureHome leaves an existing home folder alone but tightens work and sessions', () => {
    const home = tmp();
    fs.chmodSync(home, 0o755);
    fs.mkdirSync(path.join(home, 'work'), { mode: 0o755 });
    fs.mkdirSync(path.join(home, 'sessions'), { mode: 0o777 });
    fs.chmodSync(path.join(home, 'work'), 0o755);
    fs.chmodSync(path.join(home, 'sessions'), 0o777);
    ensureHome(home);
    expect(fs.statSync(home).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(home, 'work')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(home, 'sessions')).mode & 0o777).toBe(0o700);
  });

  it('the config does not print its keys', () => {
    const c = loadLocalConfig({ IC_API_KEY: 'secret-ibm', IC_API_KEY_READ: 'r', ANTHROPIC_API_KEY: 'secret-anth' });
    expect(JSON.stringify(c)).not.toContain('secret');
    expect(inspect(c, { depth: 5 })).not.toContain('secret');
    expect(c.keys.ibm).toBe('secret-ibm');
  });
});

describe('.env.example (issue 206)', () => {
  it('lists every key under its spec name, with a comment and no value', () => {
    const text = fs.readFileSync(path.resolve(__dirname, '../../../.env.example'), 'utf-8');
    const lines = text.split('\n');
    for (const name of ['IC_API_KEY', 'IC_API_KEY_READ', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'BOB_API_KEY', 'AA_HOME', 'AA_SERVICE_URL']) {
      const i = lines.indexOf(`${name}=`);
      expect(i, name).toBeGreaterThan(0);
      expect(lines[i - 1]!.startsWith('#'), name).toBe(true);
    }
    expect(lines.filter((l) => /^[A-Z_]+=./.test(l))).toEqual([]);
  });
});
