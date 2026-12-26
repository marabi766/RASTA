import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { isoDateTime } from '@rasta/contracts';
import { getContext, getOrganizationId, RastaError } from '@rasta/nest-common';
import type { AssetRepository } from '../asset/asset.repository';
import { hashRequest, requiredIdempotencyKey } from '../asset/idempotency';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import type { InsuranceService } from './insurance.service';
import { NewSaleAttemptStore, simulationSchema, type Simulation } from './new-sale-attempt-store';
import { insuranceQuoteQuerySchema, ownershipBindingSchema } from './insurance-quotes';
import {
  FixtureIssuanceAdapter,
  FixtureNewSaleProvider,
  fixtureCommandSchema,
  insuranceSimulationBodySchema,
  type NewSaleProvider,
  type Operation,
  type PreparedSimulation,
} from './new-sale-issuance';

const renewalSchema = fixtureCommandSchema.extend({
  renewalPolicyId: insuranceQuoteQuerySchema.shape.renewalPolicyId.unwrap(),
  ownershipGeneration: z.int32().nonnegative(),
});

const boundRenewalSchema = renewalSchema.omit({ ownershipGeneration: true }).extend({
  ownershipBinding: ownershipBindingSchema,
});
const renewalCommand = z.union([renewalSchema, boundRenewalSchema]);

// ADR-046: isolated fixture only. No issuance, policy write, event or payment.
export class RenewalIssuanceAdapter extends FixtureIssuanceAdapter<
  Pick<InsuranceService, 'compareQuotes' | 'assertRenewalStatusAccess'>
> {
  protected async prepare(input: unknown, operation: Operation): Promise<PreparedSimulation> {
    const { organizationId, userId, authType } = getContext();
    if (authType !== 'USER' || !organizationId || !userId) throw RastaError.forbidden();
    const { data } = renewalCommand.safeParse(input);
    if (!data) throw RastaError.validation([], 'Invalid renewal selection');
    const { idempotencyKey, ...review } = data;
    const { assetId, renewalPolicyId, selection } = review;
    const key = requiredIdempotencyKey(idempotencyKey);
    const scope = hashRequest({ organizationId, key });
    const requestHash = hashRequest({ scope, userId, ...review });

    const recheck = async (purpose: 'RECEIPT' | 'RECONCILE' = 'RECONCILE'): Promise<void> => {
      // Only a bound lookup can use the exact selection hashed into the durable
      // attempt. Every dispatch and legacy replay still needs a fresh offer.
      if (operation === 'lookup' && 'ownershipBinding' in review) {
        return this.insurance.assertRenewalStatusAccess(
          assetId,
          renewalPolicyId,
          review.ownershipBinding,
          selection.window,
          purpose,
        );
      }
      const current = await this.insurance.compareQuotes(
        assetId,
        renewalPolicyId,
        'ownershipBinding' in review ? review.ownershipBinding : review.ownershipGeneration,
      );
      this.assertFresh(current, selection);
    };
    // Only reading a bound receipt can outlive eligibility. Provider lookup
    // and completion of an unresolved attempt still use the strict recheck.
    const recheckReceipt = (): Promise<void> => recheck('RECEIPT');
    await recheckReceipt();
    return {
      request: { key: scope, requestHash, recheckRenewal: recheck },
      beforeDispatch: recheck,
      recheckReceipt,
    };
  }
}

// Publish the same UTC string constraints as the asset DTOs. Keep the full
// comparison contract for exact midnight and coverage duration validation.
const reviewed = insuranceSimulationBodySchema.shape.selection;
const windowSchema = reviewed.shape.window;
const selection = reviewed.extend({
  window: z
    .strictObject({
      ...windowSchema.shape,
      validFrom: z.string().check(isoDateTime()),
      validTo: z.string().check(isoDateTime()),
    })
    .pipe(windowSchema),
});
const renewalBody = renewalSchema.omit({ assetId: true, idempotencyKey: true }).extend({
  selection: selection.omit({ adapterBinding: true }),
  operation: z.enum(['RENEWAL_SIMULATION', 'RENEWAL_STATUS']),
});

// The original strict new-sale body remains valid. Partial renewal commands
// must never fall through to a new sale.
export const simulationRequestSchema = z.union([
  insuranceSimulationBodySchema.extend({ selection, receipt: z.literal('BOUND_V1').optional() }),
  insuranceSimulationBodySchema.extend({
    selection,
    operation: z.literal('NEW_SALE_STATUS'),
    receipt: z.literal('BOUND_V1'),
  }),
  renewalBody,
  renewalBody.omit({ ownershipGeneration: true }).extend({
    ownershipBinding: ownershipBindingSchema,
    receipt: z.literal('BOUND_V1'),
  }),
]);
export type SimulationRequest = z.infer<typeof simulationRequestSchema>;
export const simulationResponseSchema = z.union([
  ...simulationSchema.options,
  simulationSchema.options[0].extend({ receiptProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
]);
export type SimulationResponse = z.infer<typeof simulationResponseSchema>;

// Both operations take only an opaque binding. The adapter validates all
// replies, including those from a provider supplied by the service factory.
export type RenewalIssuanceProvider = NewSaleProvider;

export class InsuranceSimulations {
  private readonly logger = new Logger(InsuranceSimulations.name);
  private readonly renewals?: RenewalIssuanceAdapter;

  constructor(
    private readonly insurance: InsuranceService,
    repository?: AssetRepository,
    // The offline default needs shared evidence to recover across instances.
    renewalAcknowledgements = insurance.simulationFixture?.acknowledgements,
    renewalScenario = insurance.simulationFixture?.scenario,
  ) {
    if (repository) {
      this.renewals = new RenewalIssuanceAdapter(
        insurance,
        insurance.renewalProvider ??
          new FixtureNewSaleProvider(renewalAcknowledgements, renewalScenario),
        IN_FLIGHT_WAIT_MS,
        new NewSaleAttemptStore(repository),
      );
    }
  }

  async run(
    assetId: string,
    idempotencyKey: string,
    body: SimulationRequest,
    token?: string,
  ): Promise<SimulationResponse> {
    const bound = 'receipt' in body && body.receipt === 'BOUND_V1';
    if (bound && !token) throw RastaError.unauthenticated('Missing bearer token');
    const result =
      'renewalPolicyId' in body
        ? await this.runRenewal(assetId, idempotencyKey, body)
        : await this.insurance.simulateNewSale(
            assetId,
            idempotencyKey,
            body.selection,
            'operation' in body ? body.operation : undefined,
          );
    if (!bound || !token || result.status !== 'SIMULATED') return result;

    // Bind only a confirmed outcome. The credential and proof stay out of the
    // provider command, durable attempt and audit, including on replay.
    const { sample, window, offer } = body.selection;
    const receiptProof = createHmac('sha256', token)
      .update(
        JSON.stringify([
          'rasta:insurance-simulation:v1',
          getOrganizationId(),
          assetId,
          idempotencyKey,
          result.reference,
          sample,
          window.coverage,
          window.validFrom,
          window.validTo,
          offer.currency,
          offer.premiumMinor,
          offer.deductibleMinor,
          ...('adapterBinding' in body.selection && body.selection.adapterBinding
            ? [body.selection.adapterBinding]
            : []),
          ...('ownershipBinding' in body ? [body.renewalPolicyId, body.ownershipBinding] : []),
        ]),
      )
      .digest('base64url');
    return { ...result, receiptProof };
  }

  private async runRenewal(
    assetId: string,
    idempotencyKey: string,
    body: Extract<SimulationRequest, { renewalPolicyId: string }>,
  ): Promise<Simulation> {
    const { operation, selection, renewalPolicyId } = body;
    const command = {
      assetId,
      idempotencyKey,
      selection,
      renewalPolicyId,
      ...('ownershipBinding' in body
        ? { ownershipBinding: body.ownershipBinding }
        : { ownershipGeneration: body.ownershipGeneration }),
    };
    const { userId, organizationId, requestId, correlationId } = getContext();
    let result: Simulation | undefined;
    try {
      if (!this.renewals) throw RastaError.upstreamUnavailable('asset');
      result =
        operation === 'RENEWAL_STATUS'
          ? await this.renewals.status(command)
          : await this.renewals.issue(command);
      return result;
    } finally {
      this.logger.log({
        action: 'insurance.renewal.simulation',
        operation,
        userId,
        organizationId,
        assetId,
        requestId,
        correlationId,
        status: result?.status ?? 'FAILED',
      });
    }
  }
}
