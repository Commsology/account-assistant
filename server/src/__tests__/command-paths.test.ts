import { describe, expect, it, vi } from 'vitest';
import {
  checkPath,
  isSecretPath,
  looksLikePath,
  namedFilesFrom,
  SECRET_PATHS,
  type PathContext,
} from '../command/paths.js';
import { expectLinear } from './timing.js';

// A busy machine makes every spawn and every timed run slow, so no test in this file may rely on the 5 s default.
vi.setConfig({ testTimeout: 120_000 });

const HOME = '/h';
const WORK = '/h/.aa/work/c1';
const ctx = (named: string[] = []): PathContext => ({ workDir: WORK, home: HOME, named });
const outcome = (raw: string, mode: 'read' | 'write', named: string[] = []) =>
  checkPath(raw, ctx(named), mode).outcome;

describe('checkPath: the brief table', () => {
  it.each(['out.json', './sub/x.json', '/h/.aa/work/c1/out.json'])(
    'write %s inside the work folder is ok',
    (raw) => {
      const r = checkPath(raw, ctx(), 'write');
      expect(r.outcome).toBe('ok');
      expect(r.abs.startsWith(WORK + '/')).toBe(true);
    },
  );

  it.each(['../x', '/etc/passwd', '~/notes.txt'])(
    'read %s outside the work folder, not named, is a card',
    (raw) => {
      const r = checkPath(raw, ctx(), 'read');
      expect(r.outcome).toBe('card');
      expect(r.reason).toMatch(/outside the work folder/i);
    },
  );

  it.each(['/h/Downloads/inv.csv', '~/Downloads/inv.csv'])('read %s when named is ok', (raw) => {
    const r = checkPath(raw, ctx(['/h/Downloads/inv.csv']), 'read');
    expect(r).toEqual({
      outcome: 'ok',
      abs: '/h/Downloads/inv.csv',
      paths: ['/h/Downloads/inv.csv'],
      holdsSecrets: false,
      reason: expect.stringMatching(/named/i),
    });
  });

  it('write to a named file outside the work folder is a card', () => {
    const r = checkPath('/h/Downloads/inv.csv', ctx(['/h/Downloads/inv.csv']), 'write');
    expect(r.outcome).toBe('card');
    expect(r.reason).toMatch(/writ/i);
  });

  it('a named private key is still refused', () => {
    const r = checkPath('~/.ssh/id_ed25519', ctx(['/h/.ssh/id_ed25519']), 'read');
    expect(r.outcome).toBe('refused');
    expect(r.reason).toMatch(/secret/i);
  });

  it('a named public key is ok', () => {
    expect(outcome('~/.ssh/id_ed25519.pub', 'read', ['/h/.ssh/id_ed25519.pub'])).toBe('ok');
  });

  it.each(['.env', 'cfg/.env.prod'])('%s is refused even in the work folder', (raw) => {
    expect(outcome(raw, 'read')).toBe('refused');
    expect(outcome(raw, 'write')).toBe('refused');
  });

  it.each([
    '~/.bluemix/config.json',
    '~/.aa/sessions/c1/config.json',
    '~/.kube/config',
    '~/.zsh_history',
    '~/.bash_history',
    '~/.netrc',
    '~/.docker/config.json',
    '~/.npmrc',
    '/proc/1/environ',
    'x.pem',
    'x.key',
  ])('%s is refused, even when named', (raw) => {
    const abs = raw.startsWith('~/')
      ? HOME + raw.slice(1)
      : raw.startsWith('/')
        ? raw
        : `${WORK}/${raw}`;
    expect(outcome(raw, 'read', [abs])).toBe('refused');
    expect(outcome(raw, 'write', [abs])).toBe('refused');
  });
});

describe('checkPath: three outcomes, each with a plain reason', () => {
  it('every outcome carries a non-empty reason and the resolved path', () => {
    for (const [raw, mode] of [
      ['out.json', 'write'],
      ['/etc/hosts', 'read'],
      ['.env', 'read'],
    ] as const) {
      const r = checkPath(raw, ctx(), mode);
      expect(r.reason.length).toBeGreaterThan(10);
      expect(r.abs.startsWith('/')).toBe(true);
    }
  });

  it('refused reasons do not repeat the path', () => {
    expect(checkPath('~/.ssh/id_rsa', ctx(), 'read').reason).not.toContain('id_rsa');
  });

  it('/dev/null is ok by name for both modes', () => {
    expect(outcome('/dev/null', 'write')).toBe('ok');
    expect(outcome('/dev/null', 'read')).toBe('ok');
    expect(outcome('/dev/zero', 'write')).toBe('card');
  });

  it('reads inside the work folder are ok', () => {
    expect(outcome('vpcs.json', 'read')).toBe('ok');
    expect(outcome('.', 'read')).toBe('ok');
  });

  it('a write outside the work folder that is not a secret is a card, never refused', () => {
    for (const raw of ['/etc/hosts', '/tmp/aa-test', '~/x.json', '../c2/out.json', '~/Documents']) {
      expect(outcome(raw, 'write')).toBe('card');
    }
  });
});

describe('checkPath: adversarial forms', () => {
  it('.. segments are resolved before any rule', () => {
    expect(outcome('sub/../../c2/x', 'write')).toBe('card');
    expect(outcome('sub/../x', 'write')).toBe('ok');
    expect(outcome('../../../.ssh/id_rsa', 'read')).toBe('refused');
    expect(outcome('~/../h/.ssh/id_rsa', 'read')).toBe('refused');
    expect(outcome('/h/.aa/work/c1/../../sessions/c1/x', 'read')).toBe('refused');
    expect(outcome('~/.ssh/id_rsa.pub/../id_rsa', 'read', ['/h/.ssh/id_rsa'])).toBe('refused');
  });

  it('a sibling folder whose name starts with the work folder name is outside it', () => {
    expect(outcome('/h/.aa/work/c10/x', 'write')).toBe('card');
    expect(outcome('/h/.aa/work/c1x', 'write')).toBe('card');
  });

  it('// and trailing slashes do not change the verdict', () => {
    expect(outcome('//h//.ssh//id_rsa', 'read')).toBe('refused');
    expect(outcome('~/.ssh/id_rsa/', 'read')).toBe('refused');
    expect(outcome('~//.aa/sessions/', 'read')).toBe('refused'); // inside the app home
    expect(outcome('/h/.aa/work/c1//sub//x.json', 'write')).toBe('ok');
  });

  it('case does not hide a secret (macOS file systems ignore case)', () => {
    for (const raw of [
      '~/.SSH/ID_ED25519',
      '~/.Bluemix/Config.json',
      '.ENV',
      'Cfg/.Env.Prod',
      'X.PEM',
      'x.Key',
      '~/.ZSH_HISTORY',
      '/H/.ssh/id_rsa',
      '~/.AA/Sessions/c1/x',
      '/PROC/1/ENVIRON',
    ]) {
      expect([raw, outcome(raw, 'read')]).toEqual([raw, 'refused']);
    }
    expect(outcome('~/.SSH/ID_ED25519.PUB', 'read', ['/h/.SSH/ID_ED25519.PUB'])).toBe('ok');
  });

  it('case does not make a path count as inside the work folder or as named', () => {
    expect(outcome('/h/.aa/WORK/c1/x', 'write')).toBe('card'); // the work folder in another case: not secret, not ok
    expect(outcome('/H/Downloads/inv.csv', 'read', ['/h/Downloads/inv.csv'])).toBe('card');
  });

  it('unicode normal forms and look-alike case folds do not hide a secret', () => {
    const nfdHome = '/Users/José';
    const nfcHome = '/Users/José';
    const c: PathContext = { workDir: `${nfcHome}/.aa/work/c1`, home: nfcHome, named: [] };
    expect(checkPath(`${nfdHome}/.ssh/id_rsa`, c, 'read').outcome).toBe('refused');
    expect(checkPath('~/.ſsh/id_rsa', c, 'read').outcome).toBe('refused'); // long s folds to s
    expect(checkPath('．env', c, 'read').outcome).toBe('refused'); // fullwidth full stop
    expect(isSecretPath('/h/.ssh/id_rsa', '/h')).toBe(true);
  });

  it('a home path written in another normal form is still inside the work folder', () => {
    const c: PathContext = { workDir: '/Users/José/.aa/work/c1', home: '/Users/José', named: [] };
    expect(checkPath('/Users/José/.aa/work/c1/out.json', c, 'write').outcome).toBe('ok');
  });

  it('paths with spaces work', () => {
    expect(outcome('My File.json', 'write')).toBe('ok');
    expect(outcome('/tmp/My File.json', 'read', ['/tmp/My File.json'])).toBe('ok');
    expect(outcome('~/my keys/.env', 'read')).toBe('refused');
  });

  it('@/ and @~ forms are checked as the file after the @, and as the literal word', () => {
    expect(outcome('@~/.ssh/id_rsa', 'read')).toBe('refused');
    expect(outcome('@/h/.ssh/id_rsa', 'read')).toBe('refused');
    expect(outcome('@~/Downloads/inv.csv', 'read', ['/h/Downloads/inv.csv'])).toBe('ok');
    expect(outcome('@/etc/hosts', 'read')).toBe('card');
    expect(outcome('@/h/.aa/work/c1/body.json', 'read')).toBe('ok');
  });

  it('any @ word is also checked without the @, and abs is the file after the @', () => {
    expect(outcome('@../.env', 'read')).toBe('refused');
    expect(outcome('@./x.key', 'read')).toBe('refused');
    expect(outcome('@.env', 'read')).toBe('refused');
    const ok = checkPath('@/h/.aa/work/c1/body.json', ctx(), 'read');
    expect(ok).toMatchObject({ outcome: 'ok', abs: '/h/.aa/work/c1/body.json' });
    expect(ok.paths).toEqual([
      '/h/.aa/work/c1/@/h/.aa/work/c1/body.json',
      '/h/.aa/work/c1/body.json',
    ]);
    expect(checkPath('@/etc/hosts', ctx(), 'read')).toMatchObject({
      outcome: 'card',
      abs: '/etc/hosts',
    });
  });

  it('paths lists every distinct reading, so the runner can check each realpath', () => {
    expect(checkPath('out.json', ctx(), 'write').paths).toEqual([`${WORK}/out.json`]);
    expect(checkPath('a\\b', ctx(), 'write').paths).toEqual([`${WORK}/a\\b`, `${WORK}/a/b`]);
    // Both readings are refused: cfg/.env as a dotenv file, and cfg\\.env as a *.env key file (issue 218).
    expect(checkPath('cfg\\.env', ctx(), 'read').outcome).toBe('refused');
    expect(checkPath('cfg\\.env', ctx(), 'read').paths).toEqual([`${WORK}/cfg\\.env`, `${WORK}/cfg/.env`]);
  });

  it('~ is expanded only as a whole first segment', () => {
    expect(checkPath('~', ctx(), 'read')).toMatchObject({ outcome: 'card', abs: '/h' });
    expect(checkPath('~/', ctx(), 'read')).toMatchObject({ outcome: 'card', abs: '/h' });
    expect(checkPath('~root/x', ctx(), 'write')).toMatchObject({
      outcome: 'ok',
      abs: `${WORK}/~root/x`,
    });
    expect(checkPath('./~/x', ctx(), 'write')).toMatchObject({ outcome: 'ok', abs: `${WORK}/~/x` });
  });

  it('backslashes are checked both as text and as separators; the stricter wins', () => {
    expect(outcome('..\\..\\..\\..\\x', 'write')).toBe('card');
    expect(outcome('..\\..\\x', 'write')).toBe('refused'); // lands in the app home
    expect(outcome('cfg\\.env', 'read')).toBe('refused');
    expect(outcome('~\\.ssh\\id_rsa', 'read')).toBe('refused');
    expect(checkPath('a\\b.json', ctx(), 'write')).toMatchObject({
      outcome: 'ok',
      abs: `${WORK}/a\\b.json`,
    });
  });

  it('a control character makes a card', () => {
    expect(outcome('out\u0000.json', 'write')).toBe('card');
    expect(outcome('out\n.json', 'write')).toBe('card');
  });

  it('a very long path is handled quickly and still checked', () => {
    const long = 'a/'.repeat(50_000) + '.env';
    // Linear time: 4 times the path takes about 4 times as long (a quadratic check would take about 16 times).
    expectLinear((n) => outcome('a/'.repeat(n) + '.env', 'read'), 12_500, 'long path');
    expectLinear((n) => outcome('/h/.' + 'a'.repeat(n), 'read'), 50_000, 'long dot name');
    expect(outcome(long, 'read')).toBe('refused');
    expect(outcome('/'.repeat(100_000) + 'x' + '/x'.repeat(50_000), 'read')).toBe('card');
    expect(outcome('a/'.repeat(50_000) + 'b', 'write')).toBe('ok');
    expect(outcome('/h/.' + 'a'.repeat(200_000), 'read')).toBe('card');
    expect(outcome('/h/.' + 'a'.repeat(200_000) + '_history', 'read')).toBe('refused');
  });

  it('the work folder is ok but the rest of the app home is secret', () => {
    expect(outcome('/h/.aa/work/c1/x', 'read')).toBe('ok');
    expect(outcome('/h/.aa/config.json', 'read')).toBe('refused');
    expect(outcome('/h/.aa/work/c2/x', 'read')).toBe('card');
  });

  it('without appHome, the app home is the folder that holds work/', () => {
    const c: PathContext = { workDir: '/data/aa/work/c1', home: HOME, named: [] };
    expect(checkPath('/data/aa/sessions/c1/config.json', c, 'read').outcome).toBe('refused');
    expect(checkPath('/data/aa/work/c1/out.json', c, 'write').outcome).toBe('ok');
    const odd: PathContext = { workDir: '/tmp/w1', home: HOME, named: [] };
    expect(checkPath('/tmp/other.json', odd, 'read').outcome).toBe('card');
    expect(checkPath('/etc/hosts', odd, 'read').outcome).toBe('card');
  });

  it('an app home set elsewhere is secret too', () => {
    const c: PathContext = {
      workDir: '/data/aa/work/c1',
      home: HOME,
      named: [],
      appHome: '/data/aa',
    };
    expect(checkPath('/data/aa/sessions/c1/config.json', c, 'read').outcome).toBe('refused');
    expect(checkPath('/data/aa/work/c1/out.json', c, 'write').outcome).toBe('ok');
    expect(checkPath('~/.aa/sessions/c1/x', c, 'read').outcome).toBe('refused');
  });
});

describe('folders that hold secrets', () => {
  it.each([
    '~',
    '~/',
    '/',
    '/h',
    '~/.aa',
    '~/.ssh',
    '~/.SSH',
    '~/.ssh/',
    '~/.bluemix',
    '~/.kube',
    '/proc',
    '/etc',
  ])('%s holds secrets, so reading it is a card even when named', (raw) => {
    const r = checkPath(
      raw,
      ctx([HOME, '/', '/h/.ssh', '/h/.SSH', '/h/.aa', '/proc', '/etc']),
      'read',
    );
    expect(r.holdsSecrets).toBe(true);
    expect(r.outcome).toBe('card');
    expect(r.reason).toMatch(/holds secret/i);
  });

  it('the app sessions folder is itself secret and holds secrets', () => {
    expect(checkPath('~/.aa/sessions', ctx(), 'read')).toMatchObject({
      outcome: 'refused',
      holdsSecrets: true,
    });
  });

  it.each([
    '~/Downloads',
    '/tmp',
    '/h/.aa/work/c1',
    '/h/.aa/work',
    '/etc/hosts',
    'out.json',
    '/h/Downloads/inv.csv',
  ])('%s does not hold secrets', (raw) => {
    expect(checkPath(raw, ctx(['/h/Downloads/inv.csv']), 'read').holdsSecrets).toBe(false);
  });

  it('the work folder and a named file keep their ok outcome', () => {
    expect(checkPath('.', ctx(), 'read')).toMatchObject({ outcome: 'ok', holdsSecrets: false });
    expect(checkPath('~/Downloads/inv.csv', ctx(['/h/Downloads/inv.csv']), 'read').outcome).toBe(
      'ok',
    );
  });

  it('any reading that holds secrets sets the flag', () => {
    expect(checkPath('@~/.ssh', ctx(), 'read').holdsSecrets).toBe(true);
    expect(checkPath('~\\.ssh', ctx(), 'read').holdsSecrets).toBe(true);
  });
});

describe('fix round 1', () => {
  it('mixed-case patterns match (the pattern is folded too)', () => {
    expect(outcome('~/Library/Keychains/login.keychain-db', 'read')).toBe('refused');
    expect(outcome('/h/library/keychains/login.keychain-db', 'read')).toBe('refused');
    expect(namedFilesFrom(['see ~/Library/Keychains/login.keychain-db'], HOME, () => true)).toEqual(
      [],
    );
  });

  it('every SECRET_PATHS entry matches at least one sample path', () => {
    for (const p of SECRET_PATHS) {
      const sample = p
        .replace(/^~\//, '/h/')
        .replace(/\*\*\//g, 'x/')
        .replace(/\*\*$/, 'x')
        .replace(/\*/g, 'x');
      expect([p, isSecretPath(sample, HOME)]).toEqual([p, true]);
    }
  });

  it.each([
    'main.tfstate',
    'sub/terraform.tfstate.backup',
    'prod.tfvars',
    'x.tfvars.json',
    'apikey.json',
    'apikey-prod.json',
    'cert.p12',
    'cert.pfx',
    'store.jks',
    'my.keystore',
    'putty.ppk',
  ])('%s is a secret anywhere, even in the work folder', (raw) => {
    expect(outcome(raw, 'read')).toBe('refused');
    expect(outcome(raw, 'write')).toBe('refused');
    expect(outcome(`/srv/${raw}`, 'read')).toBe('refused');
  });

  it.each([
    '~/.vault-token',
    '~/.cf/config.json',
    '~/.config/rclone/rclone.conf',
    '~/.s3cfg',
    '~/.boto',
    '~/.oci/config',
    '~/.config/git/credentials',
    '~/.docker/contexts/meta/x/meta.json',
    '~/.pgpass',
    '~/.my.cnf',
    '~/.local/share/fish/fish_history',
    '~/.claude/.credentials.json',
    '~/Library/Application Support/Google/Chrome/Default/Cookies',
    '~/Library/Application Support/Firefox/Profiles/a/logins.json',
    '~/Library/Application Support/Microsoft Edge/Default/Login Data',
    '~/Library/Application Support/BraveSoftware/Brave-Browser/Default/Cookies',
    '~/Library/Cookies/Cookies.binarycookies',
    '~/Library/Safari/History.db',
    '~/.config/google-chrome/Default/Cookies',
    '~/.mozilla/firefox/a/logins.json',
    '~/.yarnrc.yml',
    '~/.cargo/credentials.toml',
    '~/.cargo/credentials',
    '~/.gem/credentials',
    '~/.m2/settings.xml',
    '~/.gradle/gradle.properties',
    '~/.config/pip/pip.conf',
    '~/.pip/pip.conf',
    '~/.password-store/x.gpg',
    '~/.config/op/config',
    '/Library/Keychains/System.keychain',
  ])('%s is a credential store', (raw) => {
    expect(outcome(raw, 'read')).toBe('refused');
  });

  it('text after the first = and after an embedded @ is checked too', () => {
    expect(outcome('f=@/h/.bluemix/config.json', 'read')).toBe('refused');
    expect(outcome('--config=/h/.kube/config', 'read')).toBe('refused');
    expect(outcome('--kubeconfig=~/.kube/config', 'read')).toBe('refused');
    expect(outcome('data@~/.ssh/id_rsa', 'read')).toBe('refused');
    expect(outcome('--output=json', 'write')).toBe('ok');
    expect(outcome('--out=/etc/x', 'write')).toBe('card');
  });

  it('/dev/fd and /proc/self/fd stay cards', () => {
    expect(outcome('/dev/fd/3', 'read')).toBe('card');
    expect(outcome('/dev/fd/1', 'write')).toBe('card');
    expect(outcome('/proc/self/fd/0', 'read')).toBe('card');
  });
});

describe('fix round 2: readings are bounded', () => {
  it.each([
    ['a=', 'a='],
    ['@', '@'],
    ['a@', 'a@'],
    ['=@\\', '=@\\'],
  ])('an 8,000-character %s word is checked in linear time', (_n, piece) => {
    const word = piece.repeat(Math.ceil(8000 / piece.length));
    // 4 times the word takes about 4 times as long, not 16 times (the 50 ms limit this replaces depended on the machine).
    expectLinear((len) => checkPath(piece.repeat(Math.ceil(len / piece.length)), ctx(), 'read'), 8000, piece);
    const r = checkPath(word, ctx(), 'read');
    expect(r.outcome).toBe('refused'); // more than 32 = or @ characters cannot be checked, so refused
  });

  it('readings come from the original word only', () => {
    expect(checkPath('a=b=c', ctx(), 'write').paths).toEqual([
      `${WORK}/a=b=c`,
      `${WORK}/b=c`,
      `${WORK}/c`,
    ]);
    expect(checkPath('f=@/h/.bluemix/config.json', ctx(), 'read').outcome).toBe('refused');
    expect(checkPath('--data=@~/.ssh/id_rsa', ctx(), 'read').outcome).toBe('refused');
    expect(checkPath('--x=a\\.env', ctx(), 'read').outcome).toBe('refused');
  });
});

describe('fix round 3: a reading after every = and @', () => {
  it.each([
    'a@b=@~/.ssh/id_rsa',
    '--form=a@b=@~/.ssh/id_rsa',
    'x=y=z=~/.bluemix/config.json',
    'a=@=@~/.kube/config',
    '=~/.ssh/config',
    '=/h/.aws/credentials',
    'a@b=@~/.bluemix/config.json',
    '--form=a@b=@~/.bluemix/config.json',
  ])('%s is refused', (w) => {
    expect(outcome(w, 'read')).toBe('refused');
  });

  it('a word with more than 32 = or @ characters is refused with a plain reason', () => {
    const r = checkPath('a' + '@'.repeat(33), ctx(), 'write');
    expect(r.outcome).toBe('refused');
    expect(outcome('a='.repeat(33) + '~/.bluemix/config.json', 'read')).toBe('refused');
    expect(r.reason).toMatch(/too many/i);
    expect(outcome('a' + '@'.repeat(32), 'write')).toBe('ok');
    expect(outcome('a=b'.repeat(33) + '/.env', 'read')).toBe('refused'); // the word itself is still checked
  });

  it('backslashes count toward the cap', () => {
    const word = 'a=@\\'.repeat(2000);
    expectLinear((n) => checkPath('a=@\\'.repeat(n), ctx(), 'read'), 2000, 'backslashes');
    expect(checkPath(word, ctx(), 'read').outcome).toBe('refused');
    expect(outcome('a' + '\\'.repeat(33), 'write')).toBe('refused');
  });

  it.each([
    '~/.config/BraveSoftware/Brave-Browser/Default/Cookies',
    '~/.config/microsoft-edge/Default/Cookies',
    '~/.config/chromium/Default/Cookies',
    '~/Library/Application Support/Arc/User Data/Default/Cookies',
    '~/.tsh/keys/x',
    '~/.config/hub',
    '~/.config/glab-cli/config.yml',
    '~/.local/share/keyrings/login.keyring',
    '~/.config/ibmcloud/config.json',
  ])('%s is a credential store', (raw) => {
    expect(outcome(raw, 'read')).toBe('refused');
  });

  it('a long word with up to 32 = or @ characters is checked in linear time', () => {
    const wordOf = (n: number) => ('x'.repeat(n) + '=').repeat(32) + '~/.ssh/id_rsa';
    expectLinear((n) => outcome(wordOf(n), 'read'), 240, 'long word');
    expect(outcome(wordOf(240), 'read')).toBe('refused');
  });
});

describe('isSecretPath and SECRET_PATHS', () => {
  it('the list holds the brief entries', () => {
    for (const p of [
      '~/.ssh/**',
      '~/.bluemix/**',
      '~/.aa/**',
      '~/.kube/**',
      '/**/.*_history',
      '~/.netrc',
      '~/.docker/config.json',
      '~/.npmrc',
      '/proc/*/environ',
      '/**/*.pem',
      '/**/*.key',
      '/**/.env*',
    ]) {
      expect(SECRET_PATHS).toContain(p);
    }
  });

  it.each([
    '/h/.ssh/id_rsa',
    '/h/.ssh/config',
    '/h/.ssh/keys/deploy',
    '/h/.bluemix/plugins/x/config.json',
    '/h/.kube/cache/x',
    '/h/.aa/sessions/c1/.bluemix/config.json',
    '/h/.aa/secret.key',
    '/srv/app/.env',
    '/srv/app/.envrc',
    '/h/.python_history',
    '/proc/self/environ',
    '/proc/1/task/2/environ',
    '/etc/shadow',
    '/h/.git-credentials',
    '/h/.config/gh/hosts.yml',
    '/h/.terraform.d/credentials.tfrc.json',
    '/h/.aws/credentials',
    '/private/etc/shadow',
    '/private/etc/master.passwd',
    '/h/.aa/work/c1/copy/id_rsa',
    '/tmp/id_ed25519',
  ])('%s is secret', (p) => {
    expect(isSecretPath(p, HOME)).toBe(true);
  });

  it.each([
    '/h/.ssh/id_rsa.pub',
    '/h/.ssh',
    '/h/.bluemix',
    '/h/.aa/work/c1/out.json',
    '/h/.aa/work',
    '/h/notes.txt',
    '/etc/passwd',
    '/etc/hosts',
    '/h/environment.txt',
    '/h/x.keys',
    '/dev/null',
    '/tmp/id_rsa.pub',
  ])('%s is not secret', (p) => {
    expect(isSecretPath(p, HOME)).toBe(false);
  });
});

describe('namedFilesFrom', () => {
  const yes = () => true;

  it('finds plain and quoted paths (brief)', () => {
    expect(
      namedFilesFrom(['look at ~/Downloads/inv.csv and "/tmp/My File.json"'], HOME, yes),
    ).toEqual(['/h/Downloads/inv.csv', '/tmp/My File.json']);
  });

  it('never returns a secret path', () => {
    const msgs = [
      'read ~/.ssh/id_rsa, ~/.SSH/ID_RSA, /h/app/.env and ~/.aa/sessions/c1/x',
      'and ~/.ssh/id_rsa.pub',
    ];
    expect(namedFilesFrom(msgs, HOME, yes)).toEqual(['/h/.ssh/id_rsa.pub']);
  });

  it('drops paths that the check says are missing, and asks with the expanded path', () => {
    const asked: string[] = [];
    const exists = (p: string) => (asked.push(p), p === '/h/a.csv');
    expect(namedFilesFrom(['~/a.csv ~/b.csv'], HOME, exists)).toEqual(['/h/a.csv']);
    expect(asked).toContain('/h/b.csv');
  });

  it('strips trailing punctuation, brackets and quotes; dedupes across messages', () => {
    const msgs = [
      'Use (~/a.csv), then /tmp/b.json.',
      "and '~/c d.txt' or `/tmp/e.txt`!",
      'again ~/a.csv',
    ];
    expect(namedFilesFrom(msgs, HOME, yes)).toEqual([
      '/h/a.csv',
      '/tmp/b.json',
      '/h/c d.txt',
      '/tmp/e.txt',
    ]);
  });

  it('ignores URLs, relative words, ~user forms and the bare home', () => {
    const msgs = [
      'see https://cloud.ibm.com/docs/x and file:///etc/hosts, x/y.csv, ./z.csv, ~bob/k and ~ and ~/',
    ];
    expect(namedFilesFrom(msgs, HOME, yes)).toEqual([]);
  });

  it('resolves .. inside a named path before the secret check', () => {
    expect(namedFilesFrom(['/tmp/../h/.ssh/id_rsa and /tmp/x/../y.csv'], HOME, yes)).toEqual([
      '/tmp/y.csv',
    ]);
  });

  it('a named file then reads as ok through checkPath', () => {
    const named = namedFilesFrom(['open "~/My Docs/inv.csv"'], HOME, yes);
    expect(checkPath('~/My Docs/inv.csv', ctx(named), 'read').outcome).toBe('ok');
  });
});

describe('looksLikePath', () => {
  it.each([
    '/x',
    '~/x',
    '~',
    '../x',
    './x',
    '@~/k',
    '@/k',
    'a/../b',
    '..',
    'a\\..\\b',
    '@../x',
    '@./x',
  ])('%s is a path', (w) => {
    expect(looksLikePath(w)).toBe(true);
  });

  it.each([
    'https://a/b',
    's/a/b/',
    'r010-abc',
    'file:///etc/passwd',
    'ssh://h/../x',
    'out.json',
    '@x',
    '...',
    '.',
  ])('%s is not a path', (w) => {
    expect(looksLikePath(w)).toBe(false);
  });
});
