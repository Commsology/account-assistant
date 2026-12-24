// Issue 359: the model may call run_command several times in one turn, and the app runs those calls at the same time.
// They all share the conversation's one CLI home, so `ibmcloud target -r` in one call would change the region of the
// others while they run. A call that changes where the session is pointed (account, region, resource group or
// cluster) therefore runs alone in its conversation; calls that change nothing still run together. Waiting
// calls start in the order they asked, so a change never waits behind an endless stream of reads.
//
// In one app process only. The web app and `aa ask` on the same conversation at the same time are not covered.

type Waiter = { exclusive: boolean; go: () => void };
type State = { readers: number; writer: boolean; queue: Waiter[] };

export interface TargetLocks {
  /** Runs fn when the conversation allows it: alone when exclusive, else alongside other calls that change nothing. */
  hold<T>(conversationId: string, exclusive: boolean, fn: () => Promise<T>): Promise<T>;
}

export function createTargetLocks(): TargetLocks {
  const states = new Map<string, State>();

  function pump(id: string, s: State): void {
    while (s.queue.length > 0 && !s.writer) {
      const next = s.queue[0];
      if (next.exclusive) {
        if (s.readers > 0) break;
        s.writer = true;
      } else {
        s.readers++;
      }
      s.queue.shift();
      next.go();
    }
    if (!s.writer && s.readers === 0 && s.queue.length === 0) states.delete(id);
  }

  return {
    async hold(id, exclusive, fn) {
      let s = states.get(id);
      if (!s) {
        s = { readers: 0, writer: false, queue: [] };
        states.set(id, s);
      }
      const state = s;
      await new Promise<void>((go) => {
        state.queue.push({ exclusive, go });
        pump(id, state);
      });
      try {
        return await fn();
      } finally {
        if (exclusive) state.writer = false;
        else state.readers--;
        pump(id, state);
      }
    },
  };
}
