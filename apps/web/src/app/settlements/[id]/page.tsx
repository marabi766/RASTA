import { redirect } from 'next/navigation';
import { z } from 'zod';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { fetchReturnOrder } from '@/server/orders';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import { moduleEnabled } from '@/server/province';
import {
  readReturnRefund,
  settlementReturnPurpose,
  type ReturnRefund,
} from '@/server/return-refund';
import {
  RETURN_ORDER_ID_PATTERN,
  assessShipments,
  canReadReturns,
  fetchReturn,
  fetchReturnShipments,
  returnCallerOf,
} from '@/server/returns';
import type { WebSession } from '@/server/session';
import { actingScope } from '@/server/session-organization';
import { matchesPosting } from '@/server/settlement-evidence';
import { fetchSettlement, settlementListQuerySchema, type Settlement } from '@/server/settlements';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { fetchTransaction } from '@/server/transactions';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { RETURN_ID_PATTERN, SettlementDetailScreen } from '../SettlementDetailScreen';
import { SETTLEMENT_LIST_ORIGIN, settlementListHref } from '../settlement-href';

export const dynamic = 'force-dynamic';

const returnIdSchema = z.string().regex(RETURN_ID_PATTERN);
// The manual form signs an empty payload. An order link pins the exact selection.
const lookupSchema = z.object({ returnId: returnIdSchema.optional() });
const listOriginSchema = settlementListQuerySchema.extend({
  from: z.literal(SETTLEMENT_LIST_ORIGIN),
});
const unavailable = { status: 'UNVERIFIED' } as const;

async function verifiedTransactionContext(
  session: WebSession,
  settlement: Settlement,
): Promise<string | undefined> {
  const result = await fetchTransaction(session, settlement.transactionId);
  if (result.kind !== 'OK' || !matchesPosting(result.data, settlement)) return undefined;

  // Keep dispute text and source details on the separately authorized detail page.
  return pageContext(session);
}

async function lookupRefund(
  session: WebSession,
  settlement: Settlement,
  returnId: string,
): Promise<ReturnRefund> {
  const request = await fetchReturn(session, returnId);
  if (
    request.kind !== 'OK' ||
    request.data.status !== 'RESOLVED' ||
    request.data.buyerOrganizationId !== settlement.payerOrganizationId ||
    request.data.supplierOrganizationId !== settlement.payeeOrganizationId ||
    !RETURN_ORDER_ID_PATTERN.test(request.data.orderId)
  )
    return unavailable;

  // The return reader follows the order's settlement. Pin it to this page first.
  const order = await fetchReturnOrder(session, request.data.orderId);
  if (
    order.kind !== 'OK' ||
    order.data.economicSettlementId !== settlement.id ||
    order.data.economicTransactionId !== settlement.transactionId ||
    order.data.buyerOrganizationId !== settlement.payerOrganizationId ||
    order.data.supplierOrganizationId !== settlement.payeeOrganizationId ||
    order.data.currency !== settlement.currency ||
    order.data.totalAmountMinor !== settlement.grossAmountMinor
  )
    return unavailable;

  const shipments = assessShipments(request.data, await fetchReturnShipments(session, returnId));
  return (
    (await readReturnRefund(session, returnId, request.data, order.data, shipments)) ?? unavailable
  );
}

export default async function SettlementPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(`/settlements/${id}`)}`);

  const { kind, params: query } = await pageParamsWithContext(session, searchParams);
  if (kind === 'rejected') redirect('/settlements');

  // The context tag is shared across logins in one organization.
  const purpose = settlementReturnPurpose(id);
  const submitted = query.lookup !== undefined || query.returnId !== undefined;
  if (submitted) {
    const stamp = verifyPayload(session, purpose, query.lookup, lookupSchema);
    if (!stamp || (stamp.returnId !== undefined && stamp.returnId !== query.returnId))
      redirect('/settlements');
  }

  const result = await fetchSettlement(session, id);
  const context = pageContext(session);
  const list = listOriginSchema.safeParse(query).data;
  const caller = returnCallerOf(session);
  const payer = result.kind === 'OK' && caller.organizationId === result.data.payerOrganizationId;
  const parsed = returnIdSchema.safeParse(query.returnId);
  const canReadRefunds = moduleEnabled('parts') && canReadReturns(caller.roles);
  // Keep the original verified stamp and expiry. Even a bare retry belongs to this organization.
  const retryHref =
    result.kind === 'UNAVAILABLE'
      ? contextHref(
          context,
          `/settlements/${encodeURIComponent(id)}`,
          canReadRefunds && parsed.success && typeof query.lookup === 'string'
            ? { ...list, returnId: parsed.data, lookup: query.lookup }
            : list,
          { bindPath: true },
        )
      : undefined;
  const canLookup = canReadRefunds && payer;
  const [transactionContext, refund] = await Promise.all([
    result.kind === 'OK' ? verifiedTransactionContext(session, result.data) : undefined,
    canLookup && parsed.success ? lookupRefund(session, result.data, parsed.data) : undefined,
  ]);
  const lookup = canLookup
    ? {
        context,
        list,
        stamp: signPayload(session, purpose, {}, webServerEnv().WEB_SESSION_MAX_AGE_SECONDS),
        invalid: submitted && !parsed.success,
        evidence: parsed.success && refund ? { returnId: parsed.data, refund } : undefined,
      }
    : undefined;

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/settlements" />}
    >
      <PageHeader title="جزئیات تسویه" description="مبلغ‌ها و طرف‌های این تسویه؛ فقط خواندنی." />
      <div className="mt-2">
        <ButtonLink
          href={settlementListHref(context, list)}
          tone="quiet"
          referrerPolicy="no-referrer"
        >
          بازگشت به فهرست تسویه‌ها
        </ButtonLink>
      </div>
      <div className="mt-4">
        <SettlementDetailScreen
          result={result}
          retryHref={retryHref}
          lookup={lookup}
          transactionContext={transactionContext}
        />
      </div>
    </AppShell>
  );
}
