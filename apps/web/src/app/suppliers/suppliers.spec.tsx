import { parse as parseQuery } from 'node:querystring';

import {
  act,
  fireEvent,
  render,
  screen,
  within,
  type BoundFunctions,
  type queries,
} from '@testing-library/react';
import { axe } from 'jest-axe';

import { submitInventoryCommand } from '@/app/inventory/inventory-actions';
import { supplierOfferOrigin } from '@/app/marketplace/offers/offer-navigation';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import { seal } from '@/server/session';
import { signPayload } from '@/server/signed-payload';
import { supplierWriteScope } from '@/server/supplier-unresolved';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import {
  fetchSupplier,
  fetchSuppliers,
  type ReadResult,
  type SupplierDetail,
  type SupplierPage,
  type SupplierPerformance,
  type SupplierSummary,
} from '@/server/suppliers';

import { SuppliersScreen } from './SuppliersScreen';
import SuppliersPage from './page';
import { submitReinstateSupplier, submitSuspendSupplier } from './supplier-actions';
import { supplierOrderOrigin } from './supplier-order-link';
import { reviewedOfferTarget, supplierRecordScope } from './supplier-record-link';
import { supplierCommandsFor } from './[id]/SupplierCommands';
import { SupplierDetailScreen } from './[id]/SupplierDetailScreen';
import SupplierDetailPage from './[id]/page';
import { boundQuery, TEST_CONTEXT } from '@/test/page-context';
import { withContext } from '@/lib/page-context';
import { COMPLETED_ORDER, ORDER_ID } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_OWNER');

/**
 * What `/suppliers` and `/suppliers/[id]` render: every outcome the server
 * read can hand back (empty, permission, degraded, absent), the directory's
 * catalogue-safe fields, and the private record's qualification and
 * suspension history — with no actor id anywhere in the rendered text and each
 * evidence document by its id and label only, as the API returns it.
 */

jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
}));

// A plain anchor: `next/link` prefetches through an intersection observer whose
// state updates land outside `act` and drown the output in warnings.
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const mockCallGateway = jest.fn();
const mockCallGatewayWrite = jest.fn();
const mockCurrentSession = jest.fn();
const mockReadUnresolved = jest.fn();
const mockRecoverRegistration = jest.fn();
jest.mock('@/server/supplier-commands', () => ({
  ...jest.requireActual<typeof import('@/server/supplier-commands')>('@/server/supplier-commands'),
  recoverSupplierRegistration: (...args: unknown[]) => mockRecoverRegistration(...args),
}));
jest.mock('@/app/inventory/inventory-actions', () => ({ submitInventoryCommand: jest.fn() }));
jest.mock('./supplier-actions', () => ({
  ...jest.requireActual<typeof import('./supplier-actions')>('./supplier-actions'),
  submitSuspendSupplier: jest.fn(),
  submitReinstateSupplier: jest.fn(),
}));
jest.mock('@/server/current-session', () => ({ currentSession: () => mockCurrentSession() }));
jest.mock('@/server/province', () => {
  const actual = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return { ...actual, provincePageEnabled: jest.fn(actual.provincePageEnabled) };
});
jest.mock('@/server/unresolved-request', () => ({
  ...jest.requireActual<typeof import('@/server/unresolved-request')>(
    '@/server/unresolved-request',
  ),
  readUnresolved: (...args: unknown[]) => mockReadUnresolved(...args),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: (...args: unknown[]) => mockCallGateway(...args),
  callGatewayWrite: (...args: unknown[]) => mockCallGatewayWrite(...args),
}));

const directoryRetryLabel = 'تلاش دوباره برای دریافت فهرست تأمین‌کنندگان';

const SUPPLIER: SupplierSummary = {
  id: 'SUP_1',
  organizationId: 'ORG_OWNER',
  displayName: 'تعمیرگاه البرز',
  status: 'ACTIVE',
  capabilities: ['WORKSHOP_SERVICE'],
  qualifiedFor: ['WORKSHOP_SERVICE'],
  registeredAt: '2026-08-01T08:00:00.000Z',
};

const SUSPENDED_SUPPLIER: SupplierSummary = {
  ...SUPPLIER,
  id: 'SUP_2',
  displayName: 'تأمین‌کننده‌ی تعلیق‌شده',
  status: 'SUSPENDED',
  qualifiedFor: [],
};

const DETAIL: SupplierDetail = {
  ...SUPPLIER,
  qualifications: [
    {
      id: 'QUAL_1',
      capability: 'WORKSHOP_SERVICE',
      state: 'APPROVED',
      statement: 'مجهز به دستگاه بالانس',
      submittedAt: '2026-08-02T08:00:00.000Z',
      decidedAt: '2026-08-03T08:00:00.000Z',
      decisionNote: 'مستندات کامل بود',
      rejectionReason: null,
      evidence: [{ documentId: 'DOC_1', label: 'پروانه کسب' }],
      evidenceCount: 1,
      current: true,
    },
  ],
  suspensions: [
    {
      id: 'SUS_1',
      reason: 'شکایت تکراری مشتریان',
      suspendedAt: '2026-09-01T08:00:00.000Z',
      reinstatedAt: null,
      reinstatementNote: null,
      open: true,
    },
  ],
};

const page = (
  items: SupplierSummary[],
  nextCursor: string | null = null,
): ReadResult<SupplierPage> => ({
  kind: 'OK',
  data: { items, nextCursor, hasMore: nextCursor !== null },
});

describe('the supplier directory', () => {
  it('counts translated statuses on the displayed page without requesting more data', () => {
    const requestCount = mockCallGateway.mock.calls.length;
    render(
      <SuppliersScreen
        result={page([SUPPLIER, SUSPENDED_SUPPLIER, { ...SUPPLIER, id: 'SUP_3' }], 'c2')}
        query={{ context: TEST_CONTEXT }}
      />,
    );

    expect(
      screen.getByText('وضعیت تأمین‌کنندگان در این صفحه: فعال: ۲، معلق: ۱'),
    ).toBeInTheDocument();
    expect(mockCallGateway).toHaveBeenCalledTimes(requestCount);
  });

  it('recounts the returned page when paging with status and capability filters', () => {
    const query = {
      context: TEST_CONTEXT,
      status: 'ACTIVE',
      capability: 'WORKSHOP_SERVICE',
    } as const;
    const { rerender } = render(
      <SuppliersScreen
        result={page([SUPPLIER, { ...SUPPLIER, id: 'SUP_3' }], 'c2')}
        query={query}
      />,
    );

    expect(
      screen.getByText('وضعیت تأمین‌کنندگان در این صفحه: فعال: ۲، معلق: ۰'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'صفحه‌ی بعد' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/suppliers?status=ACTIVE&capability=WORKSHOP_SERVICE&cursor=c2'),
    );

    rerender(
      <SuppliersScreen
        result={page([{ ...SUPPLIER, id: 'SUP_4' }])}
        query={{ ...query, cursor: 'c2' }}
      />,
    );

    expect(
      screen.getByText('وضعیت تأمین‌کنندگان در این صفحه: فعال: ۱، معلق: ۰'),
    ).toBeInTheDocument();
  });

  it.each<ReadResult<SupplierPage>>([page([]), { kind: 'FORBIDDEN' }])(
    'omits status counts when there are no readable rows ($kind)',
    (result) => {
      render(
        <SuppliersScreen
          result={result}
          query={{ context: TEST_CONTEXT, status: 'ACTIVE', capability: 'WORKSHOP_SERVICE' }}
        />,
      );
      expect(screen.queryByText(/وضعیت تأمین‌کنندگان در این صفحه/)).not.toBeInTheDocument();
    },
  );

  it('shows status and categories for all suppliers and links only the readable record', () => {
    const other = { ...SUSPENDED_SUPPLIER, organizationId: 'ORG_OTHER' };
    const scope = supplierRecordScope({
      organizationId: SUPPLIER.organizationId,
      accessToken: actingAccessToken(SUPPLIER.organizationId, ['SUPPLIER']),
    });
    render(
      <SuppliersScreen
        result={page([SUPPLIER, other])}
        query={{ context: TEST_CONTEXT }}
        supplierScope={scope}
      />,
    );

    expect(screen.getByText(other.displayName)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: other.displayName })).toBeNull();
    expect(screen.getByRole('link', { name: SUPPLIER.displayName })).toHaveAttribute(
      'href',
      `/suppliers/SUP_1?ctx=${TEST_CONTEXT}`,
    );
    expect(screen.getAllByText('فعال').length).toBeGreaterThan(0);
    // The capability also names a filter link, so the row's own text is one of several matches.
    expect(screen.getAllByText('خدمات تعمیرگاهی').length).toBeGreaterThan(0);
  });

  it.each([
    ['union admin', actingAccessToken('ORG_OTHER', ['UNION_ADMIN']), 'ORG_OTHER', true],
    [
      'system admin',
      actingAccessToken('ORG_OTHER', ['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
      'ORG_OTHER',
      true,
    ],
    [
      'auditor veto',
      actingAccessToken('ORG_OWNER', ['UNION_ADMIN', 'AUDITOR']),
      'ORG_OWNER',
      false,
    ],
    ['unprivileged member', ACCESS_TOKEN_VALUE, 'ORG_OWNER', false],
    ['unresolved organization', ACCESS_TOKEN_VALUE, 'ORG_OTHER', false],
    [
      'no active tenant',
      actingAccessToken(null, [], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
      null,
      false,
    ],
  ] as const)(
    'checks private record access for %s',
    (_label, accessToken, organizationId, readable) => {
      render(
        <SuppliersScreen
          result={page([SUPPLIER])}
          query={{ context: TEST_CONTEXT, status: 'ACTIVE', cursor: 'c2' }}
          supplierScope={supplierRecordScope({ accessToken, organizationId })}
        />,
      );
      expect(screen.getByText(SUPPLIER.displayName)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: SUPPLIER.displayName }) !== null).toBe(readable);
    },
  );

  it('says a suspended supplier has no active qualification, without hiding the categories it claims', () => {
    render(
      <SuppliersScreen result={page([SUSPENDED_SUPPLIER])} query={{ context: TEST_CONTEXT }} />,
    );

    expect(screen.getByText('در حال حاضر برای هیچ دسته‌ای صلاحیت فعال ندارد')).toBeInTheDocument();
    expect(screen.getAllByText('خدمات تعمیرگاهی').length).toBeGreaterThan(0);
  });

  it('marks the active filters and keeps them in the next-page link', () => {
    render(
      <SuppliersScreen
        result={page([SUPPLIER], 'c2')}
        query={{ context: TEST_CONTEXT, status: 'ACTIVE', capability: 'WORKSHOP_SERVICE' }}
      />,
    );

    expect(screen.getByRole('link', { name: 'فعال' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'خدمات تعمیرگاهی' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: 'صفحه‌ی بعد' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/suppliers?status=ACTIVE&capability=WORKSHOP_SERVICE&cursor=c2'),
    );
  });

  it('says so when there are none, with and without a filter', () => {
    const { rerender } = render(
      <SuppliersScreen result={page([])} query={{ context: TEST_CONTEXT }} />,
    );
    expect(screen.getByText('هنوز تأمین‌کننده‌ای در این فهرست نیست.')).toBeInTheDocument();

    rerender(
      <SuppliersScreen result={page([])} query={{ context: TEST_CONTEXT, status: 'SUSPENDED' }} />,
    );
    expect(screen.getByText('تأمین‌کننده‌ای با این فیلتر یافت نشد.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'بازگشت به صفحهٔ اول' })).toBeNull();
  });

  it.each([
    ['c3', true],
    ['c2', false],
    ['//invalid.test', false],
  ] as const)('offers only a usable next cursor on an empty page (%s)', (cursor, advances) => {
    render(
      <SuppliersScreen
        result={page([], cursor)}
        query={{ context: TEST_CONTEXT, status: 'ACTIVE', cursor: 'c2' }}
      />,
    );
    expect(screen.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/suppliers?status=ACTIVE'),
    );
    const next = screen.queryByRole('link', { name: 'صفحه‌ی بعد' });
    if (advances) {
      expect(next).toHaveAttribute(
        'href',
        withContext(TEST_CONTEXT, '/suppliers?status=ACTIVE&cursor=c3'),
      );
    } else {
      expect(next).toBeNull();
    }
  });

  it('renders a refusal as no access', () => {
    render(<SuppliersScreen result={{ kind: 'FORBIDDEN' }} query={{ context: TEST_CONTEXT }} />);
    expect(screen.getByText('فهرست تأمین‌کنندگان در اختیار شما نیست.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: directoryRetryLabel })).toBeNull();
  });

  it.each([
    { kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-1' },
    { kind: 'MALFORMED', correlationId: 'corr-1' },
  ] as const)('offers a clean directory retry and correlation id after $kind', (result) => {
    render(<SuppliersScreen result={result} query={{ context: TEST_CONTEXT }} />);
    expect(screen.getByText(/فهرست تأمین‌کنندگان خوانده نشد/)).toBeInTheDocument();
    expect(screen.getByText(/corr-1/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: directoryRetryLabel })).toHaveAttribute(
      'href',
      '/suppliers',
    );
  });

  // One test per state: each axe run gets the whole default timeout to
  // itself, rather than sharing one 5 s budget across every state (main red
  // on inventory a11y, #297).
  it.each<[string, ReadResult<SupplierPage>]>([
    ['suppliers, more to page', page([SUPPLIER], 'c2')],
    ['no suppliers', page([])],
    ['refused', { kind: 'FORBIDDEN' }],
    ['not found', { kind: 'NOT_FOUND' }],
    ['unavailable', { kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-1' }],
    ['malformed', { kind: 'MALFORMED', correlationId: 'corr-1' }],
  ])('has no accessibility violations (%s)', async (_name, result) => {
    const { container } = render(
      <SuppliersScreen result={result} query={{ context: TEST_CONTEXT }} />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the supplier detail', () => {
  it.each<[string, SupplierDetail, string]>([
    ['qualified', { ...DETAIL, suspensions: [] }, 'تأییدشده'],
    ['suspended', { ...DETAIL, ...SUSPENDED_SUPPLIER }, 'معلق'],
    [
      'qualification incomplete',
      { ...DETAIL, qualifiedFor: [], qualifications: [], suspensions: [] },
      'در حال حاضر هیچ دسته‌ای',
    ],
  ])(
    'shows unavailable measured performance for a %s supplier without a request',
    (_, data, text) => {
      render(<SupplierDetailScreen result={{ kind: 'OK', data }} />);

      expect(screen.getByText('عملکرد تأمین‌کننده')).toBeInTheDocument();
      expect(
        screen.getByText('نتیجهٔ اندازه‌گیری‌شدهٔ عملکرد برای نمایش در دسترس نیست.'),
      ).toBeInTheDocument();
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(mockCallGateway).not.toHaveBeenCalled();
    },
  );

  it('shows the record, its qualifications and its suspension history', () => {
    render(<SupplierDetailScreen result={{ kind: 'OK', data: DETAIL }} />);

    expect(screen.getByRole('heading', { name: SUPPLIER.displayName })).toBeInTheDocument();
    expect(screen.getByText('تأییدشده')).toBeInTheDocument();
    expect(screen.getByText('در حال حاضر معتبر')).toBeInTheDocument();
    expect(screen.getByText('مجهز به دستگاه بالانس')).toBeInTheDocument();
    expect(
      screen.getByText('یادداشت خصوصی بازبین (فقط بازبینان پلتفرم می‌بینند): مستندات کامل بود'),
    ).toBeInTheDocument();
    expect(screen.getByText(/۱ سند پیوست‌شده/)).toBeInTheDocument();
    expect(screen.getByText('شکایت تکراری مشتریان')).toBeInTheDocument();
    expect(screen.getByText('باز')).toBeInTheDocument();
  });

  it('says there is no qualification and no suspension when neither exists', () => {
    render(
      <SupplierDetailScreen
        result={{ kind: 'OK', data: { ...DETAIL, qualifications: [], suspensions: [] } }}
      />,
    );
    expect(
      screen.getByText('این تأمین‌کننده هنوز برای هیچ دسته‌ای صلاحیت ارسال نکرده است.'),
    ).toBeInTheDocument();
    expect(screen.getByText('این تأمین‌کننده تا کنون تعلیق نشده است.')).toBeInTheDocument();
  });

  it('shows a closed suspension with its reinstatement note', () => {
    render(
      <SupplierDetailScreen
        result={{
          kind: 'OK',
          data: {
            ...DETAIL,
            suspensions: [
              {
                ...DETAIL.suspensions[0]!,
                open: false,
                reinstatedAt: '2026-09-10T08:00:00.000Z',
                reinstatementNote: 'شکایت پیگیری و برطرف شد',
              },
            ],
          },
        }}
      />,
    );
    expect(screen.getByText('بسته‌شده')).toBeInTheDocument();
    expect(screen.getByText(/شکایت پیگیری و برطرف شد/)).toBeInTheDocument();
  });

  it('answers another tenant’s supplier exactly as one that does not exist', () => {
    const { container } = render(<SupplierDetailScreen result={{ kind: 'NOT_FOUND' }} />);
    expect(screen.getByText('این تأمین‌کننده پیدا نشد')).toBeInTheDocument();
    expect(container.textContent).not.toContain('SUP_');
  });

  it('renders refusal and degraded outcomes with fixed text', () => {
    const { rerender } = render(<SupplierDetailScreen result={{ kind: 'FORBIDDEN' }} />);
    expect(screen.getByText('این تأمین‌کننده در اختیار شما نیست.')).toBeInTheDocument();

    rerender(
      <SupplierDetailScreen
        result={{ kind: 'UNAVAILABLE', status: 502, correlationId: 'corr-9' }}
      />,
    );
    expect(screen.getByText(/پرونده‌ی تأمین‌کننده خوانده نشد/)).toBeInTheDocument();
    expect(screen.getByText(/corr-9/)).toBeInTheDocument();
  });

  it.each<[string, ReadResult<SupplierDetail>]>([
    ['record with history', { kind: 'OK', data: DETAIL }],
    [
      'no qualification, no suspension',
      { kind: 'OK', data: { ...DETAIL, qualifications: [], suspensions: [] } },
    ],
    ['not found', { kind: 'NOT_FOUND' }],
    ['refused', { kind: 'FORBIDDEN' }],
    ['unavailable', { kind: 'UNAVAILABLE', status: 502, correlationId: 'corr-9' }],
    ['malformed', { kind: 'MALFORMED', correlationId: 'corr-2' }],
  ])('has no accessibility violations (%s)', async (_name, result) => {
    const { container } = render(<SupplierDetailScreen result={result} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});

/**
 * Read to render, through the real readers: a 200 whose timestamp is not an
 * instant must reach the screen as the fixed malformed-response text rather
 * than throwing while rendering.
 */
describe('a malformed timestamp, from the response to the page', () => {
  const UPSTREAM = 'UPSTREAM_INVALID_TIMESTAMP';

  beforeEach(() => {
    Object.assign(process.env, {
      API_GATEWAY_URL: 'http://gateway.test:3000',
      OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
      WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
    });
  });

  afterEach(() => {
    mockCallGateway.mockReset();
  });

  const session = {
    subject: 'USR_1',
    username: 'owner',
    organizationId: 'ORG_OWNER',
    accessToken: ACCESS_TOKEN_VALUE,
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'refresh-token-value',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };

  it('shows the fixed list text for a bad registeredAt', async () => {
    mockCallGateway.mockResolvedValue({
      data: { items: [{ ...SUPPLIER, registeredAt: UPSTREAM }], nextCursor: null, hasMore: false },
      correlationId: 'corr-list',
    });
    const result = await fetchSuppliers(session);

    render(<SuppliersScreen result={result} query={{ context: TEST_CONTEXT }} />);
    expect(screen.getByText(/فهرست تأمین‌کنندگان خوانده نشد/)).toBeInTheDocument();
    expect(screen.getByText(/corr-list/)).toBeInTheDocument();
  });

  it('shows the fixed detail text for a bad qualification submittedAt', async () => {
    mockCallGateway.mockResolvedValue({
      data: {
        ...SUPPLIER,
        qualifications: [{ ...DETAIL.qualifications[0], submittedAt: UPSTREAM, evidence: [] }],
        suspensions: [],
      },
      correlationId: 'corr-detail',
    });
    const result = await fetchSupplier(session, 'SUP_1');

    render(<SupplierDetailScreen result={result} />);
    expect(screen.getByText(/پرونده‌ی تأمین‌کننده خوانده نشد/)).toBeInTheDocument();
    expect(screen.getByText(/corr-detail/)).toBeInTheDocument();
  });

  it('still renders a well-formed record through the same path', async () => {
    mockCallGateway.mockResolvedValue({
      data: {
        ...SUPPLIER,
        qualifications: [{ ...DETAIL.qualifications[0], evidence: [] }],
        suspensions: [],
      },
      correlationId: 'corr-ok',
    });
    const result = await fetchSupplier(session, 'SUP_1');

    render(<SupplierDetailScreen result={result} />);
    expect(screen.getByRole('heading', { name: SUPPLIER.displayName })).toBeInTheDocument();
  });
});

/**
 * Read to render, for a required field that is absent rather than invalid: the
 * page shows the fixed malformed-response text, never the fact a default would
 * have invented ("never suspended", "closed", "no active qualification", "not
 * currently valid", "no documents", no next page).
 */
describe('supplier reads from the response to the page', () => {
  const testSessionKey = 'a-secret-that-is-long-enough-to-be-a-key';

  beforeEach(() => {
    Object.assign(process.env, {
      API_GATEWAY_URL: 'http://gateway.test:3000',
      OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
      WEB_SESSION_SECRET: testSessionKey,
    });
  });

  afterEach(() => {
    mockCallGateway.mockReset();
  });

  const session = {
    subject: 'USR_1',
    username: 'owner',
    organizationId: 'ORG_OWNER',
    accessToken: ACCESS_TOKEN_VALUE,
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'refresh-token-value',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };

  // What supplier-service sends for DETAIL's qualification (`evidence`, not `evidenceCount`).
  const QUALIFICATION_WIRE = {
    id: 'QUAL_1',
    capability: 'WORKSHOP_SERVICE',
    state: 'APPROVED',
    statement: 'مجهز به دستگاه بالانس',
    submittedBy: 'USR_A',
    submittedAt: '2026-08-02T08:00:00.000Z',
    decidedBy: 'USR_A',
    decidedAt: '2026-08-03T08:00:00.000Z',
    decisionNote: 'مستندات کامل بود',
    rejectionReason: null,
    evidence: [{ documentId: 'DOC_1', label: null }],
    current: true,
  };
  const SUSPENSION_WIRE = { ...DETAIL.suspensions[0]!, suspendedBy: 'USR_A', reinstatedBy: null };
  const DETAIL_WIRE = {
    ...SUPPLIER,
    registeredBy: 'USR_A',
    qualifications: [QUALIFICATION_WIRE],
    suspensions: [SUSPENSION_WIRE],
  };

  describe.each([
    {
      label: 'تعلیق تأمین‌کننده',
      detail: { ...DETAIL, suspensions: [] },
      action: jest.mocked(submitSuspendSupplier),
      other: jest.mocked(submitReinstateSupplier),
    },
    {
      label: 'رفع تعلیق',
      detail: { ...DETAIL, ...SUSPENDED_SUPPLIER },
      action: jest.mocked(submitReinstateSupplier),
      other: jest.mocked(submitSuspendSupplier),
    },
  ])('$label review', ({ label, detail, action, other }) => {
    const reviewer = {
      ...session,
      organizationId: 'ORG_REVIEW',
      accessToken: actingAccessToken('ORG_REVIEW', ['UNION_ADMIN']),
    };
    const reason = 'بررسی دوباره مدارک کارگاه';
    const review = `بازبینی ${label}`;
    const command = (held = false) => supplierCommandsFor(reviewer, detail, held).suspension;

    function draw() {
      const view = render(<>{command()}</>);
      if (detail.status === 'ACTIVE') fireEvent.click(screen.getByText('تعلیق این تأمین‌کننده…'));
      return view;
    }

    async function press(name: string): Promise<void> {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name }));
      });
    }

    async function submitTwice(form: HTMLFormElement): Promise<void> {
      await act(async () => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });
    }

    afterEach(() => {
      expect(other).not.toHaveBeenCalled();
      action.mockReset();
    });

    it('keeps the reason local through review, edit and cancellation', async () => {
      const { container } = draw();
      expect(screen.queryByRole('button', { name: label })).toBeNull();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: `  ${reason}  ` } });
      await submitTwice(container.querySelector('form')!);
      const heading = screen.getByRole('heading', { name: review });
      expect(heading).toHaveFocus();
      expect(heading.closest('[dir="rtl"]')).not.toBeNull();
      for (const value of [detail.displayName, detail.id, reason]) {
        expect(screen.getByText(value)).toHaveAttribute('dir', 'auto');
      }
      expect(container.querySelector('[name="reason"]')).toBeNull();
      expect(await axe(container)).toHaveNoViolations();
      await press('ویرایش دلیل');
      expect(screen.getByRole('textbox')).toHaveFocus();
      expect(screen.getByRole('textbox')).toHaveValue(reason);
      await press(review);
      await press('لغو');
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(container.innerHTML).not.toContain(reason);
      expect(action).not.toHaveBeenCalled();
    });

    it('confirms the edited reason once with the original proofs and retires a stale command', async () => {
      action.mockResolvedValue({ kind: 'REFUSED', reason: 'BASELINE' });
      const { container } = draw();
      const proofs = new FormData(container.querySelector('form')!);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
      await press(review);
      await press('ویرایش دلیل');
      const edited = 'مدارک جدید بررسی شد';
      fireEvent.change(screen.getByRole('textbox'), { target: { value: edited } });
      await press(review);
      expect(screen.getByText(edited)).toBeVisible();
      expect(screen.queryByText(reason)).toBeNull();
      expect(action).not.toHaveBeenCalled();
      const form = screen.getByRole('button', { name: label }).closest('form')!;
      for (const name of ['reason', 'supplierId']) {
        form.append(
          Object.assign(document.createElement('input'), { type: 'hidden', name, value: 'other' }),
        );
      }
      await submitTwice(form);
      expect(action).toHaveBeenCalledTimes(1);
      const [supplierId, , sent] = action.mock.calls[0]!;
      expect(supplierId).toBe(detail.id);
      expect([...sent.entries()]).toEqual([
        [CSRF_FIELD, reviewer.csrfToken],
        [SUBMISSION_FIELD, proofs.get(SUBMISSION_FIELD)],
        [BASELINE_FIELD, proofs.get(BASELINE_FIELD)],
        ['reason', edited],
      ]);
      expect(screen.getByRole('alert')).toHaveTextContent(/منقضی شده است/);
      expect(screen.getByRole('button', { name: review })).toBeDisabled();
      expect(container.innerHTML).not.toContain(edited);
      await submitTwice(container.querySelector('form')!);
      expect(action).toHaveBeenCalledTimes(1);
    });

    it.each([
      { kind: 'BUSY' },
      { kind: 'NOT_CHECKED' },
      { kind: 'CAPACITY' },
      { kind: 'FORBIDDEN', correlationId: 'corr-denied' },
    ] as const)('closes the command after $kind even on a forced resubmit', async (reply) => {
      action.mockResolvedValue(reply);
      const { container } = draw();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
      await press(review);
      await press(label);
      expect(screen.getByRole('alert')).toBeVisible();
      expect(screen.getByRole('textbox')).toBeDisabled();
      expect(container.innerHTML).not.toContain(reason);
      await submitTwice(container.querySelector('form')!);
      expect(action).toHaveBeenCalledTimes(1);
    });

    it('requires a fresh review with the same proofs after a rate limit', async () => {
      action.mockResolvedValue({ kind: 'FAILED', status: 429, correlationId: 'corr-limit' });
      const { container } = draw();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
      await press(review);
      await submitTwice(container.querySelector('form')!);
      expect(screen.getByRole('textbox')).toHaveValue(reason);
      expect(screen.queryByRole('button', { name: label })).toBeNull();
      await press(review);
      expect(action).toHaveBeenCalledTimes(1);
      await press(label);
      expect(action).toHaveBeenCalledTimes(2);
      const [first, retry] = action.mock.calls;
      expect([...retry![2].entries()]).toEqual([...first![2].entries()]);
    });

    it.each([CSRF_FIELD, SUBMISSION_FIELD, BASELINE_FIELD])(
      'refuses a changed %s before confirmation',
      async (name) => {
        const { container } = draw();
        fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
        await press(review);
        container.querySelector<HTMLInputElement>(`[name="${name}"]`)!.value = 'changed';
        await press(label);
        expect(screen.getByRole('alert')).toBeVisible();
        expect(screen.getByRole('button', { name: review })).toBeDisabled();
        expect(action).not.toHaveBeenCalled();
      },
    );

    it('discards the review when the record is refreshed and blocks even a forced submit under a hold', async () => {
      const { container, rerender } = draw();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
      await press(review);
      rerender(<>{command()}</>);
      expect(screen.getByRole('textbox')).toHaveValue('');
      fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
      await press(review);
      rerender(<>{command(true)}</>);
      expect(screen.getByRole('textbox')).toBeDisabled();
      expect(container.innerHTML).not.toContain(reason);
      await submitTwice(container.querySelector('form')!);
      expect(action).not.toHaveBeenCalled();
    });

    it.each(['SUPPLIER', 'UNION_ADMIN'])('never offers the applicant a decision as %s', (role) => {
      const own = { ...session, accessToken: actingAccessToken(detail.organizationId, [role]) };
      expect(supplierCommandsFor(own, detail, false).suspension).toBeNull();
      expect(action).not.toHaveBeenCalled();
    });
  });

  describe('private supplier navigation and retries', () => {
    const owner = {
      ...session,
      accessToken: actingAccessToken(session.organizationId, ['SUPPLIER']),
    };
    const measured = {
      supplierId: SUPPLIER.id,
      organizationId: owner.organizationId,
      status: 'MEASURED',
      score: '92.40',
      formulaVersion: 2,
      windowStart: '2026-08-01T00:00:00.000Z',
      windowEnd: '2026-09-01T00:00:00.000Z',
      calculatedAt: '2026-09-01T00:00:00.000Z',
      eligibleSampleCount: 17,
      coverageBp: 10000,
      components: [
        {
          component: 'ON_TIME',
          configuredWeightBp: 10000,
          effectiveWeightBp: 10000,
          componentScoreCentis: 9240,
          sampleCount: 12,
        },
      ],
    } satisfies SupplierPerformance;

    function panel(): BoundFunctions<typeof queries> {
      return within(screen.getByRole('region', { name: 'عملکرد تأمین‌کننده' }));
    }

    const switched = {
      ...owner,
      organizationId: 'ORG_OTHER',
      accessToken: actingAccessToken('ORG_OTHER', ['SUPPLIER']),
    };
    const platform = {
      ...owner,
      accessToken: actingAccessToken(owner.organizationId, ['UNION_ADMIN']),
    };
    const filters = 'status=ACTIVE&capability=WORKSHOP_SERVICE';
    const selection = `${filters}&cursor=SUP_prev-1`;
    const thirdPage = `${filters}&cursor=SUP_next-2`;
    const history = 'ACTIVE.WORKSHOP_SERVICE.SUP_prev-1.SUP_next-2';
    const thirdPosition = `${thirdPage}&history=${history}`;
    const directoryPath = '/v1/suppliers?limit=20';
    const ownerLookupPath = '/v1/suppliers?limit=2&organizationId=ORG_OWNER';
    const ownerLinkLabel = 'پرونده و عملکرد تأمین‌کنندهٔ سازمان شما';
    const selectedDirectoryPath = `${directoryPath}&${selection}`;
    const junk = '&returnTo=//invalid.test&flash=ignored&limit=1&organizationId=ORG_OTHER';
    const returnLabel = 'بازگشت به فهرست تأمین‌کنندگان';
    const detailPath = '/v1/suppliers/SUP_1';
    const performancePath = `${detailPath}/performance`;
    const catalogueCursor = `PRD_50.${'c'.repeat(64)}`;
    const comparisonFilters = `q=filter&category=parts&limit=50&sort=PRICE_ASC&cursor=${catalogueCursor}&offerSort=LEAD_TIME_ASC&quantity=4`;
    const comparison = `fromProduct=PRD_1&${comparisonFilters}`;
    const initialHref = '/suppliers/SUP_1?flash=ignored&filter=private';
    const orderLabel = 'بازگشت به سفارش خرید';
    const stockLabel = 'بازگشت به موجودی محصول';
    const comparisonLabel = 'بازگشت به مقایسهٔ پیشنهادها';

    beforeEach(() => {
      mockReadUnresolved.mockReset().mockResolvedValue({ kind: 'NONE' });
      mockCallGatewayWrite.mockClear();
    });

    afterEach(() => {
      expect(mockCallGatewayWrite).not.toHaveBeenCalled();
      expect(submitInventoryCommand).not.toHaveBeenCalled();
    });

    function queueDirectory(items: SupplierSummary[], nextCursor: string | null = null): void {
      mockCallGateway.mockResolvedValueOnce({
        data: { items, hasMore: nextCursor !== null, nextCursor },
      });
    }

    async function readDirectory(href: string, viewer = owner): Promise<React.ReactElement> {
      const url = new URL(href, window.location.origin);
      mockCurrentSession.mockResolvedValueOnce(viewer);
      const page: React.ReactElement<{ children: React.ReactNode }> = await SuppliersPage({
        searchParams: Promise.resolve(parseQuery(url.search.slice(1))),
      });
      return <>{page.props.children}</>;
    }

    async function readPage(href: string, viewer = owner): Promise<React.ReactElement> {
      const url = new URL(href, window.location.origin);
      mockCurrentSession.mockResolvedValueOnce(viewer);
      const page: React.ReactElement<{ children: React.ReactNode }> = await SupplierDetailPage({
        params: Promise.resolve({
          id: decodeURIComponent(url.pathname.slice('/suppliers/'.length)),
        }),
        searchParams: Promise.resolve(parseQuery(url.search.slice(1))),
      });
      return <>{page.props.children}</>;
    }

    function expectOwnerReads(...paths: string[]): void {
      expectOrganizationReads(owner.organizationId, ...paths);
    }

    function expectOrganizationReads(organizationId: string, ...paths: string[]): void {
      expect(mockCallGateway).toHaveBeenCalledTimes(paths.length);
      paths.forEach((path, index) => {
        const [request] = mockCallGateway.mock.calls[index]!;
        expect(request).toMatchObject({
          path,
          credential: { organizationId },
        });
        expect(request.method ?? 'GET').toBe('GET');
        expect(request.body).toBeUndefined();
      });
    }

    function retryHref(link: HTMLAnchorElement, origin = '', viewer = owner): string {
      expect(link.pathname).toBe('/suppliers/SUP_1');
      expect(parseQuery(link.search.slice(1))).toEqual(boundQuery(viewer, parseQuery(origin)));
      expect(link.hash).toBe('');
      expect(link.closest('form')).toBeNull();
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      return link.href;
    }

    function expectNoPrivateRecord(): void {
      expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute('href', '/suppliers');
      expect(screen.queryByRole('link', { name: stockLabel })).toBeNull();
      expect(screen.queryByRole('link', { name: /بازگشت به مقایسه/ })).toBeNull();
      expect(screen.queryByRole('link', { name: orderLabel })).toBeNull();
      expect(document.body).not.toHaveTextContent(SUPPLIER.displayName);
      expect(document.body).not.toHaveTextContent(SUSPENSION_WIRE.reason);
      expect(document.body).not.toHaveTextContent(QUALIFICATION_WIRE.statement);
      expect(screen.queryByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeNull();
      expect(screen.queryByRole('link', { name: /تلاش دوباره/ })).toBeNull();
      expect(document.querySelector('form')).toBeNull();
    }

    it('rechecks the session at the document read and refuses a switch to reviewer', async () => {
      mockCurrentSession.mockResolvedValueOnce(owner).mockResolvedValueOnce(platform);
      mockCallGateway
        .mockResolvedValueOnce({ data: DETAIL_WIRE })
        .mockResolvedValueOnce({ data: measured });
      const page = await SupplierDetailPage({
        params: Promise.resolve({ id: SUPPLIER.id }),
        searchParams: Promise.resolve(boundQuery(owner, { pickEvidence: '1' })),
      });
      render(<>{page.props.children}</>);
      expect(screen.getByText('دسترسی به فهرست اسناد برای شما مجاز نیست.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /انتخاب سند/ })).toBeNull();
      expectOwnerReads(detailPath, performancePath);
    });

    it('preserves a bound comparison with no explicit sort or quantity', async () => {
      mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
      const ctx = pageContext(platform);
      render(await readPage(`/suppliers/SUP_1?fromProduct=PRD-DEMO&ctx=${ctx}`, platform));
      expect(screen.getByRole('link', { name: /بازگشت به مقایسه/ })).toHaveAttribute(
        'href',
        `/marketplace/PRD-DEMO?ctx=${ctx}`,
      );
      expectOwnerReads(detailPath);
    });

    it.each([
      'fromProduct=https://invalid.test',
      'fromProduct=//invalid.test',
      'fromProduct=%2Forders%2FORD_1',
      'fromProduct=PRD_1%2F..%2Forders',
      'fromProduct=PRD_1%3Fquantity%3D5%23x',
      'fromProduct=ORD_1',
      `fromProduct=PRD_${'x'.repeat(61)}`,
      'fromProduct=PRD_1&fromProduct=PRD_2',
      'fromProduct=PRD_1&returnTo=//invalid.test',
      'fromProduct=PRD_1&q=bolt&q=washer',
      'fromProduct=PRD_1&q=bolt%0Awasher',
      'fromProduct=PRD_1&q=bolt%E2%80%AEwasher',
      `fromProduct=PRD_1&q=${'x'.repeat(201)}`,
      'fromProduct=PRD_1&category=parts&category=parts',
      'fromProduct=PRD_1&category=%20',
      `fromProduct=PRD_1&category=${'x'.repeat(101)}`,
      'fromProduct=PRD_1&limit=30',
      'fromProduct=PRD_1&limit=25&limit=25',
      'fromProduct=PRD_1&cursor=SUP_prev-1',
      'fromProduct=PRD_1&cursor=',
      `fromProduct=PRD_1&cursor=${catalogueCursor}&cursor=${catalogueCursor}`,
      `fromProduct=PRD_1&cursor=${catalogueCursor}&q=%20bolt`,
      'fromProduct=PRD_1&offerSort=PRICE_DESC',
      `fromProduct=PRD_1&cursor=${catalogueCursor}&offerSort=UNKNOWN`,
      `${comparison}&offerSort=PRICE_ASC`,
      `${comparison}&offerId=OFR_1`,
      `${comparison}&fromOffer=`,
      `${comparison}&fromOffer=OFR_1%23bad`,
      `${comparison}&fromOffer=${'a'.repeat(65)}`,
      `${comparison}&fromOffer=OFR_1&fromOffer=OFR_2`,
      `${comparison}&returnTo=//invalid.test`,
      'fromProduct=PRD_1&sort=UNKNOWN',
      'fromProduct=PRD_1&sort=PRICE_ASC&sort=PRICE_ASC',
      'fromProduct=PRD_1&quantity=4&quantity=5',
      'fromProduct=PRD_1&quantity=01',
      'fromProduct=PRD_1&quantity=۴',
      'fromProduct=PRD_1&quantity=0',
      'fromProduct=PRD_1&quantity=1000001',
    ])(
      'discards an invalid comparison destination on a readable record, case %#',
      async (query) => {
        mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
        render(await readPage(`/suppliers/SUP_1?${query}&ctx=${pageContext(platform)}`, platform));
        expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute(
          'href',
          '/suppliers',
        );
        expect(screen.queryByRole('link', { name: /بازگشت به مقایسه/ })).toBeNull();
        expectOwnerReads(detailPath);
      },
    );

    it('ignores a comparison without an organization tag', async () => {
      mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
      render(await readPage(`/suppliers/SUP_1?${comparison}`, platform));
      expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute('href', '/suppliers');
      expectOwnerReads(detailPath);
    });

    it('keeps only directory state when a comparison is mixed into a filtered link', async () => {
      const state = `${selection}&ctx=${pageContext(platform)}`;
      mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
      render(await readPage(`/suppliers/SUP_1?${state}&fromProduct=PRD_1&quantity=4`, platform));
      expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute(
        'href',
        `/suppliers?${state}`,
      );
      expect(screen.queryByRole('link', { name: /بازگشت به مقایسه/ })).toBeNull();
      expectOwnerReads(detailPath);
    });

    it('rejects a comparison from another organization before reading a record or pending write', async () => {
      const href = `/suppliers/SUP_1?${comparison}&fromOffer=OFR_1&ctx=${pageContext(platform)}`;
      render(await readPage(href, switched));
      expectNoPrivateRecord();
      expectOwnerReads();
      expect(mockReadUnresolved).not.toHaveBeenCalled();
    });

    describe('seller offer management from the directory', () => {
      const seller: SupplierSummary = {
        ...SUPPLIER,
        capabilities: ['GOODS_SUPPLY'],
        qualifiedFor: ['GOODS_SUPPLY'],
      };
      const detail = {
        ...DETAIL_WIRE,
        ...seller,
        qualifications: [{ ...QUALIFICATION_WIRE, capability: 'GOODS_SUPPLY' }],
        suspensions: [],
      };
      const selected = 'status=ACTIVE&capability=GOODS_SUPPLY&cursor=SUP_prev-1';
      const manageLabel = 'مدیریت پیشنهادهای فروش';

      function recordLink(viewer = owner, state = selected): string {
        return `/suppliers/${seller.id}?ctx=${pageContext(viewer)}${state ? `&${state}` : ''}`;
      }

      function expectNoOffersLink(): void {
        expect(document.querySelector('a[href^="/marketplace/offers"]')).toBeNull();
      }

      it.each(['', selected])(
        'opens the owner’s offers directly from directory state "%s"',
        async (state) => {
          const search = state ? `?${state}&ctx=${pageContext(owner)}` : '';
          queueDirectory([seller]);
          const directory = render(await readDirectory(`/suppliers${search}`));
          const record = screen.getByRole<HTMLAnchorElement>('link', { name: seller.displayName });
          directory.unmount();

          mockCallGateway
            .mockResolvedValueOnce({ data: detail })
            .mockResolvedValueOnce({ data: measured });
          render(await readPage(record.href));
          const manage = screen.getByRole('link', { name: manageLabel });
          expect(manage).toHaveAttribute(
            'href',
            `/marketplace/offers?ctx=${pageContext(owner)}#seller-offers`,
          );
          expect(manage).toHaveAttribute('referrerpolicy', 'no-referrer');
          expect(screen.queryByRole('link', { name: 'بازگشت به پیشنهادهای فروش' })).toBeNull();
          expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute(
            'href',
            `/suppliers${search}`,
          );
          expectOwnerReads(
            state ? `${directoryPath}&${state}` : directoryPath,
            detailPath,
            performancePath,
          );
        },
      );

      it('keeps a signed offers selection as a return for the same qualified owner', async () => {
        const origin = supplierOfferOrigin(owner, seller.id, { filters: { productId: 'PRD_1' } });
        mockCallGateway
          .mockResolvedValueOnce({ data: detail })
          .mockResolvedValueOnce({ data: measured });
        render(await readPage(recordLink(owner, `fromOffers=${origin?.fromOffers}`)));
        expect(screen.getByRole('link', { name: 'بازگشت به پیشنهادهای فروش' })).toHaveAttribute(
          'href',
          `/marketplace/offers?productId=PRD_1&ctx=${pageContext(owner)}#seller-offers`,
        );
        expect(screen.queryByRole('link', { name: manageLabel })).toBeNull();
        expectOwnerReads(detailPath, performancePath);
      });

      it.each([
        [
          'a suspended seller',
          { ...detail, status: 'SUSPENDED', suspensions: [SUSPENSION_WIRE] },
          '',
        ],
        [
          'a suspension after listing',
          { ...detail, status: 'SUSPENDED', suspensions: [SUSPENSION_WIRE] },
          selected,
        ],
        [
          'a declared capability without qualification',
          { ...detail, qualifiedFor: [], qualifications: [] },
          selected,
        ],
        ['an invalid offers origin', detail, 'fromOffers=invalid'],
        ['a mixed offers origin', detail, `${selected}&fromOffers=invalid`],
        ['an unrelated return target', detail, `${selected}&returnTo=//invalid.test`],
      ] as const)('does not expose offer management for %s', async (_reason, record, state) => {
        mockCallGateway
          .mockResolvedValueOnce({ data: record })
          .mockResolvedValueOnce({ data: measured });
        render(await readPage(recordLink(owner, state)));
        expectNoOffersLink();
        expectOwnerReads(detailPath, performancePath);
      });

      it.each([
        ['an unrelated buyer', ['PROCUREMENT_USER'], owner.organizationId],
        ['an auditor with a seller role', ['AUDITOR', 'SUPPLIER'], owner.organizationId],
        [
          'a seller reading another organization as an administrator',
          ['UNION_ADMIN', 'SUPPLIER'],
          switched.organizationId,
        ],
      ] as const)(
        'does not offer seller navigation to %s',
        async (_reason, roles, organizationId) => {
          const viewer = { ...owner, accessToken: actingAccessToken(owner.organizationId, roles) };
          mockCallGateway.mockResolvedValueOnce({ data: { ...detail, organizationId } });
          render(await readPage(recordLink(viewer), viewer));
          expectNoOffersLink();
          expectOwnerReads(detailPath);
        },
      );

      it('does not expose offer management when the owner review is denied', async () => {
        mockCallGateway
          .mockResolvedValueOnce({ data: detail })
          .mockRejectedValueOnce(new GatewayRequestError(403, 'corr-denied'));
        render(await readPage(recordLink()));
        expectNoOffersLink();
        expectOwnerReads(detailPath, performancePath);
      });

      it('respects the provincial offers switch for qualified owners', async () => {
        await jest.mocked(provincePageEnabled).withImplementation(
          (path) => path !== '/marketplace/offers',
          async () => {
            mockCallGateway
              .mockResolvedValueOnce({ data: detail })
              .mockResolvedValueOnce({ data: measured });
            render(await readPage(recordLink()));
            expectNoOffersLink();
            expectOwnerReads(detailPath, performancePath);
          },
        );
      });
    });

    it('round-trips an authorized filtered directory and resets only the empty page cursor', async () => {
      const other = { ...SUPPLIER, organizationId: switched.organizationId };
      const state = `${selection}&ctx=${pageContext(platform)}`;
      queueDirectory([other]);
      const directory = render(await readDirectory(`/suppliers?${state}${junk}`, platform));
      const record = screen.getByRole<HTMLAnchorElement>('link', { name: other.displayName });
      expect(record).toHaveAttribute('href', `/suppliers/SUP_1?${state}`);
      directory.unmount();

      mockCallGateway.mockResolvedValueOnce({ data: { ...DETAIL_WIRE, ...other } });
      const detail = render(await readPage(record.href + junk, platform));
      expect(panel().queryByRole('progressbar')).toBeNull();
      const back = screen.getByRole<HTMLAnchorElement>('link', { name: returnLabel });
      expect(back).toHaveAttribute('href', `/suppliers?${state}`);
      detail.unmount();

      queueDirectory([]);
      render(await readDirectory(back.href, platform));
      expect(screen.getByText('در این صفحه تأمین‌کننده‌ای نیست')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })).toHaveAttribute(
        'href',
        `/suppliers?${filters}&ctx=${pageContext(platform)}`,
      );
      expect(screen.queryByRole('link', { name: 'صفحه‌ی بعد' })).toBeNull();
      expectOwnerReads(selectedDirectoryPath, detailPath, selectedDirectoryPath);
    });

    it.each([
      [
        'status=ACTIVE&status=SUSPENDED&capability=GOODS_SUPPLY&cursor=c2',
        'capability=GOODS_SUPPLY',
      ],
      ['status=ACTIVE&capability=CONTRACTING&capability=CONTRACTING&cursor=c2', 'status=ACTIVE'],
      ['status=UNKNOWN&capability=OTHER&cursor=c2', ''],
      ['cursor=c2&cursor=c3', ''],
      ['status=ACTIVE&cursor=%2F%2Finvalid.test', 'status=ACTIVE'],
      [`cursor=${'x'.repeat(513)}`, ''],
      [`${thirdPosition}&history=${history}`, filters],
      [`${thirdPage}&history=`, filters],
      [`${thirdPage}&history=ACTIVE.WORKSHOP_SERVICE.SUP_next-2`, filters],
      [`${thirdPage}&history=ACTIVE.WORKSHOP_SERVICE..SUP_next-2`, filters],
      [`${thirdPage}&history=ACTIVE.WORKSHOP_SERVICE.%2F%2Finvalid.test.SUP_next-2`, filters],
      [`${thirdPage}&history=ACTIVE.WORKSHOP_SERVICE.SUP_next-2.c2.SUP_next-2`, filters],
      [`${thirdPage}&history=ACTIVE.WORKSHOP_SERVICE.${'x'.repeat(513)}.SUP_next-2`, filters],
      [
        `${thirdPage}&history=ACTIVE.WORKSHOP_SERVICE.${['x', 'y', 'z'].map((id) => id.repeat(512)).join('.')}.SUP_next-2`,
        filters,
      ],
      [
        `${thirdPage}&history=ACTIVE.WORKSHOP_SERVICE.${Array.from({ length: 16 }, (_, i) => i).join('.')}.SUP_next-2`,
        filters,
      ],
      [`${filters}&history=${history}`, filters],
      [`${selection}&history=${history}`, filters],
      [
        `status=SUSPENDED&capability=WORKSHOP_SERVICE&cursor=SUP_next-2&history=${history}`,
        'status=SUSPENDED&capability=WORKSHOP_SERVICE',
      ],
      [
        `status=ACTIVE&capability=GOODS_SUPPLY&cursor=SUP_next-2&history=${history}`,
        'status=ACTIVE&capability=GOODS_SUPPLY',
      ],
    ])('sanitizes directory state on both routes for case %#', async (input, safe) => {
      const ctx = `ctx=${pageContext(platform)}`;
      const query = `?${input}&${ctx}&returnTo=https://invalid.test`;
      queueDirectory([SUPPLIER]);
      const directory = render(await readDirectory('/suppliers' + query, platform));
      expect(screen.getByRole('link', { name: SUPPLIER.displayName })).toHaveAttribute(
        'href',
        `/suppliers/SUP_1?${safe ? safe + '&' : ''}${ctx}`,
      );
      directory.unmount();

      mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
      render(await readPage('/suppliers/SUP_1' + query, platform));
      expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute(
        'href',
        safe ? `/suppliers?${safe}&${ctx}` : '/suppliers',
      );
      expectOwnerReads(safe ? directoryPath + '&' + safe : directoryPath, detailPath);
    });

    it('ignores unbound filters and destinations on a direct record link', async () => {
      mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
      render(await readPage(`/suppliers/SUP_1?${selection}&returnTo=//invalid.test`, platform));
      expect(screen.getByRole('heading', { name: SUPPLIER.displayName })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute('href', '/suppliers');
      expectOwnerReads(detailPath);
    });

    it('rejects duplicate context tags before any private read', async () => {
      const tag = pageContext(owner);
      render(await readPage(`/suppliers/SUP_1?${selection}&ctx=${tag}&ctx=${tag}`));
      expectOwnerReads();
      expect(mockReadUnresolved).not.toHaveBeenCalled();
      expectNoPrivateRecord();
    });

    function expectComparisonReturn(hash: string): void {
      const back = screen.getByRole<HTMLAnchorElement>('link', { name: comparisonLabel });
      expect(back.origin).toBe(window.location.origin);
      expect(back.pathname).toBe('/marketplace/PRD_1');
      expect(back.hash).toBe(hash);
      expect(parseQuery(back.search.slice(1))).toEqual(
        boundQuery(owner, parseQuery(comparisonFilters)),
      );
      expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
    }

    async function failedDetailRead(
      status = 503,
      source = initialHref,
      origin = '',
      viewer = owner,
    ): Promise<string> {
      mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(status, 'corr-detail-outage'));
      const view = render(await readPage(source, viewer));
      expect(screen.getByRole('alert')).toHaveTextContent('corr-detail-outage');
      expect(document.body).not.toHaveTextContent(SUPPLIER.displayName);
      expect(document.querySelector('form')).toBeNull();
      expect(screen.queryByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeNull();
      expect(screen.queryByRole('link', { name: orderLabel })).toBeNull();
      expect(screen.queryByRole('link', { name: stockLabel })).toBeNull();
      if (parseQuery(origin).fromProduct) {
        expectComparisonReturn('');
      } else {
        expect(screen.queryByRole('link', { name: comparisonLabel })).toBeNull();
      }
      const href = retryHref(
        screen.getByRole('link', { name: /تلاش دوباره برای دریافت پرونده/ }),
        origin,
        viewer,
      );
      view.unmount();
      return href;
    }

    async function expectRecoveredDetail(
      href: string,
      status: 'MEASURED' | 'UNAVAILABLE',
      viewer = owner,
    ): Promise<ReturnType<typeof render>> {
      const { organizationId } = viewer;
      const data =
        status === 'MEASURED'
          ? { ...measured, organizationId }
          : {
              supplierId: SUPPLIER.id,
              organizationId,
              status,
              reason: 'INSUFFICIENT_DATA',
            };
      mockCallGateway
        .mockResolvedValueOnce({ data: { ...DETAIL_WIRE, organizationId } })
        .mockResolvedValueOnce({ data });
      const view = render(await readPage(href, viewer));

      expect(screen.getByRole('heading', { name: SUPPLIER.displayName })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /تلاش دوباره/ })).toBeNull();
      if (status === 'MEASURED') {
        expect(panel().getAllByText('۹۲٫۴۰')).toHaveLength(2);
        expect(panel().getByText('۱۷ سفارش واجد شرایط')).toBeInTheDocument();
        expect(panel().getByText(/۱۲ نمونه/)).toBeInTheDocument();
      } else {
        expect(panel().getByText(/تعداد سفارش‌های واجد شرایط.*کافی نیست/)).toBeInTheDocument();
        expect(panel().queryByRole('progressbar')).toBeNull();
        expect(panel().queryByText(/[0-9۰-۹]|نمونه/)).toBeNull();
      }
      return view;
    }

    describe('scoped owner lookup', () => {
      const other = {
        ...SUPPLIER,
        id: 'SUP_OTHER',
        organizationId: switched.organizationId,
        displayName: 'تعمیرگاه دیگر',
      };
      function selectedHref(): string {
        return `/suppliers?${selection}&ctx=${pageContext(owner)}`;
      }

      describe('a held registration', () => {
        const applicant = {
          ...owner,
          accessToken: actingAccessToken(owner.organizationId, ['SUPPLIER'], {
            sub: owner.subject,
          }),
        };
        const receiptLabel = 'بررسی رسید ثبت تأمین‌کننده';
        const unresolved = jest.requireActual<typeof import('@/server/unresolved-request')>(
          '@/server/unresolved-request',
        );
        const scope = supplierWriteScope(null);
        const review = 'بررسی پروندهٔ سازمان شما';
        const retry = 'جست‌وجوی دوبارهٔ پروندهٔ سازمان شما';

        beforeEach(async () => {
          mockRecoverRegistration.mockReset();
          unresolved.useUnresolvedStore(memoryUnresolvedStore());
          const reservation = await unresolved.reserveUnresolved(owner, scope, {
            key: 'sub_held',
            digest: 'd',
            ref: 'corr-lost',
            issuedAt: Date.now(),
            deadline: null,
            windowMs: null,
          });
          if (reservation.kind !== 'RESERVED') throw new Error(reservation.kind);
          expect(await unresolved.settleUnresolved(reservation.attempt, 'UNRESOLVED')).toBe(true);
          mockReadUnresolved.mockImplementation(unresolved.readUnresolved);
        });

        afterEach(() => unresolved.useUnresolvedStore(undefined));

        function heldNotice(): BoundFunctions<typeof queries> {
          const notice = screen.getByTestId('unresolved-supplier-write');
          expect(notice).toHaveTextContent('corr-lost');
          const confirmation = within(notice).getByRole('checkbox');
          expect(confirmation).toBeRequired();
          expect(confirmation).not.toBeChecked();
          expect(notice.querySelector('[name="csrf"]')).toHaveValue(owner.csrfToken);
          expect(notice.querySelector('[name="release"]')).toHaveValue();
          expect(screen.getByRole('button', { name: 'بازبینی اطلاعات' })).toBeDisabled();
          return within(notice);
        }

        async function reloadRegistration(): Promise<HTMLButtonElement> {
          queueDirectory([]);
          queueDirectory([]);
          render(await readDirectory('/suppliers', applicant));
          expect(mockRecoverRegistration).not.toHaveBeenCalled();
          return heldNotice().getByRole<HTMLButtonElement>('button', { name: receiptLabel });
        }

        it.each([1280, 360])(
          'recovers the exact registration after reload at %ipx',
          async (width) => {
            const viewport = jest.replaceProperty(window, 'innerWidth', width);
            try {
              const before = await unresolved.readUnresolved(applicant, scope);
              if (before.kind !== 'PENDING') throw new Error(before.kind);
              const button = await reloadRegistration();
              expect(button.form).toBeNull();
              expect(button.closest('[dir="rtl"]')).not.toBeNull();
              expect(document.body.innerHTML).not.toContain(before.request.id);
              mockRecoverRegistration.mockResolvedValueOnce({
                kind: 'FOUND',
                receipt: {
                  supplierId: 'SUP_RECOVERED',
                  registeredAt: '2026-09-18T21:30:00.000Z',
                  supplierStatus: 'ACTIVE',
                },
              });
              mockCurrentSession.mockResolvedValueOnce(applicant);
              await act(async () => {
                fireEvent.click(button);
              });
              expect(mockRecoverRegistration).toHaveBeenCalledTimes(1);
              expect(mockRecoverRegistration).toHaveBeenCalledWith(applicant, before.request.id);
              const notice = heldNotice();
              expect(notice.getByText('SUP_RECOVERED')).toHaveAttribute('dir', 'ltr');
              expect(notice.getByText('وضعیت تأمین‌کننده: فعال')).toBeVisible();
              expect(notice.getByText('این رسید به معنی تأیید صلاحیت نیست.')).toBeVisible();
              expect(await unresolved.readUnresolved(applicant, scope)).toMatchObject({
                kind: 'PENDING',
                request: before.request,
              });
            } finally {
              viewport.restore();
            }
          },
        );

        it('refuses a changed actor and keeps the hold through unavailable receipt reads', async () => {
          const before = await unresolved.readUnresolved(applicant, scope);
          if (before.kind !== 'PENDING') throw new Error(before.kind);
          const button = await reloadRegistration();
          mockCurrentSession.mockResolvedValueOnce({
            ...applicant,
            accessToken: actingAccessToken(owner.organizationId, ['SUPPLIER'], {
              sub: owner.subject,
              rasta_uid: 'USR_OTHER',
            }),
          });
          await act(async () => {
            fireEvent.click(button);
          });
          expect(mockRecoverRegistration).not.toHaveBeenCalled();
          const unavailable = /نتوانستیم رسید ثبت را تأیید کنیم/;
          expect(heldNotice().getByText(unavailable)).toBeVisible();
          mockCurrentSession.mockResolvedValueOnce(applicant);
          mockRecoverRegistration.mockRejectedValueOnce(new Error('private details'));
          await act(async () => {
            fireEvent.click(button);
          });
          expect(mockRecoverRegistration).toHaveBeenCalledTimes(1);
          expect(heldNotice().getByText(unavailable)).toBeVisible();
          expect(document.body).not.toHaveTextContent('private details');
          expect(button).toBeEnabled();
          expect(await unresolved.readUnresolved(applicant, scope)).toMatchObject({
            kind: 'PENDING',
            request: before.request,
          });
        });

        it('never follows a stale notice to a newer hold for identical registration details', async () => {
          const before = await unresolved.readUnresolved(applicant, scope);
          if (before.kind !== 'PENDING') throw new Error(before.kind);
          const button = await reloadRegistration();
          mockReadUnresolved.mockResolvedValueOnce({
            ...before,
            request: { ...before.request, id: 'b'.repeat(32) },
          });
          mockCurrentSession.mockResolvedValueOnce(applicant);
          await act(async () => {
            fireEvent.click(button);
          });
          expect(mockRecoverRegistration).not.toHaveBeenCalled();
          expect(heldNotice().getByText(/نتوانستیم رسید ثبت را تأیید کنیم/)).toBeVisible();
        });

        it('visits the hidden record and returns to the same filtered page with the same hold', async () => {
          const directory = `/suppliers?${thirdPosition}&ctx=${pageContext(owner)}`;
          const read = `${directoryPath}&${thirdPage}`;
          const before = await unresolved.readUnresolved(owner, scope);
          if (before.kind !== 'PENDING') throw new Error(before.kind);
          queueDirectory([other]);
          queueDirectory([SUPPLIER]);
          const list = render(await readDirectory(directory + junk));
          const link = heldNotice().getByRole<HTMLAnchorElement>('link', { name: review });
          const href = retryHref(link, thirdPosition);
          expect(document.body).not.toHaveTextContent(SUPPLIER.displayName);
          expectOwnerReads(read, ownerLookupPath);
          list.unmount();

          const detail = await expectRecoveredDetail(href, 'MEASURED');
          expect(screen.queryByTestId('unresolved-supplier-write')).toBeNull();
          const back = screen.getByRole<HTMLAnchorElement>('link', { name: returnLabel });
          expect(back).toHaveAttribute('href', directory);
          detail.unmount();

          queueDirectory([other]);
          queueDirectory([SUPPLIER]);
          render(await readDirectory(back.href));
          expect(heldNotice().getByRole('link', { name: review })).toHaveAttribute(
            'href',
            link.getAttribute('href'),
          );
          expect(await unresolved.readUnresolved(owner, scope)).toMatchObject({
            kind: 'PENDING',
            request: before.request,
          });
          expectOwnerReads(
            read,
            ownerLookupPath,
            detailPath,
            performancePath,
            read,
            ownerLookupPath,
          );
        });

        it('rechecks a visible owner and rejects navigation under a different organization', async () => {
          queueDirectory([SUPPLIER]);
          queueDirectory([SUPPLIER]);
          const list = render(await readDirectory('/suppliers'));
          const href = retryHref(
            heldNotice().getByRole<HTMLAnchorElement>('link', { name: review }),
          );
          list.unmount();
          mockReadUnresolved.mockClear();
          render(await readPage(href, switched));
          expectNoPrivateRecord();
          expect(mockReadUnresolved).not.toHaveBeenCalled();
          expectOwnerReads(directoryPath, ownerLookupPath);
        });

        it.each([403, 503])(
          'retries a %i lookup with a fresh GET and keeps the hold',
          async (status) => {
            queueDirectory([]);
            mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(status, 'corr-lookup'));
            const list = render(await readDirectory(selectedHref() + junk));
            const lookup = heldNotice().getByRole<HTMLAnchorElement>('link', { name: retry });
            expect(lookup).toHaveAttribute('href', selectedHref());
            expect(lookup).toHaveAttribute('referrerpolicy', 'no-referrer');
            expect(lookup.closest('form')).toBeNull();
            expect(document.querySelector('a[href^="/suppliers/"]')).toBeNull();
            list.unmount();

            queueDirectory([]);
            queueDirectory([SUPPLIER]);
            render(await readDirectory(lookup.href));
            retryHref(
              heldNotice().getByRole<HTMLAnchorElement>('link', { name: review }),
              selection,
            );
            expectOwnerReads(
              selectedDirectoryPath,
              ownerLookupPath,
              selectedDirectoryPath,
              ownerLookupPath,
            );
          },
        );

        it('does not disclose a foreign result even with platform access', async () => {
          const viewer = {
            ...owner,
            accessToken: actingAccessToken(owner.organizationId, ['SUPPLIER', 'UNION_ADMIN']),
          };
          queueDirectory([]);
          queueDirectory([other]);
          render(await readDirectory('/suppliers', viewer));
          expect(heldNotice().getByRole('link', { name: retry })).toHaveAttribute(
            'href',
            `/suppliers?ctx=${pageContext(viewer)}`,
          );
          expect(document.body).not.toHaveTextContent(other.displayName);
          expect(document.querySelector('a[href^="/suppliers/"]')).toBeNull();
          expectOwnerReads(directoryPath, ownerLookupPath);
        });

        it.each([
          { items: [] },
          { items: [SUPPLIER, SUPPLIER] },
          { items: [{ ...SUPPLIER, id: 'SUP_DIFFERENT' }] },
        ])(
          'does not rely on a visible row when the lookup is inconclusive %#',
          async ({ items }) => {
            queueDirectory([SUPPLIER]);
            queueDirectory(items);
            render(await readDirectory('/suppliers'));
            const notice = heldNotice();
            expect(notice.queryByRole('link', { name: review })).toBeNull();
            expect(notice.getByRole('link', { name: retry })).toBeInTheDocument();
            expectOwnerReads(directoryPath, ownerLookupPath);
          },
        );

        it('does not attribute a hold from an older cookie to this organization', async () => {
          const held = await unresolved.readUnresolved(owner, scope);
          if (held.kind !== 'PENDING') throw new Error(held.kind);
          mockReadUnresolved.mockResolvedValueOnce({
            ...held,
            request: { ...held.request, former: true },
          });
          queueDirectory([]);
          render(await readDirectory('/suppliers', applicant));
          expect(heldNotice().queryByRole('link')).toBeNull();
          expect(heldNotice().queryByRole('button', { name: receiptLabel })).toBeNull();
          expectOwnerReads(directoryPath);
        });
      });

      it('keeps the filtered empty state when only the separate owner lookup matches', async () => {
        queueDirectory([]);
        queueDirectory([SUPPLIER]);
        const state = `status=SUSPENDED&ctx=${pageContext(owner)}`;
        render(await readDirectory(`/suppliers?${state}`));
        expect(screen.getByText('تأمین‌کننده‌ای با این فیلتر یافت نشد.')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: ownerLinkLabel })).toHaveAttribute(
          'href',
          `/suppliers/SUP_1?${state}#supplier-performance`,
        );
        expectOwnerReads(`${directoryPath}&status=SUSPENDED`, ownerLookupPath);
      });

      it.each([
        ['a buyer', ['PROCUREMENT_USER']],
        ['an auditor with a seller role', ['AUDITOR', 'SUPPLIER']],
        ['a platform administrator', ['UNION_ADMIN']],
      ] as const)('skips the owner lookup for %s', async (_reason, roles) => {
        const viewer = { ...owner, accessToken: actingAccessToken(owner.organizationId, roles) };
        queueDirectory([], 'SUP_next');
        render(await readDirectory('/suppliers', viewer));
        expect(screen.queryByRole('link', { name: ownerLinkLabel })).toBeNull();
        expectOwnerReads(directoryPath);
      });

      it.each(['MEASURED', 'UNAVAILABLE'] as const)(
        'opens %s performance and retains the filtered return position without adding a row',
        async (status) => {
          const position = `${thirdPosition}&ctx=${pageContext(owner)}`;
          const directory = `/suppliers?${position}`;
          queueDirectory([other]);
          queueDirectory([SUPPLIER]);
          const view = render(await readDirectory(directory + junk));
          const link = screen.getByRole<HTMLAnchorElement>('link', { name: ownerLinkLabel });
          expect(link).toHaveAttribute('href', `/suppliers/SUP_1?${position}#supplier-performance`);
          expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
          expect(link.closest('form')).toBeNull();
          expect(screen.getByText('۱ تأمین‌کننده در این صفحه')).toBeInTheDocument();
          expect(screen.getByText(other.displayName)).toBeInTheDocument();
          expect(screen.queryByRole('link', { name: other.displayName })).toBeNull();
          expect(document.body).not.toHaveTextContent(SUPPLIER.displayName);
          expect(screen.queryByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeNull();
          const directoryRead = `${directoryPath}&${thirdPage}`;
          expectOwnerReads(directoryRead, ownerLookupPath);
          view.unmount();

          await expectRecoveredDetail(link.href, status);
          expect(screen.getByRole('heading', { name: 'عملکرد تأمین‌کننده' })).toHaveAttribute(
            'id',
            'supplier-performance',
          );
          expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute(
            'href',
            directory,
          );
          expectOwnerReads(directoryRead, ownerLookupPath, detailPath, performancePath);
        },
      );

      it('binds a first-page shortcut to the session before following it after an organization switch', async () => {
        queueDirectory([other], 'SUP_next');
        queueDirectory([SUPPLIER]);
        const view = render(await readDirectory('/suppliers'));
        const link = screen.getByRole<HTMLAnchorElement>('link', { name: ownerLinkLabel });
        expect(link).toHaveAttribute(
          'href',
          `/suppliers/SUP_1?ctx=${pageContext(owner)}#supplier-performance`,
        );
        view.unmount();
        mockReadUnresolved.mockClear();
        render(await readPage(link.href, switched));
        expectNoPrivateRecord();
        expect(mockReadUnresolved).not.toHaveBeenCalled();
        expectOwnerReads(directoryPath, ownerLookupPath);
      });

      it('never promotes a foreign match to owner even for a supplier with platform access', async () => {
        const viewer = {
          ...owner,
          accessToken: actingAccessToken(owner.organizationId, ['SUPPLIER', 'UNION_ADMIN']),
        };
        queueDirectory([]);
        queueDirectory([other]);
        render(
          await readDirectory(`/suppliers?${selection}&ctx=${pageContext(viewer)}${junk}`, viewer),
        );
        expect(screen.queryByRole('link', { name: ownerLinkLabel })).toBeNull();
        expect(document.body).not.toHaveTextContent(other.displayName);
        expect(document.querySelector('a[href^="/suppliers/"]')).toBeNull();
        expectOwnerReads(selectedDirectoryPath, ownerLookupPath);
      });

      it.each([
        { items: [], hasMore: false, nextCursor: null },
        { items: [other], hasMore: false, nextCursor: null },
        { items: [SUPPLIER, SUSPENDED_SUPPLIER], hasMore: false, nextCursor: null },
        { items: [SUPPLIER], hasMore: true, nextCursor: null },
        { items: [SUPPLIER], hasMore: false, nextCursor: 'SUP_next' },
        { items: [{ ...SUPPLIER, id: other.id }], hasMore: false, nextCursor: null },
        { items: [{ ...SUPPLIER, id: 'SUP_../other' }], hasMore: false, nextCursor: null },
        { items: [{ ...SUPPLIER, displayName: ' ' }], hasMore: false, nextCursor: null },
      ])('keeps the public row and omits the shortcut for unverified match %#', async (data) => {
        queueDirectory([other]);
        mockCallGateway.mockResolvedValueOnce({ data });
        render(await readDirectory(selectedHref()));
        expect(screen.getByText(other.displayName)).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: ownerLinkLabel })).toBeNull();
        expect(document.querySelector('a[href^="/suppliers/"]')).toBeNull();
        expectOwnerReads(selectedDirectoryPath, ownerLookupPath);
      });

      it.each([403, 503])(
        'preserves the directory when owner lookup returns %i',
        async (status) => {
          queueDirectory([other]);
          mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(status, 'corr-lookup'));
          render(await readDirectory(selectedHref()));
          expect(screen.getByText(other.displayName)).toBeInTheDocument();
          expect(screen.queryByRole('link', { name: ownerLinkLabel })).toBeNull();
          expectOwnerReads(selectedDirectoryPath, ownerLookupPath);
        },
      );
    });

    it.each(['MEASURED', 'UNAVAILABLE'] as const)(
      'walks three filtered pages and returns from %s performance through both previous pages',
      async (status) => {
        const ctx = `ctx=${pageContext(owner)}`;
        const firstHref = `/suppliers?${filters}&${ctx}`;
        const firstRow = {
          ...SUPPLIER,
          id: 'SUP_3',
          displayName: 'تعمیرگاه یک',
          organizationId: 'ORG_3',
        };
        const secondRow = {
          ...SUPPLIER,
          id: 'SUP_4',
          displayName: 'تعمیرگاه دو',
          organizationId: 'ORG_4',
        };
        const next = 'صفحه‌ی بعد';
        const previous = 'صفحهٔ قبل';
        function link(name: string): HTMLAnchorElement {
          return screen.getByRole<HTMLAnchorElement>('link', { name });
        }

        queueDirectory([firstRow], 'SUP_prev-1');
        queueDirectory([SUPPLIER]);
        const first = render(await readDirectory(firstHref));
        expect(link(ownerLinkLabel)).toHaveAttribute(
          'href',
          `/suppliers/SUP_1?${filters}&${ctx}#supplier-performance`,
        );
        expect(screen.queryByRole('link', { name: previous })).toBeNull();
        const secondLink = link(next);
        expect(secondLink).toHaveAttribute('href', `/suppliers?${selection}&${ctx}`);
        first.unmount();

        queueDirectory([secondRow], 'SUP_next-2');
        queueDirectory([SUPPLIER]);
        const second = render(await readDirectory(secondLink.href));
        expect(link(previous)).toHaveAttribute('href', firstHref);
        const thirdLink = link(next);
        expect(thirdLink).toHaveAttribute('href', `/suppliers?${thirdPosition}&${ctx}`);
        second.unmount();

        queueDirectory([SUPPLIER]);
        const third = render(await readDirectory(thirdLink.href + junk));
        expect(screen.queryByRole('link', { name: ownerLinkLabel })).toBeNull();
        expect(screen.queryByRole('link', { name: next })).toBeNull();
        expect(link(previous).href).toBe(secondLink.href);
        const record = link(SUPPLIER.displayName);
        expect(record).toHaveAttribute('href', `/suppliers/SUP_1?${thirdPosition}&${ctx}`);
        expect(record).toHaveAttribute('referrerpolicy', 'no-referrer');
        third.unmount();

        const detail = await expectRecoveredDetail(record.href + junk, status);
        const back = link(returnLabel);
        expect(back.href).toBe(thirdLink.href);
        detail.unmount();

        // A stale next cursor pointing at a visited page must not start a cycle.
        queueDirectory([SUPPLIER], 'SUP_prev-1');
        const restored = render(await readDirectory(back.href));
        expect(screen.queryByRole('link', { name: next })).toBeNull();
        const backToSecond = link(previous);
        expect(backToSecond.href).toBe(secondLink.href);
        restored.unmount();

        queueDirectory([secondRow], 'SUP_next-2');
        queueDirectory([SUPPLIER]);
        const middle = render(await readDirectory(backToSecond.href));
        expect(screen.getByText(secondRow.displayName)).toBeInTheDocument();
        expect(link(next).href).toBe(thirdLink.href);
        const backToFirst = link(previous);
        expect(backToFirst).toHaveAttribute('href', firstHref);
        middle.unmount();

        queueDirectory([firstRow], 'SUP_prev-1');
        queueDirectory([SUPPLIER]);
        render(await readDirectory(backToFirst.href));
        expect(screen.getByText(firstRow.displayName)).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: previous })).toBeNull();
        const start = `${directoryPath}&${filters}`;
        const last = `${directoryPath}&${thirdPage}`;
        expectOwnerReads(
          start,
          ownerLookupPath,
          selectedDirectoryPath,
          ownerLookupPath,
          last,
          detailPath,
          performancePath,
          last,
          selectedDirectoryPath,
          ownerLookupPath,
          start,
          ownerLookupPath,
        );
      },
    );

    it('restarts from the first page when either filter changes or clears', async () => {
      const ctx = `ctx=${pageContext(owner)}`;
      queueDirectory([SUPPLIER]);
      render(await readDirectory(`/suppliers?${thirdPosition}&${ctx}`));
      for (const [name, query] of [
        ['معلق', 'status=SUSPENDED&capability=WORKSHOP_SERVICE'],
        ['همه وضعیت‌ها', 'capability=WORKSHOP_SERVICE'],
        ['تأمین کالا', 'status=ACTIVE&capability=GOODS_SUPPLY'],
        ['همه دسته‌ها', 'status=ACTIVE'],
      ] as const) {
        expect(screen.getByRole('link', { name })).toHaveAttribute(
          'href',
          `/suppliers?${query}&${ctx}`,
        );
      }
      expectOwnerReads(`${directoryPath}&${thirdPage}`);
    });

    it('skips an empty page on the way back while retaining the last nonempty result', async () => {
      const ctx = `ctx=${pageContext(owner)}`;
      queueDirectory([], 'SUP_after');
      queueDirectory([]);
      const empty = render(await readDirectory(`/suppliers?${thirdPosition}&${ctx}`));
      expect(screen.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })).toHaveAttribute(
        'href',
        `/suppliers?${filters}&${ctx}`,
      );
      const next = screen.getByRole<HTMLAnchorElement>('link', { name: 'صفحه‌ی بعد' });
      empty.unmount();

      queueDirectory([SUPPLIER]);
      render(await readDirectory(next.href));
      expect(screen.getByRole('link', { name: 'صفحهٔ قبل' })).toHaveAttribute(
        'href',
        `/suppliers?${selection}&${ctx}`,
      );
      expectOwnerReads(
        `${directoryPath}&${thirdPage}`,
        ownerLookupPath,
        `${directoryPath}&${filters}&cursor=SUP_after`,
      );
    });

    it('bounds long cursor history and labels the jump beyond retained pages as a restart', async () => {
      const ctx = `ctx=${pageContext(owner)}`;
      const oldest = 'a'.repeat(512);
      const current = 'b'.repeat(512);
      const newest = 'c'.repeat(512);
      queueDirectory([SUPPLIER], newest);
      const middle = render(
        await readDirectory(
          `/suppliers?cursor=${current}&history=all.all.${oldest}.${current}&${ctx}`,
        ),
      );
      const next = screen.getByRole<HTMLAnchorElement>('link', { name: 'صفحه‌ی بعد' });
      expect(next.href).not.toContain(oldest);
      middle.unmount();

      queueDirectory([SUPPLIER]);
      const last = render(await readDirectory(next.href));
      const previous = screen.getByRole<HTMLAnchorElement>('link', { name: 'صفحهٔ قبل' });
      expect(previous.href).not.toContain(newest);
      last.unmount();

      queueDirectory([SUPPLIER]);
      render(await readDirectory(previous.href));
      expect(screen.queryByRole('link', { name: 'صفحهٔ قبل' })).toBeNull();
      expect(screen.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })).toHaveAttribute(
        'href',
        '/suppliers',
      );
      expectOwnerReads(
        ...[current, newest, current].map((cursor) => `${directoryPath}&cursor=${cursor}`),
      );
    });

    it.each([
      [503, 'MEASURED'],
      [503, 'UNAVAILABLE'],
      [429, 'MEASURED'],
      [429, 'UNAVAILABLE'],
    ] as const)(
      'recovers the selected detail after a %i with %s performance',
      async (failure, status) => {
        await expectRecoveredDetail(await failedDetailRead(failure), status);
        expectOwnerReads(detailPath, detailPath, performancePath);
      },
    );

    it('keeps the bound detail retry on a second 429 and stops on a 403', async () => {
      const href = await failedDetailRead(429);
      expectOwnerReads(detailPath);
      const retry = await failedDetailRead(429, href);
      expect(retry).toBe(href);
      expectOwnerReads(detailPath, detailPath);

      mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(403, 'corr-denied'));
      render(await readPage(retry));
      expectOwnerReads(detailPath, detailPath, detailPath);
      expect(screen.getByText('این تأمین‌کننده در اختیار شما نیست.')).toBeInTheDocument();
      expectNoPrivateRecord();
    });

    async function failedDirectoryRead(
      kind: 'UNAVAILABLE' | 'MALFORMED',
      position = selection,
    ): Promise<string> {
      const correlationId = 'corr-directory';
      if (kind === 'UNAVAILABLE') {
        mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(503, correlationId));
      } else {
        // A missing hasMore invalidates the entire page, including its cursor and rows.
        mockCallGateway.mockResolvedValueOnce({
          data: { items: [SUPPLIER], nextCursor: 'untrusted-cursor' },
          correlationId,
        });
      }
      const path = `/suppliers?${position}&ctx=${pageContext(owner)}`;
      const view = render(await readDirectory(path + junk));
      expect(screen.getByRole('alert')).toHaveTextContent(correlationId);
      expect(document.body).not.toHaveTextContent(SUPPLIER.displayName);
      expect(screen.queryByRole('link', { name: 'صفحه‌ی بعد' })).toBeNull();
      const retry = screen.getByRole<HTMLAnchorElement>('link', { name: directoryRetryLabel });
      expect(retry).toHaveAttribute('href', path);
      expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
      view.unmount();
      return retry.href;
    }

    it.each([
      ['UNAVAILABLE', 'MEASURED'],
      ['MALFORMED', 'UNAVAILABLE'],
    ] as const)(
      'retries the same %s directory page and opens the owner record with %s performance',
      async (failure, status) => {
        const href = await failedDirectoryRead(failure);
        queueDirectory([SUPPLIER]);
        const directory = render(await readDirectory(href));
        expectOwnerReads(selectedDirectoryPath, selectedDirectoryPath);
        expect(screen.queryByRole('link', { name: directoryRetryLabel })).toBeNull();
        expect(screen.queryByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeNull();
        expect(screen.getByRole('link', { name: 'فعال', current: 'page' })).toBeInTheDocument();
        expect(
          screen.getByRole('link', { name: 'خدمات تعمیرگاهی', current: 'page' }),
        ).toBeInTheDocument();
        const record = screen.getByRole<HTMLAnchorElement>('link', { name: SUPPLIER.displayName });
        expect(record).toHaveAttribute(
          'href',
          `/suppliers/SUP_1?${selection}&ctx=${pageContext(owner)}`,
        );
        directory.unmount();

        await expectRecoveredDetail(record.href, status);
        expectOwnerReads(selectedDirectoryPath, selectedDirectoryPath, detailPath, performancePath);
        expect(screen.getByRole<HTMLAnchorElement>('link', { name: returnLabel }).href).toBe(href);
      },
    );

    it.each([401, 403, 404])('stops a directory retry after %i', async (status) => {
      const href = await failedDirectoryRead('UNAVAILABLE');
      mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(status, 'corr-denied'));
      render(await readDirectory(href));
      expectOwnerReads(selectedDirectoryPath, selectedDirectoryPath);
      expect(screen.queryByRole('link', { name: directoryRetryLabel })).toBeNull();
      expect(document.body).not.toHaveTextContent(SUPPLIER.displayName);
      expect(screen.queryByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeNull();
    });

    it.each([selection, thirdPosition])(
      'drops selection and owner link on a directory retry after switching organizations (%#)',
      async (position) => {
        const href = await failedDirectoryRead('MALFORMED', position);
        queueDirectory([SUPPLIER]);
        render(await readDirectory(href, switched));
        expect(mockCallGateway).toHaveBeenCalledTimes(2);
        expect(mockCallGateway).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            path: directoryPath,
            credential: expect.objectContaining({ organizationId: switched.organizationId }),
          }),
        );
        expect(screen.getByText(SUPPLIER.displayName)).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: SUPPLIER.displayName })).toBeNull();
        expect(screen.queryByRole('link', { name: 'صفحهٔ قبل' })).toBeNull();
        expect(screen.queryByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeNull();
      },
    );

    it.each([401, 403, 404])(
      'withholds the record and pending controls after %i',
      async (status) => {
        const href = await failedDetailRead();
        mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(status, 'corr-denied'));
        mockReadUnresolved.mockResolvedValueOnce({
          kind: 'PENDING',
          request: { ref: 'private-ref' },
        });
        render(await readPage(href));
        expectOwnerReads(detailPath, detailPath);
        expectNoPrivateRecord();
        expect(document.body).not.toHaveTextContent('private-ref');
      },
    );

    it.each([{ id: 'SUP_OTHER' }, { organizationId: 'ORG_OTHER' }])(
      'withholds a mismatched detail response %j',
      async (mismatch) => {
        const href = await failedDetailRead();
        mockCallGateway.mockResolvedValueOnce({ data: { ...DETAIL_WIRE, ...mismatch } });
        render(await readPage(`${href}&fromProduct=PRD_1&quantity=4`));
        expectOwnerReads(detailPath, detailPath);
        expectNoPrivateRecord();
      },
    );

    it.each([503, 429])(
      'skips supplier and pending write lookups if the organization changed after %i',
      async (status) => {
        const href = await failedDetailRead(status);
        render(await readPage(`${href}&${selection}`, switched));
        expectOwnerReads(detailPath);
        expect(mockReadUnresolved).toHaveBeenCalledTimes(1);
        expectNoPrivateRecord();
        expect(screen.getByText('این تأمین‌کننده پیدا نشد')).toBeInTheDocument();
      },
    );

    it('rechecks the current scope even when the organization tag still matches', async () => {
      const href = await failedDetailRead();
      mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
      render(
        await readPage(`${href}&${selection}`, {
          ...owner,
          accessToken: actingAccessToken(owner.organizationId, ['SUPPLIER', 'AUDITOR']),
        }),
      );
      expectOwnerReads(detailPath, detailPath);
      expectNoPrivateRecord();
    });

    it('preserves a platform read across organizations without requesting private performance', async () => {
      const href = await failedDetailRead();
      mockCallGateway.mockResolvedValueOnce({
        data: { ...DETAIL_WIRE, organizationId: 'ORG_OTHER' },
      });
      render(
        await readPage(href, {
          ...owner,
          accessToken: actingAccessToken(owner.organizationId, ['UNION_ADMIN']),
        }),
      );
      expectOwnerReads(detailPath, detailPath);
      expect(screen.getByRole('heading', { name: SUPPLIER.displayName })).toBeInTheDocument();
      expect(panel().getByText(/در دسترس نیست/)).toBeInTheDocument();
      expect(panel().queryByRole('progressbar')).toBeNull();
    });

    it('does not make a retry path from an unsafe selection', async () => {
      mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(503, 'corr-detail-outage'));
      render(await readPage('/suppliers/other%2Fpath'));
      expectNoPrivateRecord();
      expectOwnerReads('/v1/suppliers/other%2Fpath');
    });

    function expectNoMetrics(): void {
      expect(panel().queryByRole('progressbar')).toBeNull();
      expect(
        panel().queryByText(/[0-9۰-۹]|سفارش واجد شرایط|نمونه|پوشش شاخص‌ها|نسخهٔ فرمول/),
      ).toBeNull();
    }

    async function failedPerformanceRead(
      status = 503,
      source = initialHref,
      origin = '',
    ): Promise<string> {
      mockCallGateway
        .mockResolvedValueOnce({ data: DETAIL_WIRE })
        .mockRejectedValueOnce(new GatewayRequestError(status, 'corr-test-outage'));
      const view = render(await readPage(source));
      expect(panel().getByText(/دریافت امتیاز ممکن نشد/)).toBeInTheDocument();
      expectNoMetrics();
      const retry = panel().getByRole<HTMLAnchorElement>('link', {
        name: 'تلاش دوباره برای دریافت عملکرد',
      });
      const href = retryHref(retry, origin);
      view.unmount();
      return href;
    }

    describe('return after a supplier read retry', () => {
      const seller = { ...DETAIL_WIRE, organizationId: COMPLETED_ORDER.supplierOrganizationId };
      const order = { ...COMPLETED_ORDER, buyerOrganizationId: platform.organizationId };
      const orderPath = `/v1/orders/${ORDER_ID}`;

      function recordHref(origin: string, viewer = owner): string {
        return `/suppliers/SUP_1?${origin}&ctx=${pageContext(viewer)}`;
      }

      describe('inventory origin', () => {
        const organizationId = 'ORG-SELLER';
        const stockOwner = {
          ...owner,
          organizationId,
          accessToken: actingAccessToken(organizationId, ['SUPPLIER', 'ORGANIZATION_ADMIN']),
        };
        const selection = {
          warehouse: 'WHS_01HZZZZZZZZZZZZZZZZZZZZZZZ',
          productId: 'PRD_01HZZZZZZZZZZZZZZZZZZZZZZZ',
          stockItemId: 'SKI_17',
        };

        function stockOrigin(supplierId = SUPPLIER.id, ttlSeconds = 60): string {
          const sealed = seal(selection, testSessionKey);
          const purpose = `supplier-stock-review:${supplierId}`;
          return `fromStock=${signPayload(stockOwner, purpose, { sealed }, ttlSeconds)}`;
        }

        function stockRetry(status = 503): Promise<string> {
          const origin = stockOrigin();
          return failedDetailRead(status, recordHref(origin, stockOwner), origin, stockOwner);
        }

        it.each([
          [503, 'MEASURED'],
          [429, 'UNAVAILABLE'],
        ] as const)(
          'restores the exact stock row after %i with %s standing',
          async (status, standing) => {
            const retry = await stockRetry(status);
            await expectRecoveredDetail(retry, standing, stockOwner);
            const back = screen.getByRole('link', { name: stockLabel });
            expect(back).toHaveAttribute(
              'href',
              `/inventory?warehouse=${selection.warehouse}&productId=${selection.productId}&ctx=${pageContext(stockOwner)}#stock-row-${selection.stockItemId}`,
            );
            expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
            expect(document.body.innerHTML).not.toContain('fromStock');
            expectOrganizationReads(organizationId, detailPath, detailPath, performancePath);
          },
        );

        it('strips invalid, misdirected and ambiguous stock origins before retrying', async () => {
          const origin = stockOrigin();
          const invalid = [
            `${origin}x`,
            stockOrigin('SUP_2'),
            stockOrigin(SUPPLIER.id, -1),
            `${origin}&${origin}`,
            `${origin}${junk}`,
          ];
          for (const query of invalid) {
            await failedDetailRead(503, recordHref(query, stockOwner), '', stockOwner);
          }
          expectOrganizationReads(organizationId, ...invalid.map(() => detailPath));
        });

        it('drops the origin on a new login or loss of inventory access during an outage', async () => {
          const origin = stockOrigin();
          for (const viewer of [
            { ...stockOwner, csrfToken: 'another-login' },
            { ...stockOwner, accessToken: actingAccessToken(organizationId, ['SUPPLIER']) },
          ]) {
            await failedDetailRead(503, recordHref(origin, viewer), '', viewer);
          }
          expectOrganizationReads(organizationId, detailPath, detailPath);
        });

        it('revalidates the signed stock origin on the recovered page', async () => {
          const retry = new URL(await stockRetry());
          const token = retry.searchParams.get('fromStock')!;
          retry.searchParams.set(
            'fromStock',
            token.replace(/\../, (pair) => (pair === '.A' ? '.B' : '.A')),
          );
          await expectRecoveredDetail(retry.href, 'UNAVAILABLE', stockOwner);
          expect(screen.queryByRole('link', { name: stockLabel })).toBeNull();
          expect(document.body.innerHTML).not.toMatch(/fromStock|stock-row-/);
          expectOrganizationReads(organizationId, detailPath, detailPath, performancePath);
        });

        it('discards the stock return if the supplier now belongs to another organization', async () => {
          const retry = await stockRetry();
          mockCallGateway.mockResolvedValueOnce({
            data: { ...DETAIL_WIRE, organizationId: 'ORG-OTHER' },
          });
          render(await readPage(retry, stockOwner));
          expectNoPrivateRecord();
          expect(document.body.innerHTML).not.toMatch(/fromStock|stock-row-/);
          expectOrganizationReads(organizationId, detailPath, detailPath);
        });

        it('rejects the retry before a read after an organization switch', async () => {
          const retry = await stockRetry();
          render(await readPage(retry, switched));
          expectNoPrivateRecord();
          expect(mockReadUnresolved).toHaveBeenCalledTimes(1);
          expectOrganizationReads(organizationId, detailPath);
        });
      });

      async function buyerRetry(): Promise<string> {
        const origin = `fromOrder=${supplierOrderOrigin(platform, ORDER_ID, seller)}`;
        const href = await failedDetailRead(
          503,
          `${recordHref(origin)}#supplier-performance`,
          origin,
          platform,
        );
        expectOwnerReads(detailPath);
        return href;
      }

      it('drops the comparison from both links when the marketplace is disabled', async () => {
        const enabled = jest.fn((path: string) => path !== '/marketplace');
        await jest.mocked(provincePageEnabled).withImplementation(enabled, async () => {
          await failedDetailRead(503, recordHref(`${comparison}&fromOffer=OFR_1`));
          expect(enabled).toHaveBeenCalledWith('/marketplace');
          expectOwnerReads(detailPath);
        });
      });

      it('restores the buyer’s offer target only after retry verifies the seller', async () => {
        const origin = `${comparison}&fromOffer=OFR_1`;
        const href = await failedDetailRead(429, recordHref(origin), origin, platform);
        mockCallGateway.mockResolvedValueOnce({ data: seller });
        render(await readPage(href, platform));
        expectOwnerReads(detailPath, detailPath);
        expectComparisonReturn(
          `#${reviewedOfferTarget(pageContext(platform), seller, 'PRD_1', 'OFR_1')}`,
        );
        expectNoMetrics();
      });

      it('preserves the comparison through record and performance retries', async () => {
        const origin = `${comparison}&fromOffer=OFR_1`;
        const record = await failedDetailRead(503, recordHref(origin), origin);
        const performance = await failedPerformanceRead(429, record, origin);
        await expectRecoveredDetail(performance, 'UNAVAILABLE');
        expectOwnerReads(detailPath, detailPath, performancePath, detailPath, performancePath);
        expectComparisonReturn(
          `#${reviewedOfferTarget(pageContext(owner), SUPPLIER, 'PRD_1', 'OFR_1')}`,
        );
        expect(screen.queryByRole('link', { name: orderLabel })).toBeNull();
      });

      it('rechecks the order after recovery without requesting the seller’s private performance', async () => {
        const href = await buyerRetry();
        mockCallGateway
          .mockResolvedValueOnce({ data: seller })
          .mockResolvedValueOnce({ data: order });
        render(await readPage(href, platform));
        expectOwnerReads(detailPath, detailPath, orderPath);
        const back = screen.getByRole('link', { name: orderLabel });
        expect(back).toHaveAttribute(
          'href',
          `/orders/${ORDER_ID}?role=BUYER&ctx=${pageContext(platform)}`,
        );
        expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
        expect(back.closest('form')).toBeNull();
        expect(panel().getByText(/در دسترس نیست/)).toBeInTheDocument();
        expectNoMetrics();
        expect(panel().queryByRole('link')).toBeNull();
        expect(document.body).not.toHaveTextContent(order.totalAmountMinor);
      });

      it.each(['order', 'comparison'] as const)(
        'rejects a stale %s retry before any new reads',
        async (origin) => {
          const href =
            origin === 'order'
              ? await buyerRetry()
              : await failedPerformanceRead(503, recordHref(comparison), comparison);
          render(await readPage(href, switched));
          expectNoPrivateRecord();
          expectOwnerReads(...(origin === 'order' ? [detailPath] : [detailPath, performancePath]));
          expect(mockReadUnresolved).toHaveBeenCalledTimes(1);
        },
      );

      it.each(['forged signature', 'changed seller'] as const)(
        'skips the order read on a %s after an outage',
        async (reason) => {
          const retry = new URL(await buyerRetry());
          if (reason === 'forged signature') {
            const token = retry.searchParams.get('fromOrder')!;
            retry.searchParams.set(
              'fromOrder',
              token.replace(/\.(.)/, (_, first: string) => (first === 'A' ? '.B' : '.A')),
            );
          }
          const data =
            reason === 'changed seller' ? { ...seller, organizationId: 'ORG_OTHER' } : seller;
          mockCallGateway.mockResolvedValueOnce({ data });
          render(await readPage(retry.href, platform));
          expectOwnerReads(detailPath, detailPath);
          expect(screen.queryByRole('link', { name: orderLabel })).toBeNull();
          expect(screen.queryByRole('link', { name: comparisonLabel })).toBeNull();
        },
      );

      it('withholds a fresh order belonging to a different buyer even for a platform reader', async () => {
        const href = await buyerRetry();
        mockCallGateway
          .mockResolvedValueOnce({ data: seller })
          .mockResolvedValueOnce({ data: { ...order, buyerOrganizationId: 'ORG_OTHER' } });
        render(await readPage(href, platform));
        expectOwnerReads(detailPath, detailPath, orderPath);
        expect(screen.queryByRole('link', { name: orderLabel })).toBeNull();
      });

      it('drops malformed, mixed, unbound and expired origins on a record outage', async () => {
        const origin = `fromOrder=${supplierOrderOrigin(platform, ORDER_ID, seller)}`;
        const expired = Buffer.from(JSON.stringify({ orderId: ORDER_ID, exp: 1 })).toString(
          'base64url',
        );
        const sources = [
          `/suppliers/SUP_1?${origin}`,
          recordHref('fromOrder=//invalid.test'),
          recordHref(`fromOrder=${expired}.${'A'.repeat(43)}`),
          recordHref(`${origin}&${origin}`),
          recordHref(`${origin}&${comparison}`),
          recordHref(`${origin}${junk}`),
          recordHref(`${comparison}&quantity=2`),
        ];
        for (const source of sources) await failedDetailRead(429, source, '', platform);
        expectOwnerReads(...sources.map(() => detailPath));
      });

      it('revalidates the comparison after retry and never echoes a forged destination', async () => {
        const href = await failedDetailRead(429, recordHref(comparison), comparison);
        const retry = await failedPerformanceRead(503, `${href}&returnTo=//invalid.test`);
        await expectRecoveredDetail(retry, 'MEASURED');
        expectOwnerReads(detailPath, detailPath, performancePath, detailPath, performancePath);
        expect(screen.queryByRole('link', { name: comparisonLabel })).toBeNull();
        expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute(
          'href',
          '/suppliers',
        );
      });
    });

    it.each([503, 429])(
      'recovers performance from %i with a fresh owner read and distinct order and component counts',
      async (status) => {
        const href = await failedPerformanceRead(status);
        await expectRecoveredDetail(href, 'MEASURED');
        expectOwnerReads(detailPath, performancePath, detailPath, performancePath);
        expect(panel().getByRole('progressbar', { name: 'تحویل به‌موقع' })).toHaveAttribute(
          'value',
          '92.4',
        );
        expect(panel().queryByRole('link')).toBeNull();
      },
    );

    it('shows insufficient data after a 429 without inventing a score or retry', async () => {
      await expectRecoveredDetail(await failedPerformanceRead(429), 'UNAVAILABLE');
      expectOwnerReads(detailPath, performancePath, detailPath, performancePath);
    });

    it('keeps the bound performance retry on a second 429 and stops on a 403', async () => {
      const reads = [detailPath, performancePath];
      const href = await failedPerformanceRead(429);
      expectOwnerReads(...reads);
      const retry = await failedPerformanceRead(429, href);
      expect(retry).toBe(href);
      expectOwnerReads(...reads, ...reads);

      mockCallGateway
        .mockResolvedValueOnce({ data: DETAIL_WIRE })
        .mockRejectedValueOnce(new GatewayRequestError(403, 'corr-denied'));
      render(await readPage(retry));
      expectOwnerReads(...reads, ...reads, ...reads);
      expect(panel().getByText(/در دسترس نیست/)).toBeInTheDocument();
      expect(panel().queryByRole('link')).toBeNull();
      expectNoMetrics();
    });

    it.each([
      ['unauthenticated', new GatewayRequestError(401, 'corr-test-unauthenticated')],
      ['denied', new GatewayRequestError(403, 'corr-test-denied')],
      ['absent', new GatewayRequestError(404, 'corr-test-absent')],
      ['wrong supplier', { ...measured, supplierId: 'SUP_OTHER' }],
      ['wrong organization', { ...measured, organizationId: 'ORG_OTHER' }],
    ] as const)('withholds metrics after a %s response', async (_, response) => {
      const href = await failedPerformanceRead();
      mockCallGateway.mockResolvedValueOnce({ data: DETAIL_WIRE });
      if (response instanceof GatewayRequestError) mockCallGateway.mockRejectedValueOnce(response);
      else mockCallGateway.mockResolvedValueOnce({ data: response });
      render(await readPage(href));

      expectOwnerReads(detailPath, performancePath, detailPath, performancePath);
      expect(panel().getByText(/در دسترس نیست/)).toBeInTheDocument();
      expect(panel().queryByRole('link')).toBeNull();
      expectNoMetrics();
    });

    it.each([503, 429])(
      'skips private reads if the organization changed before retrying performance after %i',
      async (status) => {
        const href = await failedPerformanceRead(status);
        render(await readPage(href, switched));
        expectOwnerReads(detailPath, performancePath);
        expectNoPrivateRecord();
      },
    );
  });

  function without<T extends object>(value: T, field: keyof T): unknown {
    const copy: Partial<T> = { ...value };
    delete copy[field];
    return copy;
  }

  async function renderDetail(data: unknown) {
    mockCallGateway.mockResolvedValue({ data, correlationId: 'corr-omit' });
    const result = await fetchSupplier(session, 'SUP_1');
    return render(<SupplierDetailScreen result={result} />);
  }

  it.each<[string, unknown, string]>([
    ['suspensions', without(DETAIL_WIRE, 'suspensions'), 'این تأمین‌کننده تا کنون تعلیق نشده است.'],
    [
      'qualifications',
      without(DETAIL_WIRE, 'qualifications'),
      'این تأمین‌کننده هنوز برای هیچ دسته‌ای صلاحیت ارسال نکرده است.',
    ],
    [
      'a suspension’s open',
      { ...DETAIL_WIRE, suspensions: [without(SUSPENSION_WIRE, 'open')] },
      'بسته‌شده',
    ],
    [
      'a qualification’s current',
      { ...DETAIL_WIRE, qualifications: [without(QUALIFICATION_WIRE, 'current')] },
      'در حال حاضر معتبر نیست',
    ],
    [
      'a qualification’s evidence',
      { ...DETAIL_WIRE, qualifications: [without(QUALIFICATION_WIRE, 'evidence')] },
      'بدون سند پیوست‌شده',
    ],
    ['qualifiedFor', without(DETAIL_WIRE, 'qualifiedFor'), 'در حال حاضر هیچ دسته‌ای'],
  ])(
    'shows the fixed detail text, and no invented fact, when %s is missing',
    async (_f, data, fact) => {
      const { container } = await renderDetail(data);
      expect(screen.getByText(/پرونده‌ی تأمین‌کننده خوانده نشد/)).toBeInTheDocument();
      expect(screen.getByText(/corr-omit/)).toBeInTheDocument();
      expect(container.textContent).not.toContain(fact);
      expect(screen.queryByText('عملکرد تأمین‌کننده')).not.toBeInTheDocument();
    },
  );

  it.each<[string, unknown]>([
    ['hasMore', { items: [SUPPLIER], nextCursor: 'c2' }],
    ['nextCursor', { items: [SUPPLIER], hasMore: true }],
    [
      'qualifiedFor',
      { items: [without(SUPPLIER, 'qualifiedFor')], nextCursor: null, hasMore: false },
    ],
  ])('shows the fixed list text, and no rows, when %s is missing', async (_f, data) => {
    mockCallGateway.mockResolvedValue({ data, correlationId: 'corr-omit-list' });
    const result = await fetchSuppliers(session);

    const { container } = render(
      <SuppliersScreen result={result} query={{ context: TEST_CONTEXT }} />,
    );
    expect(screen.getByText(/فهرست تأمین‌کنندگان خوانده نشد/)).toBeInTheDocument();
    expect(screen.getByText(/corr-omit-list/)).toBeInTheDocument();
    expect(container.textContent).not.toContain(SUPPLIER.displayName);
    expect(container.textContent).not.toContain('در حال حاضر برای هیچ دسته‌ای صلاحیت فعال ندارد');
    expect(screen.queryByRole('link', { name: 'صفحه‌ی بعد' })).not.toBeInTheDocument();
  });

  it('renders the same record, complete, as the facts it states', async () => {
    await renderDetail(DETAIL_WIRE);
    expect(screen.getByRole('heading', { name: SUPPLIER.displayName })).toBeInTheDocument();
    expect(screen.getByText('در حال حاضر معتبر')).toBeInTheDocument();
    expect(screen.getByText('باز')).toBeInTheDocument();
  });
});
