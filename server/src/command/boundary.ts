// Issue 275: the runtime boundary around a line the user approved. The classifier refuses lines that name the keychain,
// but a word check cannot see a script file or text built while the program runs. So every stage of an approved line
// runs inside a boundary that has no way to the user's keychain, and if the boundary cannot be set up the line does
// not run (fail closed). Spec: docs/superpowers/specs/2026-12-05-approved-commands-keychain-boundary.md.
//
// macOS: sandbox-exec with an inline profile. Reads of keychain items go through the Security server; the profile
// denies that service and the other keychain services, the keychain files, Apple Events and Launch Services (each of
// which would let the program ask an unsandboxed program to read for it), connections to this computer (the sandbox's
// `localhost` also matches 0.0.0.0 and every address the Mac owns, such as its Wi-Fi and VPN addresses) and all IPv6
// connections (an IPv4-mapped IPv6 address such as ::ffff:127.0.0.1 is not matched by the localhost rule), unix sockets
// outside the session home, and writes outside the work folder and the session home (so nothing is left to run later).
// Linux: new user, mount and process namespaces (unshare) in which the user's runtime folder, which holds the session
// bus the secret service answers on, and the keyring folders are covered by empty folders; the program then runs with
// every capability dropped (setpriv), so it cannot uncover them.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

export type Boundary = { wrap(argv: string[]): string[] } | { refused: string };

export type BoundaryHost = {
  platform: NodeJS.Platform;
  /** The user's real home folder (never a session's HOME): its keychain folders are the ones to hide. */
  userHome: string;
  uid: number;
  exists(file: string): boolean;
  /** Runs argv with no shell and returns its exit code. */
  run(argv: string[]): number;
  realpath(p: string): string;
};

/** The folders an approved line may write in: its work folder and its write session's home (which holds its tmp). */
export type BoundaryDirs = { workDir: string; sessionHome: string };

export const MAC_PROFILE = `(version 1)
(allow default)
(deny mach-lookup
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.securityd")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.secd")
  (global-name "com.apple.security.agent")
  (global-name "com.apple.security.agent.login")
  (global-name "com.apple.security.authhost")
  (global-name "com.apple.securityd.general")
  (global-name "com.apple.securityd.ckks")
  (global-name "com.apple.securityd.systemkeychain")
  (global-name "com.apple.security.KeychainStasher")
  (global-name "com.apple.security.authtrampoline")
  (global-name "com.apple.security.octagon")
  (global-name "com.apple.AuthenticationServices.AutoFill")
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name "com.apple.lsd.mapdb"))
(deny appleevent-send)
(deny file-write*)
(allow file-write*
  (subpath (param "WORK_DIR"))
  (subpath (param "SESSION_HOME"))
  (subpath "/dev"))
(deny file-read* file-write* (regex #"/Library/Keychains(/|$)"))
(deny network-outbound (remote ip4 "localhost:*") (remote ip6 "*:*"))
(deny network-outbound (remote unix-socket))
(allow network-outbound
  (remote unix-socket (subpath (param "SESSION_HOME")))
  (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`;

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const UNSHARE = '/usr/bin/unshare';
const SETPRIV = '/usr/bin/setpriv';
const TRUE = '/usr/bin/true';

// Arguments: the folders to hide, `--`, the folders to keep writable, `--`, the program. In order:
// 1. an empty folder is mounted over each folder to hide that exists;
// 2. each writable folder is bound onto itself, so it is a mount of its own;
// 3. every other mount (except /proc, /sys and /dev) is made read-only, keeping the flags the kernel locks on a mount
//    copied from the parent namespace (a remount that drops one is refused);
// 4. the program runs with every capability dropped and no way to gain one, so it cannot undo any of this.
// Any step that fails stops the line before the program starts. Helpers are called by full path with a fixed PATH;
// the folders and the program are arguments, never part of this text. A mount point with a space in its name is
// written escaped in /proc/self/mounts, so its remount fails and the line does not run.
const LINUX_SCRIPT = `for d; do [ "$d" = -- ] && break; if [ -d "$d" ]; then PATH=/usr/bin:/bin /usr/bin/mount -t tmpfs -o mode=700 tmpfs "$d" || exit 125; fi; shift; done; shift
W="|"
for d; do [ "$d" = -- ] && break; PATH=/usr/bin:/bin /usr/bin/mount --bind "$d" "$d" || exit 125; W="$W$d|"; shift; done; shift
M=$(PATH=/usr/bin:/bin /usr/bin/cat /proc/self/mounts) || exit 125
while read -r _ m _ o _; do
  case "$m" in /proc|/proc/*|/sys|/sys/*|/dev|/dev/*) continue;; esac
  case "$W" in *"|$m|"*) continue;; esac
  f=; IFS=,; for x in $o; do case "$x" in nosuid|nodev|noexec|noatime|nodiratime|relatime|strictatime) f="$f,$x";; esac; done; unset IFS
  PATH=/usr/bin:/bin /usr/bin/mount -o "remount,bind,ro$f" "$m" || exit 125
done <<MOUNTS
$M
MOUNTS
exec ${SETPRIV} --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- "$@"`;

const refused = (why: string): Boundary => ({
  refused: `${why} Commands you approve run only inside a boundary that keeps them away from your keychain, so the command did not run.`,
});

const realHost = (): BoundaryHost => ({
  platform: process.platform,
  userHome: os.userInfo().homedir,
  uid: process.getuid?.() ?? -1,
  exists: (f) => fs.existsSync(f),
  run: (argv) => {
    const r = spawnSync(argv[0], argv.slice(1), { stdio: 'ignore', timeout: 10_000, env: { PATH: '/usr/bin:/bin' } });
    return r.error ? -1 : (r.status ?? -1);
  },
  realpath: (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  },
});

/** The boundary for an approved line on this computer, or the reason it cannot be set up. */
export function keychainBoundary(dirs: BoundaryDirs, over: Partial<BoundaryHost> = {}): Boundary {
  const h = { ...realHost(), ...over };
  let wrap: (argv: string[]) => string[];
  if (h.platform === 'darwin') {
    if (!h.exists(SANDBOX_EXEC)) return refused('This Mac has no sandbox-exec.');
    // The sandbox matches real paths (/var is /private/var), so the folders are given as their realpaths.
    const params = [
      '-D', `WORK_DIR=${h.realpath(dirs.workDir)}`,
      '-D', `SESSION_HOME=${h.realpath(dirs.sessionHome)}`,
    ];
    wrap = (argv) => [SANDBOX_EXEC, '-p', MAC_PROFILE, ...params, ...argv];
  } else if (h.platform === 'linux') {
    if (!h.exists(UNSHARE) || !h.exists(SETPRIV)) return refused('This computer has no unshare or setpriv program (util-linux).');
    const hide = [`/run/user/${h.uid}`, `${h.userHome}/.local/share/keyrings`, `${h.userHome}/.local/share/kwalletd`];
    // A process namespace with its own /proc, so /proc/<pid>/root of a process outside cannot reach the hidden bus.
    const writable = [h.realpath(dirs.workDir), h.realpath(dirs.sessionHome)];
    wrap = (argv) => [UNSHARE, '--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc', '--', '/bin/sh', '-c', LINUX_SCRIPT, 'sh', ...hide, '--', ...writable, '--', ...argv];
  } else {
    return refused('This system has no supported boundary.');
  }
  if (h.run(wrap([TRUE])) !== 0) {
    return refused(
      h.platform === 'linux'
        ? 'The boundary could not be set up on this computer. The usual cause is that unprivileged user namespaces are turned off (Ubuntu 24.04 turns them off by default through AppArmor); docs/install.md says how to allow them.'
        : 'The boundary could not be set up on this computer.',
    );
  }
  return { wrap };
}
