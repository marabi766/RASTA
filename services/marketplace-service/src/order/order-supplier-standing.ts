import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES, isoDateTime } from '@rasta/contracts';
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
const MAX_STANDING_BYTES = 256 * 1024;
const instant = z.string().check(isoDateTime());

// The same owner contract as an RFQ decision (ADR-070 § 3). Missing approval
// fields or an unexpected payload cannot establish eligibility.
const standingSchema = z.strictObject({
  organizationId: z.string().min(1).max(64),
  contractingApprovedAt: instant.nullable(),
  goodsSupplyApprovedAt: instant.nullable(),
  suspensions: z.array(
    z.strictObject({
      suspensionId: z.string().min(1).max(64),
      suspendedAt: instant,
      reinstatedAt: instant.nullable(),
    }),
  ),
  asOf: instant,
});

@Injectable()
export class OrderSupplierStanding {
  constructor(
    @Inject(ENV) private readonly env: MarketplaceEnv,
    private readonly tokens: InternalTokenService,
  ) {}

  async assertEligible(organizationId: string): Promise<void> {
    const sender = await new InternalHttpClient(this.tokens).authorize({
      from: SERVICE_NAME,
      to: SUPPLIER_SERVICE,
      purpose: 'SERVICE',
    });
    const url =
      this.env.SUPPLIER_SERVICE_URL.replace(/\/+$/, '') +
      '/v1/suppliers/standing-snapshot/' +
      encodeURIComponent(organizationId);
    const eligible = await upstreamExchange(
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
        const text = await readCappedText(response, MAX_STANDING_BYTES);
        let body: unknown;
        try {
          body = JSON.parse(text ?? '');
        } catch {
          throw RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
        }
        const parsed = standingSchema.safeParse(body);
        if (!parsed.success || parsed.data.organizationId !== organizationId) {
          throw RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
        }
        return (
          parsed.data.goodsSupplyApprovedAt !== null &&
          !parsed.data.suspensions.some((episode) => episode.reinstatedAt === null)
        );
      },
    );
    if (!eligible) {
      const message = 'Supplier is not eligible for this order';
      throw new RastaError(ERROR_CODES.BUSINESS_RULE_VIOLATION, message, {
        details: [{ path: 'lines', code: 'SUPPLIER_NOT_ELIGIBLE', message }],
      });
    }
  }
}
