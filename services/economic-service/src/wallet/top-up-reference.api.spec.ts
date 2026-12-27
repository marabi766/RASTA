import type { Server } from 'node:http';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { topUpRequestHash } from '../payment/payment-replay';
import { PaymentService } from '../payment/payment.service';
import { PrismaService } from '../prisma/prisma.service';
import { ENV, PAYMENT_PROVIDER } from '../tokens';
import { WalletController } from './wallet.controller';
import { WalletRepository } from './wallet.repository';
import { WalletService } from './wallet.service';

const wallet = { id: 'WLT-A', organizationId: 'ORG-A', currency: 'IRR' };
const path = '/v1/wallets/WLT-A/top-up/reference';
const header = 'x-top-up-submission';
const key = 'sub_' + 'z'.repeat(38);
const issuer = 'https://issuer.example';
const subject = 'sample-creator';
const amount = 9007199254740993n;
const scope = {
  organizationId: wallet.organizationId,
  walletId: wallet.id,
  idempotencyKey: key,
  createdByIssuer: issuer,
  createdBySubject: subject,
};
const reservation = {
  ...scope,
  id: 'PAY_01JBY5QPC4H7C82R59HFN2KJD0',
  amountMinor: amount,
  currency: wallet.currency,
  provider: 'mock',
  simulated: true,
  status: 'CREATED',
  requestHash: topUpRequestHash(wallet.id, amount, wallet.currency),
};

describe('GET wallet top-up reference', () => {
  let app: INestApplication<Server>;
  let roles: string[];
  let caller: string | undefined;
  const findWallet = jest.fn();
  const findIntent = jest.fn();
  const client = {
    wallet: { findUnique: findWallet },
    paymentIntent: { findFirst: findIntent },
  };
  // Deliberately omit all provider operations, transaction and write methods.
  const provider = { name: 'mock', simulated: true };
  const read = () =>
    request(app.getHttpServer()).get(path).set('authorization', 'Bearer sample-access');

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletController],
      providers: [
        WalletService,
        WalletRepository,
        PaymentService,
        RolesGuard,
        { provide: PrismaService, useValue: { client } },
        { provide: ENV, useValue: { OIDC_ISSUER_URL: issuer } },
        { provide: PAYMENT_PROVIDER, useValue: provider },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    app.use((_req: Request, _res: Response, next: NextFunction) =>
      runWithContext(
        {
          correlationId: 'COR_1',
          requestId: 'REQ_1',
          startedAt: Date.now(),
          authType: 'USER',
          userId: 'USR-READER',
          issuer,
          subject: caller,
          organizationId: wallet.organizationId,
          organizationIds: [wallet.organizationId],
          roles,
        },
        next,
      ),
    );
    app.useGlobalGuards(app.get(RolesGuard));
    app.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      } as unknown as Logger),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    roles = ['ORGANIZATION_ADMIN'];
    caller = subject;
    findWallet.mockReset().mockResolvedValue(wallet);
    findIntent.mockReset().mockResolvedValue(reservation);
  });

  it.each(['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'])(
    'binds only the original payment ID to the %s request before and after capture',
    async (role) => {
      roles = [role];
      for (const status of ['CREATED', 'AUTHORIZED', 'CAPTURED', 'REFUNDED', 'FAILED']) {
        findIntent.mockResolvedValue({ ...reservation, status });
        const response = await read().set(header, key).expect(200);
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.body).toEqual({
          paymentIntentId: reservation.id,
          referenceProof: '6600ad44afd1bdfb954b4666b160aa48e36863129c1c972b5437692276dd97ae',
        });
        expect(findIntent).toHaveBeenLastCalledWith({ where: scope });
      }
    },
  );

  it.each([['DRIVER'], ['AUDITOR'], ['SYSTEM_ADMIN', 'AUDITOR']])(
    'denies an unauthorized role set including %s before any read',
    async (...denied) => {
      roles = denied;
      await read().set(header, key).expect(403);
      expect(findWallet).not.toHaveBeenCalled();
    },
  );

  it('requires both the authenticated subject and its bearer', async () => {
    await request(app.getHttpServer()).get(path).set(header, key).expect(401);
    caller = undefined;
    await read().set(header, key).expect(401);
    expect(findWallet).not.toHaveBeenCalled();
  });

  it('rejects missing and duplicate submission headers before lookup or disclosure', async () => {
    const missing = await read().expect(400);
    const keys = [key, 'another-key'];
    let received: string[] | undefined;
    app.getHttpServer().once('request', (req) => {
      received = req.headersDistinct[header];
    });
    const duplicate = await read()
      .set({ [header]: keys })
      .expect(400);
    expect(received).toEqual(keys);
    for (const value of [...keys, reservation.id, amount.toString(), 'referenceProof']) {
      expect(missing.text).not.toContain(value);
      expect(duplicate.text).not.toContain(value);
    }
    expect(findWallet).not.toHaveBeenCalled();
    expect(findIntent).not.toHaveBeenCalled();
  });

  it('never probes reservations for another tenant even as a platform administrator', async () => {
    roles = ['SYSTEM_ADMIN'];
    findWallet.mockResolvedValue({ ...wallet, organizationId: 'ORG-B' });
    await read().set(header, key).expect(404);
    expect(findIntent).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { organizationId: 'ORG-B' },
    { walletId: 'WLT-B' },
    { createdBySubject: 'another-creator' },
    { createdByIssuer: 'https://other.example' },
    { createdBySubject: null },
    { idempotencyKey: 'another-key' },
    { amountMinor: amount + 1n },
    { currency: 'USD' },
    { requestHash: topUpRequestHash(wallet.id, amount, wallet.currency, 'instrument') },
    { provider: 'other' },
    { simulated: false },
    { id: 'invalid' },
  ])('conceals an absent or inconsistent reservation (%#)', async (change) => {
    findIntent.mockResolvedValue(change && { ...reservation, ...change });
    const response = await read().set(header, key).expect(404);
    for (const value of [reservation.id, amount.toString(), key, subject, 'sample-access']) {
      expect(response.text).not.toContain(value);
    }
  });
});
