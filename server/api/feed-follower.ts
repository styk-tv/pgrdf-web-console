// The change-feed follower: asks the core what was committed since the last read and
// reports which graphs it touched. It holds a cursor and the act ids of its last read,
// and nothing else.

import type { Core } from '../../core/index.ts';

export interface Follower {
  /** One read of the feed. Never rejects. */
  poll(): Promise<void>;
  start(intervalMs: number): void;
  stop(): void;
}

export function createFollower({ core, onChange }: {
  core: Core;
  /** The graphs that changed, by name. `null`: the feed was lost for a while, so anything may have. */
  onChange: (iris: string[] | null) => void;
}): Follower {
  let cursor: string | null = null;
  // The feed repeats the acts at or above its cursor until the oldest open transaction on
  // the server ends. Only those can come twice, so only the last read's ids are remembered.
  let delivered = new Set<number>();
  let lost = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;

  async function poll(): Promise<void> {
    const read = await core.feed(cursor);
    if (read.outcome !== 'result') {
      // A cursor belongs to the server it was read from, and this one may be gone. Start
      // again from where the feed stands when it answers, and say that acts were missed.
      cursor = null;
      delivered = new Set();
      lost = true;
      return;
    }
    const fresh = read.data.acts.filter((a) => !delivered.has(a.act_id));
    if (cursor !== null) delivered = new Set(read.data.acts.map((a) => a.act_id));
    cursor = read.data.cursor;
    if (lost) {
      lost = false;
      onChange(null);
      return;
    }
    const iris = [...new Set(fresh.map((a) => a.graph_iri).filter((iri): iri is string => iri !== null))];
    if (iris.length) onChange(iris);
  }

  return {
    poll,
    start(intervalMs) {
      if (running) return;
      running = true;
      const tick = async () => {
        await poll().catch(() => {});
        if (running) timer = setTimeout(tick, intervalMs);
      };
      void tick();
    },
    stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      // The next start is a new beginning: what happened in between was not followed.
      cursor = null;
      delivered = new Set();
    },
  };
}
