import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, Roles, zodPipe } from '@rasta/nest-common';
import type { z } from 'zod';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import { idempotentRequest, type IdempotencyHeaders } from '../shared/idempotency';
import { policyCommand, policyDraft, policyId } from './dto';
import { PolicyCommands } from './policy.commands';
import { PolicyQueries } from './policy.queries';
import { PLATFORM, UNION } from './policy.state-machine';

@ApiTags('purchase-order-policies')
@ApiHeader({ name: 'Idempotency-Key', required: true })
@UseGuards(RfqEnabledGuard)
@RequirePlatformUserId()
@Roles(UNION, PLATFORM)
@Controller({ path: 'purchase-order-policies', version: '1' })
export class PolicyWriteController {
  constructor(
    private readonly commands: PolicyCommands,
    private readonly queries: PolicyQueries,
  ) {}

  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'writePurchaseOrderPolicy' })
  draft(
    @Body(zodPipe(policyDraft)) input: z.infer<typeof policyDraft>,
    @Headers() headers: IdempotencyHeaders,
  ): ReturnType<PolicyCommands['execute']> {
    return this.commands.execute({ action: 'draft', input }, idempotentRequest(headers));
  }

  @Post(':id/submit')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'submitPurchaseOrderPolicy' })
  async submit(
    @Param('id', zodPipe(policyId)) id: string,
    @Body(zodPipe(policyCommand)) input: z.infer<typeof policyCommand>,
    @Headers() headers: IdempotencyHeaders,
  ): ReturnType<PolicyCommands['execute']> {
    const request = idempotentRequest(headers);
    // Resolve the buyer through scoped visibility. The command separately requires authorship.
    const { organizationId } = await this.queries.detail(id);
    return this.commands.execute({ action: 'submit', organizationId, id, input }, request);
  }
}
