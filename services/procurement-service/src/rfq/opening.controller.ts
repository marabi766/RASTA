import type { QuotationList } from '../quotation/dto';
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePlatformUserId, zodPipe } from '@rasta/nest-common';
import { idempotentRequest, type IdempotencyHeaders } from '../shared/idempotency';
import {
  openingId,
  openQuotationsSchema,
  type OpenQuotations,
  type OpeningResult,
} from './opening.dto';
import { RfqOpeningService } from './opening.service';
import { RfqEnabledGuard } from './rfq-enabled.guard';

@ApiTags('rfqs')
@UseGuards(RfqEnabledGuard)
@Controller({ path: 'rfqs', version: '1' })
export class RfqOpeningController {
  constructor(private readonly opening: RfqOpeningService) {}

  @RequirePlatformUserId()
  @Get(':id/quotations')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Review standing quotations as a current, non-conflicted buyer. Only receipt times and count are visible until two-person opening.',
  })
  review(@Param('id', zodPipe(openingId)) id: string): Promise<QuotationList> {
    return this.opening.review(id);
  }

  @RequirePlatformUserId()
  @Post(':id/open-quotations')
  @HttpCode(200)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary: 'Propose opening a closed RFQ or confirm another person’s proposal',
    description:
      'Send expectedVersion for a proposal (202). A second authorized person submits the same version and the complete proposal under a new key. Both require current buyer roles and no supplier conflict. No quotation content is returned.',
  })
  async open(
    @Param('id', zodPipe(openingId)) id: string,
    @Body(zodPipe(openQuotationsSchema)) dto: OpenQuotations,
    @Headers() headers: IdempotencyHeaders,
    @Res({ passthrough: true }) reply: { status(code: number): unknown },
  ): Promise<OpeningResult> {
    const result = await this.opening.open(id, dto, idempotentRequest(headers));
    if (!('status' in result)) reply.status(202);
    return result;
  }
}
