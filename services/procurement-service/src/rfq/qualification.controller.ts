import { Body, Controller, Headers, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, zodPipe } from '@rasta/nest-common';
import { idempotentRequest, type IdempotencyHeaders } from '../shared/idempotency';
import { openingId } from './opening.dto';
import { evaluationSchema, type Evaluation, type EvaluationResult } from './qualification.dto';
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
    summary: 'Record qualification, a criterion score or recusal for an opened quotation',
    description:
      'Buyer evaluators only during EVALUATING. QUALIFIED requires current GOODS_SUPPLY approval and no open suspension. DISQUALIFIED requires a closed reason code. Qualification is final. SCORE and RECUSAL require a qualified quotation. One active evaluator may append scores scaled by 100 within frozen criterion bounds. Recusal permanently excludes that evaluator on this quotation.',
  })
  qualify(
    @Param('id', zodPipe(openingId)) id: string,
    @Body(zodPipe(evaluationSchema)) dto: Evaluation,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<EvaluationResult> {
    return this.qualification.qualify(id, dto, idempotentRequest(headers));
  }
}
