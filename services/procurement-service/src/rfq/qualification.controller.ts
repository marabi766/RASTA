import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, zodPipe } from '@rasta/nest-common';
import { idempotentRequest, type IdempotencyHeaders } from '../shared/idempotency';
import type { RfqView } from './dto';
import { openingId } from './opening.dto';
import {
  evaluateSchema,
  type Evaluate,
  evaluationQuerySchema,
  type EvaluationQuery,
  evaluationSchema,
  type Evaluation,
  type EvaluationMatrix,
  type EvaluationResult,
} from './qualification.dto';
import { RfqQualificationService } from './qualification.service';
import { RfqEnabledGuard } from './rfq-enabled.guard';

@ApiTags('rfqs')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'rfqs', version: '1' })
export class RfqQualificationController {
  constructor(private readonly qualification: RfqQualificationService) {}

  @RequirePlatformUserId()
  @Get(':id/evaluation')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    operationId: 'getEvaluationMatrix',
    summary: 'Read provisional or frozen ranks for complete, qualified quotations',
    description:
      'Buyer evaluators only. EVALUATED returns frozen ranks with empty ownScoring. During EVALUATING ranks are provisional. Readiness requires all standing quotations decided, at least one qualified and every qualified quotation fully scored by a non-recused evaluator. ownScoring contains only your scored criteria and their latest revisions, including incomplete quotations. Missing criteria start at zero. Null revisions indicate your permanent recusal. This read does not freeze the matrix or select a supplier.',
  })
  matrix(
    @Param('id', zodPipe(openingId)) id: string,
    @Query(zodPipe(evaluationQuerySchema)) query: EvaluationQuery,
  ): Promise<EvaluationMatrix> {
    return this.qualification.matrix(id, query.disqualification);
  }

  @RequirePlatformUserId()
  @Post(':id/evaluate')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    operationId: 'evaluateRfq',
    summary: 'Freeze complete quotation ranks, preserving ties',
    description:
      'Buyer evaluators only. Requires EVALUATING and a ready matrix. No supplier is selected or purchase order issued.',
  })
  evaluate(
    @Param('id', zodPipe(openingId)) id: string,
    @Body(zodPipe(evaluateSchema)) dto: Evaluate,
    @Headers() headers: IdempotencyHeaders,
  ): Promise<RfqView> {
    return this.qualification.evaluate(id, dto.expectedVersion, idempotentRequest(headers));
  }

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
