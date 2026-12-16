import { Inject, Injectable, Optional } from '@nestjs/common';
import { isoDateTime } from '@rasta/contracts';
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

const IDENTITY = 'identity-service';
const MAX_RESPONSE_BYTES = 64 * 1024;
const id = z.string().min(1).max(64);
const liveSchema = z.strictObject({
  userId: id,
  asOf: z.string().check(isoDateTime()),
  memberships: z
    .array(z.strictObject({ organizationId: id, roles: z.array(id).max(100) }))
    .max(1000),
});

@Injectable()
export class OpeningMemberships {
  constructor(
    @Inject(ENV) private readonly env: ProcurementEnv,
    private readonly tokens: InternalTokenService,
    @Optional() @Inject('OPENING_IDENTITY_TRANSPORT') private readonly transport?: typeof fetch,
  ) {}
  async read(userId: string): Promise<z.infer<typeof liveSchema>['memberships']> {
    try {
      if (userId === '.' || userId === '..') throw RastaError.upstreamUnavailable(IDENTITY);
      // Identity's cross-organization COI endpoint requires a tenant-less SERVICE token.
      const sender = await new InternalHttpClient(this.tokens, this.transport).authorize({
        from: SERVICE_NAME,
        to: IDENTITY,
        purpose: 'SERVICE',
      });
      const base = this.env.IDENTITY_SERVICE_URL.replace(/\/+$/, '');
      const url = base + '/v1/users/' + encodeURIComponent(userId) + '/organizations';
      return await exchangeWithDeadline(
        this.env.PROCUREMENT_IDENTITY_REQUEST_TIMEOUT_MS,
        (signal) =>
          sender.send(url, {
            method: 'GET',
            headers: { accept: 'application/json', 'x-correlation-id': getContext().correlationId },
            signal,
          }),
        async (response) => {
          if (response.status !== 200 || response.redirected)
            throw RastaError.upstreamUnavailable(IDENTITY);
          const answer = liveSchema.parse(await readBoundedJson(response, MAX_RESPONSE_BYTES));
          if (
            answer.userId !== userId ||
            new Set(answer.memberships.map((m) => m.organizationId)).size !==
              answer.memberships.length
          )
            throw RastaError.upstreamUnavailable(IDENTITY);
          return answer.memberships;
        },
      );
    } catch {
      throw RastaError.upstreamUnavailable(IDENTITY);
    }
  }
}
