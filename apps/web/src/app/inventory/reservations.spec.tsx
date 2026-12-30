import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';

import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { QUANTITY_FIELD } from '@/lib/inventory-commands';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  callGateway,
  callGatewayWrite,
  GatewayRequestError,
  type GatewayResponse,
} from '@/server/gateway';
import { fetchStock } from '@/server/inventory';
import { RESERVATIONS_PER_PAGE, type StockReservation } from '@/server/inventory-reservations';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { bindingOf } from '@/test/unresolved-binding';

import { inventoryView } from './InventoryScreen';
import { submitStockReservation } from './inventory-actions';
import { RESERVATION_ACTION_FIELD, RESERVATION_ID_FIELD } from './reservation-form-state';

jest.mock('next/cache', () => ({ revalidatePath: (path: string) => mockRefresh(path) }));
jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  useRouter: () => ({ refresh: mockRefresh }),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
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
const mockRefresh = jest.fn();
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
  jest.mocked(missingSessionReason).mockResolvedValue('NO_SESSION');
});

afterEach(() => {
  jest.restoreAllMocks();
});

// Model the initial page and refreshed server renders through the real stock reader.
async function view(
  onHandQuantity = 9,
  reservedQuantity = 0,
  canOperate = true,
  other?: StockReservation,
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
  const items = [item];
  if (other)
    items.push({
      ...item,
      id: other.stockItemId,
      productId: `PRD_${'1'.repeat(26)}`,
      onHandQuantity: other.quantity,
      reservedQuantity: other.quantity,
      availableQuantity: 0,
    });
  read.mockResolvedValueOnce(answer({ ...page, items }));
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

function activeListForm(option = 1): HTMLFormElement {
  const select = screen.getByRole<HTMLSelectElement>('combobox', { name: /کالای دارای رزرو/ });
  fireEvent.change(select, { target: { value: select.options[option]?.value } });
  return screen.getByRole<HTMLButtonElement>('button', { name: 'نمایش رزروهای فعال' }).form!;
}

const activePath = `/v1/stock/reservations?status=ACTIVE&stockItemId=${held.stockItemId}&limit=${RESERVATIONS_PER_PAGE}`;
const lastPage = (...items: StockReservation[]): GatewayResponse<unknown> =>
  answer({ items, hasMore: false, nextCursor: null });

function lookup(): void {
  fireEvent.change(screen.getByLabelText(/شناسهٔ رزرو این انبار/), { target: { value: held.id } });
  fireEvent.click(screen.getByRole('button', { name: 'بررسی رزرو' }));
}

type Rerender = ReturnType<typeof render>['rerender'];

// Distinguish an inline action revalidation from a later client reconciliation.
async function applyStockRefresh(
  rerender: Rerender,
  count: number,
  onHand: number,
  reserved: number,
  origin: 'write' | 'reconciliation' = 'write',
): Promise<void> {
  expect(mockRefresh).toHaveBeenCalledTimes(count);
  if (origin === 'write') expect(mockRefresh).toHaveBeenNthCalledWith(count, '/inventory');
  else expect(mockRefresh).toHaveBeenNthCalledWith(count);
  rerender(await view(onHand, reserved));
  expect(mockRefresh).toHaveBeenCalledTimes(count);
}

async function openActiveReservation(
  label: string,
): Promise<{ button: HTMLButtonElement; rerender: Rerender }> {
  const { rerender } = render(await view(9, 3));
  read.mockResolvedValueOnce(answer(held));
  lookup();
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: label });
  read.mockClear();
  expect(mockRefresh).not.toHaveBeenCalled();
  return { button, rerender };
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

it.each(['NO_SESSION', 'SESSION_UNAVAILABLE', 'NO_ORGANIZATION'] as const)(
  'shows the %s refusal for a signed reservation without reading or writing stock',
  async (reason) => {
    render(await view());
    const form = reservationForm();
    read.mockClear();
    jest.mocked(currentSession).mockResolvedValue(null);
    jest.mocked(missingSessionReason).mockResolvedValue(reason);

    fireEvent.submit(form);
    await screen.findByText(SESSION_REFUSAL_MESSAGES[reason]);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
  },
);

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
    expect(screen.getByRole('group', { name: 'رزرو موجودی انبار' })).toHaveAttribute(
      'aria-busy',
      'false',
    );
    expect(write).toHaveBeenCalledTimes(1);
    expect(missingSessionReason).not.toHaveBeenCalled();
    expect(write.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/stock/reservations',
      body: {
        holderOrganizationId: OWNER,
        lines: [{ stockItemId: held.stockItemId, quantity: 3 }],
      },
      credential: { organizationId: OWNER },
    });
    await applyStockRefresh(rerender, 1, 9, 3);
    expectBalance(['۹', '۳', '۶']);
    fireEvent.click(screen.getByRole('button', { name: label }));
    await screen.findByText(message);
    expect(write.mock.calls[1]?.[0]).toMatchObject({
      path: `/v1/stock/reservations/${held.id}/${action}`,
      body: { expectedVersion: held.version },
    });
    await applyStockRefresh(rerender, 2, remaining, 0);
    expectBalance([digits, '۰', digits]);
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  },
);

it.each([
  ['issue', 'ثبت خروج کالای رزروشده', 'CONSUMED', 'خروج کالای رزروشده ثبت شده است.'],
  ['release', 'آزادسازی رزرو', 'RELEASED', 'رزرو آزاد شده است.'],
] as const)(
  'recovers fully reserved stock after reload and submits %s once',
  async (action, label, status, message) => {
    const first = render(await view(3));
    write.mockResolvedValueOnce(answer({ reservations: [held] }));
    read.mockResolvedValueOnce(answer(held));
    fireEvent.submit(reservationForm());
    await screen.findByText(held.id);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    first.unmount();

    render(await view(3, 3));
    expectBalance(['۳', '۳', '۰']);
    expect(screen.queryByText('رزرو کالا')).toBeNull();
    expect(screen.getByLabelText(/شناسهٔ رزرو این انبار/)).toHaveValue('');
    read.mockClear();
    read.mockResolvedValueOnce(lastPage(held)).mockResolvedValueOnce(answer(held));
    fireEvent.submit(activeListForm());
    const select = await screen.findByRole('button', { name: 'بررسی این رزرو' });
    expect(select).toHaveAccessibleDescription(expect.stringContaining(held.id));
    expect(screen.getByText(held.id)).toBeInTheDocument();
    expect(screen.queryByText(label)).toBeNull();
    expect(read.mock.calls[0]?.[0]).toMatchObject({
      path: activePath,
      credential: { organizationId: OWNER },
    });
    fireEvent.click(select);
    const end = await screen.findByRole<HTMLButtonElement>('button', { name: label });
    expect(read.mock.calls[1]?.[0]).toMatchObject({
      path: `/v1/stock/reservations/${held.id}`,
      credential: { organizationId: OWNER },
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    write.mockResolvedValueOnce(answer({ ...held, version: 2, status, endedAt }));
    fireEvent.submit(end.form!);
    expect(end).toBeDisabled();
    fireEvent.submit(end.form!);
    await screen.findByText(message);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0]).toMatchObject({
      method: 'POST',
      path: `/v1/stock/reservations/${held.id}/${action}`,
      body: { expectedVersion: held.version },
      credential: { organizationId: OWNER },
      idempotencyKey: expect.any(String),
    });
    expect(mockRefresh).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/ثبت خروج کالای رزروشده|آزادسازی رزرو/)).toBeNull();
  },
);

it('clears stale holds and commands when changing the selected stock item', async () => {
  const other = { ...held, stockItemId: `SKI_${'1'.repeat(26)}`, id: `SRV_${'1'.repeat(26)}` };
  render(await view(9, 3, true, other));
  read.mockClear();
  read
    .mockResolvedValueOnce(lastPage(held))
    .mockResolvedValueOnce(lastPage(other))
    .mockResolvedValueOnce(answer(other));
  fireEvent.submit(activeListForm());
  await screen.findByText(held.id);
  const list = activeListForm(2);
  await waitFor(() => expect(screen.queryByText(held.id)).toBeNull());
  await waitFor(() => expect(screen.getByText('نمایش رزروهای فعال')).toBeEnabled());
  fireEvent.submit(list);
  await screen.findByText(other.id);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی این رزرو' }));
  await screen.findByText('آزادسازی رزرو');
  activeListForm(1);
  await waitFor(() => expect(screen.queryByText('آزادسازی رزرو')).toBeNull());
  expect(screen.queryByText(/ثبت خروج کالای رزروشده|SRV_/)).toBeNull();
  expect(read.mock.calls.map(([call]) => call.path)).toEqual([
    activePath,
    activePath.replace(held.stockItemId, other.stockItemId),
    `/v1/stock/reservations/${other.id}`,
  ]);
  expect(write).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
});

it.each(['list', 'select'])(
  'keeps a failed %s read out of the write retry flow',
  async (action) => {
    render(await view(3, 3));
    if (action === 'select') read.mockResolvedValueOnce(lastPage(held));
    read.mockRejectedValueOnce(new Error('private upstream detail'));
    fireEvent.submit(activeListForm());
    if (action === 'select')
      fireEvent.click(await screen.findByRole('button', { name: 'بررسی این رزرو' }));
    await screen.findByText('بررسی رزرو ممکن نشد. دوباره تلاش کنید.');
    expect(
      screen.queryByText(/private upstream detail|پیگیری همان درخواست|آزادسازی رزرو/),
    ).toBeNull();
    expect(screen.getByText('نمایش رزروهای فعال')).toBeEnabled();
    expect(write).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
  },
);

it('pages through a partially reserved item using the signed cursor, then starts over', async () => {
  const items = Array.from({ length: RESERVATIONS_PER_PAGE }, (_, index) => ({
    ...held,
    id: `SRV_${String(RESERVATIONS_PER_PAGE - index).padStart(ULID.length, '0')}`,
  }));
  const nextCursor = items.at(-1)!.id;
  const reserved = (items.length + 1) * held.quantity;
  render(await view(reserved + 1, reserved));
  expect(screen.getByText('رزرو کالا')).toBeInTheDocument();
  read.mockClear();
  read
    .mockResolvedValueOnce(answer({ items, hasMore: true, nextCursor }))
    .mockResolvedValueOnce(lastPage(held))
    .mockResolvedValueOnce(lastPage());
  await act(async () => {
    fireEvent.submit(activeListForm());
  });
  expect(read).toHaveBeenCalledTimes(1);
  const next = await screen.findByRole<HTMLButtonElement>('button', { name: 'صفحهٔ بعدی رزروها' });
  expect(screen.getAllByText('بررسی این رزرو')).toHaveLength(RESERVATIONS_PER_PAGE);
  const injected = new FormData(next.form!);
  injected.set('cursor', held.id);
  expect(await submitStockReservation(injected)).toMatchObject({ kind: 'REFUSED' });
  await act(async () => {
    fireEvent.click(next);
  });
  expect(read).toHaveBeenCalledTimes(2);
  await screen.findByText(held.id);
  expect(screen.queryByText(nextCursor)).toBeNull();
  expect(screen.queryByText('صفحهٔ بعدی رزروها')).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'نمایش رزروهای فعال' }));
  });
  expect(read).toHaveBeenCalledTimes(3);
  await screen.findByText(/رزرو فعالی در این صفحه پیدا نشد/);
  expect(screen.queryByText(held.id)).toBeNull();
  expect(read.mock.calls.map(([call]) => call.path)).toEqual([
    activePath,
    `${activePath}&cursor=${nextCursor}`,
    activePath,
  ]);
  expect(write).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
});

it.each([
  ['due', { ...held, expiresAt: endedAt }],
  ['expired', { ...held, expiresAt: endedAt, status: 'EXPIRED', version: 2, endedAt }],
  ['foreign tenant', foreign],
  ['foreign holder', { ...held, holderOrganizationId: OTHER }],
  ['foreign warehouse', { ...held, warehouseId: `WHS_${'1'.repeat(26)}` }],
  ['another stock item', { ...held, stockItemId: `SKI_${'1'.repeat(26)}` }],
] as const)('rejects the entire active page containing a %s hold', async (_reason, row) => {
  render(await view(6, 6));
  const first = { ...held, warehouseId: row.warehouseId, id: `SRV_${'1'.repeat(26)}` };
  read.mockResolvedValueOnce(lastPage(first, row));
  fireEvent.submit(activeListForm());
  await screen.findByText(/بررسی این رزرو در انبار/);
  expect(
    screen.queryByText(/SRV_|بررسی این رزرو$|ثبت خروج کالای رزروشده|آزادسازی رزرو/),
  ).toBeNull();
  expect(write).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
});

it.each([
  ['due', held],
  ['consumed', consumed],
  ['foreign', foreign],
  ['wrong warehouse', { ...held, warehouseId: `WHS_${'1'.repeat(26)}` }],
  ['wrong item', { ...held, stockItemId: `SKI_${'1'.repeat(26)}` }],
  ['changed quantity', { ...held, quantity: held.quantity + 1 }],
] as const)('withholds commands when a listed hold is now %s', async (reason, row) => {
  jest.mocked(Date.now).mockReturnValue(Date.parse(createdAt));
  render(await view(3, 3));
  read
    .mockResolvedValueOnce(lastPage({ ...held, expiresAt: endedAt }))
    .mockResolvedValueOnce(answer({ ...row, expiresAt: endedAt }));
  fireEvent.submit(activeListForm());
  const select = await screen.findByRole('button', { name: 'بررسی این رزرو' });
  if (reason === 'due') jest.mocked(Date.now).mockReturnValue(Date.parse(endedAt));
  fireEvent.click(select);
  await screen.findByText(/بررسی این رزرو در انبار/);
  expect(screen.queryByText(/SRV_|ثبت خروج کالای رزروشده|آزادسازی رزرو/)).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it('rechecks CSRF, authority and signed scope for both listing and selecting, before any read', async () => {
  render(await view(3, 3));
  const list = activeListForm();
  read.mockResolvedValueOnce(lastPage(held));
  const page = await submitStockReservation(new FormData(list));
  if (page.kind !== 'ACTIVE_PAGE') throw new Error('Expected an active page');
  expect(page.items).toEqual([
    { id: held.id, quantity: held.quantity, createdAt, expiresAt: null, token: expect.any(String) },
  ]);
  read.mockClear();
  for (const [action, token] of [
    ['list', new FormData(list).get(REPLAY_FIELD)!],
    ['select', page.items[0]!.token],
  ] as const) {
    const packet = new FormData(list);
    packet.set(RESERVATION_ACTION_FIELD, action);
    packet.set(REPLAY_FIELD, token);
    packet.append(REPLAY_FIELD, token);
    expect(await submitStockReservation(packet)).toMatchObject({ kind: 'REFUSED' });
    packet.set(REPLAY_FIELD, token);
    for (const caller of [
      null,
      { ...session, accessToken: actingAccessToken(OWNER, ['AUDITOR', 'OPERATOR']) },
      { ...session, organizationId: OTHER, accessToken: actingAccessToken(OTHER) },
    ]) {
      jest.mocked(currentSession).mockResolvedValueOnce(caller);
      expect(await submitStockReservation(packet)).toMatchObject({ kind: 'REFUSED' });
    }
    for (const [field, value] of [
      [CSRF_FIELD, 'bad'],
      [REPLAY_FIELD, 'bad'],
      [RESERVATION_ACTION_FIELD, action === 'select' ? 'list' : 'select'],
      [RESERVATION_ACTION_FIELD, 'issue'],
      [RESERVATION_ID_FIELD, held.id],
    ] as const) {
      const changed = new FormData(list);
      changed.set(RESERVATION_ACTION_FIELD, action);
      changed.set(REPLAY_FIELD, token);
      changed.set(field, value);
      expect(await submitStockReservation(changed)).toMatchObject({ kind: 'REFUSED' });
    }
  }
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('keeps fully reserved stock out of the recovery controls for a reader', async () => {
  render(await view(3, 3, false));
  expectBalance(['۳', '۳', '۰']);
  expect(screen.queryByText('نمایش رزروهای فعال')).toBeNull();
  expect(screen.queryByRole('combobox', { name: /کالای دارای رزرو/ })).toBeNull();
});

it('keeps a lost receipt through session refusal and replays the exact key and body once', async () => {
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
  expect(mockRefresh).not.toHaveBeenCalled();
  expectBalance(['۹', '۰', '۹']);

  jest.mocked(currentSession).mockResolvedValueOnce(null);
  fireEvent.click(retry);
  await waitFor(() => {
    expect(missingSessionReason).toHaveBeenCalledTimes(1);
    expect(retry).toBeEnabled();
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/هنوز مشخص نیست/)).toBeInTheDocument();
  expect(screen.queryByText('رزرو کالا')).toBeNull();
  expect(mockRefresh).not.toHaveBeenCalled();
  expectBalance(['۹', '۰', '۹']);

  fireEvent.click(retry);
  await screen.findByText(held.id);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
  expect(movements.size).toBe(1);
  await applyStockRefresh(rerender, 1, 9, movements.size * held.quantity);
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
  expect(mockRefresh).not.toHaveBeenCalled();
  expectBalance(['۹', '۳', '۶']);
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
  expect(mockRefresh).not.toHaveBeenCalled();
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
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    lookup();
    await screen.findByText('آزادسازی رزرو');
    expect(mockRefresh).toHaveBeenCalledTimes(1);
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
  expect(mockRefresh).not.toHaveBeenCalled();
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
  expect(mockRefresh).not.toHaveBeenCalled();
  expectBalance(['۳', '۳', '۰']);
});

it('does not refresh stock for an ordinary lookup of a completed reservation', async () => {
  render(await view(6, 0));
  read.mockResolvedValueOnce(answer(consumed));
  lookup();
  await screen.findByText('خروج کالای رزروشده ثبت شده است.');
  expect(write).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
  expectBalance(['۶', '۰', '۶']);
});

it.each([
  ['issue', 'ثبت خروج کالای رزروشده', 'CONSUMED', 'خروج کالای رزروشده ثبت شده است.', 6, '۶'],
  ['release', 'آزادسازی رزرو', 'RELEASED', 'رزرو آزاد شده است.', 9, '۹'],
] as const)(
  'resolves an uncertain %s from one signed read and refreshes stock without replay',
  async (action, label, status, message, remaining, digits) => {
    const { button, rerender } = await openActiveReservation(label);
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
    expect(screen.getByText('وضعیت رزرو از انبار خوانده شد.')).toBeInTheDocument();
    expect(screen.queryByText(/صفحه را تازه کنید/)).toBeNull();
    expectBalance(['۹', '۳', '۶']);
    expect(
      screen.queryByText(/private|هنوز مشخص نیست|پیگیری همان درخواست|بررسی وضعیت رزرو/),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    await applyStockRefresh(rerender, 1, remaining, 0, 'reconciliation');
    expectBalance([digits, '۰', digits]);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(write).toHaveBeenCalledTimes(1);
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
    const { button: issue } = await openActiveReservation('ثبت خروج کالای رزروشده');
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
    expect(mockRefresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت رزرو' }));
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
      expect(retry).toBeEnabled();
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[1]).toEqual(read.mock.calls[0]);
    expect(mockRefresh).not.toHaveBeenCalled();
    expectBalance(['۹', '۳', '۶']);
    fireEvent.click(retry);
    await screen.findByText('خروج کالای رزروشده ثبت شده است.');
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0]?.[0].idempotencyKey).toBeTruthy();
    expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  },
);

it('rechecks a pending release without bypassing the retry delay or changed authority', async () => {
  const { button: release, rerender } = await openActiveReservation('آزادسازی رزرو');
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
  expect(mockRefresh).not.toHaveBeenCalled();
  expectBalance(['۹', '۳', '۶']);
  fireEvent.click(check);
  await screen.findByText('رزرو آزاد شده است.');
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls[2]).toEqual(read.mock.calls[0]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/هنوز مشخص نیست|پیگیری همان درخواست|بررسی وضعیت رزرو/)).toBeNull();
  await applyStockRefresh(rerender, 1, 9, 0, 'reconciliation');
  expectBalance(['۹', '۰', '۹']);
  expect(screen.getByText('رزرو آزاد شده است.')).toBeInTheDocument();
  expect(write).toHaveBeenCalledTimes(1);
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
  expect(mockRefresh).not.toHaveBeenCalled();
  fireEvent.click(retry);
  expect(retry).toBeDisabled();
  await waitFor(() => {
    expect(write).toHaveBeenCalledTimes(2);
    expect(retry).toBeEnabled();
  });
  expect(screen.getByText(held.id)).toBeInTheDocument();
  expect(screen.queryByText(/private|رزرو آزاد شده است|رزرو کالا/)).toBeNull();
  expectBalance(['۳', '۳', '۰']);
  expect(mockRefresh).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await screen.findByText('رزرو آزاد شده است.');
  expect(write).toHaveBeenCalledTimes(3);
  expect(write.mock.calls[2]).toEqual(write.mock.calls[1]);
  expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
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
  expect(mockRefresh).not.toHaveBeenCalled();
});
