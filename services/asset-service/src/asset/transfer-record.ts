import { Controller, Get, Header, Injectable, Param } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { assetIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import {
  AllowService,
  RastaError,
  getContext,
  getOrganizationId,
  toJsonSchema,
  zodPipe,
} from '@rasta/nest-common';
import { AssetRepository } from './asset.repository';
import {
  AssetSnapshotService,
  SNAPSHOT_CALLERS,
  type AssetSnapshotResponse,
} from './asset-snapshot';
import {
  InsurancePolicyStandingService,
  POLICY_NOTIFICATION_CALLER,
  POLICY_STANDING_CALLERS,
  notificationPolicyStandingSchema,
  type NotificationPolicyStanding,
  type PolicyStandingResponse,
} from '../insurance/policy-standing';

/**
 * Whether a transfer was recorded, for the owners of a machine's work who hold
 * its expired fence (ADR-062 § 3b).
 *
 * ## Why this exists
 *
 * fleet-service and maintenance-service fence a machine while a transfer
 * commits. A fence that expires before they have consumed
 * `ASSET_TRANSFERRED` cannot tell them whether the transfer landed — their
 * replica may still name the previous owner either way. Expiry alone must not
 * reopen the machine, so they ask here, the one service whose database knows.
 *
 * ## The lock on the door
 *
 * The ADR-061 § 4 pattern: `/v1/internal/…`, which the gateway routes
 * nowhere; `@AllowService` on the route and {@link assertTransferRecordCaller}
 * here, which also refuses every user token; the organization is the one
 * signed into the internal token (ADR-035), never a header.
 *
 * ## What it answers
 *
 * One fact about one transfer the calling organization made: `200` with
 * `recorded: true` when transfer `transferId` moved `assetId` away from that
 * organization, and the platform's `404 AssetTransfer not found` otherwise —
 * whether the transfer never committed, never existed, or belongs to someone
 * else. Those three are deliberately indistinguishable, so no organization can
 * probe another's transfers.
 */

/** The only callers: the services that fence a machine for a transfer. */
export const TRANSFER_RECORD_CALLERS = ['fleet-service', 'maintenance-service'] as const;

export const assetIdParamSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const transferIdParamSchema = z.string().regex(/^TRF_[0-9A-HJKMNP-TV-Z]{26}$/);

export const policyIdParamSchema = z.string().regex(/^INS_[0-9A-HJKMNP-TV-Z]{26}$/);

export interface TransferRecordView {
  assetId: string;
  transferId: string;
  recorded: true;
}

export function assertTransferRecordCaller(): void {
  const context = getContext();
  if (
    context.authType !== 'SERVICE' ||
    !(TRANSFER_RECORD_CALLERS as readonly string[]).includes(context.callerService ?? '')
  ) {
    throw RastaError.forbidden('This endpoint is reserved for the owners of a transfer fence');
  }
}

@Injectable()
export class TransferRecordService {
  constructor(private readonly repository: AssetRepository) {}

  async recorded(assetId: string, transferId: string): Promise<TransferRecordView> {
    assertTransferRecordCaller();
    // A token with no organization is a 403 here, before any query.
    const organizationId = getOrganizationId();

    if (!(await this.repository.transferRecordedFrom(assetId, transferId, organizationId))) {
      throw RastaError.notFound('AssetTransfer', transferId);
    }
    return { assetId, transferId, recorded: true };
  }
}

/** HTTP to DTO only. */
@ApiTags('asset-internal')
@Controller({ path: 'internal/assets', version: '1' })
export class AssetInternalController {
  constructor(
    private readonly records: TransferRecordService,
    private readonly snapshots: AssetSnapshotService,
    private readonly policies: InsurancePolicyStandingService,
  ) {}

  @Get(':assetId/insurance-policies/:policyId')
  @AllowService(...POLICY_STANDING_CALLERS)
  @ApiParam({ name: 'assetId', schema: { type: 'string', maxLength: 64 } })
  @ApiParam({ name: 'policyId', schema: toJsonSchema(policyIdParamSchema) as SchemaObject })
  @ApiOperation({
    summary: 'Whether a policy counts for the asset’s current owner, and its window (internal)',
    description:
      'Reserved for fleet-service service tokens; every other service and every user token is ' +
      'refused. The organization is the one signed into the token. The current owner gets ' +
      '`counts: true` with the coverage, `validFrom`, `validUntil` and the asset’s current ' +
      '`ownershipGeneration` when the policy is active and counts under the current ' +
      'following-coverage rule (Q-66), else `counts: false` with a reason. Other tenants, including ' +
      'former owners, get `NOT_CURRENT_OWNER` without owner details. An unknown asset or a policy ' +
      'that does not belong to it gets `404`.',
  })
  @ApiResponse({ status: 200, description: 'The standing of the policy for the signed tenant.' })
  @ApiResponse({ status: 403, description: 'Not fleet-service, or a user token.' })
  @ApiResponse({ status: 404, description: 'No such policy for this organization.' })
  insurancePolicy(
    @Param('assetId', zodPipe(assetIdParamSchema)) assetId: string,
    @Param('policyId', zodPipe(policyIdParamSchema)) policyId: string,
  ): Promise<PolicyStandingResponse> {
    return this.policies.standing(assetId, policyId);
  }

  @Get(':assetId/insurance-policies/:policyId/notification-standing')
  @AllowService(POLICY_NOTIFICATION_CALLER)
  @Header('Cache-Control', 'no-store')
  @ApiParam({ name: 'assetId', schema: toJsonSchema(assetIdSchema) as SchemaObject })
  @ApiParam({ name: 'policyId', schema: toJsonSchema(policyIdParamSchema) as SchemaObject })
  @ApiOperation({
    summary: 'Verify current ownership for an insurance recording notification (internal)',
    description:
      'Only notification-service may check a policy for the tenant signed into its token. ' +
      'Compare the returned ownershipGeneration with INSURANCE_RECORDED before delivery. ' +
      'Missing, foreign and ineligible policies give the same negative answer.',
  })
  @ApiResponse({
    status: 200,
    description: 'Current evidence for the signed tenant or a bare negative answer.',
    schema: notificationPolicyStandingSchema.toJSONSchema({
      target: 'openapi-3.0',
      // Zod emits the two closed alternatives. The platform publishes the ID refinements.
      override: ({ zodSchema, jsonSchema }) => {
        if (zodSchema instanceof z.ZodString) Object.assign(jsonSchema, toJsonSchema(zodSchema));
      },
    }) as SchemaObject,
  })
  @ApiResponse({ status: 400, description: 'Malformed asset or policy identifier.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid service authentication.' })
  @ApiResponse({
    status: 403,
    description: 'Unauthorized caller, missing or invalid signed tenant, or disabled insurance.',
  })
  notificationStanding(
    @Param('assetId', zodPipe(assetIdSchema)) assetId: string,
    @Param('policyId', zodPipe(policyIdParamSchema)) policyId: string,
  ): Promise<NotificationPolicyStanding> {
    return this.policies.notificationStanding(assetId, policyId);
  }

  @Get(':assetId/snapshot')
  @AllowService(...SNAPSHOT_CALLERS)
  @ApiParam({ name: 'assetId', schema: { type: 'string', maxLength: 64 } })
  @ApiOperation({
    summary: 'The asset as asset-service records it now, for a replica (internal)',
    description:
      'Reserved for fleet-service and maintenance-service service tokens; every other service ' +
      'and every user token is refused. The organization is the one signed into the token. ' +
      'The current owner gets the owner, status, name, type and tag; a previous owner recorded ' +
      'in the asset’s transfers gets only `transferred: true`, the current owner and the ' +
      'transfer generation; any other organization gets the `404` of an asset that does not exist.',
  })
  snapshot(
    @Param('assetId', zodPipe(assetIdParamSchema)) assetId: string,
  ): Promise<AssetSnapshotResponse> {
    return this.snapshots.snapshot(assetId);
  }

  @Get(':assetId/transfers/:transferId')
  @AllowService(...TRANSFER_RECORD_CALLERS)
  @ApiParam({ name: 'assetId', schema: { type: 'string', maxLength: 64 } })
  @ApiParam({ name: 'transferId', schema: { type: 'string', pattern: '^TRF_[0-9A-Z]{26}$' } })
  @ApiOperation({
    summary: 'Whether a transfer by the calling organization was recorded (internal)',
    description:
      'Reserved for fleet-service and maintenance-service service tokens; every other service ' +
      'and every user token is refused. The organization is the one signed into the token. ' +
      '`200` when the transfer moved the asset away from that organization; `404` otherwise, ' +
      'including for another organization’s transfer. Waits for a transfer still committing.',
  })
  recorded(
    @Param('assetId', zodPipe(assetIdParamSchema)) assetId: string,
    @Param('transferId', zodPipe(transferIdParamSchema)) transferId: string,
  ): Promise<TransferRecordView> {
    return this.records.recorded(assetId, transferId);
  }
}
