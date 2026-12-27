import { All, Controller, Inject, MethodNotAllowedException, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { provinceApiModule, type ProvinceProfile } from '@rasta/config';
import { Public, RastaError, getContext, type AuthenticatedRequest } from '@rasta/nest-common';
import { authorizationDenialsTotal, normalizeRoute } from '@rasta/observability';
import type { Request, Response } from 'express';
import {
  ClientCancelledError,
  FORWARDABLE_METHODS,
  ProxyService,
  type ProxyResponse,
} from './proxy.service';
import { assetProjection } from './province-assets';
import { RateLimiter } from './rate-limiter';
import { isSafeMethod, rateLimitFor } from './rate-limit-rule';
import { resolveRoute, type RouteRule } from '../config/routes';
import { assertCanonicalPath, assertNoFragment } from '../http/canonical-path';
import { SERVICE_NAME, type GatewayEnv } from '../config/env';
import { RevocationGate } from '../revocation/revocation-gate';
import { GATEWAY_ENV, PROVINCE_PROFILE } from '../tokens';

/**
 * The single catch-all route.
 *
 * Order matters and is not arbitrary — each step is cheap-to-expensive, and
 * each rejects before the next one costs anything:
 *
 *   1. route lookup      unknown or non-canonical path never reaches a service
 *   2. authentication    handled by the global AuthGuard before this runs
 *   3. revocation list   a token for a revoked (user, organization) pair stops
 *                        here, in memory, before anything is counted, keyed or
 *                        sent — a retried payment included (ADR-060 addendum)
 *   4. rate limit        before doing real work, so a flood is cheap to refuse
 *   5. idempotency key   before forwarding, so a missing key never charges
 *   6. coarse role check a cheap filter, NOT the authorization decision
 *   7. province profile disabled modules also refuse retries before dispatch
 *   8. forward           prepared first: a request that cannot be sent is the
 *                        caller's 4xx, never held against the service. Then
 *                        admitted by the service's circuit breaker; refused
 *                        here never takes its HALF_OPEN probe slot
 *
 * Step 6 deserves emphasis: the service re-checks authorization independently,
 * including object-level ownership, because only it knows which record is
 * being touched. The gateway is a filter, not a trusted authority (ADR-020).
 */
@ApiExcludeController()
@Controller()
export class GatewayController {
  constructor(
    private readonly proxy: ProxyService,
    private readonly rateLimiter: RateLimiter,
    @Inject(GATEWAY_ENV) private readonly env: GatewayEnv,
    private readonly revocation: RevocationGate,
    @Inject(PROVINCE_PROFILE) private readonly profile: ProvinceProfile,
  ) {}

  @All('v1/*path')
  @Public('Authentication is decided per route from the routing table, not per controller')
  async handle(@Req() request: Request, @Res() response: Response): Promise<void> {
    // Before the route is chosen: a path the upstream would resolve to a
    // different route must never be checked against this one (L1-04).
    assertCanonicalPath(request.path);
    assertNoFragment(request.originalUrl);

    const path = request.path.replace(/^\/v1/, '');
    const route = resolveRoute(path);

    if (
      !route ||
      (route.getOnly && (request.method !== 'GET' || !route.getOnly.test(request.path)))
    ) {
      throw RastaError.notFound('Route', request.path);
    }

    const context = getContext();

    // A route without a stated public reason requires a token. Closed by
    // default: adding a route cannot accidentally expose it (AGENTS.md A-12).
    if (!route.publicReason && context.authType === 'ANONYMOUS') {
      throw RastaError.unauthenticated('This endpoint requires authentication');
    }

    this.revocation.check((request as AuthenticatedRequest).rastaAuth, response);

    await this.enforceRateLimit(request, route, path, response);
    this.enforceIdempotencyKey(request, route);
    this.enforceRouteRoles(request, route, context.roles);
    const required = provinceApiModule(request.path);
    if (required && !this.profile.modules.includes(required)) {
      throw RastaError.forbidden('This operation is disabled for this deployment');
    }

    const query = this.queryString(request);
    const project = assetProjection(request, this.profile, query);

    // The caller's disconnect travels with the request, so a probe whose
    // caller has gone gives its slot back instead of holding it to the deadline.
    const cancellation = clientCancellation(response);
    let result: ProxyResponse;
    try {
      result = await this.proxy.forward({
        service: route.service,
        method: request.method,
        path: `/v1${path}`,
        query,
        headers: request.headers,
        body: request.body,
        signal: cancellation.signal,
      });
    } catch (error) {
      // Nobody is left to answer; the socket is already closed.
      if (error instanceof ClientCancelledError) return;
      if (error instanceof MethodNotAllowedException) {
        response.setHeader('Allow', FORWARDABLE_METHODS.join(', '));
      }
      throw error;
    } finally {
      cancellation.dispose();
    }

    if (project) result = project(result);
    for (const [name, value] of Object.entries(result.headers)) {
      response.setHeader(name, value);
    }

    response.status(result.status);
    if (result.body === undefined) response.end();
    else response.json(result.body);
  }

  // -------------------------------------------------------------------------

  private async enforceRateLimit(
    request: Request,
    route: RouteRule,
    path: string,
    response: Response,
  ): Promise<void> {
    const context = getContext();

    const platformDefault = {
      limit: this.env.GATEWAY_RATE_LIMIT_MAX,
      windowSeconds: Math.ceil(this.env.GATEWAY_RATE_LIMIT_WINDOW_MS / 1000),
    };

    // A route override caps the operations it names (`appliesTo`) and leaves
    // every other request on the platform default, each in a bucket of its
    // own. `docs/06` § 6.9 limits operations — twenty document *uploads* an
    // hour — while the routing table matches on a prefix, so applying such a
    // cap to GET as well would lock a user out of their own listing screen for
    // an hour (`rateLimitFor`).
    const { bucket, rule } = rateLimitFor(route, request.method, path, platformDefault);

    // Anonymous traffic is limited by IP; there is no better identifier, and
    // this is the one surface reachable without a token.
    const scope = context.userId ? 'user' : 'ip';
    const identifier = context.userId ?? request.ip ?? request.socket.remoteAddress ?? 'unknown';

    const effectiveRule = context.userId
      ? rule
      : {
          limit: Math.min(rule.limit, this.env.GATEWAY_ANON_RATE_LIMIT_MAX),
          windowSeconds: rule.windowSeconds,
        };

    const result = await this.rateLimiter.consume(`${scope}:${bucket}`, identifier, effectiveRule);

    response.setHeader('X-RateLimit-Limit', String(result.limit));
    response.setHeader('X-RateLimit-Remaining', String(result.remaining));
    response.setHeader('X-RateLimit-Reset', String(result.resetAt));

    if (!result.allowed) {
      response.setHeader('Retry-After', String(Math.max(1, result.retryAfterSeconds)));
      throw new RastaError('RATE_LIMIT_EXCEEDED', 'Too many requests', {
        internalContext: { scope, route: bucket },
      });
    }

    // A tenant-wide ceiling on top of the per-user one, so a single busy
    // organization cannot consume the platform's capacity.
    if (context.organizationId) {
      const tenantResult = await this.rateLimiter.consume('tenant', context.organizationId, {
        limit: this.env.GATEWAY_TENANT_RATE_LIMIT_MAX,
        windowSeconds: Math.ceil(this.env.GATEWAY_RATE_LIMIT_WINDOW_MS / 1000),
      });

      if (!tenantResult.allowed) {
        response.setHeader('Retry-After', String(Math.max(1, tenantResult.retryAfterSeconds)));
        throw new RastaError('RATE_LIMIT_EXCEEDED', 'Organization request quota exceeded', {
          internalContext: { organizationId: context.organizationId },
        });
      }
    }
  }

  private enforceIdempotencyKey(request: Request, route: RouteRule): void {
    if (!route.requiresIdempotencyKey) return;
    if (isSafeMethod(request.method)) return;
    if (request.method === 'POST' && route.readOnlyPost?.test(request.path)) return;

    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key.trim().length === 0) {
      // Refused rather than generated. A key the server invents is useless:
      // the client's retry would carry a different one and charge twice, which
      // is the exact failure this guards against (docs/06 § 6.8).
      throw RastaError.validation([
        {
          path: 'headers.idempotency-key',
          message:
            'This endpoint has financial or irreversible effects and requires an Idempotency-Key header',
          code: 'required',
        },
      ]);
    }
  }

  private enforceRouteRoles(request: Request, route: RouteRule, roles: readonly string[]): void {
    if (!route.roles) return;
    if (route.roles.some((role) => roles.includes(role))) return;

    authorizationDenialsTotal.inc({
      service: SERVICE_NAME,
      reason: 'route_role',
      route: normalizeRoute(request.path),
    });

    throw RastaError.forbidden('You do not have permission to access this resource');
  }

  private queryString(request: Request): string {
    const index = request.originalUrl.indexOf('?');
    return index === -1 ? '' : request.originalUrl.slice(index);
  }
}

/**
 * An `AbortSignal` that fires when the caller's connection closes before the
 * response was written. Already aborted if it closed before this was asked —
 * a `close` listener added afterwards would never fire. `dispose` removes the
 * listener.
 */
export function clientCancellation(
  response: Pick<Response, 'closed' | 'writableFinished' | 'once' | 'off'>,
): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableFinished) controller.abort();
  };
  if (response.closed) {
    if (!response.writableFinished) controller.abort();
    return { signal: controller.signal, dispose: () => undefined };
  }
  response.once('close', onClose);
  return { signal: controller.signal, dispose: () => response.off('close', onClose) };
}
