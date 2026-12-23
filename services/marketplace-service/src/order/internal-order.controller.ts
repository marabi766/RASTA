import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AllowService, getContext, getOrganizationId, RastaError } from '@rasta/nest-common';
import { ECONOMIC_SERVICE, type MarketplaceEnv } from '../config/env';
import { assertPartsEnabled } from '../config/province-profile';
import { ENV } from '../tokens';
import { OrderService, type OrderPurchaseEvidence } from './order.service';

@ApiTags('orders-internal')
@Controller({ path: 'internal/orders', version: '1' })
export class InternalOrderController {
  constructor(
    private readonly orders: OrderService,
    @Inject(ENV) private readonly env: MarketplaceEnv,
  ) {}

  @Get(':id/purchase-evidence')
  @Header('Cache-Control', 'private, no-store')
  @AllowService(ECONOMIC_SERVICE)
  @ApiOperation({
    summary: 'Read verified purchase evidence for economic-service (internal, ADR-061)',
    description:
      'Requires parts and a service token signed for the buyer. Returns the completed order’s ' +
      'identifiers, placing user, exact IRR minor units, UTC timestamps and clearance flags. ' +
      'Missing, foreign and unverified orders have the same 404 response.',
  })
  async purchaseEvidence(@Param('id') id: string): Promise<OrderPurchaseEvidence> {
    // AllowService limits service callers but still admits authenticated users.
    const context = getContext();
    if (context.authType !== 'SERVICE' || context.callerService !== ECONOMIC_SERVICE) {
      throw RastaError.forbidden('Purchase evidence is reserved for economic-service');
    }
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    getOrganizationId();
    const evidence = await this.orders.purchaseEvidence(id);
    if (!evidence) throw RastaError.notFound('Order');
    return evidence;
  }
}
