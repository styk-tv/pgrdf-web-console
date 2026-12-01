// Test utility: stands in for the `pg` pool at the driver boundary, so the door's
// mechanics (budget prefix, interpolation, release, cancel) can be exercised with no
// database. Not imported by production code.

export type FakeReply = unknown | Promise<unknown>;
export type FakeHandler = (sql: string, client: FakeClient) => FakeReply;

export class FakeClient {
  released: Array<unknown> = [];
  private rejectRunning: ((e: unknown) => void) | null = null;
  constructor(readonly processID: number, private readonly pool: FakePool) {}

  async query(text: string): Promise<unknown> {
    this.pool.log.push(text);
    const reply = new Promise<unknown>((resolve, reject) => {
      this.rejectRunning = reject;
      Promise.resolve()
        .then(() => this.pool.handler(text, this))
        .then(resolve, reject);
    });
    try {
      const value = await reply;
      // node-pg answers a multi-statement simple query with one result per statement.
      return [
        { rows: [], fields: [] },
        { rows: [{ v: typeof value === 'string' ? value : JSON.stringify(value) }], fields: [{ name: 'v' }] },
      ];
    } finally {
      this.rejectRunning = null;
    }
  }

  /** What `pg_cancel_backend(pid)` does to a running statement. */
  cancelRunning(): void {
    this.rejectRunning?.(Object.assign(new Error('canceling statement due to user request'), { code: '57014' }));
  }

  release(err?: unknown): void {
    this.released.push(err);
  }
}

export class FakePool {
  log: string[] = [];
  clients: FakeClient[] = [];
  ended = false;
  private nextPid = 4000;
  private listeners: Array<() => void> = [];
  constructor(public handler: FakeHandler) {}

  async connect(): Promise<FakeClient> {
    const c = new FakeClient(this.nextPid++, this);
    this.clients.push(c);
    for (const fn of this.listeners) fn();
    return c;
  }

  /** The out-of-band query the door uses to cancel a backend. */
  async query(text: string): Promise<unknown> {
    this.log.push(text);
    const m = /pg_cancel_backend\((\d+)\)/.exec(text);
    if (m) this.clients.find((c) => c.processID === Number(m[1]))?.cancelRunning();
    return { rows: [{ pg_cancel_backend: true }], fields: [{ name: 'pg_cancel_backend' }] };
  }

  on(event: string, fn: () => void): this {
    if (event === 'connect') this.listeners.push(fn);
    return this;
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

export const pgError = (code: string, message: string, extra: Record<string, string> = {}) =>
  Object.assign(new Error(message), { code, ...extra });
