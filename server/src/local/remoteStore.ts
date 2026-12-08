import type { Store } from '../store/types.js';
import type { ServiceClient } from './service.js';

const NOT_HERE = async (): Promise<never> => {
  throw new Error('not on the laptop');
};

/**
 * The laptop's store. Records live in the local service: a record it cannot write is a StoreUnavailable, and the
 * change that waited for it is not made. Claims on approval cards are kept in this process. The corpus and deployments are not stored here.
 */
export function remoteStore(svc: ServiceClient): Store {
  const claimed = new Set<string>();
  return {
    appendRecord: ({ type, model, detail, timings, conversation_id, model_version }) =>
      svc.appendRecord({ type, model, detail, ...(timings ? { timings } : {}), ...(conversation_id ? { conversation_id } : {}), ...(model_version ? { model_version } : {}) }),
    // The service lists the caller's own records, whatever the id given here.
    listRecords: (_iamId, opts) => svc.listRecords(opts),
    async claimProposal(iamId, proposalId) {
      const key = `${iamId}/${proposalId}`;
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
    async releaseProposal(iamId, proposalId) {
      claimed.delete(`${iamId}/${proposalId}`);
    },
    async ping() {
      await svc.listRecords({ limit: 1 });
    },
    getCorpusSnapshot: NOT_HERE,
    putCorpusSnapshot: NOT_HERE,
    putDeployment: NOT_HERE,
    getDeployment: NOT_HERE,
    listDeployments: NOT_HERE,
    unreadableDeployments: NOT_HERE,
    listAllDeployments: NOT_HERE,
    putEntryMark: NOT_HERE,
    listEntryMarks: NOT_HERE,
  };
}
