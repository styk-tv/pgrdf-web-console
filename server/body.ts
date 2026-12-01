// Reads a request body as text, up to a ceiling.

import type { IncomingMessage } from 'node:http';

export class BodyTooLarge extends Error {
  constructor(readonly ceiling: number) { super(`the request body is larger than ${ceiling} bytes`); }
}

export function readBody(req: IncomingMessage, ceiling: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > ceiling) { over = true; chunks.length = 0; return; }   // keep draining, keep nothing
      chunks.push(chunk);
    });
    req.on('end', () => (over ? reject(new BodyTooLarge(ceiling)) : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}
