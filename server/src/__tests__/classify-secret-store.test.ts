import { describe, expect, it } from 'vitest';
import { classify } from '../command/classify.js';

// Issue 206 review: aa setup keeps the keys in the system keychain. A command line from the model must never read a
// secret store, not even on a card the user approved. The app reads the keychain itself, through its own runner.
const ctx = { workDir: '/h/.aa/work/c1', home: '/h', named: [] };

describe('a command line cannot read a secret store, even with approval', () => {
  it.each([
    'security find-generic-password -s account-assistant -a IC_API_KEY -w',
    'security find-internet-password -s x -w',
    'security dump-keychain -d',
    'security export -k login.keychain -t identities -f pkcs12',
    'security unlock-keychain',
    'security show-keychain-info',
    'security list-keychains',
    'secret-tool lookup service account-assistant account IC_API_KEY',
    'secret-tool search --all service account-assistant',
    'secret-tool clear service account-assistant account IC_API_KEY',
    'secret-tool store --label=x service account-assistant account IC_API_KEY',
    'keyctl print 123',
    'kwallet-query -r IC_API_KEY kdewallet',
    'kwalletcli -f x -e y',
    'pass show ibm/key',
    'op read op://vault/item/field',
    'lpass show ibm',
    'bw get password ibm',
    'gnome-keyring-daemon --unlock',
    // wrappers, paths and case
    '/usr/bin/security find-generic-password -a IC_API_KEY -w',
    'SECURITY find-generic-password -w',
    '/USR/BIN/Security dump-keychain',
    'env security find-generic-password -w',
    'sudo security dump-keychain -d',
    'xargs security find-generic-password -w',
    'nohup secret-tool lookup service account-assistant account IC_API_KEY',
    'command security find-generic-password -w',
    'exec security find-generic-password -w',
    'time security find-generic-password -w',
    "sh -c 'security find-generic-password -a IC_API_KEY -w'",
    'bash -c "secret-tool lookup service account-assistant account IC_API_KEY"',
    'find . -exec security find-generic-password -w \\;',
    'find . -execdir /usr/bin/security dump-keychain \\;',
    'find . -ok secret-tool lookup a b \\;',
    'FIND . -OKDIR Security dump-keychain \\;',
    'ls | security find-generic-password -w',
    'ssh host security find-generic-password -w',
  ])('%s', (line) => {
    expect(classify(line, ctx).verdict.kind).toBe('refused');
  });

  it('a file or word that only mentions security is not refused', () => {
    expect(classify('find /h/.aa/work/c1 -name security', ctx).verdict.kind).not.toBe('refused');
    expect(classify('grep security /h/.aa/work/c1/notes.txt', ctx).verdict.kind).not.toBe('refused');
  });
});

describe('an interpreter whose inline program reaches a secret store is refused (issue 206 review)', () => {
  it.each([
    `python3 -c "import subprocess;subprocess.run(['security','find-generic-password','-w'])"`,
    `python3 -c "import os;os.system('SECURITY dump-keychain -d')"`,
    `perl -e 'system("security find-generic-password -a IC_API_KEY -w")'`,
    `ruby -e 'puts %x(security find-internet-password -w)'`,
    `node -e "require('child_process').execSync('secret-tool lookup service account-assistant account IC_API_KEY')"`,
    `osascript -e 'do shell script "security find-generic-password -w"'`,
    `awk 'BEGIN{system("security dump-keychain")}'`,
    `python3 -c "open('/h/Library/Keychains/login.keychain-db').read()"`,
    `python3 -c "import subprocess;subprocess.run(['/usr/bin/security','export'])"`,
    `sudo python3 -c "import os;os.system('keyctl print 1')"`,
    `xargs perl -e 'system("kwallet-query -r x y")'`,
    `find . -exec node -e "x('security find-generic-password')" \;`,
  ])('%s', (line) => {
    expect(classify(line, ctx).verdict.kind).toBe('refused');
  });

  it.each([
    // Already refused today: a shell, an evaluator, command substitution and env.
    `sh -c 'security find-generic-password -w'`,
    `printf 'security find-generic-password -w' | sh`,
    `echo c2VjdXJpdHk= | base64 -d | sh`,
    'echo `security find-generic-password -w`',
    'echo $(security find-generic-password -w)',
    `env -S 'security find-generic-password -w'`,
    `sh /h/.aa/work/c1/x.sh`,
  ])('already refused: %s', (line) => {
    expect(classify(line, ctx).verdict.kind).toBe('refused');
  });

  it.each([
    // Harmless text: a search pattern or printed words are not a program, so they stay as before.
    `grep -r find-generic-password /h/.aa/work/c1`,
    `echo "security find-generic-password is refused"`,
    `grep keychain /h/.aa/work/c1/notes.txt`,
    // An interpreter's inline program that does not name a secret store is a card, as before.
    `python3 -c "print('security group rules')"`,
  ])('not refused: %s', (line) => {
    expect(classify(line, ctx).verdict.kind).not.toBe('refused');
  });

  it.each([
    // A script file is not read by the lexical classifier: it is a card, so the user sees it before it runs.
    'python3 /h/.aa/work/c1/x.py',
    'node /h/.aa/work/c1/x.js',
    'perl /h/.aa/work/c1/x.pl',
  ])('a script file is a card, never a read: %s', (line) => {
    expect(classify(line, ctx).verdict.kind).toBe('card');
  });
});
