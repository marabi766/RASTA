import { Body, Controller, Headers, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, zodPipe } from '@rasta/nest-common';
import { idempotentRequest, type IdempotencyHeaders } from '../shared/idempotency';
import { openingId } from './opening.dto';
import {
  qualificationSchema,
  type Qualification,
  type QualificationResult,
} from './qualification.dto';
import { RfqQualificationService } from './qualification.service';
import { RfqEnabledGuard } from './rfq-enabled.guard';

@ApiTags('rfqs')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'rfqs', version: '1' })
export class RfqQualificationController {
  constructor(private readonly qualification: RfqQualificationService) {}

  @RequirePlatformUserId()
  @Post(':id/evaluations')
  @HttpCode(201)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary: 'Record a single qualification decision for an opened quotation',
    description:
      'Buyer evaluators only during EVALUATING. QUALIFIED requires current GOODS_SUPPLY approval and no open suspension. DISQUALIFIED requires a closed reason code. Decisions cannot be replaced.',
  })
  qualify(
    @Param('id', zodPipe(openingId)) id: string,
    @Body(zodPipe(qualificationSchema)) dto: Qualification,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<QualificationResult> {
    return this.qualification.qualify(id, dto, idempotentRequest(headers));
  }
}
