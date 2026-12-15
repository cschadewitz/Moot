import { ALL_SCOPES, type Agent, type Scope } from '@moot/shared';
import type { ClientResolver } from './clients.js';
import type { ClientRow } from './store.js';
import { agentAllowedScopes, intersectScopes, LIMITS, parseScopes } from './util.js';

/** Authorization request parameters echoed through the sign-in and consent forms, in this order. */
export const AUTHZ_PARAMS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'] as const;

const PKCE_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export interface AuthzRequest {
  client: ClientRow;
  redirectUri: string;
  redirectUriExplicit: boolean;
  codeChallenge: string;
  state: string | null;
  /** Moot scopes named in `scope` (empty = default: everything the agent allows). */
  requestedScopes: Scope[];
  resource: string | null;
  /** Canonical parameters to carry through forms and redirects. */
  params: Array<[string, string]>;
}

export type AuthzValidation =
  | { kind: 'page'; status: 400; title: string; message: string }
  | { kind: 'redirect'; location: string; error: string; client: ClientRow; redirectUri: string }
  | { kind: 'ok'; req: AuthzRequest };

/** Build the client redirect with RFC 6749 / RFC 9207 parameters, keeping any query the redirect URI already has. */
export function buildRedirect(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined) u.searchParams.set(k, v);
  }
  return u.toString();
}

export function normalizeResource(r: string): string {
  return r.replace(/\/+$/, '');
}

/**
 * Validate an authorization request (query on GET, form on POST).
 * Bad client_id / redirect_uri -> an HTML error page (never redirect). Anything else -> redirect with error, state, iss.
 */
export async function validateAuthorizeRequest(
  params: URLSearchParams,
  deps: { resolver: ClientResolver; issuer: string; resource: string; fetchKey: string | null }
): Promise<AuthzValidation> {
  const page = (message: string): AuthzValidation => ({ kind: 'page', status: 400, title: 'Authorization request rejected', message });
  if (params.getAll('client_id').length > 1) return page('The request repeats client_id.');
  if (params.getAll('redirect_uri').length > 1) return page('The request repeats redirect_uri.');
  const clientId = params.get('client_id');
  if (!clientId) return page('The request has no client_id.');
  const client = await deps.resolver.resolve(clientId, { refresh: true, fetchKey: deps.fetchKey });
  if (!client) return page('Unknown client. Register the client again (or check its client metadata document) and retry.');

  const givenRedirect = params.get('redirect_uri');
  let redirectUri: string;
  let redirectUriExplicit: boolean;
  if (givenRedirect) {
    if (!client.redirect_uris.includes(givenRedirect)) return page('The redirect_uri is not registered for this client.');
    redirectUri = givenRedirect;
    redirectUriExplicit = true;
  } else if (client.redirect_uris.length === 1) {
    redirectUri = client.redirect_uris[0]!;
    redirectUriExplicit = false;
  } else {
    return page('The request has no redirect_uri and the client registered several.');
  }

  const rawState = params.get('state');
  const state = rawState && rawState.length <= LIMITS.maxStateChars ? rawState : null;
  const fail = (error: string, description: string): AuthzValidation => ({
    kind: 'redirect',
    error,
    client,
    redirectUri,
    location: buildRedirect(redirectUri, { error, error_description: description, state, iss: deps.issuer })
  });

  for (const p of AUTHZ_PARAMS) {
    if (params.getAll(p).length > 1) return fail('invalid_request', `Parameter ${p} is repeated`);
  }
  if (rawState && rawState.length > LIMITS.maxStateChars) return fail('invalid_request', 'state is too long');

  const responseType = params.get('response_type');
  if (!responseType) return fail('invalid_request', 'response_type is required');
  if (responseType !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported');
  if (!client.grant_types.includes('authorization_code')) return fail('unauthorized_client', 'Client is not registered for authorization_code');

  const challenge = params.get('code_challenge');
  if (!challenge) return fail('invalid_request', 'code_challenge is required (PKCE with S256)');
  if (params.get('code_challenge_method') !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256');
  if (!PKCE_RE.test(challenge)) return fail('invalid_request', 'code_challenge is malformed');

  const resource = params.get('resource');
  if (resource !== null && normalizeResource(resource) !== normalizeResource(deps.resource)) {
    return fail('invalid_target', `resource must be ${deps.resource}`);
  }

  const out: Array<[string, string]> = [];
  for (const p of AUTHZ_PARAMS) {
    const v = params.get(p);
    if (v === null) continue;
    if (p === 'redirect_uri' && !redirectUriExplicit) continue;
    out.push([p, v]);
  }
  return {
    kind: 'ok',
    req: {
      client,
      redirectUri,
      redirectUriExplicit,
      codeChallenge: challenge,
      state,
      requestedScopes: parseScopes(params.get('scope')),
      resource: resource === null ? null : deps.resource,
      params: out
    }
  };
}

/**
 * Scopes for a grant: the requested Moot scopes (default all), narrowed by the client's registered scope
 * when it names Moot scopes, and by what the agent allows (moot:write only when can_write).
 */
export function grantScopes(requested: readonly Scope[], client: ClientRow, agent: Agent | null): Scope[] {
  let s: Scope[] = requested.length > 0 ? [...requested] : [...ALL_SCOPES];
  const registered = parseScopes(client.scope);
  if (registered.length > 0) s = intersectScopes(s, registered);
  if (agent) s = intersectScopes(s, agentAllowedScopes(agent));
  return s;
}

export function paramsToQuery(params: Array<[string, string]>): string {
  return new URLSearchParams(params).toString();
}
