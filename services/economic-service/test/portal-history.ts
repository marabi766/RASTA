import { writeFileSync } from 'node:fs';
import { loadProvinceProfile, readUrl } from '@rasta/config';
import { newPrisma } from './helpers';
import { seedHeldOrder } from './historical-order';

const PAYER = 'ORG-DEH-0001';
const PAYEE = 'ORG-DEH-0002';
const THIRD = 'ORG-E2E-THIRD';
const GROSS_MINOR = { transactions: 3_456_789n, settlements: 7_654_321n };

/** Only the local browser job may reconstruct these fixed historical holds. */
async function main(): Promise<void> {
  const scenario = process.argv[2];
  const profile = loadProvinceProfile();
  const url = readUrl(process.env.DATABASE_URL_ECONOMIC ?? '');
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.WEB_LIVE_STACK_E2E !== 'true' ||
    process.env.API_GATEWAY_URL !== 'http://localhost:3000' ||
    process.env.DATABASE_URL !== undefined ||
    profile.provinceId !== 'ci-live-fixture' ||
    !profile.modules.includes('parts') ||
    !profile.modules.includes('rfq') ||
    url.protocol !== 'postgresql:' ||
    url.host !== 'localhost:5432' ||
    url.username !== 'rasta_economic' ||
    url.pathname !== '/rasta_economic' ||
    url.search !== '?schema=public' ||
    url.hash ||
    (scenario !== 'transactions' && scenario !== 'settlements')
  ) {
    throw new Error('Expected the isolated portal test stack');
  }

  const prisma = newPrisma();
  try {
    await prisma.assertRuntimeRole();
    const common = { organizationId: PAYER, grossAmountMinor: GROSS_MINOR[scenario] };
    const grouped = {
      ...common,
      transactionType: 'PROCUREMENT_ORDER',
      businessLine: 'PROCUREMENT',
    } as const;
    const own = await seedHeldOrder(prisma, { ...grouped, counterpartyOrganizationId: PAYEE });
    const third = await seedHeldOrder(prisma, { ...grouped, counterpartyOrganizationId: THIRD });
    const ids = [own.id, third.id];
    if (scenario === 'transactions') {
      // Only the order saga can supply ORDER evidence. This legacy row has none.
      const order = await seedHeldOrder(prisma, {
        ...common,
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        counterpartyOrganizationId: PAYEE,
        sourceType: 'HISTORICAL_ORDER',
      });
      ids.push(order.id);
    }
    writeFileSync(3, JSON.stringify(ids));
  } finally {
    await prisma.stop();
  }
}

void main().catch(() => {
  // Never relay database errors or connection details to browser reports.
  process.exitCode = 1;
});
