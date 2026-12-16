import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES, organizationIdSchema } from '@rasta/contracts';
import {
  InternalHttpClient,
  InternalTokenService,
  RastaError,
  getContext,
  readCappedText,
  upstreamExchange,
} from '@rasta/nest-common';
import { z } from 'zod';
import { SERVICE_NAME, type MarketplaceEnv } from '../config/env';
import { ENV } from '../tokens';

const SUPPLIER_SERVICE = 'supplier-service';
const MAX_ELIGIBILITY_BYTES = 1024;
const eligibilitySchema = z.strictObject({
  organizationId: organizationIdSchema,
  eligible: z.boolean(),
});

@Injectable()
export class OrderSupplierStanding {
  constructor(
    @Inject(ENV) private readonly env: MarketplaceEnv,
    private readonly tokens: InternalTokenService,
  ) {}

  async isEligible(organizationId: string): Promise<boolean> {
    const sender = await new InternalHttpClient(this.tokens).authorize({
      from: SERVICE_NAME,
      to: SUPPLIER_SERVICE,
      purpose: 'SERVICE',
      organizationId,
    });
    const url =
      this.env.SUPPLIER_SERVICE_URL.replace(/\/+$/, '') + '/v1/suppliers/order-eligibility';
    return upstreamExchange(
      SUPPLIER_SERVICE,
      this.env.MARKETPLACE_SUPPLIER_REQUEST_TIMEOUT_MS,
      (signal) =>
        sender.send(url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'cache-control': 'no-store',
            'x-correlation-id': getContext().correlationId,
          },
          signal,
        }),
      async (response) => {
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
        }
        const text = await readCappedText(response, MAX_ELIGIBILITY_BYTES);
        let body: unknown;
        try {
          body = JSON.parse(text ?? '');
        } catch {
          throw RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
        }
        const parsed = eligibilitySchema.safeParse(body);
        if (!parsed.success || parsed.data.organizationId !== organizationId) {
          throw RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
        }
        return parsed.data.eligible;
      },
    );
  }

  async assertEligible(organizationId: string): Promise<void> {
    if (!(await this.isEligible(organizationId))) {
      const message = 'Supplier is not eligible for this order';
      throw new RastaError(ERROR_CODES.BUSINESS_RULE_VIOLATION, message, {
        details: [{ path: 'lines', code: 'SUPPLIER_NOT_ELIGIBLE', message }],
      });
    }
  }
}
