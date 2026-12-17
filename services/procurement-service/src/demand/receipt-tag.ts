import { createHmac } from 'node:crypto';
import { currentActor, RastaError } from '@rasta/nest-common';
import type { AggregationSettingView, AuthenticatedSettingReceipt } from '../setting/dto';
import type {
  AggregationView,
  AuthenticatedCancellationReceipt,
  CancelAggregationDto,
  AuthenticatedDemandReceipt,
  DemandView,
  WithdrawDemandDto,
} from './dto';

// Capture the verified caller before claiming the key. Only the response gets a
// tag, so a replay after token refresh can authenticate the original snapshot.
function receiptCredential(authorization: string | string[] | undefined): {
  userId: string;
  subject: string;
  token: string;
} {
  const { userId, subject } = currentActor({ requirePlatformUserId: true });
  const token = typeof authorization === 'string' && /^Bearer +([^ ]+)$/i.exec(authorization)?.[1];
  if (!token || !subject) throw RastaError.forbidden('A buyer credential is required');
  return { userId, subject, token };
}

export function demandReceiptSigner(
  authorization: string | string[] | undefined,
  organizationId: string,
  submissionId: string,
  withdrawal?: WithdrawDemandDto & { id: string },
): (view: DemandView) => AuthenticatedDemandReceipt {
  const { userId, subject, token } = receiptCredential(authorization);
  const purpose = withdrawal ? 'demand-withdrawal-receipt:v1' : 'demand-submission-receipt:v1';
  const key = createHmac('sha256', token).update(purpose).digest();

  return (view) => {
    if (view.organizationId !== organizationId) {
      throw RastaError.forbidden('Demand receipt outside buyer organization');
    }
    // Fixed positions mirrored in the portal's demand-commands.ts.
    const tuple = [
      userId,
      subject,
      organizationId,
      submissionId,
      ...(withdrawal ? [withdrawal.id, withdrawal.expectedVersion, withdrawal.reason] : []),
      view.id,
      view.productId,
      view.quantity,
      view.note,
      view.aggregationId,
      view.status,
      view.submittedAt,
      view.withdrawnAt,
      view.withdrawReason,
      view.version,
    ];
    return {
      ...view,
      receiptTag: createHmac('sha256', key).update(JSON.stringify(tuple)).digest('hex'),
    };
  };
}

export function cancellationReceiptSigner(
  authorization: string | string[] | undefined,
  organizationId: string,
  submissionId: string,
  command: CancelAggregationDto & { id: string },
): (view: AggregationView) => AuthenticatedCancellationReceipt {
  const { userId, subject, token } = receiptCredential(authorization);
  const key = createHmac('sha256', token).update('aggregation-cancellation-receipt:v1').digest();
  return (view) => {
    if (view.organizationId !== organizationId) {
      throw RastaError.forbidden('Aggregation receipt outside buyer organization');
    }
    // Fixed positions mirrored in the portal's aggregation-cancel.ts.
    const tuple = [
      userId,
      subject,
      organizationId,
      submissionId,
      command.id,
      command.expectedVersion,
      command.reason,
      view.id,
      view.productId,
      view.status,
      view.openedAt,
      view.closesAt,
      view.totalQuantity,
      view.demandCount,
      view.extensionCount,
      view.setting.windowHours,
      view.setting.minQuantity,
      view.setting.shortfallPolicy,
      view.setting.settingVersion,
      view.closedAt,
      view.cancelledAt,
      view.cancelReason,
      view.rfqId,
      view.version,
    ];
    return {
      ...view,
      receiptTag: createHmac('sha256', key).update(JSON.stringify(tuple)).digest('hex'),
    };
  };
}

export function settingReceiptSigner(
  authorization: string | string[] | undefined,
  organizationId: string,
  submissionId: string,
  expectedCurrentVersion: number | null,
): (view: AggregationSettingView) => AuthenticatedSettingReceipt {
  const { userId, subject, token } = receiptCredential(authorization);
  const key = createHmac('sha256', token).update('aggregation-setting-receipt:v1').digest();
  return (view) => {
    const { settingVersion, recordedAt } = view;
    if (settingVersion !== (expectedCurrentVersion ?? 0) + 1 || !recordedAt) {
      throw RastaError.internal('Inconsistent aggregation setting receipt');
    }
    // Fixed positions mirrored in the portal's aggregation-settings.ts.
    const tuple = [
      userId,
      subject,
      organizationId,
      submissionId,
      expectedCurrentVersion,
      view.windowHours,
      view.minQuantity,
      view.shortfallPolicy,
      settingVersion,
      recordedAt,
    ];
    return {
      ...view,
      settingVersion,
      recordedAt,
      receiptTag: createHmac('sha256', key).update(JSON.stringify(tuple)).digest('hex'),
    };
  };
}
