import { z } from 'zod';

export const ENTRY_TYPES = ['deployable', 'pattern', 'reference-architecture', 'doc', 'skill', 'practice'] as const;
export const VERIFICATION_LEVELS = ['documented', 'plan-tested', 'deploy-tested'] as const;

export type EntryType = (typeof ENTRY_TYPES)[number];
export type Verification = (typeof VERIFICATION_LEVELS)[number];

/** `hidden` is the catalog's own flag: the console form does not show the input, but the package still takes it. */
export type Input = { name: string; type: string; default: unknown; required: boolean; description: string; hidden?: boolean };

/** One deployable flavor of a catalog offering, at its newest consumable version. */
export type Flavor = { name: string; label: string; version: string; version_locator: string; inputs: Input[]; regions?: string[] };

export type Reference = { title: string; url: string };

/** What a fact was checked against: the command-line tool (and plugin) and its version, and the service it was tried on. */
export type CheckedWith = { cli: string; plugin?: string; version: string; service: string };

/** When a fact must be tried again: when the installed version differs from the recorded one, and/or after a date (YYYY-MM-DD). */
export type Retest = { on_version_change: boolean; by?: string };

type EntryBase = {
  id: string;
  title: string;
  summary: string;
  when_to_use: string;
  type: EntryType;
  tags: string[];
  inputs?: Input[];
  variations?: string[];
  flavors?: Flavor[];
  regions?: string[];
  deploys_with?: 'projects' | 'schematics' | 'kubernetes-service';
  licence?: string[];
  caveats?: string[];
  verification: Verification;
  last_checked: string;
  /** The tool version and service the fact was checked against. Absent when that cannot be established from the entry or its source: shown as "version not recorded". */
  checked_with?: CheckedWith;
  retest?: Retest;
  /** Curated file name, relative to the curated folder, of the Terraform JSON a pattern builds. */
  terraform_file?: string;
  /** The parsed `terraform_file`, filled in by the curated loader. */
  terraform?: unknown;
};

/** Know-how held in the index itself: the text is `body`, and `references` are public citations. */
export type BuiltInEntry = EntryBase & {
  source: { kind: 'built-in' };
  body: string;
  references: Reference[];
};

export type LinkedEntry = EntryBase & {
  /** `url` is what the app fetches (for a catalog entry, the catalog API); `page_url` is the public page to cite. */
  source: { kind: 'catalog' | 'docs' | 'web'; url: string; page_url?: string; offering_id?: string; version_locator?: string };
  body?: undefined;
  references?: undefined;
};

export type Entry = BuiltInEntry | LinkedEntry;

export const BODY_MIN = 300;
export const BODY_MAX = 4000;
export const REFERENCES_MAX = 6;

const REFERENCE_HOSTS: Record<string, string[]> = {
  'cloud.ibm.com': ['/docs/', '/catalog/'],
  'www.ibm.com': ['/docs/', '/think/architectures'],
  'cm.globalcatalog.cloud.ibm.com': ['/'],
  'docs.redhat.com': ['/'],
  'access.redhat.com': ['/documentation/'],
  'kubevirt.io': ['/'],
  'kubernetes.io': ['/docs/'],
  'helpcenter.veeam.com': ['/'],
  'docs.cohesity.com': ['/'],
  'docs.fortinet.com': ['/'],
  'www.juniper.net': ['/documentation/'],
};
const REFERENCE_GITHUB_ORGS = new Set(['terraform-ibm-modules', 'ibm-cloud', 'ibm', 'cloud-schematics']);

/** Public pages a built-in entry may cite. The app never fetches them. */
export function referenceAllowed(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  // A string the parser rewrites (spaces, brackets, a missing slash) is not the link it appears to be.
  if (u.href !== raw && u.href !== `${raw}/`) return false;
  if (u.hostname === 'github.com') {
    const parts = u.pathname.split('/');
    return REFERENCE_GITHUB_ORGS.has(parts[1]?.toLowerCase() ?? '') && parts.length > 2 && parts[2] !== '';
  }
  const prefixes = REFERENCE_HOSTS[u.hostname];
  return !!prefixes && prefixes.some((p) => (p.endsWith('/') ? u.pathname.startsWith(p) : u.pathname === p || u.pathname.startsWith(`${p}/`)));
}

const inputSchema = z.object({
  name: z.string(),
  type: z.string(),
  default: z.unknown(),
  required: z.boolean(),
  description: z.string(),
  hidden: z.boolean().optional(),
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const checkedWithSchema = z
  .object({ cli: z.string().min(1), plugin: z.string().min(1).optional(), version: z.string().min(1), service: z.string().min(1) })
  .strict();

const retestSchema = z
  .object({ on_version_change: z.boolean(), by: z.string().regex(DATE, 'must be a date as YYYY-MM-DD').optional() })
  .strict();

const referenceSchema = z
  .object({
    title: z.string().min(1),
    url: z.string().refine(referenceAllowed, 'is not on the reference allow-list'),
  })
  .strict();

const sourceSchema = z.union([
  z.object({ kind: z.literal('built-in') }).strict(),
  z
    .object({
      kind: z.enum(['catalog', 'docs', 'web']),
      url: z.string().min(1),
      page_url: z.string().refine(referenceAllowed, 'is not on the reference allow-list').optional(),
      offering_id: z.string().optional(),
      version_locator: z.string().optional(),
    })
    .strict(),
]);

export const entrySchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    summary: z.string(),
    when_to_use: z.string(),
    type: z.enum(ENTRY_TYPES),
    tags: z.array(z.string()),
    source: sourceSchema,
    body: z.string().optional(),
    references: z.array(referenceSchema).optional(),
    inputs: z.array(inputSchema).optional(),
    variations: z.array(z.string()).optional(),
    flavors: z
      .array(
        z.object({
          name: z.string(),
          label: z.string(),
          version: z.string(),
          version_locator: z.string(),
          inputs: z.array(inputSchema),
          regions: z.array(z.string()).optional(),
        }),
      )
      .optional(),
    regions: z.array(z.string()).optional(),
    deploys_with: z.enum(['projects', 'schematics', 'kubernetes-service']).optional(),
    licence: z.array(z.string()).optional(),
    caveats: z.array(z.string()).optional(),
    verification: z.enum(VERIFICATION_LEVELS),
    last_checked: z.string(),
    checked_with: checkedWithSchema.optional(),
    retest: retestSchema.optional(),
    terraform_file: z.string().optional(),
    terraform: z.unknown().optional(),
  })
  .superRefine((e, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (e.retest?.on_version_change && !e.checked_with) issue('retest', 'a re-test on a version change needs checked_with, to compare against');
    if (e.source.kind !== 'built-in') {
      if (e.body !== undefined) issue('body', 'only a built-in entry has a body');
      if (e.references !== undefined) issue('references', 'only a built-in entry has references');
      return;
    }
    if (e.body === undefined || e.body.trim().length < BODY_MIN || e.body.length > BODY_MAX) {
      issue('body', `a built-in entry needs a body of ${BODY_MIN} to ${BODY_MAX} characters`);
    }
    if (!e.references || e.references.length < 1 || e.references.length > REFERENCES_MAX) {
      issue('references', `a built-in entry needs 1 to ${REFERENCES_MAX} references`);
    }
  }) as unknown as z.ZodType<Entry>;

export const flavorOf = (e: Entry, name: string): Flavor | undefined => e.flavors?.find((f) => f.name === name);

export const isBuiltIn = (e: Entry): e is BuiltInEntry => e.source.kind === 'built-in';

/** Computed from the type and the way it deploys, never from a file or the model. */
export function canDeploy(e: Entry): boolean {
  return e.type === 'deployable' || (e.type === 'pattern' && e.deploys_with === 'schematics');
}

/** What one refreshable part (catalog, docs, Architecture Center) hands back. */
export type PartResult = { entries: Entry[]; unchecked: { scope: string; reason: string }[] };
