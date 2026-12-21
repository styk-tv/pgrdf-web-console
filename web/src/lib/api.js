// The workbench's one way to the server. Every answer is an outcome: a result, a refusal
// or a fault. A request that was aborted resolves to null and is simply dropped.

import * as auth from './auth.js';

const enc = encodeURIComponent;

export async function request(path, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(path, method === 'GET'
      ? { signal, headers: { accept: 'application/json', ...auth.header() } }
      : { method, signal, headers: { accept: 'application/json', 'content-type': 'application/json', ...auth.header() }, body: JSON.stringify(body ?? {}) });
  } catch {
    return signal?.aborted ? null : { outcome: 'fault', message: 'the console server could not be reached' };
  }
  // The token went stale or was revoked: sign in again (the browser leaves for the issuer).
  if (res.status === 401 && auth.loginsOn()) { await auth.expired(); return null; }
  try { return await res.json(); } catch {
    return signal?.aborted ? null : { outcome: 'fault', message: `the server answered ${res.status} with no readable body` };
  }
}

export const door = (signal) => request('/api/door', { signal });
export const graphs = (signal) => request('/api/graphs', { signal });
export const glance = (iri, signal) => request(`/api/graphs/glance?iri=${enc(iri)}`, { signal });
/** A graph's summary part; `top` asks for more than the first 5 classes or predicates (up to 200). */
export const shape = (iri, part, { force = false, signal, top = null } = {}) =>
  request(`/api/graphs/shape?iri=${enc(iri)}&part=${part}${top ? `&top=${top}` : ''}${force ? '&force=1' : ''}`, { method: 'POST', signal });
/** The fields of one type's records in one collection (S1): how many records use each, most-used first. */
export const fields = (iri, cls, { top = 60, force = false, signal } = {}) =>
  request(`/api/graphs/fields?iri=${enc(iri)}&class=${enc(cls)}&top=${top}${force ? '&force=1' : ''}`, { method: 'POST', signal });
/** Runs one tool. Answers with the envelope: the call, the door, the outcome and its data. */
export const call = (name, args, signal) => request(`/api/call/${enc(name)}`, { method: 'POST', body: { args }, signal });

/** What the engine recorded between graphs: each one's latest verdict, and where it came from. */
export const relations = (signal) => request('/api/graphs/relations', { signal });
/** A graph's acts, newest first; `after` is the previous page's `next`. */
export const acts = (iri, { max = 30, after = null, signal } = {}) =>
  request(`/api/graphs/acts?iri=${enc(iri)}&max=${max}${after != null ? `&after=${enc(after)}` : ''}`, { signal });

/** The calls the server holds, from both doors, newest first. */
export const calls = (signal) => request('/api/calls', { signal });
/** Who is using /mcp, and whether it is on. */
export const mcp = (signal) => request('/api/mcp', { signal });
/** Turns /mcp off or on (allowed for a caller on the server's own machine, or an admin). */
export const mcpExposure = (on) => request('/api/mcp/exposure', { method: 'POST', body: { on } });

/**
 * Listens to the server's event stream. `handlers` maps an event name (`inventory`, `call`,
 * `mcp`) to a function given the event's data. Answers a function that stops listening.
 */
/**
 * Server events to `handlers` by name. Two optional ones are not events: `open()` when the
 * stream (re)connects and `error()` when it drops, so a page can tell a lost server at once.
 */
export function subscribe(handlers) {
  const { open, error, ...events } = handlers;
  const deliver = (event, data) => {
    const fn = events[event];
    if (!fn || data == null) return;
    try { fn(JSON.parse(data)); } catch { /* a malformed frame is skipped */ }
  };
  if (!auth.loginsOn()) {
    const source = new EventSource('/api/events');
    for (const name of Object.keys(events)) source.addEventListener(name, (e) => deliver(name, e.data));
    if (open) source.addEventListener('open', () => open());
    if (error) source.addEventListener('error', () => error());
    return () => source.close();
  }
  // EventSource cannot send a header, so with logins on the stream is read with fetch.
  const ac = new AbortController();
  (async () => {
    try {
      const res = await fetch('/api/events', { signal: ac.signal, headers: { accept: 'text/event-stream', ...auth.header() } });
      if (!res.ok || !res.body) throw new Error(`events answered ${res.status}`);
      open?.();
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let at;
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, at);
          buf = buf.slice(at + 2);
          deliver(/^event: ?(.*)$/m.exec(frame)?.[1], /^data: ?(.*)$/m.exec(frame)?.[1]);
        }
      }
      if (!ac.signal.aborted) error?.();
    } catch { if (!ac.signal.aborted) error?.(); }
  })();
  return () => ac.abort();
}

/** `onInventory(changed)`: the graphs that changed, by name, or null when anything may have. */
export const events = (onInventory) => subscribe({ inventory: (d) => onInventory(d.changed) });
