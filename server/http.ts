// The listener: one process, three mounts.
//   /mcp     the MCP endpoint for agents
//   /api/…   the JSON API
//   /        the UI's static files, served as they are
// The UI shares no code with this server. It is a folder of files that reaches /api/ over HTTP.

import { readFile, stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { Core } from '../core/index.ts';
import { createApi, refusal, sendJson } from './api/routes.ts';
import { createMcp } from './mcp/endpoint.ts';

export interface ConsoleServerOptions {
  core: Core;
  uiDir: string;
  /** Host names answered to besides the loopback names, for use behind a local reverse proxy. */
  allowedHosts: string[];
  feedIntervalMs?: number;
  shapeAutoMaxTriples?: number;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.jsx': 'text/plain; charset=utf-8',
};

// The page may load and call only its own origin.
const PAGE_HEADERS = {
  // `blob:` is for the UI's dev loader, which runs each transformed module from a blob URL.
  'content-security-policy': "default-src 'self'; script-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-cache',
};

/** `host:port`, `[::1]:port` or a bare name → the name, lower case. */
function hostName(header: string | undefined): string {
  if (!header) return '';
  const h = header.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  const colon = h.lastIndexOf(':');
  return colon === -1 ? h : h.slice(0, colon);
}

export function createConsoleServer(opts: ConsoleServerOptions): { server: http.Server; close(): Promise<void> } {
  const { core } = opts;
  const uiRoot = path.resolve(opts.uiDir);
  const allowed = new Set([...LOOPBACK, ...opts.allowedHosts.map((h) => h.toLowerCase())]);
  const api = createApi({
    core,
    feedIntervalMs: opts.feedIntervalMs ?? 2_000,
    shapeAutoMaxTriples: opts.shapeAutoMaxTriples ?? 2_000_000,
  });
  const mcp = createMcp({ core });

  const notFound = (res: ServerResponse) => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
    res.end('not found\n');
  };

  async function serveFile(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end();
      return;
    }
    let pathname: string;
    try { pathname = decodeURIComponent(url.pathname); } catch { return notFound(res); }
    if (pathname === '/') pathname = '/index.html';
    const file = path.resolve(uiRoot, `.${pathname}`);
    // Nothing outside the UI folder is ever served, however the path is spelled.
    if (!file.startsWith(uiRoot + path.sep)) return notFound(res);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return notFound(res);
    res.writeHead(200, {
      ...PAGE_HEADERS,
      'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': String(info.size),
    });
    if (req.method === 'HEAD') { res.end(); return; }
    res.end(await readFile(file));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A page on another site can make a browser call a loopback port under any name it
    // likes. Answering only to our own names is what stops that.
    if (!allowed.has(hostName(req.headers.host)))
      return sendJson(res, 403, refusal(core.door, 'host not allowed',
        `this server does not answer to the host name '${req.headers.host ?? ''}'`,
        'use a loopback name, or list the name in CONSOLE_ALLOWED_HOSTS'));
    const url = new URL(req.url ?? '/', 'http://console.invalid');
    if (url.pathname === '/mcp') return mcp.handle(req, res);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return api.handle(req, res, url);
    return serveFile(req, res, url);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      // A defect of this server, not a verdict about anything: say so, and nothing more.
      if (res.headersSent) { res.destroy(); return; }
      sendJson(res, 500, {
        outcome: 'fault', door: core.door, message: `the server failed to answer: ${e instanceof Error ? e.message : String(e)}`,
        text: `FAULT     the server failed to answer\ndoor      ${core.door}\n`,
      });
    });
  });

  return {
    server,
    async close() {
      api.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
