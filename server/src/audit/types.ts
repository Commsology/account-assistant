export type InventoryRow = {
  account: string;
  type: string;
  service: string;
  name: string;
  resource_group: string;
  region: string;
  created_by: string;
  owner: string;
  project: string;
  flags: string;
  created_at: string;
  crn: string;
  iam_id: string;
  tags: string[];
  created_by_source:
    | 'resource-controller'
    | 'classic-order'
    | 'activity-tracker'
    | 'not-recorded-by-ibm'
    | 'unknown';
};
export type Relationship = { src: string; rel: string; dst: string; note: string };
export type Dangling = {
  src: string;
  rel: string;
  dst: string;
  verdict: 'DELETED' | 'unverified';
  why: string;
};
export type Unchecked = { scope: string; reason: string };
export type AuditResult = {
  account_id: string;
  generated_at: string;
  inventory: InventoryRow[];
  relationships: Relationship[];
  dangling: Dangling[];
  unchecked: Unchecked[];
};
/**
 * status 'not checked': at least one source behind the figure could not be read, so the
 * value is the string 'not checked' (never a partial count). notChecked is how many
 * unchecked scopes stand behind the tile.
 */
export type Tile = {
  label: string;
  value: number | string;
  source: string;
  status: 'checked' | 'not checked';
  notChecked: number;
};
export type AuditSummary = { headline: string; tiles: Tile[]; unchecked: Unchecked[] };
export type RunAudit = (
  apiKey: string,
  opts: {
    signal: AbortSignal;
    onProgress(text: string): void;
    script?: string;
    timeoutMs?: number;
  },
) => Promise<AuditResult>;

export type TidyVerdict = 'yes' | 'no' | 'unverified';
/** One row from audit/run_tidy.py. Extra fields (suggested_owner, evidence, advice) ride along. */
export type TidyFinding = {
  class: string;
  id: string;
  crn: string | null;
  region: string;
  name: string;
  /** The group's name, or "not known". */
  resource_group: string;
  verdict: TidyVerdict;
  reason: string;
  suggested_owner?: string | null;
  evidence?: string | null;
  advice?: string;
};
export type TidyResult = { account_id: string; findings: TidyFinding[]; unchecked: Unchecked[] };
export type RunTidy = (
  apiKey: string,
  opts: {
    signal: AbortSignal;
    onProgress(text: string): void;
    script?: string;
    timeoutMs?: number;
  },
) => Promise<TidyResult>;
