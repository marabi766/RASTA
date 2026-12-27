/**
 * A stand-in for the API gateway, for the phone-layout suite only.
 *
 * The portal's pages read their data on the server, so a browser test cannot
 * intercept those requests: the portal under test is pointed at this process
 * instead of a live stack (`playwright.config.ts`, `e2e/layout/harness.ts`).
 * It answers GET only, with **populated** pages — rows as long as the real
 * ones (twenty-six-character ids, full Persian titles, nine-digit rial
 * amounts). Only the buyer's scoped catalogue searches exercise error responses.
 * Unregistered routes and writes return a 404 in the platform's error envelope.
 *
 * It holds no session, no tenant and no authority: it is a fixture server for
 * a throwaway portal on a loopback port, never a gateway.
 */
/* global process, console */
import { createServer } from 'node:http';
import { URLSearchParams } from 'node:url';
import { loadProvinceProfile } from '@rasta/config';
import { BUYER_ROLES, isLayoutBuyer, LAYOUT_ORGANIZATION as ORG } from './identity.mjs';

const PORT = Number(process.env.LAYOUT_GATEWAY_PORT ?? 3291);

const SUPPLIERS = ['ORG-DEH-0002', 'ORG-DEH-0003', 'ORG_01J9ZK4W8Q2M6R1T5V7X3C9B0D', ORG];
const ID = (prefix, n) => `${prefix}_01J9ZK4W8Q2M6R1T5V7X3C${String(n).padStart(4, '0')}`;
const ISO = (day) => new Date(Date.UTC(2026, 8, 10 + day, 8, 30)).toISOString();

const wallet = {
  id: ID('WLT', 1),
  organizationId: ORG,
  currency: 'IRR',
  status: 'ACTIVE',
  ledgerBalanceMinor: '48250000000',
  pendingBalanceMinor: '12500000000',
  availableBalanceMinor: '35750000000',
  createdAt: ISO(0),
  updatedAt: ISO(5),
};

const holds = [4_150_000_000n, 4_150_000_000n, 4_200_000_000n].map((amount, i) => ({
  id: ID('HLD', i + 1),
  walletId: wallet.id,
  amountMinor: amount.toString(),
  currency: 'IRR',
  status: 'ACTIVE',
  reference: ID('ORD', i + 1),
  referenceType: 'ORDER',
  placedAt: ISO(i),
  resolvedAt: null,
  resolutionNote: null,
}));

// With no override the layout portal selects all fixture modules (web-servers.ts).
const fixture =
  process.env.RASTA_PROVINCE_PROFILE === undefined
    ? { modules: ['parts'], provinceId: 'playwright-fixture' }
    : loadProvinceProfile();
const modules = fixture.modules;
const transaction = modules.includes('parts')
  ? {
      transactionType: 'MARKETPLACE_ORDER',
      businessLine: 'PARTS',
      sourceType: 'ORDER',
      prefix: 'ORD',
    }
  : modules.includes('rfq')
    ? {
        transactionType: 'PROCUREMENT_ORDER',
        businessLine: 'PROCUREMENT',
        sourceType: 'PURCHASE_ORDER',
        prefix: 'PO',
      }
    : { transactionType: 'WALLET_TOP_UP', businessLine: null, sourceType: null, prefix: null };

const STATUSES = ['HELD', 'SETTLED', 'PENDING_SETTLEMENT', 'CREATED', 'HELD', 'DISPUTED'];
const transactions = STATUSES.map((status, i) => ({
  id: ID('TXN', i + 1),
  organizationId: ORG,
  counterpartyOrganizationId: transaction.prefix ? SUPPLIERS[0] : null,
  transactionType: transaction.transactionType,
  businessLine: transaction.businessLine,
  status,
  grossAmountMinor: (4_150_000_000n + BigInt(i) * 125_000_000n).toString(),
  netAmountMinor: status === 'SETTLED' ? '4000000000' : '0',
  currency: 'IRR',
  occurredAt: ISO(i),
  sourceType: transaction.sourceType,
  sourceReference: transaction.prefix ? ID(transaction.prefix, i + 10) : null,
  disputeReason: null,
  settledAt: status === 'SETTLED' ? ISO(i + 1) : null,
  failureReason: null,
}));

const offer = (productId, i) => ({
  id: ID('OFR', i + 1),
  productId,
  supplierOrganizationId: SUPPLIERS[i % SUPPLIERS.length],
  unitPriceMinor: (1_850_000n + BigInt(i) * 75_000n).toString(),
  currency: 'IRR',
  availableQuantity: 1200 + i * 35,
  leadTimeDays: 3 + i,
  minimumQuantity: 10 + i,
  version: 1,
  supplierQualification: 'UNAVAILABLE',
});

const product = (id, n) => ({
  id,
  sku: `SKU-HYD-${String(n).padStart(5, '0')}`,
  name: `شیلنگ هیدرولیک صنعتی فشار قوی نوع ${n} با اتصال دوسر فلزی`,
  description: 'مناسب ماشین‌آلات سنگین راهسازی و کشاورزی',
  category: 'قطعات یدکی',
  kind: 'GOOD',
  unit: 'عدد',
  offers: Array.from({ length: 3 }, (_, i) => offer(id, i)),
});

const PRODUCT_ID = ID('PRD', 1);
const products = Array.from({ length: 6 }, (_, i) =>
  product(i === 0 ? PRODUCT_ID : ID('PRD', i + 1), i + 1),
);

// Each browser search gets its own nonce. A concurrent worker (or a previous
// failed run) must never consume the retry intended for another search.
const interruptedSearches = new Set();
function buyerCatalogue(headers, params, response) {
  const reject = (statusCode, code) => {
    response.statusCode = statusCode;
    response.end(JSON.stringify({ code, message: 'Layout catalogue fixture', statusCode }));
  };
  if (
    headers['x-organization-id'] !== ORG ||
    headers['idempotency-key'] !== undefined ||
    headers['content-length'] !== undefined ||
    headers['transfer-encoding'] !== undefined
  ) {
    return reject(403, 'FORBIDDEN');
  }
  if (!params.size) return response.end(JSON.stringify({ items: products }));
  const q = params.get('q');
  if (
    params.size !== 4 ||
    params.get('category') !== products[0].category ||
    params.get('sort') !== 'LEAD_TIME_ASC' ||
    params.get('limit') !== '50' ||
    !q
  ) {
    return reject(400, 'VALIDATION_ERROR');
  }
  if (q === 'شیلنگ + بدنه') return response.end('{"items":[');
  if (q === 'شیلنگ & واشر') {
    // A numeric price violates the wire contract. Even the valid first row must disappear.
    const invalid = {
      ...products[1],
      offers: [{ ...products[1].offers[0], unitPriceMinor: 12345 }],
    };
    return response.end(JSON.stringify({ items: [products[0], invalid] }));
  }
  if (!/^شیلنگ \+ مهره & واشر [a-f0-9-]{36}$/.test(q)) return reject(400, 'VALIDATION_ERROR');
  if (interruptedSearches.delete(q)) return response.end(JSON.stringify({ items: [products[0]] }));
  interruptedSearches.add(q);
  return reject(503, 'SERVICE_UNAVAILABLE');
}

const requests = Array.from({ length: 8 }, (_, i) => ({
  id: ID('MNT', i + 1),
  assetId: ID('AST', i + 1),
  scheduleId: null,
  type: i % 2 === 0 ? 'CORRECTIVE' : 'PREVENTIVE',
  status: ['REPORTED', 'APPROVED', 'IN_PROGRESS', 'COMPLETED'][i % 4],
  severity: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'][i % 4],
  title: `نشت روغن از پمپ هیدرولیک بیل مکانیکی شمارهٔ ${i + 1} در کارگاه خاکبرداری`,
  reportedAt: ISO(i),
  dueDate: ISO(i + 6),
  totalCostMinor: String(18_500_000_000 + i * 250_000_000),
}));

const drivers = Array.from({ length: 5 }, (_, i) => ({
  id: ID('DRV', i + 1),
  userId: ID('USR', i + 1),
  employeeNo: `OP-${115 + i}`,
  licenceNumber: `1402${String(7_700_000 + i)}`,
  licenceClass: ['پایه دوم', 'پایه یک', 'پایه سوم', 'B2', 'پایه ویژه'][i],
  licenceValidTo: ISO(40 + i),
  status: 'ACTIVE',
}));

const lines = products.slice(0, 3).map((product, i) => {
  const quantity = 25 + i;
  const unitPrice = 1_850_000n;
  return {
    id: ID('OLN', i + 1),
    offerId: ID('OFR', i + 1),
    productId: product.id,
    productName: product.name,
    quantity,
    unitPriceMinor: unitPrice.toString(),
    lineTotalMinor: (BigInt(quantity) * unitPrice).toString(),
    currency: 'IRR',
  };
});

const order = {
  id: ID('ORD', 1),
  status: 'CONFIRMED',
  buyerOrganizationId: ORG,
  supplierOrganizationId: SUPPLIERS[0],
  totalAmountMinor: lines.reduce((sum, line) => sum + BigInt(line.lineTotalMinor), 0n).toString(),
  currency: 'IRR',
  lines,
  confirmedAt: ISO(1),
  fulfilledAt: null,
  receiptConfirmedAt: null,
  completedAt: null,
  cancelledAt: null,
  cancellationReason: null,
  failureReason: null,
  createdAt: ISO(0),
  availableActions: [],
};

const aggregations = products.slice(0, 3).map((product, i) => ({
  id: ID('AGG', i + 1),
  organizationId: ORG,
  productId: product.id,
  status: 'OPEN',
  openedAt: ISO(i),
  closesAt: ISO(i + 1),
  totalQuantity: 78,
  demandCount: 3,
  extensionCount: 0,
  setting: { windowHours: 24, minQuantity: 100, shortfallPolicy: 'CLOSE', settingVersion: 1 },
  closedAt: null,
  cancelledAt: null,
  cancelReason: null,
  rfqId: null,
  version: 1,
}));

const demands = aggregations.map((group, i) => ({
  id: ID('DMD', i + 1),
  organizationId: ORG,
  productId: group.productId,
  quantity: 25 + i,
  status: 'SUBMITTED',
  aggregationId: group.id,
  note: null,
  submittedAt: group.openedAt,
  withdrawnAt: null,
  withdrawReason: null,
  version: 1,
}));

// Supplier summaries only, newest first. No bids or invitee lists.
const invitations = products
  .slice(3)
  .map((product, i) => ({
    id: ID('RFQ', i + 1),
    organizationId: ID('ORG', 100),
    aggregationId: ID('AGG', i + 4),
    productId: product.id,
    status: 'PUBLISHED',
    totalQuantity: 120,
    issuedAt: ISO(i),
    quotationClosingAt: ISO(i + 1),
    closedAt: null,
    cancelledAt: null,
    version: 1,
  }))
  .reverse();

const directory = SUPPLIERS.slice(0, 3).map((organizationId, i) => ({
  id: ID('SUP', i + 1),
  organizationId,
  displayName: `تأمین‌کننده قطعات ماشین‌آلات راهسازی ${i + 1}`,
  status: 'ACTIVE',
  capabilities: ['GOODS_SUPPLY'],
  qualifiedFor: [],
  registeredAt: ISO(0),
}));

const own = {
  id: ID('SUP', 4),
  organizationId: ORG,
  displayName: 'تأمین قطعات',
  status: 'ACTIVE',
  capabilities: ['GOODS_SUPPLY'],
  qualifiedFor: [],
  registeredAt: ISO(0),
  qualifications: [],
  suspensions: [],
};
const ROUTES = new Map([
  ['/v1/suppliers/' + own.id, own],
  [
    '/v1/suppliers/' + own.id + '/performance',
    {
      supplierId: own.id,
      organizationId: ORG,
      status: 'MEASURED',
      score: '92.40',
      formulaVersion: 2,
      windowStart: ISO(0),
      windowEnd: ISO(5),
      calculatedAt: ISO(5),
      eligibleSampleCount: 12,
      coverageBp: 8500,
      components: [
        {
          component: 'ON_TIME',
          configuredWeightBp: 8500,
          effectiveWeightBp: 10000,
          componentScoreCentis: 9240,
          sampleCount: 12,
        },
        {
          component: 'QUALITY',
          configuredWeightBp: 1500,
          effectiveWeightBp: null,
          componentScoreCentis: null,
          sampleCount: 0,
        },
      ],
    },
  ],
  ['/health', { ok: true }],
  // Match the organization pinned by installLayoutSession. Authority still
  // comes from the portal session, never from the membership fixture.
  [
    '/v1/users/me',
    {
      id: 'layout-subject',
      username: 'layout.admin',
      activeOrganizationId: ORG,
      status: 'ACTIVE',
      memberships: [{ organizationId: ORG, status: 'ACTIVE', roles: ['ORGANIZATION_ADMIN'] }],
    },
  ],
  [
    '/v1/organizations',
    {
      items: [
        {
          id: ORG,
          name: 'شرکت پشتیبانی ماشین‌آلات راهسازی و خدمات عمرانی',
          type: 'COMPANY',
          metadata: { provinceId: fixture.provinceId },
        },
      ],
      nextCursor: null,
      hasMore: false,
    },
  ],
  [
    `/v1/organizations/${ORG}`,
    {
      id: ORG,
      name: 'شرکت پشتیبانی ماشین‌آلات راهسازی و خدمات عمرانی',
      type: 'COMPANY',
      status: 'ACTIVE',
      createdAt: ISO(0),
      updatedAt: ISO(0),
    },
  ],
  ['/v1/suppliers', { items: directory, nextCursor: null, hasMore: false }],
  ['/v1/wallets/me', wallet],
  [`/v1/wallets/${wallet.id}/holds`, { items: holds }],
  ['/v1/transactions', { items: transactions, nextCursor: null, hasMore: false }],
  ['/v1/wallets/provider', { provider: 'mock', simulated: true }],
  ['/v1/wallets/provider/disclosure', { provider: 'mock', simulated: true }],
  ['/v1/products', { items: products }],
  [`/v1/products/${PRODUCT_ID}`, products[0]],
  [`/v1/products/${PRODUCT_ID}/offers`, { items: products[0].offers }],
  ['/v1/maintenance-requests', { items: requests, nextCursor: null, hasMore: false }],
  ['/v1/drivers', { items: drivers, nextCursor: null, hasMore: false }],
  ['/v1/aggregations', { items: aggregations, nextCursor: null }],
  ['/v1/demand-requests', { items: demands, nextCursor: null }],
  ['/v1/rfqs?side=SUPPLIER', { items: invitations, nextCursor: null }],
  ['/v1/returns', { items: [], nextCursor: null, hasMore: false }],
  [`/v1/orders/${order.id}`, order],
]);

createServer((request, response) => {
  const [pathname, query] = (request.url ?? '/').split('?');
  const key =
    pathname === '/v1/rfqs'
      ? pathname + '?side=' + new URLSearchParams(query).getAll('side').join(',')
      : pathname;
  const body = request.method === 'GET' ? ROUTES.get(key) : undefined;
  response.setHeader('content-type', 'application/json');
  response.setHeader('x-correlation-id', 'COR_LAYOUT_FIXTURE');
  if (body === undefined) {
    // Said once per miss, so a page that needs a fixture this file lacks is findable.
    console.error(`mock-gateway: no fixture for ${request.method} ${pathname}`);
    response.statusCode = 404;
    response.end(
      JSON.stringify({ code: 'NOT_FOUND', message: 'No such fixture', statusCode: 404 }),
    );
    return;
  }
  if (isLayoutBuyer(request.headers)) {
    if (pathname === '/v1/users/me') {
      response.end(
        JSON.stringify({
          ...body,
          memberships: [{ organizationId: ORG, status: 'ACTIVE', roles: BUYER_ROLES }],
        }),
      );
      return;
    }
    if (pathname === '/v1/products') {
      buyerCatalogue(request.headers, new URLSearchParams(query), response);
      return;
    }
  }
  response.end(JSON.stringify(body));
}).listen(PORT, '127.0.0.1');
