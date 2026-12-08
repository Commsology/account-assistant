import type { Deployment } from '../deploy/types.js';
import type { EntryMark, RecordEvent, Snapshot, Store } from './types.js';

/** For tests and for running with no store configured. Nothing survives a restart. */
export function createMemoryStore(): Store {
  const records: RecordEvent[] = [];
  const claimed = new Set<string>();
  let snapshot: Snapshot | null = null;
  const deployments = new Map<string, Deployment>();
  const marks = new Map<string, EntryMark>();
  return {
    async appendRecord(e) {
      records.push(structuredClone(e));
    },
    async listRecords(iamId, opts) {
      return records
        .filter((e) => e.iam_id === iamId && (!opts.day || e.time.startsWith(opts.day)))
        .sort((a, b) => b.time.localeCompare(a.time))
        .slice(0, opts.limit ?? 200)
        .map((e) => structuredClone(e));
    },
    async getCorpusSnapshot() {
      return snapshot ? structuredClone(snapshot) : null;
    },
    async putCorpusSnapshot(s) {
      snapshot = structuredClone(s);
    },
    async putDeployment(d) {
      deployments.set(`${d.iam_id}/${d.id}`, structuredClone(d));
    },
    async getDeployment(iamId, id) {
      const d = deployments.get(`${iamId}/${id}`);
      return d ? structuredClone(d) : undefined;
    },
    async listDeployments(iamId) {
      return [...deployments.values()].filter((d) => d.iam_id === iamId).map((d) => structuredClone(d));
    },
    async unreadableDeployments() {
      return 0;
    },
    async listAllDeployments() {
      return [...deployments.values()].map((d) => structuredClone(d));
    },
    async putEntryMark(m) {
      if (!marks.has(m.entry_id)) marks.set(m.entry_id, structuredClone(m));
    },
    async ping() {},
    async listEntryMarks() {
      return [...marks.values()].map((m) => structuredClone(m));
    },
    async releaseProposal(iamId, proposalId) {
      claimed.delete(`${iamId}/${proposalId}`);
    },
    async claimProposal(iamId, proposalId) {
      const key = `${iamId}/${proposalId}`;
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
  };
}
