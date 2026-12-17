/** Framework-agnostic helpers for HTTP handlers. */

/**
 * Client IP for audit hashing and rate limiting.
 *
 * proxyHops: false (default) ignores X-Forwarded-For. A number n trusts the last n proxies: each proxy
 * appends the address it saw, so the client is the n-th entry from the RIGHT of X-Forwarded-For.
 * The left-most entries are client-controlled and are never trusted. Azure Container Apps ingress
 * alone = 1 (MOOT_TRUST_PROXY=true); Front Door in front of it = 2 (MOOT_PROXY_HOPS=2).
 * `true` is accepted as 1 hop.
 */
export function resolveClientIp(
  headers: { get(name: string): string | null | undefined },
  remoteAddress: string | null | undefined,
  proxyHops: boolean | number
): string | null {
  const hops = proxyHops === true ? 1 : typeof proxyHops === 'number' ? proxyHops : 0;
  if (hops > 0) {
    const xff = headers.get('x-forwarded-for');
    if (xff) {
      const entries = xff
        .split(',')
        .map((e) => e.trim())
        .filter((e) => e.length > 0);
      const picked = entries.length >= hops ? entries[entries.length - hops] : entries[0];
      if (picked) return picked;
    }
  }
  return remoteAddress ?? null;
}
