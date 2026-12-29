import { Inject, Injectable, Optional } from '@nestjs/common';
import { apiErrorSchema, errorDetailSchema, organizationIdSchema } from '@rasta/contracts';
import {
  CORRELATION_ID_HEADER,
  exchangeWithDeadline,
  getContext,
  InternalHttpClient,
  InternalTokenService,
  isServiceCorrelationId,
  RastaError,
  readBoundedJson,
} from '@rasta/nest-common';
import { z } from 'zod';
import { SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { ENV } from '../tokens';

export const POLICY_HIERARCHY_TRANSPORT = 'POLICY_HIERARCHY_TRANSPORT';
const DIRECTORY = 'organization-service';
const MAX_RESPONSE_BYTES = 1024;
const confirmation = z.strictObject({
  id: organizationIdSchema,
  hierarchyVersion: z.int().positive(),
});
// A 404 can suspend a policy. Never strip conflicting evidence from the error envelope.
const outside = z.strictObject({
  code: z.literal('NOT_FOUND'),
  message: z.literal('Organization not found'),
  correlationId: apiErrorSchema.shape.correlationId.refine(isServiceCorrelationId),
  traceId: apiErrorSchema.shape.traceId,
  timestamp: apiErrorSchema.shape.timestamp.optional(),
  path: apiErrorSchema.shape.path.unwrap(),
  details: z.array(z.strictObject(errorDetailSchema.shape)).optional(),
});

@Injectable()
export class PolicyHierarchy {
  constructor(
    @Inject(ENV) private readonly env: ProcurementEnv,
    private readonly tokens: InternalTokenService,
    @Optional() @Inject(POLICY_HIERARCHY_TRANSPORT) private readonly transport?: typeof fetch,
  ) {}

  /** Only the provider's own negative answer can suspend an existing policy (D-041). */
  async withinVersion(scope: string, target: string): Promise<number | null> {
    try {
      const sender = await new InternalHttpClient(this.tokens, this.transport).authorize({
        from: SERVICE_NAME,
        to: DIRECTORY,
        purpose: 'SERVICE',
        organizationId: organizationIdSchema.parse(scope),
      });
      const base = this.env.ORGANIZATION_SERVICE_URL.replace(/\/+$/, '');
      const path = '/v1/organizations/' + encodeURIComponent(organizationIdSchema.parse(target));
      const { correlationId } = getContext();
      if (!isServiceCorrelationId(correlationId)) throw RastaError.upstreamUnavailable(DIRECTORY);
      return await exchangeWithDeadline(
        this.env.PROCUREMENT_ORGANIZATION_REQUEST_TIMEOUT_MS,
        (signal) =>
          sender.send(base + path, {
            method: 'GET',
            headers: { accept: 'application/json', [CORRELATION_ID_HEADER]: correlationId },
            signal,
          }),
        async (response) => {
          if (response.redirected || (response.status !== 200 && response.status !== 404))
            throw RastaError.upstreamUnavailable(DIRECTORY);
          // A 200 names the buyer but not the signed scope. Only a 404 body carries a correlation ID.
          const echoedId = response.headers.get(CORRELATION_ID_HEADER);
          if ((response.status === 200 || echoedId !== null) && echoedId !== correlationId)
            throw RastaError.upstreamUnavailable(DIRECTORY);
          const body = await readBoundedJson(response, MAX_RESPONSE_BYTES);
          if (response.status === 404) {
            const absence = outside.parse(body);
            if (absence.path !== path || absence.correlationId !== correlationId)
              throw RastaError.upstreamUnavailable(DIRECTORY);
            return null;
          }
          const answer = confirmation.parse(body);
          if (answer.id !== target) throw RastaError.upstreamUnavailable(DIRECTORY);
          return answer.hierarchyVersion;
        },
      );
    } catch {
      throw RastaError.upstreamUnavailable(DIRECTORY);
    }
  }
}
