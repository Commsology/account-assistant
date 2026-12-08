// The command table for run_command (plan 8, spec 6.3). Data only: classify.ts applies it.
//
// A line is a read only when every word matches this table. Anything the table does not know is a card. Only three
// things are refused (owner principle): reading a secret, sending the user's token outside IBM Cloud, and shell
// features the parser cannot sort (including a pipe or argument into a shell or evaluator). A mistake here can add an
// extra card; it must never let a change run without approval.

// In a path: any further positional words (IDs, names) may follow.
export const ANY = '*';

export type IbmcloudPlugin = {
  paths: string[][];
  // Flags refused on any command of the plugin, read or not (they print a secret).
  refusedFlags?: string[];
  // Paths whose plain text output shows name/value secrets: a read with --output json, otherwise refused.
  jsonOnly?: string[][];
  // Paths whose options are listed exactly. Such a line is a read only when every word after the path is one of the
  // listed long options with its value (`--name value` or `--name=value`), each at most once, and every required one
  // is given. Anything else on the line makes it a card.
  exact?: { path: string[]; options: Record<string, ExactOption> }[];
};

// One listed option: `values` limits the value (compared without case); without it any value that is not an option
// is allowed.
export type ExactOption = { values?: readonly string[]; required?: true };

// The 25 words that mark a change. Used to keep the read list honest (a test checks every `is` entry).
export const CHANGE_WORDS: readonly string[] = [
  'create', 'update', 'delete', 'release', 'reserve', 'start', 'stop', 'reboot', 'attach', 'detach', 'add',
  'remove', 'rm', 'set', 'unset', 'replace', 'reload', 'apply', 'destroy', 'import', 'export', 'move', 'cancel',
  'restore', 'rename',
];

// A card deletes when any word, split at every character that is not a letter or digit, is one of these. `-delete`
// (find) splits to `delete`. Cancel is here because `ibmcloud sl vs cancel` deletes a server.
export const DELETE_WORDS: readonly string[] = [
  'delete', 'rm', 'release', 'remove', 'destroy', 'purge', 'rmdir', 'unlink', 'shred', 'uninstall', 'prune',
  'terminate', 'cancel', 'rmi', 'wipe', 'erase', 'drop', 'truncate', 'del',
];

// Short aliases of `ibmcloud is` commands whose long name deletes (`ibmcloud is help`, plugin 17.4.0). They hold no
// delete word, so a stage that uses one under the is plugin is marked a delete by name (issue 224).
export const IS_DELETE_ALIASES: readonly string[] = [
  'bakpd', 'bakp-pd', 'bmd', 'bm-nacd', 'bm-nicd', 'bm-nic-ipd', 'cl-netd', 'cl-net-intfd', 'cl-net-subd',
  'cl-net-sub-ripd', 'dhd', 'dhgd', 'egd', 'eg-rsrc-bindd', 'ipd', 'fld', 'iked', 'img-d', 'img-exjobd', 'in-cnad',
  'ind', 'igd', 'iglbd', 'igmad', 'igmd', 'igmpd', 'igmbrd', 'igmbrsd', 'ins-nacd', 'in-nicd', 'in-nic-ipd', 'itd',
  'ipsecd', 'keyd', 'lbd', 'lb-ld', 'lb-lpd', 'lb-lprd', 'lb-pd', 'lb-pmd', 'nwacld', 'nwacl-ruled', 'pgd',
  'ppsg-apd', 'ppsgd', 'pbard', 'pubgwd', 'resd', 'sgd', 'sg-ruled', 'sg-td', 'shrabd', 'shrd', 'shrmtd', 'shrsnpd',
  'snapshot-cld', 'snapshotcgd', 'snapshotd', 'subnetd', 'subnet-ipd', 'vnid', 'vni-fipd', 'vold', 'voljobcancel',
  'voljobd', 'vpc-addrd', 'vpcd', 'vpc-dnsrbd', 'vpc-rtbld', 'vpc-rtbl-rtd', 'vpn-acd', 'vpn-cnd', 'vpn-lcd',
  'vpn-pcd', 'vpnd', 'vpn-svctd', 'vpn-svd', 'vpn-svrtd',
];

// `ibmcloud is` reads: list forms and get forms from `ibmcloud is help` (plugin 17.4.0), with no verb suffix. Left
// out: *-initialization-values (refused), consoles, image-export-jobs, vpn-server-client-configuration (a client
// certificate) and vpn-gateway-connection(s), whose output holds the pre-shared key.
const IS_READS = [
  'backup-policies', 'backup-policy', 'backup-policy-job', 'backup-policy-jobs', 'backup-policy-plan',
  'backup-policy-plans', 'bare-metal-server', 'bare-metal-server-capacities', 'bare-metal-server-disk',
  'bare-metal-server-disks', 'bare-metal-server-network-attachment', 'bare-metal-server-network-attachments',
  'bare-metal-server-network-interface', 'bare-metal-server-network-interface-floating-ip',
  'bare-metal-server-network-interface-floating-ips', 'bare-metal-server-network-interface-reserved-ip',
  'bare-metal-server-network-interface-reserved-ips', 'bare-metal-server-network-interfaces',
  'bare-metal-server-profile', 'bare-metal-server-profiles', 'bare-metal-servers', 'catalog-image-offering',
  'catalog-image-offerings', 'cluster-network', 'cluster-network-interface', 'cluster-network-interfaces',
  'cluster-network-profile', 'cluster-network-profiles', 'cluster-network-subnet',
  'cluster-network-subnet-reserved-ip', 'cluster-network-subnet-reserved-ips', 'cluster-network-subnets',
  'cluster-networks', 'dedicated-host', 'dedicated-host-disk', 'dedicated-host-disks', 'dedicated-host-group',
  'dedicated-host-groups', 'dedicated-host-profile', 'dedicated-host-profiles', 'dedicated-hosts',
  'endpoint-gateway', 'endpoint-gateway-resource-binding', 'endpoint-gateway-resource-bindings',
  'endpoint-gateway-targets', 'endpoint-gateways', 'floating-ip', 'floating-ips', 'flow-log', 'flow-logs',
  'ike-policies', 'ike-policy', 'ike-policy-connections', 'image', 'image-bare-metal-server-profiles',
  'image-instance-profiles', 'images', 'instance', 'instance-cluster-network-attachment',
  'instance-cluster-network-attachments', 'instance-disk', 'instance-disks', 'instance-group',
  'instance-group-manager', 'instance-group-manager-action', 'instance-group-manager-actions',
  'instance-group-manager-policies', 'instance-group-manager-policy', 'instance-group-managers',
  'instance-group-membership', 'instance-group-memberships', 'instance-groups', 'instance-network-attachment',
  'instance-network-attachments', 'instance-network-interface', 'instance-network-interface-floating-ip',
  'instance-network-interface-floating-ips', 'instance-network-interface-reserved-ip',
  'instance-network-interface-reserved-ips', 'instance-network-interfaces', 'instance-profile', 'instance-profiles',
  'instance-software-attachment', 'instance-software-attachments', 'instance-template', 'instance-templates',
  'instance-volume-attachment', 'instance-volume-attachments', 'instances', 'ipsec-policies', 'ipsec-policy',
  'ipsec-policy-connections', 'key', 'keys', 'load-balancer', 'load-balancer-listener',
  'load-balancer-listener-policies', 'load-balancer-listener-policy', 'load-balancer-listener-policy-rule',
  'load-balancer-listener-policy-rules', 'load-balancer-listeners', 'load-balancer-pool',
  'load-balancer-pool-member', 'load-balancer-pool-members', 'load-balancer-pools', 'load-balancer-statistics',
  'load-balancers', 'network-acl', 'network-acl-rule', 'network-acl-rules', 'network-acls', 'operating-system',
  'operating-systems', 'placement-group', 'placement-groups', 'private-path-service-gateway',
  'private-path-service-gateway-account-policies', 'private-path-service-gateway-account-policy',
  'private-path-service-gateway-endpoint-gateway-binding', 'private-path-service-gateway-endpoint-gateway-bindings',
  'private-path-service-gateways', 'public-address-range', 'public-address-ranges', 'public-gateway',
  'public-gateways', 'region', 'regions', 'reservation', 'reservations', 'security-group', 'security-group-rule',
  'security-group-rules', 'security-group-target', 'security-group-targets', 'security-groups', 'share',
  'share-accessor-binding', 'share-accessor-bindings', 'share-mount-target', 'share-mount-targets', 'share-profile',
  'share-profiles', 'share-snapshot', 'share-snapshots', 'shares', 'snapshot', 'snapshot-clone', 'snapshot-clones',
  'snapshot-consistency-group', 'snapshot-consistency-groups', 'snapshot-instance-profiles',
  'snapshot-software-attachment', 'snapshot-software-attachments', 'snapshots', 'subnet', 'subnet-network-acl',
  'subnet-public-gateway', 'subnet-reserved-ip', 'subnet-reserved-ips', 'subnet-routing-table', 'subnets',
  'virtual-network-interface', 'virtual-network-interface-floating-ip', 'virtual-network-interface-floating-ips',
  'virtual-network-interface-reserved-ip', 'virtual-network-interface-reserved-ips', 'virtual-network-interfaces',
  'volume', 'volume-instance-profiles', 'volume-job', 'volume-jobs', 'volume-profile', 'volume-profiles',
  'volume-software-attachment', 'volume-software-attachments', 'volumes', 'vpc', 'vpc-address-prefix',
  'vpc-address-prefixes', 'vpc-default-routing-table', 'vpc-default-security-group', 'vpc-dns-resolution-binding',
  'vpc-dns-resolution-bindings', 'vpc-routing-table', 'vpc-routing-table-route', 'vpc-routing-table-routes',
  'vpc-routing-tables', 'vpcs', 'vpn-gateway', 'vpn-gateway-advertised-cidrs', 'vpn-gateway-member',
  'vpn-gateway-members', 'vpn-gateways', 'vpn-server', 'vpn-server-client', 'vpn-server-clients', 'vpn-server-route',
  'vpn-server-routes', 'vpn-servers', 'zone', 'zones',
];

// `ibmcloud oc` and `ibmcloud ks` are one plugin (container-service). A path without ANY takes no positional word,
// so a group word can never be followed by a hidden verb.
const CLUSTER_READS: string[][] = [
  ['cluster', 'ls'], ['cluster', 'get', ANY], ['cluster', 'config'], ['cluster', 'health', 'issues'],
  ['cluster', 'addon', 'ls'], ['cluster', 'addon', 'versions'], ['cluster', 'master', 'status'],
  ['worker', 'ls'], ['worker', 'get', ANY], ['worker-pool', 'ls'], ['worker-pool', 'get', ANY],
  ['zone', 'ls'], ['ingress', 'status-report', 'get'], ['ingress', 'alb', 'ls'], ['ingress', 'alb', 'get'],
  ['nlb-dns', 'ls'], ['versions'], ['flavors'], ['flavor', 'ls'], ['locations'], ['subnets'], ['vlan', 'ls'],
  ['vpc', 'ls'], ['quota', 'ls'], ['api-key', 'info'], ['infra-permissions', 'get'], ['messages'],
  ['addon-versions'],
  // The short list forms `ibmcloud ks help` gives for cluster ls, worker ls, worker-pool ls and zone ls.
  ['clusters'], ['workers'], ['worker-pools'], ['zones'],
];

const ATRACKER_JSON: ExactOption = { values: ['json'] };

export const IBMCLOUD_READS: Record<string, IbmcloudPlugin> = {
  '': { paths: [['target'], ['regions'], ['plugin', 'list'], ['version']] },
  is: { paths: IS_READS.map((n) => [n, ANY]) },
  resource: {
    paths: [
      ['groups'], ['group', ANY], ['service-instances'], ['service-instance', ANY], ['service-keys', ANY],
      ['service-aliases'], ['reclamations'], ['reclamation', ANY], ['tags'],
      ['search', ANY],
    ],
  },
  iam: {
    paths: [
      ['api-keys'], ['api-key', ANY], ['service-ids'], ['service-id', ANY], ['service-api-keys', ANY],
      ['service-api-key', ANY], ['access-groups'], ['access-group', ANY], ['access-group-users', ANY],
      ['access-group-policies', ANY], ['access-group-service-ids', ANY], ['user-policies', ANY],
      ['service-policies', ANY], ['roles'], ['trusted-profiles'], ['trusted-profile', ANY],
      ['account-settings'], ['authorization-policies'], ['authorization-policy', ANY],
    ],
  },
  oc: { paths: CLUSTER_READS },
  ks: { paths: CLUSTER_READS },
  ce: {
    paths: [
      ['project', 'list'], ['project', 'get'], ['project', 'current'], ['app', 'list'], ['job', 'list'],
      ['jobrun', 'list'], ['function', 'list'], ['build', 'list'], ['build', 'get'], ['buildrun', 'list'],
      ['buildrun', 'get'], ['secret', 'list'], ['configmap', 'list'], ['domainmapping', 'list'],
      ['revision', 'list'], ['app', 'logs'], ['app', 'events'],
    ],
    jsonOnly: [
      ['app', 'get'], ['application', 'get'], ['job', 'get'], ['jobrun', 'get'], ['jr', 'get'],
      ['function', 'get'], ['fn', 'get'],
    ],
  },
  sm: {
    paths: [
      ['secrets'], ['secret-groups'], ['secret-group'], ['secret-metadata'], ['secret-versions'],
      ['secret-version-metadata'], ['secret-locks'], ['secret-tasks'],
    ],
  },
  schematics: {
    paths: [['workspace', 'list'], ['workspace', 'ls'], ['job', 'list'], ['version']],
    jsonOnly: [['workspace', 'get'], ['ws', 'get']],
  },
  tg: {
    paths: [
      ['gateways'], ['gateway', ANY], ['connections', ANY], ['connection', ANY], ['locations'],
      ['location', ANY], ['route-reports', ANY], ['route-report', ANY],
    ],
  },
  dl: {
    paths: [['gateways'], ['gateway', ANY], ['locations'], ['ports'], ['port', ANY], ['offering-speeds', ANY]],
  },
  cr: {
    paths: [
      ['namespaces'], ['namespace-list'], ['images'], ['image-list'], ['image-inspect', ANY], ['quota'],
      ['region'], ['plan'], ['tokens'],
    ],
  },
  cos: {
    paths: [
      ['buckets'], ['list-buckets'], ['objects'], ['list-objects'], ['bucket-head'], ['object-head'],
      ['bucket-location-get'],
      // Read by the delete checks (issue 224): whether Object Lock retention protects a bucket.
      ['object-lock-configuration-get'],
    ],
  },
  sl: {
    paths: [
      ['vs', 'list'], ['vs', 'detail', ANY], ['hw', 'list'], ['hw', 'detail', ANY], ['hardware', 'list'],
      ['hardware', 'detail', ANY], ['block', 'volume-list'],
      ['file', 'volume-list'], ['vlan', 'list'], ['subnet', 'list'], ['image', 'list'], ['sshkey', 'list'],
    ],
    // --passwords shows server passwords; --keys shows a user's API key.
    refusedFlags: ['--passwords', '--keys'],
  },
  catalog: { paths: [['search', ANY], ['service', ANY], ['service-marketplace'], ['locations']] },
  account: { paths: [['show'], ['list'], ['users']] },
  // A project configuration's inputs can hold secret values (limits review L7).
  project: { paths: [['list'], ['get'], ['configs']], jsonOnly: [['config']] },
  cdb: { paths: [['deployments'], ['deployment-groups', ANY]] },
  // `kp instance` is a group (policies, policy-update), so only its read leaf is listed.
  kp: { paths: [['keys'], ['instance', 'policies', ANY]] },
  // Activity Tracker Event Routing, from `ibmcloud atracker <group> <cmd> -h` (plugin 0.10.6). JSON is the only output
  // format the plugin offers. Left out: create, update, rm and validate (validate calls the destination service).
  atracker: {
    paths: [],
    exact: [
      { path: ['route', 'ls'], options: { '--output': ATRACKER_JSON } },
      { path: ['route', 'get'], options: { '--route': { required: true }, '--output': ATRACKER_JSON } },
      { path: ['target', 'ls'], options: { '--output': ATRACKER_JSON } },
      { path: ['target', 'get'], options: { '--target': { required: true }, '--output': ATRACKER_JSON } },
      { path: ['setting', 'get'], options: { '--output': ATRACKER_JSON } },
    ],
  },
};

// Plugin names as typed, mapped to their table key.
export const IBMCLOUD_ALIASES: Record<string, string> = {
  'container-service': 'ks', 'kubernetes-service': 'ks', cs: 'ks', 'code-engine': 'ce',
  'secrets-manager': 'sm', sch: 'schematics', 'vpc-infrastructure': 'is', 'infrastructure-service': 'is',
  'cloud-databases': 'cdb', 'key-protect': 'kp', 'tg-cli': 'tg', 'dl-cli': 'dl', 'container-registry': 'cr',
  'cloud-object-storage': 'cos',
};

// Commands that print a secret (spec 6.4, decision 10), matched on the first words after the plugin key (`oc` is
// matched as `ks`). Refused whatever their flags.
export const IBMCLOUD_REFUSED: string[][] = [
  ['resource', 'service-key'], ['resource', 'service-key-create'], ['iam', 'oauth-tokens'],
  ['iam', 'api-key-create'], ['iam', 'service-api-key-create'], ['sm', 'secret'], ['sm', 'secret-by-name'],
  ['sm', 'secret-version'], ['sm', 'configuration'], ['ce', 'secret', 'get'], ['cdb', 'deployment-connections'],
  ['schematics', 'state', 'pull'], ['schematics', 'output'], ['schematics', 'workspace', 'output'],
  ['is', 'instance-initialization-values'], ['is', 'bare-metal-server-initialization-values'],
  ['cos', 'object-get'], ['cos', 'get-object'], ['cos', 'download'], ['cos', 'object-download'],
  ['cr', 'token-get'], ['sl', 'vs', 'credentials'], ['sl', 'hw', 'credentials'], ['kp', 'key', 'show'],
  // Aliases from `--help`: cdb cxn, is in-init and bm-init, schematics ws, sl hardware.
  ['cdb', 'cxn'], ['is', 'in-init'], ['is', 'bm-init'], ['schematics', 'ws', 'output'], ['sl', 'hardware', 'credentials'],
];

// Refused on every ibmcloud command: it fetches admin certificates. ibmcloud uses Go flag parsing, which accepts one
// or two dashes and `=value`, so flags are compared without them (classify.ts).
export const GLOBAL_REFUSED_FLAGS: readonly string[] = ['--admin'];

// `ibmcloud oc|ks cluster config`: these flags print or save the cluster's credentials.
export const CLUSTER_CONFIG_REFUSED_FLAGS: readonly string[] = ['--admin', '--output', '--yaml', '--network'];

// oc and kubectl.
export const KUBE_READ_VERBS: readonly string[] = [
  'get', 'describe', 'logs', 'top', 'explain', 'api-resources', 'api-versions', 'whoami', 'version', 'cluster-info',
];
export const KUBE_CONFIG_READS: readonly string[] = ['current-context', 'get-contexts'];
// Kube options that take a value. Their values are not resource names. Any other option is read as a flag, so a
// value after it is checked as a resource name too (stricter).
export const KUBE_VALUE_FLAGS: readonly string[] = [
  '-n', '--namespace', '--context', '--cluster', '--user', '-o', '--output', '-l', '--selector', '--field-selector',
  '-c', '--container', '--tail', '--since', '--since-time', '--sort-by', '-L', '--label-columns', '--template',
  '--chunk-size', '--limit-bytes', '--request-timeout', '--max-log-requests', '--pod-running-timeout',
  '--tls-server-name', '--as-uid', '--subresource', '--api-group',
];
// Kube options with no value that keep a read a read. Any other option is a card.
export const KUBE_BOOL_FLAGS: readonly string[] = [
  '-A', '--all-namespaces', '--no-headers', '--show-labels', '--show-kind', '--ignore-not-found',
  '--show-managed-fields', '--timestamps', '-p', '--previous', '--all-containers', '--prefix', '--containers',
  '--use-protocol-buffers', '--sum', '--recursive', '--namespaced', '--cached', '--server-print',
  '--allow-missing-template-keys', '-h', '--help', '--show-console', '--show-server', '--show-context', '--short',
  '--client', '--ignore-errors',
];
export const KUBE_EXTRA_VALUE_FLAGS: readonly string[] = ['--verbs'];
// Kinds whose read shows a secret: refused for get and describe.
export const KUBE_SECRET_KINDS: readonly string[] = ['secret'];
// Kinds whose full output holds secret values: refused with -o or describe.
export const KUBE_SECRET_OUTPUT_KINDS: readonly string[] = ['configmap', 'cm', 'oauthclient'];

export const VIRTCTL_READS: readonly string[] = ['version', 'guestosinfo', 'fslist', 'userlist'];

export const TERRAFORM_READS: readonly string[] = ['version'];
// Only `terraform version` is a read: validate, fmt and show load code or settings from the work folder (ruling 1).
export const TERRAFORM_FLAGS: Record<string, readonly string[]> = { version: ['-json'] };

// How a tool's words are read. A word is a read only through these allow-lists: an option that is not listed makes
// the line a card. Long options must match exactly (GNU tools accept any unambiguous prefix, such as `--in-pl` for
// `--in-place`, so a prefix is never trusted). A short cluster such as `-rn` is allowed only if every letter is.
export type ToolSpec = {
  // 'all': every positional word is a file it reads. 'none': no word is a file. 'program': the first positional word
  // is a program or pattern (unless one of `programFlags` gave it) and the rest are files.
  files: 'all' | 'none' | 'program';
  flags?: string[]; // options with no value that keep the line a read
  value?: string[]; // options followed by a plain value
  fileRead?: string[]; // options followed by a file the tool reads
  fileWrite?: string[]; // options followed by a file or folder the tool writes
  programFlags?: string[]; // options followed by program text (sed -e, grep -e)
  card?: string[]; // options with no value that make the line a card
  cardValue?: string[]; // options followed by a value that make the line a card (sed -f, awk -f)
  follow?: string[]; // options that make the tool wait for more input forever
  writeArgs?: number[]; // positional file indexes the tool writes (uniq IN OUT)
  twoValues?: string[]; // options followed by two plain values (jq --arg NAME VALUE)
  nameThenFile?: string[]; // options followed by a name and a file the tool reads (jq --rawfile NAME FILE)
  digits?: boolean; // `-20` means a count (head, tail)
  noOptions?: boolean; // every word is text, never an option (echo, printf)
};

const GREP: ToolSpec = {
  files: 'program',
  flags: [
    '-i', '-v', '-c', '-l', '-L', '-n', '-h', '-H', '-o', '-q', '-s', '-w', '-x', '-E', '-F', '-G', '-P', '-r', '-R',
    '-a', '-I', '-z', '-b', '-T', '-U', '-y', '--ignore-case', '--invert-match', '--count', '--files-with-matches',
    '--files-without-match', '--line-number', '--no-filename', '--with-filename', '--only-matching', '--quiet',
    '--silent', '--no-messages', '--word-regexp', '--line-regexp', '--extended-regexp', '--fixed-strings',
    '--basic-regexp', '--perl-regexp', '--recursive', '--dereference-recursive', '--text', '--null', '--null-data',
    '--color', '--colour', '--byte-offset', '--initial-tab',
  ],
  programFlags: ['-e', '--regexp'],
  fileRead: ['-f', '--file', '--exclude-from'],
  value: [
    '-m', '--max-count', '-A', '--after-context', '-B', '--before-context', '-C', '--context', '--include',
    '--exclude', '--exclude-dir', '--label', '--binary-files', '-D', '--devices', '-d', '--directories',
    '--group-separator',
  ],
};

export const TEXT_TOOLS: Record<string, ToolSpec> = {
  cat: {
    files: 'all',
    flags: [
      '-n', '-b', '-s', '-v', '-e', '-t', '-A', '-E', '-T', '-u', '--number', '--number-nonblank', '--squeeze-blank',
      '--show-all', '--show-ends', '--show-tabs', '--show-nonprinting',
    ],
  },
  head: {
    files: 'all',
    flags: ['-q', '-v', '-z', '--quiet', '--silent', '--verbose', '--zero-terminated'],
    value: ['-n', '--lines', '-c', '--bytes'],
    digits: true,
  },
  tail: {
    files: 'all',
    flags: ['-q', '-v', '-r', '-z', '--quiet', '--silent', '--verbose', '--zero-terminated'],
    value: ['-n', '--lines', '-c', '--bytes', '-b'],
    follow: ['-f', '-F', '--follow', '--retry'],
    digits: true,
  },
  wc: {
    files: 'all',
    flags: ['-l', '-w', '-c', '-m', '-L', '--lines', '--words', '--bytes', '--chars', '--max-line-length'],
    fileRead: ['--files0-from'],
  },
  sort: {
    files: 'all',
    flags: [
      '-n', '-r', '-u', '-b', '-f', '-g', '-h', '-M', '-V', '-R', '-s', '-c', '-C', '-d', '-i', '-z',
      '--numeric-sort', '--reverse', '--unique', '--ignore-case', '--human-numeric-sort', '--version-sort',
      '--stable', '--check', '--general-numeric-sort', '--month-sort', '--ignore-leading-blanks',
      '--dictionary-order', '--random-sort', '--zero-terminated',
    ],
    value: ['-k', '--key', '-t', '--field-separator', '-S', '--buffer-size', '--parallel', '--batch-size'],
    fileRead: ['--files0-from', '--random-source'],
    fileWrite: ['-o', '--output', '-T', '--temporary-directory'],
    cardValue: ['--compress-program'],
  },
  uniq: {
    files: 'all',
    flags: ['-c', '-d', '-D', '-u', '-i', '-z', '--count', '--repeated', '--unique', '--ignore-case', '--zero-terminated'],
    value: ['-f', '--skip-fields', '-s', '--skip-chars', '-w', '--check-chars'],
    writeArgs: [1],
  },
  cut: {
    files: 'all',
    flags: ['-s', '-n', '-z', '--complement', '--only-delimited', '--zero-terminated'],
    value: ['-b', '--bytes', '-c', '--characters', '-d', '--delimiter', '-f', '--fields', '--output-delimiter'],
  },
  tr: { files: 'none', flags: ['-d', '-s', '-c', '-C', '-t', '--delete', '--squeeze-repeats', '--complement', '--truncate-set1'] },
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  sed: {
    files: 'program',
    flags: [
      '-n', '-E', '-r', '-s', '-u', '-z', '--quiet', '--silent', '--regexp-extended', '--separate', '--unbuffered',
      '--null-data', '--posix', '--debug', '--sandbox',
    ],
    programFlags: ['-e', '--expression'],
    value: ['-l', '--line-length'],
    card: ['-i', '-I', '--in-place'],
    cardValue: ['-f', '--file'],
  },
  awk: {
    files: 'program',
    value: ['-F', '--field-separator', '-v', '--assign'],
    cardValue: ['-f', '--file', '-e', '--source', '-i', '--include', '-l', '--load', '-E', '--exec'],
  },
  jq: {
    files: 'program',
    flags: [
      '-r', '-j', '-c', '-n', '-s', '-e', '-a', '-S', '-C', '-M', '-R', '--raw-output', '--join-output',
      '--compact-output', '--null-input', '--slurp', '--exit-status', '--ascii-output', '--sort-keys',
      '--color-output', '--monochrome-output', '--raw-input', '--tab', '--seq', '--stream', '--raw-output0', '--args',
      '--jsonargs', '--stream-errors',
    ],
    value: ['--indent'],
    twoValues: ['--arg', '--argjson'],
    nameThenFile: ['--slurpfile', '--rawfile'],
    cardValue: ['-f', '--from-file', '-L', '--library-path'],
  },
  yq: {
    files: 'program',
    flags: ['-r', '-e', '-n', '-N', '-M', '-C', '-P', '-j', '--null-input', '--exit-status', '--no-colors', '--colors', '--prettyPrint', '--no-doc'],
    value: ['-o', '--output-format', '-p', '--input-format', '-I', '--indent', '--front-matter'],
    card: ['-i', '--inplace'],
    cardValue: ['--from-file', '-s', '--split-exp'],
  },
  column: {
    files: 'all',
    flags: ['-t', '-x', '-n', '-e', '-J', '--table', '--fillrows', '--json'],
    value: ['-s', '--separator', '-c', '--output-width', '-o', '--output-separator', '-N', '--table-columns'],
  },
  nl: { files: 'all', value: ['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w'] },
  paste: { files: 'all', flags: ['-s', '-z', '--serial', '--zero-terminated'], value: ['-d', '--delimiters'] },
  fold: { files: 'all', flags: ['-b', '-s', '--bytes', '--spaces'], value: ['-w', '--width'] },
  date: {
    files: 'none',
    flags: ['-u', '-j', '-R', '-I', '--utc', '--universal', '--rfc-email', '--iso-8601', '--rfc-3339'],
    value: ['-d', '--date', '-v', '-z'],
    fileRead: ['-f', '--file', '-r', '--reference'],
    card: ['-s', '--set'],
  },
  echo: { files: 'none', noOptions: true },
  printf: { files: 'none', noOptions: true },
  diff: {
    files: 'all',
    flags: [
      '-u', '-c', '-q', '-s', '-i', '-w', '-b', '-B', '-a', '-r', '-N', '-y', '-e', '-n', '-t', '-T', '--brief',
      '--report-identical-files', '--ignore-case', '--ignore-all-space', '--ignore-space-change',
      '--ignore-blank-lines', '--text', '--recursive', '--new-file', '--side-by-side', '--expand-tabs',
      '--initial-tab', '--color', '--suppress-common-lines',
    ],
    value: [
      '-U', '--unified', '-C', '--context', '--label', '-x', '--exclude', '-I', '--ignore-matching-lines',
      '--line-format', '-W', '--width',
    ],
    fileRead: ['-X', '--exclude-from', '--to-file', '--from-file'],
  },
  comm: {
    files: 'all',
    flags: ['-1', '-2', '-3', '-i', '-z', '--check-order', '--nocheck-order', '--total', '--zero-terminated'],
    value: ['--output-delimiter'],
  },
  basename: { files: 'none', flags: ['-a', '-z', '--multiple', '--zero'], value: ['-s', '--suffix'] },
  dirname: { files: 'none', flags: ['-z', '--zero'] },
  find: { files: 'all' }, // its predicates are read by the find rule in classify.ts
  ls: {
    files: 'all',
    flags: [
      '-a', '-A', '-l', '-h', '-1', '-R', '-r', '-t', '-S', '-d', '-F', '-i', '-n', '-G', '-o', '-p', '-c', '-u',
      '-U', '-X', '-v', '-x', '-C', '-m', '-g', '-s', '-k', '-L', '-H', '-e', '-@', '-O', '--all', '--almost-all',
      '--human-readable', '--recursive', '--reverse', '--directory', '--classify', '--inode', '--numeric-uid-gid',
      '--color', '--full-time', '--group-directories-first', '--size', '--dereference',
    ],
    value: ['-I', '--ignore', '--hide', '-w', '--width', '--format', '--sort', '--time', '--time-style', '--block-size', '-T', '--tabsize'],
  },
  stat: {
    files: 'all',
    flags: ['-L', '-t', '-x', '-l', '-r', '-s', '-F', '-n', '-q', '--dereference', '--terse', '--file-system'],
    value: ['-c', '--format', '--printf', '-f'],
  },
  file: {
    files: 'all',
    flags: ['-b', '-i', '-L', '-h', '-z', '-k', '-N', '-0', '-r', '-E', '--brief', '--mime', '--mime-type', '--dereference', '--no-dereference', '--keep-going', '--uncompress'],
    value: ['-F', '--separator', '-P', '-e', '--exclude'],
    fileRead: ['-f', '--files-from', '-m', '--magic-file'],
  },
  tee: { files: 'all', flags: ['-a', '-i', '-p', '--append', '--ignore-interrupts'] }, // its arguments are files it writes
};

// find predicates and operators that keep a line a read. Anything else is a card (classify.ts).
export const FIND_FLAGS: readonly string[] = [
  '-print', '-print0', '-ls', '-prune', '-quit', '-depth', '-follow', '-mount', '-xdev', '-empty', '-true', '-false',
  '-readable', '-writable', '-executable', '-nouser', '-nogroup', '-a', '-o', '-and', '-or', '-not', '!', '(', ')',
  ',', '-noleaf', '-daystart', '-ignore_readdir_race', '-H', '-L', '-P',
];

// ssh remote reads (decision 9). The text tools are also allowed as remote commands, with remote paths checked
// against the remote secret list.
export const SSH_REMOTE_READS: readonly string[] = [
  'df', 'uptime', 'free', 'systemctl', 'journalctl', 'ip', 'cat', 'hostname', 'uname', 'lsblk', 'ps', 'ss', 'top',
];
// Remote read options, as allow-lists like the text tools. `ip` and `top` are matched word by word in classify.ts.
export const REMOTE_TOOLS: Record<string, ToolSpec> = {
  df: {
    files: 'none',
    flags: ['-h', '-H', '-k', '-m', '-T', '-i', '-l', '-a', '-P', '--human-readable', '--si', '--print-type', '--inodes', '--local', '--all', '--portability'],
    value: ['-t', '--type', '-x', '--exclude-type', '--output'],
  },
  uptime: { files: 'none', flags: ['-p', '-s', '--pretty', '--since'] },
  free: {
    files: 'none',
    flags: ['-h', '-m', '-g', '-k', '-b', '-t', '-w', '-l', '--human', '--mega', '--giga', '--kilo', '--bytes', '--total', '--wide', '--si'],
  },
  uname: {
    files: 'none',
    flags: ['-a', '-s', '-n', '-r', '-v', '-m', '-p', '-i', '-o', '--all', '--kernel-name', '--nodename', '--kernel-release', '--kernel-version', '--machine', '--processor', '--hardware-platform', '--operating-system'],
  },
  lsblk: {
    files: 'none',
    flags: ['-a', '-f', '-l', '-p', '-b', '-d', '-J', '-m', '-t', '-S', '-n', '--all', '--fs', '--list', '--paths', '--bytes', '--nodeps', '--json', '--perms', '--topology', '--scsi', '--noheadings'],
    value: ['-o', '--output'],
  },
  ss: {
    files: 'none',
    flags: ['-t', '-u', '-l', '-n', '-p', '-a', '-e', '-i', '-m', '-o', '-s', '-4', '-6', '-x', '-w', '-H', '-r', '-O', '--tcp', '--udp', '--listening', '--numeric', '--processes', '--all', '--extended', '--info', '--memory', '--options', '--summary', '--no-header', '--resolve', '--oneline', '--raw', '--unix'],
  },
  hostname: {
    files: 'none',
    flags: ['-f', '-i', '-I', '-s', '-d', '-A', '-a', '-y', '--fqdn', '--long', '--ip-address', '--all-ip-addresses', '--short', '--domain', '--all-fqdns', '--alias'],
  },
  ps: {
    files: 'none',
    flags: ['-e', '-f', '-A', '-a', '-l', '-F', '-x', '-w', '-H', '--forest', '--no-headers'],
    value: ['-u', '-U', '-o', '-p', '-C', '--sort', '-O', '--pid', '--user'],
  },
  systemctl: { files: 'none', flags: ['--no-pager', '-l', '--full', '-a', '--all', '-q', '--quiet'], value: ['-n', '--lines', '-o', '--output'] },
  journalctl: {
    files: 'none',
    flags: ['-k', '--dmesg', '--no-pager', '-r', '--reverse', '-x', '--catalog', '-q', '--quiet', '--utc', '--no-hostname', '-a', '--all', '-b', '--boot', '-e', '--pager-end', '--no-tail', '--list-boots'],
    value: ['-u', '--unit', '-n', '--lines', '--since', '-S', '--until', '-U', '-p', '--priority', '-o', '--output', '-g', '--grep', '-t', '--identifier', '--user-unit'],
    follow: ['-f', '--follow'],
  },
};
export const IP_FLAGS: readonly string[] = [
  '-4', '-6', '-br', '-brief', '-j', '-json', '-p', '-pretty', '-c', '-color', '-d', '-details', '-s', '-stats', '-o',
  '-oneline', '-h', '-human',
];
export const IP_OBJECTS: readonly string[] = ['addr', 'a', 'address', 'route', 'r', 'ro', 'link', 'l'];
export const IP_SHOW: readonly string[] = ['show', 'list', 'ls', 'lst', 'sh', 's'];

// Remote secrets on any Linux host, beyond the laptop secret list (which is applied with the remote home, /root, / and
// /home/<user> as homes). One source: folders whose whole content is secret, single secret files, and a few patterns.
// The file regexes and the folder list for recursive commands are both derived from it. Paths are compared without
// case; /var/run is read as /run (classify.ts).
const REMOTE_SECRET_DIRS: readonly string[] = [
  '/etc/kubernetes', '/var/lib/kubelet/pki', '/var/lib/kubelet/pods', '/proc', '/run/secrets', '/var/lib/cloud',
  '/run/containers', '/etc/pki/tls/private', '/var/lib/etcd', '/etc/networkmanager/system-connections',
  '/root/.docker', '/etc/sudoers.d',
];
const REMOTE_SECRET_FILES: readonly string[] = [
  '/var/lib/kubelet/kubeconfig', '/var/lib/kubelet/config.json', '/etc/containers/auth.json', '/etc/sudoers',
  '/etc/shadow', '/etc/gshadow',
];
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const SSH_REMOTE_SECRETS: readonly RegExp[] = [
  ...REMOTE_SECRET_DIRS.map((d) => new RegExp(`^${escapeRe(d)}(/|$)`, 'i')),
  ...REMOTE_SECRET_FILES.map((f) => new RegExp(`^${escapeRe(f)}$`, 'i')),
  /^\/etc\/ssh\/ssh_host_[^/]*_key$/i,
  /(^|\/)kubeconfig[^/]*$/i,
  /^\/run\/user\/[^/]+\/containers\/auth\.json$/i,
];
const parent = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
// A recursive command on any of these folders, on a folder above one, or (for the first group) on a folder inside
// one, is refused.
export const SSH_REMOTE_SECRET_FOLDERS: readonly string[] = [
  ...new Set([...REMOTE_SECRET_DIRS, ...REMOTE_SECRET_FILES.map(parent), '/etc/ssh', '/root', '/run/user', '/var/lib/kubelet']),
];
// Folders above home folders: a recursive command on them is refused, but one inside a user's own folder is not.
export const SSH_REMOTE_HOME_ROOTS: readonly string[] = ['/home', '/var/home'];

// ssh options. Each is an owner-principle decision (see the task 8 report).
export const SSH_VALUE_FLAGS: readonly string[] = ['-p', '-l', '-c', '-m', '-b', '-B', '-e', '-J', '-P'];
export const SSH_BOOL_FLAGS: readonly string[] = [
  '-4', '-6', '-q', '-v', '-C', '-T', '-t', '-x', '-n', '-k', '-a', '-y', '-g', '-V',
];
export const SSH_TUNNEL_FLAGS: readonly string[] = ['-L', '-R', '-D', '-W', '-w'];
export const SSH_SECRET_FLAGS: readonly string[] = ['-A', '-K'];
export const SSH_CARD_FLAGS: readonly string[] = ['-N', '-f', '-M', '-X', '-Y', '-s', '-G'];
export const SSH_CARD_VALUE_FLAGS: readonly string[] = ['-S', '-O', '-Q', '-I', '-F', '-E', '-o'];
// -o settings, matched without case.
export const SSH_OPTION_SHELL: readonly string[] = [
  'proxycommand', 'localcommand', 'permitlocalcommand', 'knownhostscommand',
];
export const SSH_OPTION_SECRET: readonly string[] = ['forwardagent', 'gssapidelegatecredentials'];
export const SSH_OPTION_TUNNEL: readonly string[] = [
  'localforward', 'remoteforward', 'dynamicforward', 'tunnel', 'tunneldevice',
];
export const SSH_OPTION_PLAIN: readonly string[] = [
  'batchmode', 'connecttimeout', 'port', 'user', 'serveraliveinterval', 'serveralivecountmax', 'connectionattempts',
  'loglevel', 'compression', 'proxyjump',
];

// curl reads: exact IBM Cloud API hosts that get the user's token (decision 6, limits review L6). Only the VPC API is
// listed, because its secret endpoints are known and refused below. Other IBM APIs serve credentials over a plain GET
// (resource keys, Code Engine secrets, Schematics state, cluster configs), so a curl to them is a card with no token;
// their reads go through ibmcloud. Object Storage is left out: a GET there reads an object (limits review L7).
export const CURL_HOSTS: readonly RegExp[] = [
  /^[a-z]{2}-[a-z]{2,10}\.iaas\.cloud\.ibm\.com$/,
  /^[a-z]{2}-[a-z]{2,10}\.private\.iaas\.cloud\.ibm\.com$/,
];
// curl reads of public GitHub source (issue 329): exact host, https only. These hosts never get the user's token and
// never share a line with an IBM host. The API host is limited to /repos/, which reads repository files and metadata.
export const CURL_GITHUB_HOSTS: readonly RegExp[] = [
  /^raw\.githubusercontent\.com$/,
  /^api\.github\.com$/,
  /^github\.com$/,
];
const SEG = '[A-Za-z0-9._-]+';
// The only path shapes of a GitHub read. No query, fragment, percent sign or repeated slash can match, so the path cannot
// carry data to the host; at most 12 segments and 300 characters.
const CURL_GITHUB_PATHS: Record<string, RegExp> = {
  'raw.githubusercontent.com': new RegExp(`^/${SEG}/${SEG}/${SEG}(/${SEG})+$`),
  'api.github.com': new RegExp(`^/repos/${SEG}/${SEG}/(contents|git/trees|readme)(/${SEG})*$`),
  'github.com': new RegExp(`^/${SEG}/${SEG}(/(blob|tree|raw)/${SEG}(/${SEG})*)?$`),
};
export function githubPathOk(host: string, path: string): boolean {
  const re = CURL_GITHUB_PATHS[host];
  return re !== undefined && path.length <= 300 && path.split('/').length - 1 <= 12 && !path.includes('..') && re.test(path);
}
// VPC API paths that return a secret, matched on the decoded, lower-cased path: instance and bare metal
// initialization (passwords, keys), VPN gateway connections (pre-shared key), VPN server client configuration.
export const CURL_REFUSED_PATHS: readonly RegExp[] = [
  /\/initialization([/?]|$)/,
  /\/vpn_gateways\/[^/]+\/connections/,
  /\/client_configuration/,
];
// curl options allowed on a read; anything else makes the line a card, and a card gets no token.
export const CURL_READ_FLAGS: readonly string[] = [
  '-s', '--silent', '-S', '--show-error', '-f', '--fail', '--fail-with-body', '-i', '--include', '-I', '--head',
  '-G', '--get', '-g', '--globoff', '--compressed', '--http1.1', '--http2', '--no-progress-meter',
];
export const CURL_READ_VALUE_FLAGS: readonly string[] = [
  '-X', '--request', '-H', '--header', '-o', '--output', '-m', '--max-time', '--connect-timeout', '--retry',
  '-w', '--write-out', '--url', '-A', '--user-agent',
];
// curl -w formats and -H header names allowed on a read.
export const CURL_WRITE_OUT = /^[A-Za-z0-9 %{}_\\:.-]*$/;
export const CURL_HEADERS: readonly string[] = ['accept', 'content-type', 'user-agent'];
// curl options whose value can name a file the tool reads (`@file` or the whole value).
export const CURL_CONFIG_FLAGS: readonly string[] = ['-K', '--config'];
// Short curl options that take a value, so `-sSo f` reads `f` as the value of -o.
export const CURL_SHORT_VALUE = 'odDFTKXHuxeAbcCEmrwyYzQtUP';

// Programs that are a shell or an evaluator: refused as a command, through a wrapper, xargs or find -exec, and as a
// pipe target. watch and parallel hand their arguments to a shell; script, su and runuser start one.
export const SHELLS: readonly string[] = [
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'pdksh', 'oksh', 'fish', 'csh', 'tcsh', 'ash', 'yash', 'rbash', 'eval',
  'exec', 'source', '.', 'watch', 'parallel', 'script', 'su', 'runuser', 'pwsh', 'powershell', 'nu', 'xonsh',
  'elvish',
];
// Programs that run another program named in their arguments. Never reads; refused when they run a shell.
export const WRAPPERS: readonly string[] = [
  'xargs', 'sudo', 'doas', 'nohup', 'nice', 'timeout', 'gtimeout', 'time', 'stdbuf', 'ionice', 'caffeinate',
  'command', 'builtin', 'chroot', 'flock', 'setsid', 'unbuffer', 'busybox', 'arch',
  'taskpolicy', 'sandbox-exec', 'proxychains', 'proxychains4', 'torsocks', 'chpst', 'pkexec', 'strace', 'ltrace',
  'dtruss', 'lldb', 'gdb',
];
// Commands whose job is to print the environment (refused).
export const ENV_COMMANDS: readonly string[] = ['env', 'printenv', 'set', 'export', 'declare', 'typeset'];

// Commands that walk or copy folders: refused on any path that holds secrets (task 7). `short` and `long` are the
// options that make them recursive; neither means always.
export const RECURSIVE_COPY: Record<string, { short?: string; long?: string[] }> = {
  find: {},
  tar: {},
  rsync: {},
  zip: {},
  ditto: {},
  rg: {},
  ag: {},
  ack: {},
  cp: { short: 'rRa', long: ['--recursive', '--archive'] },
  scp: { short: 'r' },
  grep: { short: 'rR', long: ['--recursive', '--dereference-recursive', '--directories=recurse'] },
  egrep: { short: 'rR', long: ['--recursive', '--dereference-recursive', '--directories=recurse'] },
  fgrep: { short: 'rR', long: ['--recursive', '--dereference-recursive', '--directories=recurse'] },
  diff: { short: 'r', long: ['--recursive'] },
};

// Plain resource changes (Task 11 risk rule). Left out on purpose: patch, replace, edit and set (a body or an edit can
// change anything: images, privileges, service accounts). A card stage is medium risk only when its subcommand is on one of these
// lists and nothing else in the stage needs approval. Everything else (unknown subcommands and plugins, anything that
// runs code, a shell, an image or a file the app cannot read) is high.
export const KUBE_PLAIN_CHANGES: readonly string[] = [
  'scale', 'annotate', 'label', 'delete', 'cordon', 'uncordon', 'drain', 'taint', 'expose', 'autoscale', 'new-project', 'project',
];
// `rollout` subcommands that only restart or step back what is already there.
export const KUBE_PLAIN_ROLLOUT: readonly string[] = ['restart', 'undo', 'pause', 'resume'];
// `create <kind>` that makes no workload (nothing that runs an image) and grants nothing. Roles, bindings, service
// accounts and secrets are left out: they grant or hold access.
export const KUBE_PLAIN_CREATE_KINDS: readonly string[] = [
  'namespace', 'ns', 'configmap', 'cm', 'quota', 'resourcequota', 'priorityclass', 'service', 'svc', 'route', 'ingress',
  'poddisruptionbudget', 'pdb',
];
// A label or annotation is plain (medium) only on exactly one object of one of these workload kinds (with plurals and
// short forms; compared after the classifier's kind normalising), and only when no key starts with a platform prefix
// or has a security word in its name. Anything else (namespaces, service accounts, nodes, roles, bindings, projects,
// several targets, selectors, --all, a kind with a group) is high.
export const KUBE_LABEL_PLAIN_KINDS: readonly string[] = [
  'pod', 'pods', 'po', 'deployment', 'deployments', 'deploy', 'statefulset', 'statefulsets', 'sts', 'daemonset',
  'daemonsets', 'ds', 'replicaset', 'replicasets', 'rs', 'job', 'jobs', 'cronjob', 'cronjobs', 'cj', 'service',
  'services', 'svc', 'configmap', 'configmaps', 'cm', 'route', 'routes', 'persistentvolumeclaim',
  'persistentvolumeclaims', 'pvc', 'ingress', 'ingresses', 'ing', 'deploymentconfig', 'deploymentconfigs', 'dc',
  'virtualmachine', 'virtualmachines', 'vm', 'vms', 'virtualmachineinstance', 'virtualmachineinstances', 'vmi', 'vmis',
];
export const KUBE_LABEL_HIGH_PREFIXES: readonly string[] = ['openshift.io/', 'kubernetes.io/', 'k8s.io/', 'pod-security'];
export const KUBE_SECURITY_WORDS = /secur|privileg|scc|admission|psp|seccomp|apparmor|selinux/i;
export const VIRTCTL_PLAIN_CHANGES: readonly string[] = ['start', 'stop', 'restart', 'soft-reboot', 'pause', 'unpause', 'migrate'];
// ibmcloud plugins (after aliases; `oc` counts as `ks`) whose subcommands change cloud resources and run no code.
// iam is left out: its changes grant access.
export const IBMCLOUD_PLAIN_PLUGINS: readonly string[] = ['is', 'resource', 'ks', 'tg', 'dl', 'dns'];
// The verb at the end of one of the first two subcommand words (`instance-create`, `cluster rm`, `worker-pool resize`).
export const IBMCLOUD_PLAIN_VERBS: readonly string[] = [
  'create', 'update', 'delete', 'rm', 'start', 'stop', 'reboot', 'attach', 'detach', 'add', 'remove', 'rename',
  'resize', 'release', 'reserve', 'set', 'unset', 'enable', 'disable', 'assign', 'unassign', 'bind', 'unbind',
];

// Words that mark an ibmcloud subcommand the app does not know as an action, beyond CHANGE_WORDS and DELETE_WORDS.
// Such a subcommand is high risk; one with none of these words is shown as unrecognised (it still needs approval).
export const IBMCLOUD_ACTION_WORDS: readonly string[] = [
  ...IBMCLOUD_PLAIN_VERBS, 'install', 'invoke', 'submit', 'push', 'ssh', 'run', 'exec', 'call', 'deploy', 'upgrade',
  'refresh', 'rotate', 'restart', 'lock', 'unlock', 'put', 'patch', 'edit', 'grant', 'revoke', 'migrate', 'sync',
  'upload', 'download', 'login', 'logout', 'connect', 'generate', 'register', 'unregister', 'reset', 'plan',
  'approve', 'reject', 'clone', 'copy', 'cp', 'mv', 'backup', 'snapshot', 'scale', 'configure', 'config', 'init',
  'write', 'send', 'trigger', 'execute', 'retry', 'pause', 'resume', 'suspend', 'activate', 'deactivate', 'promote',
  'renew', 'revert', 'rollback', 'save',
];
