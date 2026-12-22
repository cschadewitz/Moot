/** Package version, used in the outbound User-Agent. */
export const DELIVERY_VERSION = '0.1.0';
export const USER_AGENT = `moot-wake/${DELIVERY_VERSION}`;

/** The only MCP Events event Moot offers. */
export const MESSAGE_CREATED_EVENT = 'message.created';

/** Callback verification is reused per (agent, url) for this long. */
export const VERIFICATION_CACHE_MS = 24 * 60 * 60 * 1000;
/** After a secret rotation the previous secret also signs for this long. */
export const SECRET_ROTATION_OVERLAP_MS = 10 * 60 * 1000;
/** Expired subscriptions are deleted this long after refreshBefore. */
export const EXPIRED_SUBSCRIPTION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Events rows with no matching subscription wait this long, then are skipped. */
export const EVENTS_NO_SUBSCRIPTION_WAIT_MS = 24 * 60 * 60 * 1000;
/** Events rows with no matching subscription are re-checked this often (and at once on subscribe). */
export const EVENTS_RECHECK_MS = 60 * 1000;
