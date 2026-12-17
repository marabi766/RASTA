import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey, type KeyLike } from 'jose';
import { z } from 'zod';
import { legacyParse } from '@rasta/contracts';

import { BodyDeadlineError, readBoundedJson } from './bounded-body';
import { CredentialRedirectRefusedError, credentialFetch } from './credential-fetch';

/**
 * The four OIDC steps this portal needs, on the server (ADR-059 § 2).
 *
 * Written against `fetch` and `jose` rather than pulling in an OIDC client
 * library. The flow here is narrow — build an authorization URL with PKCE,
 * exchange the code, verify the id token, refresh — and each step is a few
 * lines with a test. `jose` is already what the gateway verifies tokens with,
 * so nothing new enters the repository's dependency surface.
 *
 * ## PKCE is used even though the client is public and confidential clients
 * exist
 *
 * `rasta-web` is a public client in the development realm because it was
 * provisioned for a browser flow. PKCE is what makes an authorization code
 * useless to anybody who intercepts it: the code can only be exchanged by
 * whoever holds the verifier, and the verifier never leaves this process.
 */

/** The endpoints, derived from the issuer the way Keycloak lays them out. */
export interface OidcEndpoints {
  readonly authorization: string;
  readonly token: string;
  readonly jwks: string;
  readonly endSession: string;
}

export function endpointsFor(issuer: string): OidcEndpoints {
  const base = issuer.replace(/\/+$/, '');
  return {
    authorization: `${base}/protocol/openid-connect/auth`,
    token: `${base}/protocol/openid-connect/token`,
    jwks: `${base}/protocol/openid-connect/certs`,
    endSession: `${base}/protocol/openid-connect/logout`,
  };
}

/** One login attempt, held in a short-lived cookie until the callback returns. */
export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

/**
 * A verifier and its challenge.
 *
 * `S256` only. The `plain` method is still in the specification and is worth
 * nothing: it sends the verifier itself, which is the one thing PKCE exists to
 * keep off the wire.
 */
export function newPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export interface AuthorizationRequest {
  readonly endpoints: OidcEndpoints;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly challenge: string;
  /**
   * `login`: the provider asks for credentials again even over a live
   * single sign-on session — how a person whose account the portal refuses
   * signs in with another one (`app/account/recovery`; PR 405 review 2, F3).
   * Keycloak 26 honours `login`; `select_account` it only passes to a brokered
   * provider, so it is not offered.
   */
  readonly prompt?: 'login';
  readonly uiLocale?: 'fa';
}

/**
 * The URL the browser is redirected to.
 *
 * `state` and `nonce` are separate and both required: `state` ties the
 * callback to the request this server started, and `nonce` ties the id token
 * to it. A flow that reuses one value for both is a flow where a replayed
 * token passes the check that was supposed to catch it.
 */
export function authorizationUrl(request: AuthorizationRequest): string {
  const url = new URL(request.endpoints.authorization);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', request.clientId);
  url.searchParams.set('redirect_uri', request.redirectUri);
  url.searchParams.set('scope', 'openid profile email');
  url.searchParams.set('state', request.state);
  url.searchParams.set('nonce', request.nonce);
  url.searchParams.set('code_challenge', request.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (request.uiLocale) url.searchParams.set('ui_locales', request.uiLocale);
  if (request.prompt === 'login') url.searchParams.set('prompt', 'login');
  return url.toString();
}

/** What Keycloak returns from the token endpoint, reduced to what is used. */
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  id_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  token_type: z.string(),
});

export type TokenResponse = z.infer<typeof tokenResponseSchema>;

export class OidcError extends Error {
  constructor(
    /**
     * `INVALID_GRANT` is the one terminal answer: the provider looked at the
     * code or refresh token and refused it (RFC 6749 § 5.2). Everything else —
     * no answer, a 5xx, a body that is not a token response — says nothing
     * about the grant and may succeed on a retry.
     */
    readonly reason:
      'TOKEN_REQUEST_FAILED' | 'INVALID_GRANT' | 'MALFORMED_RESPONSE' | 'ID_TOKEN_REJECTED',
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'OidcError';
  }
}

/**
 * How long this portal waits on the token endpoint before giving up.
 *
 * Named for the same reason as `GATEWAY_TIMEOUT_MS` in `gateway.ts`: without
 * it, a provider that accepts the connection and never answers holds the
 * login callback — or, on a refresh, the request of a person who was simply
 * navigating — for as long as the runtime's own socket timeout. Shorter than
 * the gateway's: a token grant is one small form post that Keycloak answers
 * from memory, and a person is watching a blank page while it runs.
 *
 * Expiry fails closed. It lands in the same `catch` as a refused connection,
 * so a login that ran out of time is a failed login, and a refresh that ran
 * out of time is a session that has to sign in again — never a session
 * carried on with tokens nobody confirmed.
 */
const TOKEN_ENDPOINT_TIMEOUT_MS = 10_000;

/** Byte ceiling of a token endpoint answer, decoded (PR #722 r1 F1). */
const MAX_TOKEN_BODY_BYTES = 256 * 1024;

async function postForm(
  endpoint: string,
  body: Record<string, string>,
  // Absent: credentialFetch's own fetch, the only raw one (Q-155 boundary).
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number = TOKEN_ENDPOINT_TIMEOUT_MS,
): Promise<TokenResponse> {
  // One deadline for the whole exchange, body included: the signal stays
  // attached to the response, so a provider that sends headers and then
  // stalls mid-body is cut off by the same timer.
  const signal = AbortSignal.timeout(timeoutMs);
  // Checked between body chunks too: the timer cannot fire while an
  // always-ready body keeps the microtask queue busy (PR #722 r1 F2).
  const deadlineAt = performance.now() + timeoutMs;

  let response: Response;
  try {
    // Never follows a redirect: a 307/308 would resend this form — the code
    // and its PKCE verifier, or the refresh token — to wherever the Location
    // points, and a followed answer is not the provider's (Q-155).
    response = await credentialFetch(
      endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams(body).toString(),
        cache: 'no-store',
        signal,
      },
      fetchImpl,
    );
  } catch (error) {
    // A redirect says nothing about the grant: never INVALID_GRANT, so a
    // refresh it answers leaves the session as any unanswered one does.
    if (error instanceof CredentialRedirectRefusedError) {
      throw new OidcError('TOKEN_REQUEST_FAILED', 'the identity provider answered with a redirect');
    }
    // The error object is not forwarded: it can carry the request body, and
    // the request body is a refresh token or an authorization code.
    throw new OidcError(
      'TOKEN_REQUEST_FAILED',
      signal.aborted
        ? `the identity provider did not answer within ${timeoutMs} ms`
        : 'the identity provider did not answer',
    );
  }

  if (!response.ok) {
    // Only the standard `error` code is read from the body, and only to tell
    // a refused grant from everything else. The message carries the status
    // and that code, nothing more: Keycloak's error bodies are also where a
    // token can end up echoed back.
    if (response.status === 400 && (await errorCodeOf(response, deadlineAt)) === 'invalid_grant') {
      throw new OidcError(
        'INVALID_GRANT',
        'the identity provider refused the grant (invalid_grant)',
      );
    }
    throw new OidcError(
      'TOKEN_REQUEST_FAILED',
      `the identity provider answered ${response.status}`,
    );
  }

  let payload: unknown;
  try {
    payload = await readBoundedJson(response, MAX_TOKEN_BODY_BYTES, deadlineAt);
  } catch (error) {
    // A body cut off by the deadline is a provider that stopped answering,
    // not one that answered with something other than JSON.
    if (signal.aborted || error instanceof BodyDeadlineError) {
      throw new OidcError(
        'TOKEN_REQUEST_FAILED',
        `the identity provider did not finish answering within ${timeoutMs} ms`,
      );
    }
    throw new OidcError('MALFORMED_RESPONSE', 'the token response was not JSON');
  }

  const parsed = legacyParse(tokenResponseSchema, payload);
  if (!parsed.success) {
    throw new OidcError(
      'MALFORMED_RESPONSE',
      `the token response is missing ${parsed.refusal.issues.map((i) => i.path.join('.')).join(', ')}`,
    );
  }
  return parsed.data;
}

/** The RFC 6749 § 5.2 `error` code of an error response, or null. Never throws. */
async function errorCodeOf(response: Response, deadlineAt: number): Promise<string | null> {
  try {
    const body: unknown = await readBoundedJson(response, MAX_TOKEN_BODY_BYTES, deadlineAt);
    const code = (body as { error?: unknown } | null)?.error;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

export interface ExchangeRequest {
  readonly endpoints: OidcEndpoints;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly verifier: string;
  /** Overrides {@link TOKEN_ENDPOINT_TIMEOUT_MS}. Exists for tests. */
  readonly timeoutMs?: number;
}

export function exchangeCode(
  request: ExchangeRequest,
  fetchImpl?: typeof fetch,
): Promise<TokenResponse> {
  return postForm(
    request.endpoints.token,
    {
      grant_type: 'authorization_code',
      client_id: request.clientId,
      redirect_uri: request.redirectUri,
      code: request.code,
      code_verifier: request.verifier,
    },
    fetchImpl,
    request.timeoutMs,
  );
}

export function refreshTokens(
  request: {
    endpoints: OidcEndpoints;
    clientId: string;
    refreshToken: string;
    /** Overrides {@link TOKEN_ENDPOINT_TIMEOUT_MS}. Exists for tests. */
    timeoutMs?: number;
  },
  fetchImpl?: typeof fetch,
): Promise<TokenResponse> {
  return postForm(
    request.endpoints.token,
    {
      grant_type: 'refresh_token',
      client_id: request.clientId,
      refresh_token: request.refreshToken,
    },
    fetchImpl,
    request.timeoutMs,
  );
}

/** What the id token is trusted to tell this portal, and nothing beyond it. */
const idTokenClaimsSchema = z.object({
  sub: z.string().min(1),
  nonce: z.string().min(1),
  preferred_username: z.string().min(1).optional(),
  email: z.string().optional(),
});

export interface VerifiedIdentity {
  readonly subject: string;
  readonly username: string;
  // No organization: the access token's is the only one the portal reads
  // (`session-organization.ts`); the id token's claim was a second copy.
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwksFor(url: string): ReturnType<typeof createRemoteJWKSet> {
  let set = jwksCache.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url));
    jwksCache.set(url, set);
  }
  return set;
}

/**
 * Verifies the id token and binds it to this login attempt.
 *
 * The signature is checked even though the token arrived over TLS from a
 * direct server-to-server call, and the reason is the nonce rather than the
 * transport: without verifying, the nonce is just a string in an unverified
 * blob, and the replay check it exists for proves nothing.
 *
 * The issuer and audience are checked too, so a token minted by a different
 * realm — or for a different client — cannot open a session here.
 */
export async function verifyIdToken(
  idToken: string,
  expectations: { issuer: string; clientId: string; jwksUri: string; nonce: string },
  /**
   * The key material, defaulting to the realm's published JWKS.
   *
   * A seam, and a narrow one: the tests sign a token with a key they hold so
   * they can exercise the nonce, issuer and audience checks without a network
   * call. Production passes nothing and gets the remote key set.
   */
  keys: JWTVerifyGetKey | KeyLike | Uint8Array = jwksFor(expectations.jwksUri),
): Promise<VerifiedIdentity> {
  let claims: unknown;
  const options = {
    issuer: expectations.issuer.replace(/\/+$/, ''),
    audience: expectations.clientId,
    // jose checks `exp` only when it is present; an id token without one
    // would verify forever. Keycloak always sets it, so this refuses only a
    // token that did not come from the realm.
    requiredClaims: ['exp'],
  };
  try {
    // Branching rather than passing the union: `jwtVerify` is overloaded on
    // "a key" against "a function that finds one", and a union of the two
    // satisfies neither signature.
    const verified =
      typeof keys === 'function'
        ? await jwtVerify(idToken, keys, options)
        : await jwtVerify(idToken, keys, options);
    claims = verified.payload;
  } catch {
    throw new OidcError(
      'ID_TOKEN_REJECTED',
      'signature, issuer, audience or expiry did not verify',
    );
  }

  const parsed = idTokenClaimsSchema.safeParse(claims);
  if (!parsed.success) {
    throw new OidcError('ID_TOKEN_REJECTED', 'the id token is missing a required claim');
  }
  if (parsed.data.nonce !== expectations.nonce) {
    // A token that verifies but answers a different login attempt is a replay.
    throw new OidcError('ID_TOKEN_REJECTED', 'the nonce does not match this login attempt');
  }

  return {
    subject: parsed.data.sub,
    username: parsed.data.preferred_username ?? parsed.data.email ?? parsed.data.sub,
  };
}

/** A fresh opaque value for `state` or `nonce`. */
export function newOpaqueValue(): string {
  return randomBytes(32).toString('base64url');
}
