/** Framework-agnostic helpers for HTTP handlers. */

/**
 * Client IP for audit hashing and rate limiting. Behind Azure Container Apps ingress set
 * MOOT_TRUST_PROXY=true so the left-most X-Forwarded-For entry is used.
 */
export function resolveClientIp(
  headers: { get(name: string): string | null | undefined },
  remoteAddress: string | null | undefined,
  trustProxy: boolean
): string | null {
  if (trustProxy) {
    const xff = headers.get('x-forwarded-for');
    if (xff) {
      const first = xff.split(',')[0]?.trim();
      if (first) return first;
    }
  }
  return remoteAddress ?? null;
}
