import type { ModelName } from '../store/types.js';
import type { Preview } from './projects.js';
import type { Design } from './design.js';
import type { Placement } from './placement.js';
import type { InputSet } from './inputs.js';

export type DeploymentState =
  | 'planning'
  | 'validating'
  | 'validated'
  | 'validation_failed'
  | 'deploying'
  | 'deployed'
  | 'deploy_failed'
  | 'removing'
  | 'removed'
  | 'remove_failed';

/** One difference between version 1 of the as-built record and a later one. Identity is the CRN. */
export type Change = { kind: 'added' | 'removed' | 'changed'; type: string; name: string; crn: string; detail?: string };

/** What was built, as read back from IBM Cloud Projects after a deploy. */
export type AsBuilt = {
  written: string;
  /** The deployment's state when this record was written. Absent on older records. */
  state_when_written?: Deployment['state'];
  resources: { type: string; name: string; id: string; crn: string; region: string; resource_group: string; tags: string[]; /** Where it sits in the VPC, when the VPC API could be read for this kind. */ placement?: Placement }[];
  /** Resources Projects lists that the tag search did not find. */
  missing_from_plan: string[];
  /** Resources the tag search found that Projects does not list. */
  not_in_plan: string[];
  /** Terraform sub-resources Projects lists (rules, address prefixes). They cannot carry tags, so the tag search never finds them. Absent on older records. */
  parts?: string[];
  access: string[];
  day2: string[];
  /** Whether the VPC API was read for this record, and which collections it could not read. Absent on older records. */
  placement?: { read: boolean; failed: string[] };
  /** Differences from version 1. Set on version 2 and later; version 1 never has it. */
  changes?: Change[];
};

/** A user's comment on one section of one design version. The text is the user's own words: never logged. */
export type Comment = {
  id: string;
  sdd_version: number;
  section: string;
  text: string;
  time: string;
  status: 'open' | 'answered' | 'closed';
  /** The version that answered it, with a one-line reply. */
  answered?: { version: number; reply: string; time: string };
  /** Set when the deployment was approved while the comment was still open. */
  closed?: { time: string; reason: string };
};

export type ClusterStorage = 'odf' | 'vpc-file';
export type ClusterZone = { zone: string; subnet_id: string; subnet_name: string; cidr: string };
export type ClusterSpec = { vpc_deployment_id: string; vpc_id: string; vpc_crn: string; zones: ClusterZone[]; flavor: string; workers_per_zone: number; version: string; storage: ClusterStorage; cluster_name: string };
export type ClusterPrice = { worker_part: number; licence_part: number; per_worker_hour: number; workers: number; per_hour: number; per_month: number; currency: 'USD' };
export type ClusterPreview = { creates: string[]; price?: ClusterPrice; price_note?: string; checked_at: string };
export type ClusterProgress = { cos_crn?: string; cos_guid?: string; cluster_id?: string; cluster_crn?: string; tagged?: boolean; tag_error?: string; addon_enabled?: boolean; cluster_gone?: boolean; cos_gone?: boolean; cluster_created_at?: string; cluster_create_sent_at?: string; cluster_delete_sent_at?: string; lease?: { owner: string; until: string } };

export type CustomKind = 'transit-gateway';
/** File name to parsed Terraform JSON. Names end `.tf.json`. */
export type TfFiles = Record<string, unknown>;
/** A resource the build touches that it does not own. `action` is the plain words shown on the card. */
export type OutsideResource = { crn: string; name: string; kind: 'vpc'; resource_group: string; action: string };
export type PlannedResource = { address: string; type: string; action: 'create' | 'update' | 'delete' | 'replace' | 'read'; settings: Record<string, string> };
export type PlanSummary = { resources: PlannedResource[]; unreadable: string[]; job_id: string; read_at: string };
export type LedgerItem = { type: string; id: string; crn?: string; name: string; seen_at: string; gone_at?: string };
export type FixAttempt = { at: string; error: string; kind: 'retry' | 'setting' | 'terraform'; outcome: 'applied' | 'refused' | 'failed'; reason?: string };
export type CustomPrice = { gateway_per_month?: number; connection_per_month?: number; connections: number; transfer_per_gb?: number; routing: 'local' | 'global'; currency: 'USD'; note?: string };
export type CustomSpec = {
  kind: CustomKind;
  files: TfFiles;
  files_versions: TfFiles[];
  outside: OutsideResource[];
  routing: 'local' | 'global';
  /** The region the Transit Gateway is created in. Absent on older records. */
  location?: string;
  vpcs: { crn: string; name: string; region: string; resource_group: string }[];
  workspace_id?: string;
  /** The workspace's template, needed to upload files again on a re-plan. */
  template_id?: string;
  approved_plan?: PlanSummary;
  /** Saved under the lease before the apply is sent. Once set, no other apply is ever sent for this deployment. */
  apply_requested?: { at: string; plan_job_id: string };
  /** Set with the first apply marker and never cleared: from then on an undo or a removal always sends the destroy. */
  applied_once?: true;
  /** When the first apply marker was saved. A gateway found by tag that is older than this was not made by the build. */
  first_apply_at?: string;
  /** Gateways that carry this build's tag but fail the ownership checks: never deleted, only reported. */
  not_ours?: { id: string; name: string }[];
  /** How many times Schematics refused the apply with a 409 while nothing of ours was running. */
  apply_refusals?: number;
  last_plan?: PlanSummary;
  job?: { id: string; kind: 'plan' | 'apply' | 'destroy'; started: string };
  ledger: LedgerItem[];
  attempts: FixAttempt[];
  first_failure_at?: string;
  /** A fix chosen after a failed apply and not yet finished: `plan` means its files or settings still need a plan and a comparison, `apply` that it may be applied. */
  fix?: { kind: FixAttempt['kind']; at: string; error: string; stage: 'plan' | 'apply'; files?: TfFiles; vars?: Record<string, string> };
  /** Set when the build is being undone. `requested` is saved before the destroy is sent; `direct_at` is when deleting by id began. */
  undo?: { error: string; requested?: { at: string }; direct_at?: string; refusals?: number; /** When a read that must confirm nothing is left first failed. */ unconfirmed_at?: string };
  /** When a job on the workspace that the record does not know about was first seen running; cleared when the workspace is free. */
  unknown_busy_since?: string;
  /** Set when the deployment is being removed. `gone_at` is when the build's own resources were found gone; after it the VPCs are compared and the workspace deleted. */
  removal?: { gone_at?: string; /** Started from a planned state: nothing was ever applied. */ planned?: true; /** When reading the workspace after an apply first failed. */ sync_failed_at?: string; /** When a plan job on the workspace passed its deadline; the removal no longer waits on it. */ plan_overdue_at?: string };
  vpc_before?: Record<string, string>;
  vpc_after?: Record<string, string>;
  price?: CustomPrice;
  lease?: { owner: string; until: string };
};

export type Deployment = {
  id: string;
  iam_id: string;
  account_id?: string;
  created: string;
  /** The model of the conversation that first planned it. Absent on older records. */
  model?: ModelName;
  entry_id: string;
  flavor: string;
  locator: string;
  name: string;
  region: string;
  /** The main group: the first approved group. The Projects project is made here. */
  resource_group: string;
  /** Every approved group, the main group first. A group joins this list only when the user approves its own card. Absent on older records, which have only `resource_group`: read it with groupsOf. */
  resource_groups?: string[];
  /** The extra groups the design asked for, fixed at first plan. They are not approved until each has its card approved (see `resource_groups`). */
  requested_groups?: string[];
  /** Groups this build created, from approved create-group cards (the main group too). A group that already existed is never listed. A group leaves the list when it is deleted. */
  created_groups?: string[];
  /** The resource-group ID of each group in `created_groups`, by name, recorded when the build created it. A group with no ID here is never deleted by the app. */
  created_group_ids?: Record<string, string>;
  /** While `planning`: the groups waiting for a card, each to be created (`exists` false) or to be used as it is (`exists` true). */
  pending_groups?: { name: string; exists: boolean }[];
  inputs: Record<string, unknown>;
  /** Who set each input sent to Projects, which inputs were left unset and which are secrets. Absent on a plan made before every input was listed. */
  input_set?: InputSet;
  project_id?: string;
  config_id?: string;
  config_version?: number;
  state: DeploymentState;
  /** When validation was last asked to start (a new plan, or a change). */
  validating_since?: string;
  error?: string;
  /** Why the deployment last failed. Unlike `error` it is kept when the deployment is retried or removed. */
  last_failure?: { state: 'validation_failed' | 'deploy_failed' | 'remove_failed'; reason: string; time: string };
  preview?: Preview;
  /** `plan` is the plan this version was written for. Absent on older versions, which show the current plan. */
  sdd?: { version: number; config_version: number; written: string; design: Design; plan?: { preview?: Preview; cluster?: ClusterSpec; cluster_preview?: ClusterPreview } }[];
  /** Comments on the design, oldest first. Absent on older records. */
  comments?: Comment[];
  approved?: { sdd_version: number; time: string; model: string };
  /** Read-back records, oldest first; version = index + 1. Older stored records hold one object: see upgradeDeployment. */
  as_built?: AsBuilt[];
  /** When the removal was started. */
  removing_since?: string;
  /** When Projects finished undeploying; the clean-up checks run from here. */
  undeployed_at?: string;
  /** Failed attempts to delete the config after the checks passed. */
  delete_failures?: number;
  /** A progress note, not an error. */
  note?: string;
  removed?: string;
  /** Absent means projects. */
  engine?: 'projects' | 'cluster' | 'custom';
  cluster?: ClusterSpec;
  custom?: CustomSpec;
  cluster_preview?: ClusterPreview;
  progress?: ClusterProgress;
};

/** A stored deployment as the rest of the code sees it: an `as_built` that was one object becomes a one-version list. */
export function upgradeDeployment(raw: Deployment): Deployment {
  const a = (raw as { as_built?: unknown }).as_built;
  if (a === undefined || Array.isArray(a) || a === null || typeof a !== 'object') return raw;
  return { ...raw, as_built: [a as AsBuilt] };
}
