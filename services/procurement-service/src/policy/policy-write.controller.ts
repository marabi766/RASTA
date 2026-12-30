import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, Roles, zodPipe } from '@rasta/nest-common';
import { z } from 'zod';
import { RfqEnabledGuard } from '../rfq/rfq-enabled.guard';
import { idempotentRequest, type IdempotencyHeaders } from '../shared/idempotency';
import { policyCommand, policyDraft, policyId, policyRejection } from './dto';
import { PolicyCommands } from './policy.commands';
import { PolicyQueries } from './policy.queries';
import { PLATFORM, UNION } from './policy.state-machine';

// Decisions have no query parameters, including buyer overrides.
const noDecisionQuery = z.strictObject({});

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
  submit(
    @Param('id', zodPipe(policyId)) id: string,
    @Body(zodPipe(policyCommand)) input: z.infer<typeof policyCommand>,
    @Headers() headers: IdempotencyHeaders,
  ): ReturnType<PolicyCommands['execute']> {
    return this.executeForPolicy(id, { action: 'submit', input }, headers);
  }

  @Post(':id/approve')
  @Roles(PLATFORM)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'approvePurchaseOrderPolicy' })
  approve(
    @Param('id', zodPipe(policyId)) id: string,
    @Body(zodPipe(policyCommand)) input: z.infer<typeof policyCommand>,
    @Headers() headers: IdempotencyHeaders,
    @Query(zodPipe(noDecisionQuery)) _query: unknown,
  ): ReturnType<PolicyCommands['execute']> {
    return this.executeForPolicy(id, { action: 'approve', input }, headers);
  }

  @Post(':id/reject')
  @Roles(PLATFORM)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'rejectPurchaseOrderPolicy' })
  reject(
    @Param('id', zodPipe(policyId)) id: string,
    @Body(zodPipe(policyRejection)) input: z.infer<typeof policyRejection>,
    @Headers() headers: IdempotencyHeaders,
    @Query(zodPipe(noDecisionQuery)) _query: unknown,
  ): ReturnType<PolicyCommands['execute']> {
    return this.executeForPolicy(id, { action: 'reject', input }, headers);
  }

  @Post(':id/retire')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ operationId: 'retirePurchaseOrderPolicy' })
  retire(
    @Param('id', zodPipe(policyId)) id: string,
    @Body(zodPipe(policyCommand)) input: z.infer<typeof policyCommand>,
    @Headers() headers: IdempotencyHeaders,
    @Query(zodPipe(noDecisionQuery)) _query: unknown,
  ): ReturnType<PolicyCommands['execute']> {
    return this.executeForPolicy(id, { action: 'retire', input }, headers);
  }

  private async executeForPolicy(
    id: string,
    command:
      | { action: 'submit' | 'approve' | 'retire'; input: z.infer<typeof policyCommand> }
      | { action: 'reject'; input: z.infer<typeof policyRejection> },
    headers: IdempotencyHeaders,
  ): ReturnType<PolicyCommands['execute']> {
    const request = idempotentRequest(headers);
    // The acting organization can differ from the buyer. Resolve a unique visible policy.
    const { organizationId } = await this.queries.detail(id);
    return this.commands.execute({ ...command, organizationId, id }, request);
  }
}
