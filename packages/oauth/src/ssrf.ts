import { lookup } from 'node:dns/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { LookupFunction } from 'node:net';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF guard for outbound fetches made on behalf of a remote party (CIMD documents).
 * Ranges follow contracts/events-and-wake.md "SSRF-safe fetch".
 */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['255.255.255.255', 32]
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8]
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** Expand an IPv6 literal to 8 hextets (handles :: and a trailing dotted IPv4). */
function ipv6Hextets(addr: string): number[] | null {
  let a = addr.toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) {
    const o = dotted[1]!.split('.').map(Number);
    if (o.some((n) => n > 255)) return null;
    a = a.slice(0, -dotted[1]!.length) + ((o[0]! << 8) | o[1]!).toString(16) + ':' + ((o[2]! << 8) | o[3]!).toString(16);
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const parts = [...head, ...Array(fill).fill('0'), ...tail];
  if (parts.length !== 8) return null;
  const nums = parts.map((p) => parseInt(p, 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

/** True when the address is globally routable (not loopback, private, link-local, documentation, multicast, ...). */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family !== 6) return false;
  if (blocked.check(address, 'ipv6')) return false;
  const h = ipv6Hextets(address);
  if (!h) return false;
  // IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96): judge the embedded IPv4 address.
  const embedded = (): string => `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`;
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return !blocked.check(embedded(), 'ipv4');
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return !blocked.check(embedded(), 'ipv4');
  return true;
}

export class SafeFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafeFetchError';
  }
}

/**
 * Resolve a hostname and check every address. Returns the addresses to connect to.
 * With allowPrivate the check is skipped (dev only) and an empty list means "use normal DNS".
 */
export async function resolvePublicHost(hostname: string, allowPrivate: boolean): Promise<Array<{ address: string; family: number }>> {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (allowPrivate) return [];
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new SafeFetchError('address is not public');
    return [{ address: host, family: isIP(host) }];
  }
  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new SafeFetchError('host does not resolve');
  }
  if (addrs.length === 0) throw new SafeFetchError('host does not resolve');
  if (addrs.some((a) => !isPublicAddress(a.address))) throw new SafeFetchError('address is not public');
  return addrs;
}

export interface LimitedResponse {
  status: number;
  body: string;
}

/**
 * GET an https URL safely: public addresses only (unless allowPrivate), connects to the validated
 * address while sending the original Host and SNI, no redirects (3xx is an error), timeout, size cap.
 * fetchImpl (tests) replaces the transport but the URL and address checks still apply.
 */
export async function safeGet(
  url: string,
  opts: { allowPrivate: boolean; timeoutMs: number; maxBytes: number; fetchImpl?: typeof fetch | undefined }
): Promise<LimitedResponse> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new SafeFetchError('invalid URL');
  }
  if (u.protocol !== 'https:') throw new SafeFetchError('only https URLs are fetched');
  const addrs = await resolvePublicHost(u.hostname, opts.allowPrivate);

  let res: LimitedResponse;
  if (opts.fetchImpl) {
    res = await fetchLimited(opts.fetchImpl, u.toString(), opts.timeoutMs, opts.maxBytes);
  } else {
    res = await httpsGetPinned(u, addrs[0] ?? null, opts.timeoutMs, opts.maxBytes);
  }
  if (res.status >= 300 && res.status < 400) throw new SafeFetchError('redirects are not followed');
  return res;
}

async function fetchLimited(fetchImpl: typeof fetch, url: string, timeoutMs: number, maxBytes: number): Promise<LimitedResponse> {
  let r: Response;
  try {
    r = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new SafeFetchError('fetch failed');
  }
  const body = await readCapped(r, maxBytes);
  return { status: r.status, body };
}

/** Read a fetch Response body with a byte cap. */
export async function readCapped(r: Response, maxBytes: number): Promise<string> {
  if (!r.body) return '';
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new SafeFetchError('response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function httpsGetPinned(u: URL, pinned: { address: string; family: number } | null, timeoutMs: number, maxBytes: number): Promise<LimitedResponse> {
  return new Promise((resolve, reject) => {
    const host = u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname;
    const pinnedLookup: LookupFunction | undefined = pinned
      ? (_hostname, options, cb) => {
          if (options && options.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
          else cb(null, pinned.address, pinned.family);
        }
      : undefined;
    const options: RequestOptions = {
      protocol: 'https:',
      hostname: host,
      port: u.port ? Number(u.port) : 443,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'moot-oauth' },
      ...(isIP(host) ? {} : { servername: host }),
      ...(pinnedLookup ? { lookup: pinnedLookup } : {})
    };
    const req = httpsRequest(
      options,
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new SafeFetchError('response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (e) => {
          clearTimeout(timer);
          reject(e instanceof SafeFetchError ? e : new SafeFetchError('fetch failed'));
        });
      }
    );
    const timer = setTimeout(() => req.destroy(new SafeFetchError('timeout')), timeoutMs);
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e instanceof SafeFetchError ? e : new SafeFetchError('fetch failed'));
    });
    req.end();
  });
}
