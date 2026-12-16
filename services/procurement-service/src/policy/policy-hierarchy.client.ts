import { Inject, Injectable, Optional } from '@nestjs/common';
import { organizationIdSchema } from '@rasta/contracts';
import {
  exchangeWithDeadline,
  getContext,
  InternalHttpClient,
  InternalTokenService,
  RastaError,
  readBoundedJson,
} from '@rasta/nest-common';
import { z } from 'zod';
import { SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { ENV } from '../tokens';

const DIRECTORY = 'organization-service';
const MAX_RESPONSE_BYTES = 1024;
const confirmation = z.strictObject({
  id: organizationIdSchema,
  hierarchyVersion: z.int().positive(),
});
const outside = z.object({
  code: z.literal('NOT_FOUND'),
  message: z.literal('Organization not found'),
});

@Injectable()
export class PolicyHierarchy {
  constructor(
    @Inject(ENV) private readonly env: ProcurementEnv,
    private readonly tokens: InternalTokenService,
    @Optional() @Inject('POLICY_HIERARCHY_TRANSPORT') private readonly transport?: typeof fetch,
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
      const url =
        base + '/v1/organizations/' + encodeURIComponent(organizationIdSchema.parse(target));
      return await exchangeWithDeadline(
        this.env.PROCUREMENT_ORGANIZATION_REQUEST_TIMEOUT_MS,
        (signal) =>
          sender.send(url, {
            method: 'GET',
            headers: { accept: 'application/json', 'x-correlation-id': getContext().correlationId },
            signal,
          }),
        async (response) => {
          if (response.redirected || (response.status !== 200 && response.status !== 404))
            throw RastaError.upstreamUnavailable(DIRECTORY);
          const body = await readBoundedJson(response, MAX_RESPONSE_BYTES);
          if (response.status === 404) {
            outside.parse(body);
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
