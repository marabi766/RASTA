import { Controller, Get, Header, Param, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId } from '@rasta/nest-common';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import { PolicyQueries, type PolicyPage } from './policy.queries';
import type { PolicyView } from './policy.state-machine';

@ApiTags('purchase-order-policies')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'purchase-order-policies', version: '1' })
export class PolicyReadController {
  constructor(private readonly queries: PolicyQueries) {}

  @Get()
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'listPurchaseOrderPolicies' })
  list(@Query() query: unknown): Promise<PolicyPage> {
    return this.queries.list(query);
  }

  @Get('pending-platform-approval')
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'listPurchaseOrderPoliciesPendingPlatformApproval' })
  pending(@Query() query: unknown): Promise<PolicyPage> {
    return this.queries.pending(query);
  }

  @Get(':id')
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'getPurchaseOrderPolicy' })
  detail(@Param('id') id: string): Promise<PolicyView> {
    return this.queries.detail(id);
  }
}
