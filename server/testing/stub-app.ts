// Test utility: the console server over an in-memory engine and a small stand-in toolkit.
// Not imported by production code.

import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../../core/config.ts';
import { createCore } from '../../core/core.ts';
import type { Outcome } from '../../core/outcome.ts';
import { FakeEngine } from '../../core/testing/fake-engine.ts';
import type { CapabilityDescriptor, Toolkit } from '../../core/toolkit.ts';
import { createConsoleServer } from '../http.ts';

const uiDir = mkdtempSync(join(tmpdir(), 'console-ui-'));
writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>console</title>');

const cap = (name: string, cls: CapabilityDescriptor['class'], long: boolean, required: string[] = []): CapabilityDescriptor => ({
  name, tool: `pgrdf_${name}`, description: `The ${name} tool.`, class: cls, long, budget_s: long ? 600 : 90,
  args: [...required.map((r) => ({ name: r, description: `${r} (required)`, required: true })), { name: 'timeout_s', description: 'budget', required: false }],
  available: true,
});

export function stubToolkit(door: string) {
  const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
  const aborted: string[] = [];
  const wait = (ms: number, signal: AbortSignal, name: string) => new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(true), ms);
    signal.addEventListener('abort', () => { clearTimeout(t); aborted.push(name); resolve(false); }, { once: true });
  });
  const cancelled = (): Outcome => ({ outcome: 'refusal', door, policy: 'cancelled', message: 'cancelled by the caller', text: 'REFUSED cancelled' });
  const kit: Toolkit = {
    capabilities: () => [cap('status', 'read', false), cap('query', 'read', false, ['query']), cap('import', 'write', true, ['iri'])],
    async call(name, args, { signal }) {
      const short = name.replace(/^pgrdf_/, '');
      seen.push({ name: short, args });
      if (short === 'status') return { outcome: 'result', door, data: { ok: true, _door: door }, text: 'STATUS ok\n\n' };
      if (short === 'query') {
        if (args.query === 'slow') return (await wait(400, signal, 'query')) ? { outcome: 'result', door, data: { rows: [] } } : cancelled();
        if (args.query === 'bad')
          return { outcome: 'refusal', door, sqlstate: '42601', class: 'undefined_or_conflict', message: 'syntax error', cure: 'fix the query', text: 'REFUSED syntax' };
        if (args.query === 'down') return { outcome: 'fault', door, message: 'connect ECONNREFUSED', text: 'FAULT' };
        return { outcome: 'result', door, data: { rows: [args.query] } };
      }
      if (short === 'import') return (await wait(120, signal, 'import')) ? { outcome: 'result', door, data: { loaded: args.iri } } : cancelled();
      return { outcome: 'refusal', door, policy: 'unknown capability', message: `no capability is named '${name}'`, text: 'REFUSED unknown' };
    },
    oversized() {}, forget() {},
  };
  return { kit, seen, aborted };
}

export async function startStubApp(env: Record<string, string> = {}) {
  const engine = new FakeEngine();
  const config = readConfig({ PGRDF_INSTANCE: 'demo', ...env });
  const { kit, seen, aborted } = stubToolkit(config.door);
  const app = createConsoleServer({ core: createCore(config, engine, kit), uiDir, allowedHosts: [], feedIntervalMs: 10 });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const json = { 'content-type': 'application/json' };
  return {
    engine, seen, aborted, base, close: () => app.close(),
    get: (path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers }),
    post: (path: string, body: unknown = {}, headers: Record<string, string> = json, signal?: AbortSignal) =>
      fetch(base + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body), signal }),
    del: (path: string) => fetch(base + path, { method: 'DELETE', headers: json }),
  };
}
