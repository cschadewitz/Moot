import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { httpsGetPinned, safeGet, SafeFetchError } from '../src/ssrf.js';

let server: Server | null = null;
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
});

describe('safeGet without a fetch hook', () => {
  it('refuses http and private hosts before connecting', async () => {
    const opts = { allowPrivate: false, timeoutMs: 1000, maxBytes: 1024 };
    await expect(safeGet('http://example.com/x', opts)).rejects.toThrow(/only https/);
    await expect(safeGet('https://127.0.0.1:9/x', opts)).rejects.toThrow(/not public/);
    await expect(safeGet('https://localhost:9/x', opts)).rejects.toThrow(/not public/);
    await expect(safeGet('https://[fd00::1]:9/x', opts)).rejects.toThrow(/not public/);
  });

  it('connects to the pinned address while sending the original host as TLS SNI', async () => {
    let received = Buffer.alloc(0);
    const gotHello = new Promise<void>((resolve) => {
      server = createServer((sock) => {
        sock.on('data', (d: Buffer) => {
          received = Buffer.concat([received, d]);
          resolve();
          sock.destroy();
        });
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const port = (server!.address() as { port: number }).port;
    // ".invalid" never resolves in DNS, so reaching the server proves the pinned address was used.
    const p = httpsGetPinned(new URL(`https://moot-pin-test.invalid:${port}/doc.json`), { address: '127.0.0.1', family: 4 }, 2000, 1024);
    await expect(p).rejects.toBeInstanceOf(SafeFetchError);
    await gotHello;
    expect(received[0]).toBe(0x16); // TLS handshake record
    expect(received.includes(Buffer.from('moot-pin-test.invalid'))).toBe(true);
  });

  it('times out', async () => {
    server = createServer((sock) => {
      sockets.add(sock); // accept and never answer
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const port = (server!.address() as { port: number }).port;
    const started = Date.now();
    await expect(httpsGetPinned(new URL(`https://slow.invalid:${port}/x`), { address: '127.0.0.1', family: 4 }, 300, 1024)).rejects.toThrow(/timeout/);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
