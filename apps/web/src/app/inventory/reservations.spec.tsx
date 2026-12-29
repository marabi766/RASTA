import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { revalidatePath } from 'next/cache';
import type { ReactElement } from 'react';

import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { QUANTITY_FIELD } from '@/lib/inventory-commands';
import { currentSession } from '@/server/current-session';
import {
  callGateway,
  callGatewayWrite,
  GatewayRequestError,
  type GatewayResponse,
} from '@/server/gateway';
import { fetchStock } from '@/server/inventory';
import type { StockReservation } from '@/server/inventory-reservations';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { bindingOf } from '@/test/unresolved-binding';

import { inventoryView } from './InventoryScreen';
import { submitStockReservation } from './inventory-actions';
import { RESERVATION_ACTION_FIELD, RESERVATION_ID_FIELD } from './reservation-form-state';

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const OWNER = 'ORG-OWNER';
const OTHER = 'ORG-OTHER';
const session: WebSession = {
  subject: 'USR_1',
  username: 'operator',
  organizationId: OWNER,
  accessToken: actingAccessToken(OWNER),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_700_000_000,
};
const ULID = '0'.repeat(26);
const createdAt = '2026-09-20T08:00:00.000Z';
const endedAt = '2026-09-20T08:05:00.000Z';
const warehouse = { id: `WHS_${ULID}`, name: 'انبار مرکزی', createdAt };
const held: StockReservation = {
  id: `SRV_${ULID}`,
  warehouseId: warehouse.id,
  organizationId: OWNER,
  holderOrganizationId: OWNER,
  stockItemId: `SKI_${ULID}`,
  quantity: 3,
  orderReference: null,
  status: 'ACTIVE',
  expiresAt: null,
  createdAt,
  endedAt: null,
  version: 1,
};
const foreign = { ...held, organizationId: OTHER, holderOrganizationId: OTHER };
const consumed = { ...held, status: 'CONSUMED', endedAt, version: 2 } as const;
const read = jest.mocked(callGateway);
const write = jest.mocked(callGatewayWrite);
const answer = (data: unknown): GatewayResponse<unknown> => ({ data, correlationId: 'test' });

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(endedAt));
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-inventory-form-test-key-only',
    WEB_INVENTORY_ROLES: 'OPERATOR',
    WEB_INVENTORY_READER_ROLES: 'ORGANIZATION_ADMIN',
    WEB_INVENTORY_IDEMPOTENCY_TTL_HOURS: '1',
    WEB_INVENTORY_REPLAY_MARGIN_SECONDS: '600',
  });
  jest.mocked(currentSession).mockResolvedValue(session);
});

afterEach(() => {
  jest.restoreAllMocks();
});

// Model the server render after revalidatePath, through the real stock reader.
async function view(
  onHandQuantity = 9,
  reservedQuantity = 0,
  canOperate = true,
): Promise<ReactElement> {
  const item = {
    id: held.stockItemId,
    warehouseId: warehouse.id,
    organizationId: OWNER,
    productId: `PRD_${ULID}`,
    onHandQuantity,
    reservedQuantity,
    availableQuantity: onHandQuantity - reservedQuantity,
    updatedAt: createdAt,
  };
  const page = { hasMore: false, nextCursor: null };
  read.mockResolvedValueOnce(answer({ ...page, items: [item] }));
  const stock = await fetchStock(session, warehouse.id);
  return inventoryView(
    {
      warehouses: { kind: 'OK', data: { ...page, items: [warehouse] } },
      selection: { warehouse: { kind: 'OK', data: warehouse }, stock, movements: null },
      query: { context: pageContext(session), warehouse: warehouse.id },
      write: {
        canOperate,
        csrfToken: session.csrfToken,
        binding: bindingOf('owner-tag', 'session-tag'),
        sessionMaxAgeSeconds: 43_200,
        warehouseForms: [],
        selectionForms: [],
        pageHref: '/inventory',
      },
    },
    session,
  );
}

function reservationForm(): HTMLFormElement {
  const select = screen.getByRole<HTMLSelectElement>('combobox', { name: /کالا و موجودی آزاد/ });
  fireEvent.change(select, { target: { value: select.options[1]?.value } });
  fireEvent.change(screen.getByLabelText(/تعداد رزرو/), { target: { value: '۳' } });
  return screen.getByRole<HTMLButtonElement>('button', { name: 'رزرو کالا' }).form!;
}

function lookup(): void {
  fireEvent.change(screen.getByLabelText(/شناسهٔ رزرو این انبار/), { target: { value: held.id } });
  fireEvent.click(screen.getByRole('button', { name: 'بررسی رزرو' }));
}

async function openActiveReservation(label: string): Promise<HTMLButtonElement> {
  render(await view(9, 3));
  read.mockResolvedValueOnce(answer(held));
  lookup();
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: label });
  read.mockClear();
  return button;
}

function expectBalance(expected: string[]): void {
  const row = screen.getByRole('row', { name: /PRD_/ });
  expect(
    within(row)
      .getAllByRole('cell')
      .slice(1, 4)
      .map((cell) => cell.textContent),
  ).toEqual(expected);
}

it.each([
  ['issue', 'ثبت خروج کالای رزروشده', 'CONSUMED', 'خروج کالای رزروشده ثبت شده است.', 6, '۶'],
  ['release', 'آزادسازی رزرو', 'RELEASED', 'رزرو آزاد شده است.', 9, '۹'],
] as const)(
  'reserves and confirms %s, refreshing all three balances',
  async (action, label, status, message, remaining, digits) => {
    const { rerender } = render(await view());
    write
      .mockResolvedValueOnce(answer({ reservations: [held] }))
      .mockResolvedValueOnce(answer({ ...held, version: 2, status, endedAt }));
    read.mockResolvedValueOnce(answer(held));
    expectBalance(['۹', '۰', '۹']);
    fireEvent.submit(reservationForm());
    await screen.findByText(held.id);
    expect(write.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/stock/reservations',
      body: {
        holderOrganizationId: OWNER,
        lines: [{ stockItemId: held.stockItemId, quantity: 3 }],
      },
      credential: { organizationId: OWNER },
    });
    expect(revalidatePath).toHaveBeenNthCalledWith(1, '/inventory');
    rerender(await view(9, 3));
    expectBalance(['۹', '۳', '۶']);
    fireEvent.click(screen.getByRole('button', { name: label }));
    await screen.findByText(message);
    expect(write.mock.calls[1]?.[0]).toMatchObject({
      path: `/v1/stock/reservations/${held.id}/${action}`,
      body: { expectedVersion: held.version },
    });
    expect(revalidatePath).toHaveBeenNthCalledWith(2, '/inventory');
    rerender(await view(remaining, 0));
    expectBalance([digits, '۰', digits]);
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  },
);

it('replays a lost receipt with the exact key and body, making a single movement', async () => {
  const { rerender } = render(await view());
  const movements = new Set<string>();
  write.mockImplementation(async ({ idempotencyKey }) => {
    if (!idempotencyKey) throw new Error('Missing idempotency key');
    const replay = movements.has(idempotencyKey);
    movements.add(idempotencyKey);
    return answer(replay ? { reservations: [held] } : {});
  });
  read.mockResolvedValueOnce(answer(held));
  fireEvent.submit(reservationForm());
  const retry = await screen.findByRole('button', { name: 'پیگیری همان درخواست' });
  expect(screen.queryByRole('button', { name: 'بررسی وضعیت رزرو' })).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  await screen.findByText(held.id);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
  expect(movements.size).toBe(1);
  expect(revalidatePath).toHaveBeenCalledTimes(1);
  rerender(await view(9, movements.size * held.quantity));
  expectBalance(['۹', '۳', '۶']);
});

it('never uses a previously viewed reservation to resolve a lost new receipt', async () => {
  await openActiveReservation('آزادسازی رزرو');
  write.mockResolvedValueOnce(answer({}));
  fireEvent.submit(reservationForm());
  await screen.findByRole('button', { name: 'پیگیری همان درخواست' });
  expect(screen.queryByText(held.id)).toBeNull();
  expect(screen.queryByRole('button', { name: 'بررسی وضعیت رزرو' })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([
  { ...held, expiresAt: endedAt },
  { ...held, expiresAt: endedAt, status: 'EXPIRED', version: 2, endedAt },
  foreign,
  { ...held, warehouseId: `WHS_${'1'.repeat(26)}` },
])('refuses to issue or release a due, expired or foreign hold (#%#)', async (row) => {
  render(await view(3, 3));
  expect(screen.queryByText('رزرو کالا')).toBeNull();
  read.mockResolvedValueOnce(answer(row));
  lookup();
  await screen.findByText(/مهلت یا مجوز|رزرو منقضی|بررسی این رزرو/);
  expect(screen.queryByText('ثبت خروج کالای رزروشده')).toBeNull();
  expect(screen.queryByText('آزادسازی رزرو')).toBeNull();
  expect(screen.queryByText(OTHER)).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it.each([foreign, { ...held, createdAt: endedAt }])(
  'keeps the receipt but offers no end command on an inconsistent read (#%#)',
  async (mismatch) => {
    render(await view());
    write.mockResolvedValueOnce(answer({ reservations: [held] }));
    read.mockResolvedValueOnce(answer(mismatch)).mockResolvedValueOnce(answer(held));
    fireEvent.submit(reservationForm());
    await screen.findByText(/وضعیت فعلی را با شناسه/);
    expect(screen.getByText(held.id)).toBeInTheDocument();
    expect(screen.queryByText('آزادسازی رزرو')).toBeNull();
    lookup();
    await screen.findByText('آزادسازی رزرو');
  },
);

it('does not repurpose a release for issue, another hold or another tenant', async () => {
  render(await view(3, 3));
  read.mockResolvedValueOnce(answer(held));
  lookup();
  const release = await screen.findByRole<HTMLButtonElement>('button', { name: 'آزادسازی رزرو' });
  const packet = new FormData(release.form!);
  packet.set(RESERVATION_ACTION_FIELD, 'issue');
  expect(await submitStockReservation(packet)).toMatchObject({ kind: 'REFUSED' });
  const changed = new FormData(release.form!);
  changed.set(RESERVATION_ID_FIELD, `SRV_${'1'.repeat(26)}`);
  expect(await submitStockReservation(changed)).toMatchObject({ kind: 'REFUSED' });
  jest.mocked(currentSession).mockResolvedValueOnce({
    ...session,
    organizationId: OTHER,
    accessToken: actingAccessToken(OTHER),
  });
  expect(await submitStockReservation(new FormData(release.form!))).toMatchObject({
    kind: 'REFUSED',
  });
  expect(write).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});

it('shows only the safe denial if the hold expires between lookup and issue', async () => {
  jest.mocked(Date.now).mockReturnValue(Date.parse(createdAt));
  render(await view(3, 3));
  read.mockResolvedValueOnce(answer({ ...held, expiresAt: endedAt }));
  lookup();
  const issue = await screen.findByRole('button', { name: 'ثبت خروج کالای رزروشده' });
  jest.mocked(Date.now).mockReturnValue(Date.parse(endedAt));
  write.mockRejectedValueOnce(
    new GatewayRequestError(409, 'test', {
      code: 'INVALID_STATE_TRANSITION',
      message: 'private',
      details: [{ path: 'status', code: 'RESERVATION_NOT_ACTIVE', message: 'private' }],
    }),
  );
  fireEvent.click(issue);
  await screen.findByText(/رزرو دیگر فعال نیست/);
  expect(screen.queryByText(/private|خروج کالای رزروشده ثبت شده است/)).toBeNull();
  expect(screen.queryByText('آزادسازی رزرو')).toBeNull();
  expect(revalidatePath).not.toHaveBeenCalled();
  expectBalance(['۳', '۳', '۰']);
});

it.each([
  ['issue', 'ثبت خروج کالای رزروشده', 'CONSUMED', 'خروج کالای رزروشده ثبت شده است.'],
  ['release', 'آزادسازی رزرو', 'RELEASED', 'رزرو آزاد شده است.'],
] as const)(
  'resolves an uncertain %s from one signed read without replay',
  async (action, label, status, message) => {
    const button = await openActiveReservation(label);
    if (action === 'issue') write.mockRejectedValueOnce(new Error('private'));
    else write.mockResolvedValueOnce(answer({}));
    read.mockResolvedValueOnce(answer({ ...held, version: 2, status, endedAt }));
    fireEvent.click(button);
    await screen.findByText(message);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatchObject({
      path: `/v1/stock/reservations/${held.id}/${action}`,
      credential: { organizationId: OWNER },
      body: { expectedVersion: held.version },
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toMatchObject({
      path: `/v1/stock/reservations/${held.id}`,
      credential: { organizationId: OWNER },
    });
    expect(screen.getByLabelText(/شناسهٔ رزرو این انبار/)).toHaveValue(held.id);
    expect(screen.getByText(/برای دیدن موجودی به‌روز/)).toBeInTheDocument();
    expectBalance(['۹', '۳', '۶']);
    expect(
      screen.queryByText(/private|هنوز مشخص نیست|پیگیری همان درخواست|بررسی وضعیت رزرو/),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    expect(revalidatePath).not.toHaveBeenCalled();
  },
);

it.each([
  ['active', held],
  ['foreign tenant', { ...consumed, organizationId: OTHER, holderOrganizationId: OTHER }],
  ['another warehouse', { ...consumed, warehouseId: `WHS_${'1'.repeat(26)}` }],
  ['another reservation', { ...consumed, id: `SRV_${'1'.repeat(26)}` }],
  ['another item', { ...consumed, stockItemId: `SKI_${'1'.repeat(26)}` }],
  ['another quantity', { ...consumed, quantity: held.quantity + 1 }],
  ['opposite outcome', { ...consumed, status: 'RELEASED' }],
  ['expired', { ...consumed, status: 'EXPIRED', expiresAt: endedAt }],
  ['unavailable', null],
] as const)(
  'keeps the exact issue replay when the read is inconclusive (%s)',
  async (_reason, evidence) => {
    const issue = await openActiveReservation('ثبت خروج کالای رزروشده');
    write.mockResolvedValueOnce(answer({})).mockResolvedValueOnce(answer(consumed));
    if (evidence) read.mockResolvedValue(answer(evidence));
    else read.mockRejectedValue(new GatewayRequestError(503, 'test'));
    fireEvent.click(issue);
    const retry = await screen.findByRole('button', { name: 'پیگیری همان درخواست' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/هنوز مشخص نیست/)).toBeInTheDocument();
    expect(screen.getByText(held.id)).toBeInTheDocument();
    expect(screen.queryByText(/ORG-OTHER|SKI_|ثبت شده است|آزاد شده است|منقضی شده است/)).toBeNull();
    expect(screen.queryByRole('button', { name: /ثبت خروج|آزادسازی رزرو|رزرو کالا/ })).toBeNull();
    expect(screen.queryByLabelText(/شناسهٔ رزرو این انبار/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت رزرو' }));
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
      expect(retry).toBeEnabled();
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[1]).toEqual(read.mock.calls[0]);
    fireEvent.click(retry);
    await screen.findByText('خروج کالای رزروشده ثبت شده است.');
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0]?.[0].idempotencyKey).toBeTruthy();
    expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(revalidatePath).toHaveBeenCalledTimes(1);
  },
);

it('rechecks a pending release without bypassing the retry delay or changed authority', async () => {
  const release = await openActiveReservation('آزادسازی رزرو');
  write.mockRejectedValueOnce(
    new GatewayRequestError(409, 'test', { code: 'CONFLICT', message: 'private' }, 30),
  );
  read
    .mockResolvedValueOnce(answer(held))
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce(answer({ ...held, status: 'RELEASED', endedAt, version: 2 }));
  fireEvent.click(release);
  const check = await screen.findByRole('button', { name: 'بررسی وضعیت رزرو' });
  const retry = screen.getByRole('button', { name: 'در حال پردازش…' });
  expect(retry).toBeDisabled();
  expect(write).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  jest.mocked(currentSession).mockResolvedValueOnce({
    ...session,
    organizationId: OTHER,
    accessToken: actingAccessToken(OTHER),
  });
  fireEvent.click(check);
  expect(check).toBeDisabled();
  await waitFor(() => expect(check).toBeEnabled());
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(check);
  await waitFor(() => {
    expect(read).toHaveBeenCalledTimes(2);
    expect(check).toBeEnabled();
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(retry).toBeDisabled();
  expect(screen.queryByText(/private|ORG-OTHER/)).toBeNull();
  expect(screen.getByText(/هنوز مشخص نیست/)).toBeInTheDocument();
  fireEvent.click(check);
  await screen.findByText('رزرو آزاد شده است.');
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls[2]).toEqual(read.mock.calls[0]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/هنوز مشخص نیست|پیگیری همان درخواست|بررسی وضعیت رزرو/)).toBeNull();
});

it('replays an ambiguous release with one key and does not infer a result from a later denial', async () => {
  render(await view(3, 3));
  read.mockResolvedValueOnce(answer(held)).mockResolvedValueOnce(answer(held));
  lookup();
  write
    .mockResolvedValueOnce(answer({ ...foreign, status: 'RELEASED', endedAt, version: 2 }))
    .mockRejectedValueOnce(
      new GatewayRequestError(403, 'test', { code: 'FORBIDDEN', message: 'private' }),
    )
    .mockResolvedValueOnce(answer({ ...held, status: 'RELEASED', endedAt, version: 2 }));
  fireEvent.click(await screen.findByRole('button', { name: 'آزادسازی رزرو' }));
  const retry = await screen.findByRole('button', { name: 'پیگیری همان درخواست' });
  fireEvent.click(retry);
  expect(retry).toBeDisabled();
  await waitFor(() => {
    expect(write).toHaveBeenCalledTimes(2);
    expect(retry).toBeEnabled();
  });
  expect(screen.getByText(held.id)).toBeInTheDocument();
  expect(screen.queryByText(/private|رزرو آزاد شده است|رزرو کالا/)).toBeNull();
  expect(revalidatePath).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await screen.findByText('رزرو آزاد شده است.');
  expect(write).toHaveBeenCalledTimes(3);
  expect(write.mock.calls[2]).toEqual(write.mock.calls[1]);
  expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
  expect(revalidatePath).toHaveBeenCalledTimes(1);
});

it('does not render a reservation form for a reader', async () => {
  render(await view(9, 0, false));
  expect(screen.queryByText('رزرو موجودی انبار')).toBeNull();
});

it('rejects invalid quantities, ambiguous fields, bad CSRF, altered choices and lost authority before sending', async () => {
  render(await view(9, 6));
  const form = reservationForm();
  for (const [field, value] of [
    [QUANTITY_FIELD, '۰'],
    [QUANTITY_FIELD, '۴'],
    [QUANTITY_FIELD, '1.5'],
    [CSRF_FIELD, 'bad'],
    [REPLAY_FIELD, 'bad'],
    [RESERVATION_ACTION_FIELD, 'issue'],
  ] as const) {
    const packet = new FormData(form);
    packet.set(field, value);
    expect(await submitStockReservation(packet)).toMatchObject({ kind: 'REFUSED' });
  }
  const duplicate = new FormData(form);
  duplicate.append(QUANTITY_FIELD, '1');
  expect(await submitStockReservation(duplicate)).toMatchObject({ kind: 'REFUSED' });
  for (const caller of [
    null,
    { ...session, accessToken: actingAccessToken(OWNER, ['AUDITOR', 'OPERATOR']) },
    { ...session, organizationId: OTHER, accessToken: actingAccessToken(OTHER) },
  ]) {
    jest.mocked(currentSession).mockResolvedValueOnce(caller);
    expect(await submitStockReservation(new FormData(form))).toMatchObject({ kind: 'REFUSED' });
  }
  expect(write).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});
