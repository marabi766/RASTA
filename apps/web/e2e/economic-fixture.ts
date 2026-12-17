import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import type { APIRequestContext } from './expect';

const transactionId = z.string().regex(/^TXN_[0-9A-HJKMNP-TV-Z]{26}$/);
const pair = z.tuple([transactionId, transactionId]);
const trio = z.tuple([transactionId, transactionId, transactionId]);
const SEED_TIMEOUT_MS = 20_000;
const FUNDING_MINOR = '30000000';
const provider = z.object({ provider: z.literal('mock'), simulated: z.literal(true) });
const receipt = provider.extend({
  status: z.literal('CAPTURED'),
  transactionId,
  journalId: z.string().min(1),
  amountMinor: z.literal(FUNDING_MINOR),
  currency: z.literal('IRR'),
});
const payerWallet = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  organizationId: z.literal('ORG-DEH-0001'),
  currency: z.literal('IRR'),
});

export async function fundPortalWallet(request: APIRequestContext, token: string): Promise<void> {
  const base = process.env.API_GATEWAY_URL;
  if (
    base !== 'http://localhost:3000' ||
    process.env.WEB_LIVE_STACK_E2E !== 'true' ||
    !process.env.WEB_E2E_ECONOMIC_DATABASE_URL
  ) {
    throw new Error('Expected the isolated portal test stack');
  }
  const headers = { authorization: `Bearer ${token}` };
  const disclosure = await request.get(`${base}/v1/wallets/provider`, { headers });
  if (disclosure.status() !== 200 || !provider.safeParse(await disclosure.json()).success) {
    throw new Error('Expected the simulated payment provider');
  }
  const response = await request.get(`${base}/v1/wallets/me`, { headers });
  if (response.status() !== 200) throw new Error('Payer wallet unavailable');
  const wallet = payerWallet.safeParse(await response.json());
  if (!wallet.success) throw new Error('Unexpected payer wallet');
  const topUp = await request.post(`${base}/v1/wallets/${wallet.data.id}/top-up`, {
    headers: { ...headers, 'idempotency-key': `e2e-history-${randomUUID()}` },
    data: { amountMinor: FUNDING_MINOR },
  });
  if (topUp.status() !== 201 || !receipt.safeParse(await topUp.json()).success) {
    throw new Error('Simulated wallet credit unconfirmed');
  }
}

/** Keep Prisma, pricing and wallet operations in the service's own test harness. */
export function seedPortalHistory(scenario: 'transactions'): [string, string, string];
export function seedPortalHistory(scenario: 'settlements'): [string, string];
export function seedPortalHistory(scenario: 'transactions' | 'settlements'): string[] {
  const result = spawnSync(
    process.execPath,
    ['-r', '@swc-node/register', 'test/portal-history.ts', scenario],
    {
      cwd: join(__dirname, '../../../services/economic-service'),
      env: {
        NODE_ENV: 'test',
        WEB_LIVE_STACK_E2E: process.env.WEB_LIVE_STACK_E2E,
        API_GATEWAY_URL: process.env.API_GATEWAY_URL,
        RASTA_PROVINCE_PROFILE: process.env.RASTA_PROVINCE_PROFILE,
        DATABASE_URL_ECONOMIC: process.env.WEB_E2E_ECONOMIC_DATABASE_URL,
      },
      timeout: SEED_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    },
  );
  const reply = result.output?.[3];
  if (result.status !== 0 || !reply) throw new Error('Economic history fixture failed');
  const ids = (scenario === 'transactions' ? trio : pair).parse(JSON.parse(reply));
  if (new Set(ids).size !== ids.length) throw new Error('Expected distinct held transactions');
  return ids;
}
