import { randomUUID } from 'node:crypto';
import type { FactoryProvider } from '@nestjs/common';
import { boundedWholeNumberEnv, loadEnv, serviceUrlSchema } from '@rasta/config';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import {
  exchangeWithDeadline,
  InternalHttpClient,
  InternalTokenService,
  RastaError,
  readBoundedJson,
  tryGetContext,
} from '@rasta/nest-common';
import { z } from 'zod';
import { QUOTATION_RECEIPT_CHAIN_LIMIT, SERVICE_NAME } from '../config/env';
import { QUOTATION_SEALING } from '../quotation/sealing';

export const AUDIT_SERVICE = 'audit-service';
/** Room for the full compact audit response at the receipt limit, including revisions. */
export const MAX_CHAIN_BYTES = 8 * 1024 * 1024;

const evidenceEnvSchema = z.object({
  AUDIT_SERVICE_URL: serviceUrlSchema.optional(),
  PROCUREMENT_AUDIT_REQUEST_TIMEOUT_MS: boundedWholeNumberEnv(100, 60_000, 5000),
});

const fields = quotationSubmittedPayloadSchema.shape;
const buyerSchema = fields.organizationId.regex(/^\S+$/);
const linkSchema = z.strictObject({
  seq: z.number().int().positive(),
  quotationId: fields.quotationId,
  revision: z.number().int().positive(),
  receivedAt: fields.receivedAt,
  ciphertextSha256: fields.ciphertextSha256,
  contentCommitment: fields.contentCommitment,
  previousReceipt: fields.previousReceipt,
  receipt: fields.receipt,
});

export const rfqChainSchema = z.strictObject({
  rfqId: fields.rfqId,
  genesis: fields.receipt,
  head: fields.receipt,
  links: z.array(z.unknown()).max(QUOTATION_RECEIPT_CHAIN_LIMIT).pipe(z.array(linkSchema)),
});

export type RfqChain = z.infer<typeof rfqChainSchema>;

export interface RfqEvidenceSource {
  fetchChain(organizationId: string, rfqId: string): Promise<RfqChain>;
}

/** Check the audit copy on its own. Opening must still compare the local receipts against it. */
function verifyChain(chain: RfqChain, rfqId: string): void {
  if (chain.rfqId !== rfqId || chain.genesis !== QUOTATION_SEALING.genesisReceipt(rfqId)) {
    throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
  }

  let previous = chain.genesis;
  const revisions = new Map<string, number>();
  for (const [index, link] of chain.links.entries()) {
    const receivedAt = new Date(link.receivedAt);
    if (
      link.seq !== index + 1 ||
      link.previousReceipt !== previous ||
      link.revision !== (revisions.get(link.quotationId) ?? 0) + 1 ||
      receivedAt.toISOString() !== link.receivedAt ||
      link.receipt !==
        QUOTATION_SEALING.nextReceipt(rfqId, previous, {
          ...link,
          entryId: link.quotationId,
          receivedAt,
        })
    ) {
      throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
    }
    revisions.set(link.quotationId, link.revision);
    previous = link.receipt;
  }
  if (chain.head !== previous) throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
}

/** ADR-070 PR 9. Only the buyer signed into the service token scopes this read. */
export class RfqEvidenceClient implements RfqEvidenceSource {
  private readonly http: InternalHttpClient;

  constructor(
    private readonly env: z.infer<typeof evidenceEnvSchema>,
    tokens: InternalTokenService,
    transport?: typeof fetch,
  ) {
    this.http = new InternalHttpClient(tokens, transport);
  }

  async fetchChain(organizationId: string, rfqId: string): Promise<RfqChain> {
    try {
      buyerSchema.parse(organizationId);
      fields.rfqId.parse(rfqId);
      const sender = await this.http.authorize({
        from: SERVICE_NAME,
        to: AUDIT_SERVICE,
        purpose: 'SERVICE',
        organizationId,
      });
      if (!this.env.AUDIT_SERVICE_URL) throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
      const base = this.env.AUDIT_SERVICE_URL.replace(/\/+$/, '');
      const url = `${base}/v1/internal/rfq-evidence/${encodeURIComponent(rfqId)}/chain`;
      return await exchangeWithDeadline(
        this.env.PROCUREMENT_AUDIT_REQUEST_TIMEOUT_MS,
        (signal) =>
          sender.send(url, {
            method: 'GET',
            headers: {
              accept: 'application/json',
              'x-correlation-id': tryGetContext()?.correlationId ?? randomUUID(),
            },
            signal,
          }),
        async (response) => {
          if (response.status !== 200 || response.redirected) {
            throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
          }
          const chain = rfqChainSchema.parse(await readBoundedJson(response, MAX_CHAIN_BYTES));
          verifyChain(chain, rfqId);
          return chain;
        },
      );
    } catch {
      // A deadline or invalid evidence also blocks opening. Never surface the body or token.
      throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
    }
  }
}

export const rfqEvidenceClientProvider = {
  provide: RfqEvidenceClient,
  inject: [InternalTokenService],
  useFactory: (tokens: InternalTokenService): RfqEvidenceClient =>
    new RfqEvidenceClient(loadEnv(evidenceEnvSchema), tokens),
} satisfies FactoryProvider<RfqEvidenceClient>;
