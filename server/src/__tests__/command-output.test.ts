import { describe, expect, it, vi } from 'vitest';
import { capForModel, checkOutput, REMOVED, SECRET_FIELDS } from '../command/output.js';
import { pastedSecret } from '../model/pasted.js';
import { KEY_RULES, redactEntry } from '../keyGuard.js';
import { expectLinear, repeatTo } from './timing.js';

// A busy machine makes every spawn and every timed run slow, so no test in this file may rely on the 5 s default.
vi.setConfig({ testTimeout: 120_000 });

// Every secret here is fake. KEY44 has the shape of an IBM API key; PROFILE has the shape of a trusted profile ID.
const KEY44 = 'FAKEkey0'.repeat(6).slice(0, 44);
const PROFILE = 'Profile-01234567-89ab-cdef-0123-456789abcdef';
const check = (text: string, exact: string[] = []) => checkOutput(text, exact);
const json = (text: string) => JSON.parse(check(text).text) as Record<string, any>;

describe('the exported lists', () => {
  it('SECRET_FIELDS is the brief list, whole names', () => {
    expect([...SECRET_FIELDS].sort()).toEqual(
      [
        'credentials', 'password', 'passwd', 'passphrase', 'admin_pass', 'admin_password', 'apikey', 'api_key', 'secret',
        'secret_key', 'secret_access_key', 'private_key', 'private_key_pem', 'ssh_private_key', 'token', 'access_token',
        'refresh_token', 'iam_token', 'user_data', 'cloud_init', 'cloud-init', 'kubeconfig', 'payload', 'hmac_keys',
        'connection_string', 'connection_strings',
      ].sort(),
    );
  });

  it('KEY_RULES is exported and frozen', () => {
    expect(KEY_RULES.map((r) => r.rule)).toEqual(['private_key_block', 'anthropic', 'openrouter', 'bob', 'ibm_api_key', 'github', 'gitlab', 'jwt']);
    expect(Object.isFrozen(KEY_RULES)).toBe(true);
  });
});

describe('keyGuard log behaviour is unchanged', () => {
  it('a lone 44-character run is still redacted in logs, with no credential word', () => {
    const { entry, rules } = redactEntry({ msg: `profile ${PROFILE}` });
    expect(entry.msg).toBe('profile [redacted]');
    expect(rules).toEqual(['ibm_api_key']);
  });

  it('a JWT in logs still needs a credential word somewhere in the entry', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmYWtlIn0.c2ln';
    expect(redactEntry({ msg: jwt }).rules).toEqual([]);
    expect(redactEntry({ msg: jwt, kind: 'token' }).rules).toEqual(['jwt']);
  });

  it('running the log check twice gives the same answer (no lastIndex state)', () => {
    const line = { msg: 'sk-ant-' + 'a'.repeat(30) };
    expect(redactEntry(line).rules).toEqual(['anthropic']);
    expect(redactEntry(line).rules).toEqual(['anthropic']);
  });
});

describe('JSON: field removal', () => {
  it('JSON secret fields are removed', () => {
    const out = check('{"credentials":{"apikey":"abc"},"secret_group_id":"g","token_type":"Bearer"}');
    const v = JSON.parse(out.text);
    expect(v.credentials).toBe(REMOVED);
    expect(v.secret_group_id).toBe('g');
    expect(v.token_type).toBe('Bearer');
    expect(out.removed).toEqual(['credentials']);
    expect(out.text).toBe(JSON.stringify(v, null, 2));
  });

  it('names match whole names after case and separators, never parts of names', () => {
    const v = json(
      JSON.stringify({
        userData: 'u', 'client-key-data': 'k', Password: 'p', stringData: { a: 'b' },
        iam_apikey_id: 'ApiKey-1', next_page_token: 'n', secrets_manager_crn: 'crn:x', encryption_key: 'crn:k',
        apikey_description: 'd', public_key: 'ssh-ed25519 AAAA', password_reset: false,
      }),
    );
    expect(v.userData).toBe(REMOVED);
    expect(v['client-key-data']).toBe(REMOVED);
    expect(v.Password).toBe(REMOVED);
    expect(v.stringData).toBe(REMOVED);
    for (const k of ['iam_apikey_id', 'next_page_token', 'secrets_manager_crn', 'encryption_key', 'apikey_description', 'public_key', 'password_reset']) {
      expect(v[k]).not.toBe(REMOVED);
    }
  });

  it('empty, null and boolean values are left as they are', () => {
    const out = check('{"password":"","token":null,"secret":false}');
    expect(JSON.parse(out.text)).toEqual({ password: '', token: null, secret: false });
    expect(out.removed).toEqual([]);
  });

  it('name/value pairs', () => {
    const out = check('[{"name":"DB_PASSWORD","value":"x"},{"name":"REGION","value":"eu-de"}]');
    const v = JSON.parse(out.text);
    expect(v[0]).toEqual({ name: 'DB_PASSWORD', value: REMOVED });
    expect(v[1]).toEqual({ name: 'REGION', value: 'eu-de' });
    expect(out.removed).toEqual(['DB_PASSWORD']);
  });

  it('Code Engine literal env', () => {
    const v = json(
      JSON.stringify({
        run_env_variables: [
          { type: 'literal', name: 'X', value: 'y' },
          { type: 'secret_key_reference', name: 'Y', reference: 'my-secret', key: 'k' },
        ],
      }),
    );
    expect(v.run_env_variables[0].value).toBe(REMOVED);
    expect(v.run_env_variables[1]).toEqual({ type: 'secret_key_reference', name: 'Y', reference: 'my-secret', key: 'k' });
  });

  it('Schematics secure variables and Terraform sensitive outputs', () => {
    const v = json(
      JSON.stringify({
        variablestore: [
          { name: 'region', value: 'eu-de', secure: false },
          { name: 'vsi_admin', value: 'hunter2', secure: true },
        ],
        outputs: { ip: { sensitive: false, value: '10.0.0.1' }, db: { sensitive: true, value: 'pw' } },
      }),
    );
    expect(v.variablestore[0].value).toBe('eu-de');
    expect(v.variablestore[1].value).toBe(REMOVED);
    expect(v.outputs.ip.value).toBe('10.0.0.1');
    expect(v.outputs.db.value).toBe(REMOVED);
  });

  it('a VM spec loses its cloud-init user data, a Secret loses its data, and a JSON string inside is checked too', () => {
    const vm = {
      kind: 'VirtualMachine',
      metadata: {
        annotations: {
          'kubectl.kubernetes.io/last-applied-configuration': JSON.stringify({
            spec: { volumes: [{ cloudInitNoCloud: { userData: '#cloud-config\npassword: hunter2' } }] },
          }),
        },
      },
      spec: {
        template: {
          spec: {
            volumes: [
              { name: 'c1', cloudInitNoCloud: { userData: '#cloud-config\nuser: fedora', networkData: 'version: 2' } },
              { name: 'c2', cloudInitConfigDrive: { userDataBase64: 'I2Nsb3VkLWNvbmZpZw==' } },
            ],
          },
        },
      },
    };
    const secret = { kind: 'Secret', metadata: { name: 's' }, type: 'Opaque', data: { password: 'aHVudGVyMg==' } };
    const configMap = { kind: 'ConfigMap', data: { region: 'eu-de' } };
    const out = check(JSON.stringify({ items: [vm, secret, configMap] }));
    expect(out.text).not.toContain('hunter2');
    expect(out.text).not.toContain('aHVudGVyMg');
    expect(out.text).not.toContain('I2Nsb3VkLWNvbmZpZw');
    const v = JSON.parse(out.text);
    const vols = v.items[0].spec.template.spec.volumes;
    expect(vols[0].cloudInitNoCloud.userData).toBe(REMOVED);
    expect(vols[0].cloudInitNoCloud.networkData).toBe('version: 2');
    expect(vols[1].cloudInitConfigDrive.userDataBase64).toBe(REMOVED);
    expect(v.items[1].data).toBe(REMOVED);
    expect(v.items[1].metadata.name).toBe('s');
    expect(v.items[2].data).toEqual({ region: 'eu-de' });
  });

  it('terraform show -json: values flagged in sensitive_values, before_sensitive and after_sensitive are removed', () => {
    const state = {
      values: {
        outputs: { ip: { sensitive: false, value: '10.0.0.1' } },
        root_module: {
          resources: [
            {
              address: 'ibm_database.db',
              values: { name: 'db', adminpw_unlisted: 'hunter2', users: [{ name: 'u', pw_unlisted: 'hunter3' }], tags: [] },
              sensitive_values: { adminpw_unlisted: true, users: [{ pw_unlisted: true }], tags: [] },
            },
          ],
        },
      },
      resource_changes: [
        {
          address: 'ibm_x.y',
          change: {
            before: { conn_unlisted: 'hunter4', name: 'a' },
            after: { conn_unlisted: 'hunter5', name: 'b', whole: { k: 'hunter6' } },
            before_sensitive: { conn_unlisted: true },
            after_sensitive: { conn_unlisted: true, whole: true },
          },
        },
        { address: 'ibm_z.z', change: { before: null, after: 'hunter7', after_sensitive: true } },
      ],
    };
    const out = check(JSON.stringify(state));
    expect(out.text).not.toMatch(/hunter\d/);
    const v = JSON.parse(out.text);
    const r = v.values.root_module.resources[0].values;
    expect(r.name).toBe('db');
    expect(r.adminpw_unlisted).toBe(REMOVED);
    expect(r.users[0]).toEqual({ name: 'u', pw_unlisted: REMOVED });
    expect(v.resource_changes[0].change.after.name).toBe('b');
    expect(v.resource_changes[0].change.after.whole).toBe(REMOVED);
    expect(v.values.outputs.ip.value).toBe('10.0.0.1');
  });

  it('a service key list loses credentials but keeps the metadata', () => {
    const v = json(
      JSON.stringify([
        {
          name: 'k1', guid: 'g1', crn: 'crn:v1:x', source_crn: 'crn:v1:y',
          credentials: { apikey: KEY44, iam_apikey_description: 'd', connection: { postgres: { composed: ['postgres://admin:pw@h:1/db'] } } },
        },
      ]),
    );
    expect(v[0].credentials).toBe(REMOVED);
    expect(v[0].name).toBe('k1');
    expect(v[0].crn).toBe('crn:v1:x');
  });
});

describe('YAML and text: line rules', () => {
  it('YAML lines', () => {
    expect(check('  password: hunter2').text).toBe(`  password: ${REMOVED}`);
    const out = check('a: 1\ntoken: |\n  line-one\n  line-two\nb: 2');
    expect(out.text).toBe(`a: 1\ntoken: ${REMOVED}\nb: 2`);
    expect(out.removed).toEqual(['token']);
  });

  it('folded scalars, nested maps, lists and blank lines inside a block are removed in full', () => {
    const yaml = [
      'credentials:',
      '  apikey: k',
      '',
      '  nested:',
      '    deep: d',
      'secret_access_key: >-',
      '  folded-one',
      '  folded-two',
      'passphrase:',
      '- one',
      '- two',
      'region: eu-de',
      '',
    ].join('\n');
    const out = check(yaml).text;
    expect(out).toBe([`credentials: ${REMOVED}`, `secret_access_key: ${REMOVED}`, `passphrase: ${REMOVED}`, 'region: eu-de', ''].join('\n'));
  });

  it('a multi-line quoted value under a secret key is removed in full', () => {
    expect(check('admin_password: "abc\n  def"\nname: x').text).toBe(`admin_password: ${REMOVED}\nname: x`);
  });

  it('cloud-init user data in oc get vm -o yaml', () => {
    const yaml = [
      'spec:',
      '  template:',
      '    spec:',
      '      volumes:',
      '      - cloudInitNoCloud:',
      '          userData: |-',
      '            #cloud-config',
      '            password: hunter2',
      '            chpasswd: { expire: False }',
      '          networkData: |',
      '            version: 2',
      '        name: cloudinitdisk',
      '      - cloudInitNoCloud:',
      '          userDataBase64: I2Nsb3VkLWNvbmZpZw==',
      '        name: d2',
    ].join('\n');
    const out = check(yaml).text;
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('chpasswd');
    expect(out).not.toContain('I2Nsb3Vk');
    expect(out).toContain(`          userData: ${REMOVED}`);
    expect(out).toContain('            version: 2');
    expect(out).toContain('        name: cloudinitdisk');
    expect(out).toContain('        name: d2');
  });

  it('a Kubernetes Secret loses its data map; YAML with no Secret keeps data', () => {
    const secret = 'apiVersion: v1\ndata:\n  password: aHVudGVyMg==\n  user: YWRtaW4=\nkind: Secret\nmetadata:\n  name: s';
    expect(check(secret).text).toBe(`apiVersion: v1\ndata: ${REMOVED}\nkind: Secret\nmetadata:\n  name: s`);
    const cm = 'apiVersion: v1\ndata:\n  region: eu-de\nkind: ConfigMap';
    expect(check(cm).text).toBe(cm);
  });

  it('YAML env name/value pairs', () => {
    const yaml = ['    env:', '    - name: DB_PASSWORD', '      value: hunter2', '    - name: REGION', '      value: eu-de'].join('\n');
    const out = check(yaml);
    expect(out.text).toBe(['    env:', '    - name: DB_PASSWORD', `      value: ${REMOVED}`, '    - name: REGION', '      value: eu-de'].join('\n'));
    expect(out.removed).toEqual(['DB_PASSWORD']);
  });

  it('kubeconfig token and client key', () => {
    const kc = ['users:', '- name: u', '  user:', '    token: sha256~faketoken', '    client-key-data: LS0tLS1C', '    client-certificate-data: Q0VSVA=='].join('\n');
    const out = check(kc).text;
    expect(out).not.toContain('faketoken');
    expect(out).not.toContain('LS0tLS1C');
    expect(out).toContain('client-certificate-data: Q0VSVA==');
  });

  it('.env and INI lines use a looser name match; YAML keys stay whole-name', () => {
    const text = [
      'DB_PASSWORD=hunter2',
      'export AWS_SECRET_ACCESS_KEY="fakeSecret"',
      '[default]',
      'aws_access_key_id = AKIAFAKE',
      'aws_secret_access_key = fakeSecret2',
      'REGION=eu-de',
      'secret_group_id: g',
      'token_type: Bearer',
    ].join('\n');
    const out = check(text).text;
    expect(out).not.toMatch(/hunter2|fakeSecret/);
    expect(out).toContain('aws_access_key_id = AKIAFAKE');
    expect(out).toContain('REGION=eu-de');
    expect(out).toContain('secret_group_id: g');
    expect(out).toContain('token_type: Bearer');
  });

  it('a JSON line inside text (logs) is walked', () => {
    const out = check('starting\n{"level":"info","password":"hunter2","msg":"ok"}\ndone');
    expect(out.text).not.toContain('hunter2');
    expect(out.text).toContain('"msg":"ok"');
    expect(out.text.startsWith('starting\n')).toBe(true);
  });
});

describe('cut-off JSON falls back to line rules', () => {
  it('pretty JSON cut off at the runner limit', () => {
    const cut = [
      '[',
      '  {',
      '    "name": "k1",',
      '    "credentials": {',
      '      "apikey": "fake-api-key",',
      '      "host": "h"',
      '    },',
      '    "run_env_variables": [',
      '      {',
      '        "name": "DB_PASSWORD",',
      '        "value": "hunter2"',
      '      },',
      '      {',
      '        "name": "X",',
      '        "type": "literal",',
      '        "value": "literal-value"',
      '      },',
      '      {',
      '        "name": "REGION",',
      '        "value": "eu-de"',
      '      }',
      '    ],',
      '    "region_id": "eu-de",',
      '    "crea',
    ].join('\n');
    const out = check(cut).text;
    expect(out).not.toMatch(/fake-api-key|hunter2|literal-value/);
    expect(out).toContain(`    "credentials": "${REMOVED}",`);
    expect(out).toContain('"value": "eu-de"');
    expect(out).toContain('"region_id": "eu-de"');
  });

  it('minified JSON cut off on one line', () => {
    const out = check('[{"name":"k1","credentials":{"apikey":"fake-api-key","password":"hunter2"},"crn":"crn:v1:x"},{"na').text;
    expect(out).not.toMatch(/fake-api-key|hunter2/);
    expect(out).toContain('"crn":"crn:v1:x"');
  });
});

describe('key-like text', () => {
  it('key-like text', () => {
    const out = check(`model key ${'sk-ant-' + 'a'.repeat(30)} end`);
    expect(out.text).toBe('model key [redacted] end');
    expect(out.removed).toContain('anthropic');
  });

  it('the 44-character rule needs a credential word on the line', () => {
    expect(check(PROFILE).text).toBe(PROFILE);
    expect(check(`apikey: ${KEY44}`).text).not.toContain(KEY44);
  });

  it('the 44-character rule fires on a credential word with no key field', () => {
    const out = check(`the api key is ${KEY44}`);
    expect(out.text).toBe('the api key is [redacted]');
    expect(out.removed).toContain('ibm_api_key');
  });

  it('the credential word must be on the same line', () => {
    expect(check(`the api key is below\n${PROFILE}`).text).toBe(`the api key is below\n${PROFILE}`);
  });

  it('a profile ID in a JSON line with no credential word is kept', () => {
    const v = json(JSON.stringify({ id: PROFILE, name: 'p', iam_id: `iam-${PROFILE}` }));
    expect(v.id).toBe(PROFILE);
  });

  it('a 44-character run inside a longer base64 value is not taken for a key', () => {
    const pub = `ssh-ed25519 AAAA+${KEY44}/x`;
    expect(json(JSON.stringify({ public_key: pub })).public_key).toBe(pub);
  });

  it('a key after = in a flag is replaced', () => {
    const out = check(`ibmcloud login --apikey=${KEY44} -r eu-de`).text;
    expect(out).not.toContain(KEY44);
    expect(out).toContain('-r eu-de');
    expect(check(`api_key_value=${KEY44}`).text).not.toContain(KEY44);
  });

  it('the words Basic and Bearer in prose are kept', () => {
    expect(check('Use basic authentication or bearer authorization').text).toBe('Use basic authentication or bearer authorization');
  });

  it('a JWT is replaced in output even with no credential word', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmYWtlIn0.c2lnbmF0dXJl';
    const out = check(`value ${jwt} end`);
    expect(out.text).toBe('value [redacted] end');
    expect(out.removed).toContain('jwt');
  });

  it('private key blocks anywhere, ended or not', () => {
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----';
    const out = check(`before\n${pem}\nafter`);
    expect(out.text).toBe('before\n[redacted]\nafter');
    expect(out.removed).toContain('private_key_block');
    expect(check('x\n-----BEGIN RSA PRIVATE KEY-----\nMIIfake\nMIIfake').text).toBe('x\n[redacted]');
    const inJson = json(JSON.stringify({ notes: `see ${pem}` }));
    expect(inJson.notes).toBe('see [redacted]');
    const cert = '-----BEGIN CERTIFICATE-----\nMIIcert\n-----END CERTIFICATE-----';
    expect(check(cert).text).toBe(cert);
  });

  it('Authorization headers', () => {
    expect(check('> Authorization: Bearer fakeTokenValue123').text).not.toContain('fakeTokenValue123');
    expect(check('curl -H "Authorization: Basic dXNlcjpwYXNz"').text).not.toContain('dXNlcjpwYXNz');
    expect(json('{"headers":{"Authorization":"Bearer abcdefgh123"}}').headers.Authorization).toBe(REMOVED);
  });

  it('URLs with a user and password, and connection strings', () => {
    const out = check('db at postgres://admin:hunter2@db.example:5432/ibmclouddb?sslmode=verify-full').text;
    expect(out).not.toContain('hunter2');
    expect(out).toContain('db.example:5432/ibmclouddb');
    expect(check('git remote https://ghp_faketoken1234567890@github.com/x/y').text).not.toContain('ghp_faketoken');
    expect(check('jdbc:db2://h:50001/bludb:user=u;password=hunter2;sslConnection=true;').text).not.toContain('hunter2');
    expect(check('Server=h;User Id=u;Password=hunter2;').text).not.toContain('hunter2');
    expect(check('https://h/x?region=eu&page=2').text).toBe('https://h/x?region=eu&page=2');
    expect(check('https://b.s3.example/o?X-Amz-Signature=fakesig123&X-Amz-Date=1').text).not.toContain('fakesig123');
    expect(check('https://h/x?access_token=fakeTok&region=eu').text).not.toContain('fakeTok');
  });
});

describe('exact values', () => {
  const B64 = (s: string) => Buffer.from(s).toString('base64');

  it('exact values are always replaced', () => {
    expect(check('abcMYKEY123def', ['MYKEY123']).text).toBe('abc[redacted]def');
    expect(check('abcMYKEY123def', ['MYKEY123']).removed).toEqual(['exact']);
  });

  it('the base64 form is replaced, standard and URL-safe', () => {
    const key = 'fake/key+value?!~~';
    expect(check(`v: ${B64(key)}`, [key]).text).not.toContain(B64(key).slice(0, 16));
    const url = Buffer.from(key).toString('base64url');
    expect(check(`v: ${url}`, [key]).text).not.toContain(url.slice(0, 16));
  });

  it('the base64 form is replaced at any byte offset, as in user:key', () => {
    const key = 'MYKEY123-fake-0123456789';
    for (const prefix of ['', 'a', 'ab', 'apikey:']) {
      const blob = B64(prefix + key);
      const out = check(`x: ${blob}`, [key]);
      expect(out.removed, prefix).toEqual(['exact']);
      expect(out.text.length, prefix).toBeLessThan(`x: ${blob}`.length);
    }
  });

  it('the URL-encoded form is replaced', () => {
    const key = 'fake key/with+chars';
    expect(check(`q=${encodeURIComponent(key)}`, [key]).text).toBe('q=[redacted]');
  });

  it('a stray character inside an exact value does not hide it (Task 10 review 4)', () => {
    const key = 'fake-ibm-key-not-real-0000000000000000000000';
    for (const noise of ['\uFFFD', '\r', '\n', '\u200b', '\u00ad', '\ufeff', '\t', '\u2060']) {
      const raw = `before ${key.slice(0, 10)}${noise}${key.slice(10)} after`;
      const out = check(raw, [key]);
      expect(out.text, JSON.stringify(noise)).not.toContain(key.slice(0, 10));
      expect(out.text, JSON.stringify(noise)).not.toContain(key.slice(11));
      expect(out.text).toContain('before');
      expect(out.text).toContain('after');
    }
    const json = check(JSON.stringify({ v: `${key.slice(0, 10)}\n${key.slice(10)}` }), [key]);
    expect(json.text).not.toContain(key.slice(11));
  });

  it('empty and very short exact values are ignored', () => {
    expect(check('abc', ['', 'a']).text).toBe('abc');
  });
});

describe('clean text and size', () => {
  it('strips ANSI escape codes and control characters', () => {
    expect(check('\u001b[31mred\u001b[0m \u001b]0;title\u0007ok\u0000\r\nnext').text).toBe('red ok\nnext');
  });

  it('an ANSI code cannot split a key past the check', () => {
    const out = check(`sk-ant-${'a'.repeat(10)}\u001b[0m${'a'.repeat(20)}`);
    expect(out.text).toBe('[redacted]');
  });

  it('capForModel cuts with a note', () => {
    const text = 'x'.repeat(60_005);
    expect(capForModel(text)).toBe('x'.repeat(60_000) + '\n[cut: 5 more characters not shown]');
    expect(capForModel('short')).toBe('short');
    expect(capForModel('abcdef', 4)).toBe('abcd\n[cut: 2 more characters not shown]');
  });
});

describe('never crashes, never returns raw', () => {
  it('JSON too deep to walk falls back to the line rules', () => {
    const deep = '{"password":"hunter2","a":' + '['.repeat(200_000) + ']'.repeat(200_000) + '}';
    const out = check(deep);
    expect(out.text).not.toContain('hunter2');
  });

  it('removed never holds values from the output', () => {
    const out = check(JSON.stringify([{ name: `sk-ant-${'a'.repeat(30)} DB_PASSWORD`, value: 'v' }]));
    expect(JSON.parse(out.text)[0].value).toBe(REMOVED);
    expect(out.removed.join(' ')).not.toContain('sk-ant');
  });

  it('a field name that holds the user\'s key is never recorded', () => {
    const out = check(JSON.stringify([{ name: 'MYKEY123fake_PASSWORD', value: 'v' }]), ['MYKEY123fake']);
    expect(out.removed.join(' ')).not.toContain('MYKEY123fake');
  });

  it('2 MB of mixed text is checked in under two seconds', () => {
    const line = `password: x\nid-${'a'.repeat(40)} "token": "y" https://u:p@h/ eyJ${'b'.repeat(30)} ${'c'.repeat(43)} a=b\n`;
    expectLinear((n) => check(repeatTo(line, n), ['MYKEY123-fake']), 500_000);
    const out = check(repeatTo(line, 2_000_000), ['MYKEY123-fake']);
    expect(out.text).not.toContain('password: x');
  }, 120_000);

  it('1.8 MB of whitespace lines under a key is checked in under two seconds', () => {
    const text = (n: number) => 'kind: List\npassword:\n' + '  \n'.repeat(n) + '  x\nregion: eu';
    expectLinear((n) => check(text(n)), 150_000);
    const out = check(text(600_000));
    expect(out.text).toBe(`kind: List\npassword: ${REMOVED}\nregion: eu`);
  }, 120_000);
});

describe('review fixes (task 9 round 2)', () => {
  it('C1: environment-style names in oc describe, docker-compose, ConfigMap JSON and dotted keys are removed', () => {
    const describe = ['    Environment:', '      DB_PASSWORD:   hunter2', '      API_TOKEN:     tok_abcdefghijklmnop', '      REGION:        eu-de'].join('\n');
    const d = check(describe).text;
    expect(d).not.toMatch(/hunter2|tok_abcdefghijklmnop/);
    expect(d).toContain('REGION:        eu-de');
    const compose = check('services:\n  app:\n    environment:\n      DB_PASSWORD: hunter2\n      AWS_SECRET_ACCESS_KEY: abc/def+ghi\n      LOG_LEVEL: info').text;
    expect(compose).not.toMatch(/hunter2|abc\/def\+ghi/);
    expect(compose).toContain('LOG_LEVEL: info');
    expect(json('{"kind":"ConfigMap","data":{"DB_PASSWORD":"hunter2","REGION":"eu-de"}}').data).toEqual({ DB_PASSWORD: REMOVED, REGION: 'eu-de' });
    expect(check('spring:\n  datasource:\n    url: jdbc:x\nspring.datasource.password: hunter2').text).not.toContain('hunter2');
    expect(json('{"spring.datasource.password":"hunter2"}')['spring.datasource.password']).toBe(REMOVED);
    expect(check('INFO cfg {"DB_PASSWORD":"hunter2","REGION":"eu"}').text).not.toContain('hunter2');
    expect(check('{"data":{"DB_PASSWORD":"hunter2","REGION":"eu-de"},').text).not.toContain('hunter2');
  });

  it('C1 guards (R7): lower-case metadata names and safe env-style names are kept', () => {
    const text = ['secret_group_id: g', 'token_type: Bearer', 'NEXT_PAGE_TOKEN: n1', 'TOKEN_TYPE: Bearer', 'SECRET_NAME: my-secret', 'app.secret_group_id: g2'].join('\n');
    expect(check(text).text).toBe(text);
    const v = json('{"NEXT_PAGE_TOKEN":"n","SECRET_NAME":"s","next_page_token":"p"}');
    expect(v).toEqual({ NEXT_PAGE_TOKEN: 'n', SECRET_NAME: 's', next_page_token: 'p' });
  });

  it('C1: an oc describe reference to a Secret key is kept, a literal next to it is removed', () => {
    const ref = "      DB_PASSWORD:  <set to the key 'password' in secret 'db-creds'>  Optional: false";
    const out = check(`    Environment:\n${ref}\n      API_TOKEN:    hunter2`).text;
    expect(out).toContain(ref);
    expect(out).not.toContain('hunter2');
  });

  it('I1: lower-case or letters-only tokens after Bearer and Basic are replaced', () => {
    for (const [input, secret] of [
      ['curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyzabcdef"', 'abcdefghijklmnopqrstuvwxyzabcdef'],
      ['> Authorization: Bearer abcdefghijklmnopqrstuvwxyzabcd', 'abcdefghijklmnopqrstuvwxyzabcd'],
      ['sending header Bearer qwertyuiopasdfghjklzxcvbnm', 'qwertyuiopasdfghjklzxcvbnm'],
      ['iam token: bearer abcdefghijklmnopqrstuvwx', 'abcdefghijklmnopqrstuvwx'],
      ['x Bearer abc1234', 'abc1234'],
    ]) {
      expect(check(input).text).not.toContain(secret);
    }
    expect(json('{"log":"sent Bearer abcdefghijklmnopqrstuvwx"}').log).not.toContain('abcdefghijklmnopqrstuvwx');
  });

  it('I1: prose words and auth parameters after Bearer and Basic are kept', () => {
    const kept = [
      'Use basic authentication or bearer authorization',
      'send a Bearer token in the header',
      'WWW-Authenticate: Bearer realm="iam", error="invalid_token", scope="x"',
      'Basic auth is off; Bearer scheme only',
      'BEARER TOKEN required',
    ];
    for (const k of kept) expect(check(k).text).toBe(k);
  });

  it('I1 known limit: a plain word of at most 15 letters is kept, 16 is replaced', () => {
    expect(check('Bearer abcdefghijklmno').text).toBe('Bearer abcdefghijklmno');
    expect(check('Bearer abcdefghijklmnop').text).toBe('Bearer [redacted]');
  });

  it('I2: unquoted key: value in the middle of a log line is removed', () => {
    const a = check('2026-11-08T10:00:00Z INFO connecting to db host=x user=admin password: hunter2 port=5432').text;
    expect(a).not.toContain('hunter2');
    expect(a).toContain('port=5432');
    expect(check('app-1 | token: abcdef1234567890').text).not.toContain('abcdef1234567890');
    const flow = check('creds: {password: hunter2, user: bob}').text;
    expect(flow).not.toContain('hunter2');
    expect(flow).toContain('user: bob');
    expect(check('INFO login password: "hunter 2" ok').text).not.toContain('hunter');
    expect(check("INFO login password: 'hunter 2' ok").text).not.toContain('hunter');
    expect(check('INFO cfg DB_PASSWORD: hunter2').text).not.toContain('hunter2');
    expect(check('INFO token_type: Bearer, password: null').text).toBe('INFO token_type: Bearer, password: null');
  });

  it('I3: a URL password with @ or / is removed in full', () => {
    expect(check('https://user:p@ss@host/x').text).toBe('https://[redacted]@host/x');
    expect(check('see https://user:pa/ss@host/x now').text).toBe('see https://[redacted]@host/x now');
    expect(check('https://host:8443/x').text).toBe('https://host:8443/x');
    expect(check('git remote https://ghp_faketoken1234567890@github.com/x/y').text).toBe('git remote https://[redacted]@github.com/x/y');
  });

  it('M1: a pod volume that names a Secret keeps the name, in YAML and JSON', () => {
    const yaml = ['  volumes:', '  - name: certs', '    secret:', '      secretName: my-tls', '      defaultMode: 420', '      items:', '      - key: tls.crt', '        path: tls.crt'].join('\n');
    expect(check(yaml).text).toBe(yaml);
    const v = json('{"volumes":[{"name":"certs","secret":{"secretName":"my-tls","defaultMode":420,"optional":false}}]}');
    expect(v.volumes[0].secret).toEqual({ secretName: 'my-tls', defaultMode: 420, optional: false });
    const projected = json('{"sources":[{"secret":{"name":"my-tls","items":[{"key":"ca.crt","path":"ca.crt"}]}}]}');
    expect(projected.sources[0].secret.name).toBe('my-tls');
  });

  it('M1: a secret map with any other key is still removed, in YAML and JSON', () => {
    expect(check('secret:\n  secretName: my-tls\n  value: hunter2\nregion: eu').text).toBe(`secret: ${REMOVED}\nregion: eu`);
    expect(json('{"secret":{"secretName":"my-tls","value":"hunter2"}}').secret).toBe(REMOVED);
    expect(json('{"secret":"hunter2"}').secret).toBe(REMOVED);
    for (const k of ['key', 'path', 'mode']) {
      expect(check(`secret:\n  ${k}: hunter2\nregion: eu`).text).toBe(`secret: ${REMOVED}\nregion: eu`);
      expect(json(`{"secret":{"${k}":"hunter2"}}`).secret).toBe(REMOVED);
      expect(json(`{"secret":{"secretName":"s","items":[{"key":"k","path":"p","value":"hunter2"}]}}`).secret).toBe(REMOVED);
      expect(json(`{"secret":{"items":{"${k}":"hunter2"}}}`).secret).toBe(REMOVED);
    }
    expect(check('secret:\n  secretName: s\n  items:\n  - key: k\n    value: hunter2').text).not.toContain('hunter2');
    const tok = 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3gH5jK7';
    expect(json(`{"secret":{"key":"${tok}"}}`).secret).toBe(REMOVED);
    expect(json(`{"secret":{"secretName":"${tok}"}}`).secret).toBe(REMOVED);
    expect(json('{"secret":{"name":"hunter2"}}').secret).toBe(REMOVED);
    expect(json('{"secret":{"defaultMode":420}}').secret).toBe(REMOVED);
    expect(check(`secret:\n  secretName: ${tok}\nregion: eu`).text).toBe(`secret: ${REMOVED}\nregion: eu`);
    expect(check('secret:\n  name: hunter2\nregion: eu').text).toBe(`secret: ${REMOVED}\nregion: eu`);
    expect(check('secret:\n  secretName: s\n  key: hunter2').text).not.toContain('hunter2');
  });

  it('M3: Docker config identitytoken and registrytoken are removed', () => {
    const v = json('{"auths":{"x.io":{"identitytoken":"idtokvalue","registrytoken":"regtokvalue"}}}');
    expect(v.auths['x.io']).toEqual({ identitytoken: REMOVED, registrytoken: REMOVED });
  });

  it('M4: a space-separated --password, --apikey or --token value is removed; help text and resource flags are kept', () => {
    expect(check('mysql -u root --password hunter2 -h db').text).toBe('mysql -u root --password [redacted] -h db');
    expect(check(`ibmcloud login --apikey ${'k'.repeat(20)} -r eu-de`).text).not.toContain('k'.repeat(20));
    expect(check('app --token tok123abc').text).not.toContain('tok123abc');
    const help = ['   --apikey value      API key', '   --token <TOKEN>     token', '   --password-stdin    read it', '   --registry-secret my-pull', '   --password --verbose'].join('\n');
    expect(check(help).text).toBe(help);
  });
});

describe('review fixes (task 9 round 3)', () => {
  it('N1: an Authorization header mid-line loses its whole value, scheme and credential', () => {
    for (const [input, secret] of [
      ['> Authorization: Token abcdef1234567890', 'abcdef1234567890'],
      ['INFO request headers authorization: Token ghp_abcdef1234567890abcdef', 'ghp_abcdef1234567890abcdef'],
      ['> authorization: basic dxnlcjpwyxnz', 'dxnlcjpwyxnz'],
      ['curl -H "Authorization: Token abcdef1234567890" https://h', 'abcdef1234567890'],
      ['> Proxy-Authorization: Digest user1 abcdef1234567890', 'abcdef1234567890'],
    ]) {
      const out = check(input).text;
      expect(out).not.toContain(secret);
    }
    expect(check('curl -H "Authorization: Token abcdef1234567890" https://h').text).toContain('" https://h');
  });

  it('N1: a quote, bracket or parenthesis is a boundary for a mid-line key: value', () => {
    expect(check("curl -H 'X-Auth-Token: abcdef1234567890' https://h").text).not.toContain('abcdef1234567890');
    expect(check('[password: hunter2]').text).not.toContain('hunter2');
    expect(check('(password: hunter2)').text).toBe(`(password: ${REMOVED})`);
    expect(check("curl -H 'Accept: application/json'").text).toBe("curl -H 'Accept: application/json'");
  });

  it('N2: a secret map whose fields hold values a Kubernetes reference never holds is removed', () => {
    const bad = [
      '{"secret":{"secretName":"s","defaultMode":"hunter2"}}',
      '{"secret":{"secretName":"s","defaultMode":4.5}}',
      '{"secret":{"secretName":"s","optional":"Tr0ub4dor"}}',
      '{"secret":{"secretName":"s","items":[{"key":"k","mode":"pw-abcdefghij/klmnopqrstu-vwxyz12345"}]}}',
      '{"secret":{"secretName":"ab-cdefghijklmnopqrs-tuvwxyz0123456789-ABCDEFGHIJKLMNOPQ"}}',
      '{"secret":{"secretName":"s","items":[{"key":"9f8e7d6c-5b4a-3210-fedc-ba9876543210","path":"p"}]}}',
      `{"secret":{"secretName":"s","items":[{"key":"${'a-'.repeat(40)}k","path":"p"}]}}`,
      '{"secret":{"secretName":"s","name":"hunter2"}}',
    ];
    for (const b of bad) expect(json(b).secret).toBe(REMOVED);
    for (const y of ['secret:\n  secretName: s\n  defaultMode: hunter2', 'secret:\n  secretName: s\n  optional: Tr0ub4dor']) {
      expect(check(y).text).toBe(`secret: ${REMOVED}`);
    }
  });

  it('N2 guard: real pod volume and projected Secret references are kept', () => {
    const vol = '{"secret":{"defaultMode":420,"items":[{"key":"tls.crt","mode":256,"path":"certs/tls.crt"}],"optional":false,"secretName":"router-certs.default"}}';
    expect(json(vol).secret.secretName).toBe('router-certs.default');
    const y = ['secret:', '  defaultMode: 0644', '  items:', '  - key: .dockerconfigjson', '    path: config.json', '  optional: true', '  secretName: pull-secret'].join('\n');
    expect(check(y).text).toBe(y);
  });

  it('Go-style help placeholders after --apikey and --token are kept', () => {
    const help = '      --apikey string     API key\n      --token strings     tokens\n      --password-file string';
    expect(check(help).text).toBe(help);
  });
});

describe('review fixes (task 9 round 4)', () => {
  it('R1: a mid-line value with a quote or bracket inside is removed in full', () => {
    for (const [input, tail] of [
      ['INFO password: abc)def123 ok', 'def123'],
      ['INFO password: p@ss"word2 ok', 'word2'],
      ["INFO password: it'sMine99 ok", 'sMine99'],
      ['INFO password: abc]xyz ok', 'xyz'],
    ]) {
      const out = check(input).text;
      expect(out).not.toContain(tail);
      expect(out).toContain(' ok');
    }
  });

  it('R1 guard: the closer that matches the opener before the key is kept', () => {
    expect(check("curl -H 'X-Auth-Token: abcdef1234567890' https://h").text).toBe(`curl -H 'X-Auth-Token: ${REMOVED}' https://h`);
    expect(check('(password: hunter2)').text).toBe(`(password: ${REMOVED})`);
    expect(check('[password: hunter2]').text).toBe(`[password: ${REMOVED}]`);
    expect(check('curl -H "Authorization: Token abcdef1234567890" https://h').text).toBe(`curl -H "Authorization: ${REMOVED}" https://h`);
  });

  it('R2: lower-case, camel-case and kebab-case names ending in a strong secret word are removed', () => {
    for (const input of ['db_password: hunter2', 'dbPassword: hunter2', 'mysql-password: hunter2', 'INFO cfg db_password: hunter2', 'rootPassword: hunter2', 'app_apikey: hunter2', 'my_private_key: hunter2']) {
      expect(check(input).text).not.toContain('hunter2');
    }
    expect(json('{"db_password":"hunter2","postgresqlPassword":"hunter2"}')).toEqual({ db_password: REMOVED, postgresqlPassword: REMOVED });
  });

  it('R2 guards (R7): lower-case token, secret and id names stay whole-name', () => {
    const text = ['secret_group_id: g', 'token_type: Bearer', 'next_page_token: n', 'client_secret_name: c', 'password_reset: x', 'aws_access_key_id: AKIAFAKE', 'require_password: true'].join('\n');
    expect(check(text).text).toBe(text);
  });

  it('S1: a Secret reference name that looks like a token is removed; real names are kept', () => {
    for (const bad of ['0123456789abcdef0123456789abcdef', 'k7x2p9q4m1n8b3v6c5z0l2j4h6g8f0d1', '9f8e7d6c-5b4a-3210-fedc-ba9876543210', 'a'.repeat(1) + '1b2c3d4e5f6a7b8c9d0e']) {
      expect(json(`{"secret":{"secretName":"${bad}"}}`).secret).toBe(REMOVED);
    }
    for (const good of ['my-app-tls-cert', 'builder-dockercfg-x7k2p', 'router-certs.default', 'sh.helm.release.v1.myapp.v12', 'registrycredentials']) {
      expect(json(`{"secret":{"secretName":"${good}"}}`).secret).toEqual({ secretName: good });
    }
  });
});

describe('task 14: git tokens and --from-literal', () => {
  const GH = (p: string) => `${p}_${'A1b2'.repeat(9)}`;
  it('GitHub and GitLab tokens are removed from output', () => {
    for (const tok of [GH('ghp'), GH('gho'), GH('ghu'), GH('ghs'), `github_pat_${'A1b2_'.repeat(17)}`, `glpat-${'A1b2-'.repeat(5)}`]) {
      const out = check(`cloned with ${tok} ok\nnext line`);
      expect(out.text).not.toContain(tok);
      expect(out.text).toContain('next line');
    }
  });

  it('a CRN, a profile ID, a git SHA and prose are not over-redacted', () => {
    const text = [
      'crn:v1:bluemix:public:is:us-south:a/0123456789abcdef0123456789abcdef::vpc:r006-01234567-89ab-cdef-0123-456789abcdef',
      `profile ${PROFILE}`,
      'commit 5f0a96e1d788134a2f7c1c2b9d4e8f0a1b2c3d4e',
      'The ghp_ prefix and glpat- prefix mark tokens; github_pat_ too.',
    ].join('\n');
    expect(check(text).text).toBe(text);
  });

  it('kubectl --from-literal=KEY=value loses the value of a secret-named key', () => {
    const out = check('kubectl create secret generic db --from-literal=password=hunter2 --from-literal=username=admin').text;
    expect(out).not.toContain('hunter2');
    expect(out).toContain('--from-literal=username=admin');
    expect(check('kubectl create secret generic db --from-literal=apikey=abc123def').text).not.toContain('abc123def');
  });

  it('a --from-literal pair quoted as a whole loses its value', () => {
    expect(check('kubectl create secret generic db --from-literal="password=hunter2" --from-literal=\'token=abc12345xyz\'').text).not.toMatch(/hunter2|abc12345xyz/);
  });

  it('a 3,000-character --from-literal value is removed to its end, bare or quoted', () => {
    const v = 'Ab1'.repeat(1000);
    for (const arg of [`--from-literal=password=${v}`, `--from-literal=password="${v}"`, `--from-literal=password='${v}'`, `--from-literal="password=${v}"`]) {
      const out = check(`kubectl create secret generic db ${arg} --dry-run`).text;
      expect(out).not.toContain('Ab1Ab1');
      expect(out).toContain('--dry-run');
    }
    expect(check(`kubectl create secret generic db --from-literal=password='${v}`).text).not.toContain('Ab1Ab1');
  });
});

describe('final review I1: pairs after a quote', () => {
  const V = 'Qz7fakePw-final-I1u';
  it('a password after a stray or closing quote is removed', () => {
    for (const s of [
      `kubectl create secret generic db --from-literal=a='x --from-literal=password=${V}`,
      `kubectl create secret generic db --from-literal=a='x --from-literal=password=${V}'`,
      `level=info msg='connecting password=${V}'`,
      `level=info msg="connecting DB_PASSWORD=${V}"`,
      `x=' DB_PASSWORD=${V}`,
    ]) expect(check(s).text, s).not.toContain(V);
  });
  it('a quoted message with no secret is kept as it was', () => {
    for (const s of ["level=info msg='connecting to db=main'", 'kubectl create secret generic db --from-literal=a=\'x y\' --from-literal=username=admin']) expect(check(s).text).toBe(s);
  });
  it('1 MB of repeated quote starts and space runs is checked quickly', () => {
    for (const frag of ["a='", "a='b ", 'a="b ', "x='", "x=' ", 'a=', 'a=b ', '--from-literal=a=', '--from-literal=a=b', "--from-literal=a='", "--from-literal=a='x ", 'password: ', ' \t']) {
      expectLinear((n) => check(repeatTo(frag, n)), 250_000, JSON.stringify(frag));
    }
  }, 120_000);
});

describe('final review I2: a strong secret word anywhere in a name', () => {
  const B64 = 'ZmFrZS1wcml2YXRlLWtleS1maW5hbC1JMi12YWx1ZQ==';
  it('removes the value when the strong word is followed by a suffix', () => {
    for (const name of ['ssh_private_key_b64', 'sshPrivateKeyB64', 'db_password_value', 'admin-passphrase-2', 'ibm_apikey_secret_v2', 'aws_secret_key_raw', 'storage_access_key_text', 'x-api-key-v2']) {
      expect(json(`{"${name}":"${B64}"}`)[name], name).toBe(REMOVED);
      expect(check(`${name}: ${B64}`).text, name).not.toContain(B64);
      expect(check(`[{"name":"${name}","value":"${B64}"}]`).text, name).not.toContain(B64);
      expect(check(`${name.toUpperCase().replace(/-/g, '_')}=${B64}`).text, name).not.toContain(B64);
    }
  });
  it('keeps metadata names that only describe a secret (R7)', () => {
    const kept = [
      'password_policy: strict', 'passwordPolicy: strict', 'password_type: bcrypt', 'apikey_id: ApiKey-0123', 'iam_apikey_id: ApiKey-0123',
      'private_key_id: k-01', 'password_last_changed_at: 2026-01-01', 'password_last_changed: 2026-01-01', 'password_count: 3',
      'min_password_length: 12', 'password_required: yes', 'password_enabled: yes', 'password_expiry: 90d', 'password_expires: never',
      'password_reset: x', 'apikey_name: build-key', 'apikey_description: for builds', 'api_key_created: 2026-01-01', 'password_days: 90',
      'password_status: active', 'is_password_set: yes', 'has_private_key: true', 'secret_group_id: g', 'token_type: Bearer',
      'next_page_token: n', 'aws_access_key_id: AKIAFAKE',
    ].join('\n');
    expect(check(kept).text).toBe(kept);
    expect(json('{"password_policy":{"min_length":12},"apikey_id":"ApiKey-0123","private_key_id":"k1"}')).toEqual({ password_policy: { min_length: 12 }, apikey_id: 'ApiKey-0123', private_key_id: 'k1' });
  });
});

describe('final review I3: folded and raw removals together', () => {
  it('keeps both a raw-only removal and a folded-only removal, and names both', () => {
    const K = 'Qz7fakeKeyI3' + 'a1B2'.repeat(8);
    const V = 'Qz7fakePwI3both';
    const out = check(`apikey Ａ${K}\nｐａｓｓｗｏｒｄ: ${V}\nregion: eu-gb`);
    expect(K).toHaveLength(44);
    expect(out.text).not.toContain(K);
    expect(out.text).not.toContain(V);
    expect(out.text).toContain('eu-gb');
    expect(out.removed).toEqual(expect.arrayContaining(['ibm_api_key', 'password']));
  });
});

describe('final review I2: references and leak direction', () => {
  it('keeps Secret references, key paths and the IAM apikeys list', () => {
    const pod = { env: [{ name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } }], issuer: { privateKeySecretRef: { name: 'ca-key' } }, spec: { passwordSecretRef: { name: 'pw', key: 'pw' }, apiKeySecretRef: { name: 'k', key: 'k' } }, private_key_path: '/etc/ssl/key.pem', private_key_file: 'key.pem' };
    expect(json(JSON.stringify(pod))).toEqual(pod);
    const iam = { apikeys: [{ id: 'ApiKey-0123', name: 'build', created_at: '2026-01-01' }] };
    expect(json(JSON.stringify(iam))).toEqual(iam);
  });
  it('a name that ends in a strong word is always removed, whatever its first word', () => {
    for (const name of ['is_password', 'has_apikey', 'password_ref_password']) expect(check(`${name}: hunter2xyz`).text, name).not.toContain('hunter2xyz');
    expect(check('has_private_key: true').text).toBe('has_private_key: true');
  });
});

describe('final review follow-up: nested heads, folding and marker text', () => {
  const V = 'Qz7fakePwNest1';
  it('a --from-literal head inside an unquoted value is examined on its own', () => {
    for (const s of [`kubectl create secret generic db --from-literal=a=x--from-literal=password=${V}`, `a=x-password=${V}`]) expect(check(s).text, s).not.toContain(V);
    expect(pastedSecret(`kubectl create secret generic db --from-literal=a=x--from-literal=password=${V}`, [])).toBe('secret_value');
  });
  it('full-width secret names are removed; full-width punctuation in ordinary output is kept', () => {
    for (const s of [`ｐａｓｓｗｏｒｄ=${V}`, `{"ｐａｓｓｗｏｒｄ":"${V}"}`, `x ｐａｓｓｗｏｒｄ: ${V}`]) expect(check(s).text, s).not.toContain(V);
    for (const s of ['name： vpc［1］ ＂x＂', '{"note":"｛a：1｝"}', 'region＝eu-gb']) {
      const out = check(s).text;
      expect(out.replace(/\s/g, ''), s).toBe(s.replace(/\s/g, ''));
    }
  });
  it('marker text in the output cannot hide a real removal', () => {
    const fake = '[removed: may hold a secret] [redacted] '.repeat(50);
    expect(check(`${fake}\nｐａｓｓｗｏｒｄ: ${V}`).text).not.toContain(V);
    expect(check(`${fake}\npassword: ${V}`).text).not.toContain(V);
  });
});

describe('final review round 3: hidden heads, marker prefixes and full-width separators', () => {
  const V = 'Qz7fakePwRound3';
  it('pastedSecret sees a head inside a secret-named value that is not credential-shaped', () => {
    for (const m of [`password=$x--from-literal=password=${V}`, `password=short;x password=${V}`, `token=\${a}password=${V}`, `password=$abcDB_PASSWORD=${V}`]) expect(pastedSecret(m, []), m).toBe('secret_value');
  });
  it('a value that only starts with the marker text does not hide a later pair', () => {
    for (const s of [`password=[removed: may hold a secret]x password=${V}`, `password=[removed:x password=${V}`, `--from-literal=password=[removed:x --from-literal=password=${V}`, `password=[redacted]x;password=${V}`]) expect(check(s).text, s).not.toContain(V);
    expect(check(`x password=${REMOVED} region=eu`).text).toBe(`x password=${REMOVED} region=eu`);
  });
  it('full-width separators and quotes next to a secret name are seen; other full-width punctuation is unchanged', () => {
    for (const s of [`ｐａｓｓｗｏｒｄ＝${V}`, `"password"：${V}`, `password＝＂${V}＂`, `password　：　${V}`, `{\n  "ｐassword"： "${V}",\n  "region": "eu"\n}`]) {
      const out = check(s).text;
      expect(out, s).not.toContain(V);
    }
    for (const s of ['name＝ vpc［1］ ＂x＂', 'note： ＂hello＂， world', 'ＡＢＣ　corp＝1']) expect(check(s).text, s).toBe(s);
  });
  it('the returned text keeps the original characters around a removal', () => {
    const out = check(`region: eu\nｐａｓｓｗｏｒｄ＝${V}\nzone：Ａ`).text;
    expect(out).not.toContain(V);
    expect(out).toContain('zone：Ａ');
    expect(out).toContain('region: eu');
  });
  it('1 MB inputs stay fast', () => {
    for (const frag of ['password=$', 'password=$a', 'ｐ＝\n', 'ａ：＂', 'password=[removed:', '--from-literal=password=[removed:']) {
      expectLinear((n) => check(repeatTo(frag, n)), 250_000, `check ${JSON.stringify(frag)}`);
      expectLinear((n) => pastedSecret(repeatTo(frag, n), []), 250_000, `pastedSecret ${JSON.stringify(frag)}`);
    }
  }, 120_000);
});

describe('final review round 3: mixed-script names in chat and output', () => {
  const V = 'Qz7fakePwMixedOut';
  it('pastedSecret refuses a look-alike or mixed-script name, and passes one-script names', () => {
    for (const m of [`passw\u0585rd=${V}`, `p\u0430ssword=${V}`, `\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44=${V}`, `pass\u200bword=${V}`]) expect(pastedSecret(m, []), m).toBe('secret_value');
    for (const m of ['Z\u00fcrich: dc-london-01', '\u043f\u0430\u0440\u043e\u043b\u044c=\u0434\u043b\u0438\u043d\u043d\u043e\u0435-\u0437\u043d\u0430\u0447\u0435\u043d\u0438\u0435']) expect(pastedSecret(m, []), m).toBeNull();
  });
  it('output with a look-alike or mixed-script name loses the value; one-script text is unchanged', () => {
    for (const s of [`passw\u0585rd=${V}`, `p\u0430ssword: ${V}`, `{\n  "p\u0430ssword": "${V}",\n  "region": "eu"\n}`, `pass\u200bword=${V}`]) expect(check(s).text, s).not.toContain(V);
    for (const s of ['Z\u00fcrich: dc-london-01', '\u043f\u0430\u0440\u043e\u043b\u044c=\u0434\u043b\u0438\u043d\u043d\u043e\u0435-\u0437\u043d\u0430\u0447\u0435\u043d\u0438\u0435']) expect(check(s).text, s).toBe(s);
  });
  it('a marker-text prefix mid-line does not hide a later pair', () => {
    for (const s of [`x password=[removed: may hold a secret]x password=${V}`, `x --from-literal=password=[removed:x --from-literal=password=${V}`, `x password=[removed:x-password=${V}`, `x --from-literal=password=[removed:x--from-literal=password=${V}`, `x password=[redacted]-password=${V}`]) expect(check(s).text, s).not.toContain(V);
  });
});

describe('final review round 4: folded removals at their real place, with multi-line context', () => {
  const V = 'Qz7fakePwRound4';
  it('a look-alike secret pair after an earlier harmless pair on the same line is removed, and the harmless pair kept', () => {
    for (const s of [`a=b pаssword=${V}`, `Zürich: dc1 ｐａｓｓｗｏｒｄ＝${V}`]) {
      const out = check(s).text;
      expect(out, s).not.toContain(V);
      expect(out).toContain(s.slice(0, 4));
    }
  });
  it('NFKC-equivalent separators (small colon, small equals) are seen', () => {
    for (const s of [`pаssword﹕${V}`, `ｐａｓｓｗｏｒｄ﹦${V}`, `region=eu pаssword﹦${V}`]) expect(check(s).text, s).not.toContain(V);
  });
  it('a secret as the first token of a line is removed with the whole line', () => {
    const out = check(`Bearer　${'Ab1x'.repeat(10)}\nregion: eu`).text;
    expect(out).not.toContain('Ab1xAb1x');
    expect(out).toContain('region: eu');
  });
  it('multi-line context: a name/value pair, a block under a look-alike key, a block scalar', () => {
    for (const s of [
      `env:\n- name: pаssword\n  value: ${V}\n- name: region\n  value: eu`,
      `pаssword:\n  line1: ${V}\n  line2: ${V}b\nregion: eu`,
      `ｐａｓｓｗｏｒｄ: |\n  ${V}\n  more-${V}\nregion: eu`,
    ]) {
      const out = check(s).text;
      expect(out, s).not.toContain(V);
      expect(out, s).toContain('region');
    }
  });
  it('ordinary multi-line accented and full-width text is unchanged', () => {
    const s = 'Zürich: dc-london-01\nCafé: nouveau-site-01\nＡＢＣ: １２３\nnote： ＂hello＂';
    expect(check(s).text).toBe(s);
  });
  it('1 MB of folded lines stays fast', () => {
    for (const frag of ['pаssword: x\n', 'Zürich: dc\n', 'ｐ﹕\n', 'aօ=abcdefgh\n']) {
      expectLinear((n) => check(repeatTo(frag, n)), 250_000, JSON.stringify(frag));
    }
  }, 120_000);
});
