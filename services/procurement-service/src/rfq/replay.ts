import { isDeepStrictEqual } from 'node:util';
import { RastaError } from '@rasta/nest-common';
import { rfqViewSchema, type CancelRfqDto, type IssueRfqDto, type RfqView } from './dto';
import { CLOSED_RFQ_STATES, INITIAL_RFQ_STATE } from './rfq.state-machine';

export type BuyerCommand = { command: 'close' } | { command: 'cancel'; dto: CancelRfqDto };
type ReplayRequest = BuyerCommand | { command: 'issue'; dto: IssueRfqDto };

const ISSUE_VERSION = 1;

function inconsistent(): RastaError {
  return RastaError.internal('RFQ response is inconsistent');
}

/** Issue fields are frozen. Neither issue nor close may expose a later cancellation. */
function historicalView(
  current: RfqView,
  request: ReplayRequest,
  status: RfqView['status'],
): RfqView {
  if (request.command === 'cancel') {
    const { dto } = request;
    if (
      current.status !== 'CANCELLED' ||
      !current.cancelledAt ||
      current.version !== dto.expectedVersion + 1 ||
      current.cancelReasonCode !== dto.reasonCode ||
      current.cancelReason !== (dto.reason || null)
    )
      throw inconsistent();
    return current;
  }

  const beforeCancellation = {
    ...current,
    cancelledAt: null,
    cancelReasonCode: null,
    cancelReason: null,
  };
  if (request.command === 'issue') {
    const { dto } = request;
    if (
      current.procurementNature !== dto.procurementNature ||
      current.quotationClosingAt !== new Date(dto.quotationClosingAt).toISOString() ||
      !isDeepStrictEqual(current.criteria, dto.criteria) ||
      !isDeepStrictEqual(
        new Set(current.invitedSupplierOrganizationIds),
        new Set(dto.invitedSupplierOrganizationIds),
      )
    )
      throw inconsistent();
    return {
      ...beforeCancellation,
      status: INITIAL_RFQ_STATE,
      version: ISSUE_VERSION,
      closedAt: null,
    };
  }

  // Close also answers an already closed RFQ. Each subsequent state in the
  // linear path through award advances the version once (ADR-070 § 3).
  const index = CLOSED_RFQ_STATES.indexOf(status);
  const version = ISSUE_VERSION + 1 + index;
  if (
    index < 0 ||
    !current.closedAt ||
    version > current.version ||
    (version === current.version && status !== current.status)
  )
    throw inconsistent();
  return { ...beforeCancellation, status, version };
}

/** Return only the authorized buyer projection, after matching the entire retained JSON. */
export function projectRfqReplay(
  current: RfqView,
  request: ReplayRequest,
  stored: unknown,
): RfqView {
  const parsed = rfqViewSchema.safeParse(stored);
  if (!parsed.success) throw inconsistent();
  const expected = historicalView(current, request, parsed.data.status);
  if (!isDeepStrictEqual(stored, expected)) throw inconsistent();
  return expected;
}
