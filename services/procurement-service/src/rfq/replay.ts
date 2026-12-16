import { isDeepStrictEqual } from 'node:util';
import { RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import { rfqViewSchema, type CancelRfqDto, type IssueRfqDto, type RfqView } from './dto';
import type { RfqKeyProvider } from './key-provider';
import { CLOSED_RFQ_STATES, INITIAL_RFQ_STATE, canTransitionRfq } from './rfq.state-machine';

type CloseCommand = { command: 'close'; key: string; proof: string | undefined };
export type BuyerCommand = CloseCommand | { command: 'cancel'; dto: CancelRfqDto };
type BuyerReplay = BuyerCommand & { keys: RfqKeyProvider; userId: string };
type ReplayRequest = BuyerReplay | { command: 'issue'; dto: IssueRfqDto };

const ISSUE_VERSION = 1;
const CLOSE_VERSION = ISSUE_VERSION + 1;

function inconsistent(): RastaError {
  return RastaError.internal('RFQ response is inconsistent');
}

function closeBinding(key: string, view: RfqView): string {
  const { id, status, version, closedAt } = view;
  return canonicalize({ purpose: 'rfq-close-v1', key, id, status, version, closedAt });
}

/** The fence stores this separately from the response, even for an eventless no-op.
 * Encode the provider digest because the completion token reserves colons. */
export function closeProof(
  keys: RfqKeyProvider,
  key: string,
  userId: string,
  view: RfqView,
): string {
  if (!view.closedAt || CLOSED_RFQ_STATES[view.version - CLOSE_VERSION] !== view.status)
    throw inconsistent();
  try {
    const digest = keys.requestDigest(
      { organizationId: view.organizationId, userId },
      closeBinding(key, view),
    );
    return view.status + '.' + Buffer.from(digest).toString('base64url');
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
}

/** Issue fields are frozen. Neither issue nor close may expose a later cancellation. */
function historicalView(current: RfqView, request: ReplayRequest): RfqView {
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

  // ADR-070 § 3 has one linear path through award. Cancellation consumes
  // its own version and cannot establish a close at that version.
  const cancelled = current.status === 'CANCELLED';
  const lastVersion = cancelled ? current.version - 1 : current.version;
  const last = CLOSED_RFQ_STATES[lastVersion - CLOSE_VERSION];
  if (
    !current.closedAt ||
    !last ||
    (cancelled ? !canTransitionRfq(last, 'CANCELLED') : last !== current.status)
  )
    throw inconsistent();

  const [name, encoded, ...extra] = request.proof?.split('.') ?? [];
  const status = CLOSED_RFQ_STATES.find((state) => state === name);
  if (!status || !encoded || extra.length) throw inconsistent();
  const version = CLOSE_VERSION + CLOSED_RFQ_STATES.indexOf(status);
  const expected = { ...beforeCancellation, status, version };
  const digest = Buffer.from(encoded, 'base64url').toString();
  if (
    version > lastVersion ||
    Buffer.from(digest).toString('base64url') !== encoded ||
    !request.keys.matchesRequestDigest(
      digest,
      { organizationId: current.organizationId, userId: request.userId },
      closeBinding(request.key, expected),
    )
  )
    throw inconsistent();
  return expected;
}

/** Return only the authorized buyer projection, after matching the entire retained JSON. */
export function projectRfqReplay(
  current: RfqView,
  request: ReplayRequest,
  stored: unknown,
): RfqView {
  const parsed = rfqViewSchema.safeParse(stored);
  if (!parsed.success) throw inconsistent();
  const expected = historicalView(current, request);
  if (!isDeepStrictEqual(stored, expected)) throw inconsistent();
  return expected;
}
