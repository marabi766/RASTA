import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiServiceUnavailableResponse,
  type ApiResponseOptions,
  type ApiResponseSchemaHost,
  ApiTags,
} from '@nestjs/swagger';
import { numberInput } from '@rasta/contracts';
import { RastaError, RequirePlatformUserId, Roles, zodPipe } from '@rasta/nest-common';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import {
  issuanceAwardStatus,
  issuanceEligibilityRefusal,
  type IssuanceHistoryEntry,
  issuanceHistoryDefaultLimit,
  issuanceHistoryMaxLimit,
  issuanceHistoryRequest,
  issuanceStatementRequest,
  type PersonalIssuanceBreakdown,
  type PersonalIssuanceCompensationReceipt,
  type PersonalIssuanceCompensationReceiptItem,
  personalIssuanceHistoryRequest,
  type PersonalIssuanceOutcome,
  type PersonalIssuanceOutcomePage,
  type PersonalIssuanceRevocation,
  type PersonalIssuanceRevocationPage,
  type PersonalIssuanceStatement,
  type PersonalRevokedIssuancePage,
  preAwardRevocation,
} from './issuance-posting-simulation';
import { issuanceReaderRoles } from './issuance-reversal-simulation';
import {
  type PersonalPurchaseBreakdown,
  type PersonalPurchaseCompensationReceipt,
  type PersonalPurchaseHistory,
  personalPurchaseHistoryRequest,
  type PersonalPurchaseOutcome,
  type PersonalPurchaseOutcomeItem,
  type PersonalPurchaseOutcomePage,
  type PersonalPurchaseStatement,
  purchaseBreakdownRequest,
  purchaseHistoryDefaultLimit,
  purchaseHistoryMaxLimit,
  purchaseHistoryRequest,
  purchaseStatementRequest,
  purchaseStatementRoles,
} from './purchase-posting-simulation';
import { RuleReplay, ruleReplay } from './rule-replay';
import { purchaseReversalStatuses, reversalIdSchema } from './purchase-reversal';
import { RULE_ENDPOINT } from './rule-reservation';
import {
  assertOwnRewardRows,
  assertOwnRewardStanding,
  assertVisibleRewardRules,
  issuanceLookupIdsSchema,
  MAX_ISSUANCE_LOOKUPS,
  type OutstandingPurchase,
  type OutstandingSummary,
  type PersonalIssuanceBreakdownItem,
  type PersonalIssuanceOutcomeItem,
  type PersonalIssuanceStatementItem,
  type PersonalPurchaseBreakdownItem,
  type PersonalPurchaseCompensationReceiptItem,
  type PersonalPurchaseReversalReceiptItem,
  type PersonalPurchaseStatementItem,
  type PurchaseDetail,
  type PurchaseDetails,
  type PurchaseDraftPreview,
  MAX_PURCHASE_LOOKUPS,
  type PurchaseLookup,
  type PurchaseLookups,
  purchaseLookupEvaluationsSchema,
  purchaseLookupIdsSchema,
  type PurchaseReversalLookup,
  type PurchaseReversalLookups,
  type PurchaseReversalDetails,
  type PurchaseReversals,
  type PendingPurchaseReversals,
  type PostedPurchaseReversals,
  type UnpostedPurchaseReversals,
  type PurchaseSummary,
  reversalLookupIdsSchema,
  RewardService,
} from './reward.service';
import { ParticipationService } from './participation.service';
import type { ParticipationScore } from './participation';
import { toParticipationRuleApiView, toParticipationView } from './participation-views';
import { RecognitionService } from './recognition.service';
import {
  type RecognitionPreviewView,
  toRecognitionPreviewView,
  toRecognitionRuleApiView,
  toRecognitionView,
} from './recognition-views';
import { assertNotAuditor, RULE_ADMIN_ROLES } from '../access/access';
import { SERVICE_NAME } from '../config/env';
import { IdempotencyStore, targeted } from '../shared/idempotency';
import { canonicalBodyPipe, canonicalPipe } from '../shared/canonical';
import { requireIdempotencyKey } from '../wallet/wallet.controller';
import { toRewardBalanceView, toRewardRuleView, toRewardView } from '../shared/views';
import {
  createParticipationRuleSchema,
  createRecognitionRuleSchema,
  createRewardRuleSchema,
  PURCHASE_TRIGGER,
  legacyCreateRewardRuleSchema,
  REWARD_FINGERPRINT_VERSION,
  listRewardRulesQuerySchema,
  MAX_PURCHASE_REVERSALS,
  myParticipationQuerySchema,
  participationPreviewSchema,
  previewParticipationRuleQuerySchema,
  myRecognitionQuerySchema,
  myPurchaseQuerySchema,
  purchaseLookupQuery,
  purchaseLookupSchema,
  purchaseReversalsSchema,
  myRewardsQuerySchema,
  outstandingStatuses,
  purchaseDiscrepancies,
  updateRewardRuleSchema,
  type CreateParticipationRuleDto,
  type CreateRecognitionRuleDto,
  type CreateRewardRuleDto,
  type MyParticipationQuery,
  type ParticipationPreviewView,
  type PreviewParticipationRuleQuery,
  type MyRecognitionQuery,
  type ListRewardRulesQuery,
  type MyPurchaseQuery,
  type PurchaseLookupDto,
  type PurchaseReversalsDto,
  type MyRewardsQuery,
  type RewardBalanceView,
  type RewardRuleApiView,
  type RewardView,
  type UpdateRewardRuleDto,
} from './dto';

const issuanceFilter = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();
const issuanceLimit = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .transform(Number)
  .optional();
const issuancePageQuery = issuanceHistoryRequest
  .extend({ limit: issuanceLimit })
  .pipe(issuanceHistoryRequest);
const issuancePageLimit = {
  name: 'limit',
  required: false,
  schema: {
    type: 'integer',
    minimum: 1,
    maximum: issuanceHistoryMaxLimit,
    default: issuanceHistoryDefaultLimit,
  },
};
const issuanceQuery = z
  .strictObject({
    ...personalIssuanceHistoryRequest.shape,
    cappedOnly: issuanceFilter,
    compensatedOnly: issuanceFilter,
    retainedOnly: issuanceFilter,
    limit: issuanceLimit,
  })
  .pipe(personalIssuanceHistoryRequest);
const statementQuery = z.strictObject({});
const issuanceStatementBody = {
  type: 'object',
  additionalProperties: false,
  required: ['issuanceId'],
  properties: {
    issuanceId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
  },
};
const issuancePreviewFlags = { source: z.literal('FIXTURE'), previewOnly: z.literal(true) };
const issuanceEligibilityApi = z.discriminatedUnion('eligible', [
  z.strictObject({
    ...issuancePreviewFlags,
    eligible: z.literal(true),
    points: z.string().regex(/^[1-9]\d*$/),
  }),
  z.strictObject({
    ...issuancePreviewFlags,
    eligible: z.literal(false),
    reason: issuanceEligibilityRefusal,
  }),
]);
const issuanceBatchRequest = z.strictObject({ issuanceIds: issuanceLookupIdsSchema });
const issuanceBatchBody = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['issuanceIds'],
    properties: {
      issuanceIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_ISSUANCE_LOOKUPS,
        uniqueItems: true,
        items: issuanceStatementBody.properties.issuanceId,
      },
    },
  },
};
const issuancePointFields = {
  originalPoints: { type: 'string', pattern: '^[0-9]+$' },
  compensationPoints: { type: 'string', pattern: '^(0|-[1-9][0-9]*)$' },
  remainingPoints: { type: 'string', pattern: '^[0-9]+$' },
};
const issuanceBreakdownFields = {
  ...issuancePointFields,
  grantPoints: { type: 'string', pattern: '^[1-9][0-9]*$' },
  capReductionPoints: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
};
const issuanceAwardFields = {
  ...issuanceBreakdownFields,
  status: { type: 'string', enum: Object.values(issuanceAwardStatus) },
};
const issuancePostedFields = {
  ...issuanceBreakdownFields,
  status: { type: 'string', enum: [issuanceAwardStatus.posted] },
  originalPoints: issuanceBreakdownFields.grantPoints,
  compensationPoints: { type: 'string', pattern: '^0$' },
  remainingPoints: issuanceBreakdownFields.grantPoints,
};
const issuanceCompensationFields = {
  ...issuanceBreakdownFields,
  status: { type: 'string', enum: [issuanceAwardStatus.compensated] },
  originalPoints: issuanceBreakdownFields.grantPoints,
  compensationPoints: { type: 'string', pattern: '^-[1-9][0-9]*$' },
  remainingPoints: { type: 'string', pattern: '^0$' },
};
const issuanceReceiptFields = {
  ...issuanceCompensationFields,
  receiptRef: {
    type: 'string',
    pattern: '^[a-f0-9]{64}$',
    description: 'Stable opaque reference to this simulated award and its confirmed revocation.',
  },
};

const issuanceRevocationFields = {
  status: { type: 'string', enum: [preAwardRevocation.status] },
  addedPoints: { type: 'string', enum: [preAwardRevocation.addedPoints] },
};

type IssuanceFields = typeof issuancePointFields | typeof issuanceRevocationFields;
const issuanceOutcomeVariants = [issuanceAwardFields, issuanceRevocationFields] as const;
function issuanceVariants(...variants: IssuanceFields[]): ApiResponseSchemaHost['schema'][] {
  return variants.map((properties) => ({
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  }));
}

function issuanceDetailSchema(
  ...variants: [IssuanceFields, ...IssuanceFields[]]
): ApiResponseSchemaHost['schema'] {
  const objects = issuanceVariants(...variants);
  return objects.length === 1
    ? { ...objects[0], nullable: true }
    : { oneOf: [...objects, { type: 'object', nullable: true, enum: [null] }] };
}

function issuanceDetailResponse(
  field: 'statement' | 'revocation' | 'outcome' | 'receipt',
  ...variants: [IssuanceFields, ...IssuanceFields[]]
): ApiResponseOptions {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', field],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        [field]: issuanceDetailSchema(...variants),
      },
    },
  };
}

function issuanceBatchResponse(
  field: 'statement' | 'outcome' | 'receipt',
  ...variants: [IssuanceFields, ...IssuanceFields[]]
): ApiResponseOptions {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'items'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ISSUANCE_LOOKUPS,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['issuanceId', field],
            properties: {
              issuanceId: issuanceStatementBody.properties.issuanceId,
              [field]: issuanceDetailSchema(...variants),
            },
          },
        },
      },
    },
  };
}

function issuanceOutcomePageResponse(...variants: IssuanceFields[]): ApiResponseOptions {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'items'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        nextCursor: issuanceStatementBody.properties.issuanceId,
        items: {
          type: 'array',
          maxItems: issuanceHistoryMaxLimit,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['issuanceId', 'outcome'],
            properties: {
              ...issuanceStatementBody.properties,
              outcome: { oneOf: issuanceVariants(...variants) },
            },
          },
        },
      },
    },
  };
}

const purchaseStatementBody = {
  type: 'object',
  additionalProperties: false,
  required: ['orderId'],
  properties: { orderId: { type: 'string', description: 'Order ID (ORD_…)' } },
};
const purchasePointFields = {
  originalPoints: { type: 'string', pattern: '^[1-9][0-9]*$' },
  compensationPoints: { type: 'string', pattern: '^(0|-[1-9][0-9]*)$' },
  netPoints: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
};
const purchasePointSchema = {
  type: 'object',
  additionalProperties: false,
  required: Object.keys(purchasePointFields),
  properties: purchasePointFields,
};
const purchasePageFields = {
  cursor: { type: 'string', description: 'Last order ID from this buyer’s page (ORD_…)' },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: purchaseHistoryMaxLimit,
    default: purchaseHistoryDefaultLimit,
  },
};
const purchaseOutcomeVariants = [
  ...(['NO_ELIGIBLE_RULE', 'REVERSED_BEFORE_AWARD'] as const).map((status) => ({
    type: 'object',
    additionalProperties: false,
    required: ['status', 'eligible', 'addedPoints'],
    properties: {
      status: { type: 'string', enum: [status] },
      eligible: { type: 'boolean', enum: [status === 'REVERSED_BEFORE_AWARD'] },
      addedPoints: { type: 'string', enum: ['0'] },
    },
  })),
  ...(['POSTED', 'COMPENSATED'] as const).map((status) => ({
    type: 'object',
    additionalProperties: false,
    required: ['status', 'eligible', 'grantCount', ...Object.keys(purchasePointFields)],
    properties: {
      status: { type: 'string', enum: [status] },
      eligible: { type: 'boolean', enum: [true] },
      grantCount: { type: 'integer', minimum: 1 },
      ...purchasePointFields,
      ...(status === 'COMPENSATED' && {
        receiptRef: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      }),
    },
  })),
];
const nullablePurchaseOutcome = {
  oneOf: [...purchaseOutcomeVariants, { type: 'object', nullable: true, enum: [null] }],
};
const purchaseLookupsRequest = z.strictObject({ orderIds: purchaseLookupIdsSchema });
const purchaseLookupBatchRequest = z.union([
  purchaseLookupsRequest,
  z.strictObject({ evaluations: purchaseLookupEvaluationsSchema }),
]);
const purchaseBreakdownsRequest = purchaseLookupsRequest.extend({
  includeLineRefs: purchaseBreakdownRequest.shape.includeLineRefs,
});

const purchaseBatchBody = {
  type: 'object',
  additionalProperties: false,
  required: ['orderIds'],
  properties: {
    orderIds: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PURCHASE_LOOKUPS,
      uniqueItems: true,
      items: purchaseStatementBody.properties.orderId,
    },
  },
};
const includeLineRefsField = {
  type: 'boolean',
  default: false,
  description: 'Include a stable opaque reference on each award and its matched compensation.',
};
const purchaseBreakdownSchema = {
  type: 'object',
  nullable: true,
  additionalProperties: false,
  required: [...Object.keys(purchasePointFields), 'lines'],
  properties: {
    ...purchasePointFields,
    lines: {
      type: 'array',
      minItems: 1,
      items: {
        ...purchasePointSchema,
        properties: {
          ...purchasePointFields,
          lineRef: {
            type: 'string',
            pattern: '^[a-f0-9]{64}$',
            description: 'Only when includeLineRefs is true. Stable across reversal and replay.',
          },
        },
      },
    },
  },
};

const purchaseCompensationFields = {
  originalPoints: purchasePointFields.originalPoints,
  compensationPoints: { type: 'string', pattern: '^-[1-9][0-9]*$' },
  netPoints: { type: 'string', pattern: '^0$' },
};
const purchaseReceiptFields = {
  ...purchaseCompensationFields,
  status: { type: 'string', enum: ['COMPENSATED'] },
  receiptRef: {
    type: 'string',
    pattern: '^[a-f0-9]{64}$',
    description: 'Stable opaque reference to the posted grants and confirmed settlement reversal.',
  },
  lines: {
    type: 'array',
    minItems: 1,
    items: {
      ...purchasePointSchema,
      required: [...purchasePointSchema.required, 'lineRef'],
      properties: {
        ...purchaseCompensationFields,
        lineRef: {
          type: 'string',
          pattern: '^[a-f0-9]{64}$',
          description: 'Matches the original grant reference in the purchase breakdown.',
        },
      },
    },
  },
};

const nullablePurchaseReceipt = {
  type: 'object',
  nullable: true,
  additionalProperties: false,
  required: Object.keys(purchaseReceiptFields),
  properties: purchaseReceiptFields,
};

function purchaseBatchResponse(
  field: 'statement' | 'outcome' | 'receipt',
  value: ApiResponseSchemaHost['schema'],
): ApiResponseOptions {
  const batch = (by: 'order' | 'reversal'): ApiResponseSchemaHost['schema'] => ({
    type: 'object',
    additionalProperties: false,
    required: ['source', 'items'],
    properties: {
      source: { type: 'string', enum: ['FIXTURE'] },
      items: {
        type: 'array',
        minItems: 1,
        maxItems: by === 'order' ? MAX_PURCHASE_LOOKUPS : MAX_PURCHASE_REVERSALS,
        items: {
          type: 'object',
          additionalProperties: false,
          required: by === 'order' ? ['orderId', field] : [field],
          properties: {
            ...(by === 'order' && { orderId: purchaseStatementBody.properties.orderId }),
            [field]: value,
          },
        },
      },
    },
  });
  return {
    schema: field === 'receipt' ? { oneOf: [batch('order'), batch('reversal')] } : batch('order'),
  };
}

const purchaseReversalsQuery = z.strictObject({});
const reversalLookupRequest = z.strictObject({ reversalId: reversalIdSchema });
const purchaseReceiptRequest = z.union([purchaseStatementRequest, reversalLookupRequest]);
const reversalLookupsRequest = z.strictObject({ reversalIds: reversalLookupIdsSchema });
const purchaseReceiptsRequest = z.union([purchaseLookupsRequest, reversalLookupsRequest]);
const reversalLookupQuery = z.strictObject({
  includeUnposted: z.literal('true').optional(),
  includePending: z.literal('true').optional(),
});
const reversalPageQuery = z.strictObject({
  limit: numberInput(z.number().int().min(1).max(MAX_PURCHASE_REVERSALS)).prefault(
    MAX_PURCHASE_REVERSALS,
  ),
  cursor: myRewardsQuerySchema.shape.outstandingCursor,
});
interface IssuanceView {
  source: 'FIXTURE';
  history: readonly IssuanceHistoryEntry[];
  nextCursor?: string;
  summary: PersonalIssuanceStatement;
}

const purchaseReversalSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'hasPendingCase'],
  description:
    'Settlement reversal for the returned grant. Omitted without a verified buyer, matching frozen rule and unambiguous reversal evidence. No points are deducted.',
  properties: {
    status: {
      type: 'string',
      enum: [...purchaseReversalStatuses],
      description:
        'APPLIED means full reversal. Applied amounts take precedence over pending or rejected cases.',
    },
    hasPendingCase: {
      type: 'boolean',
      description: 'An open or proposed case exists, including alongside an applied reversal.',
    },
  },
};

const reservedPointsQuery = {
  name: 'includeReservedPoints',
  required: false,
  enum: ['true'],
  description:
    'Include verified reservation points and differences as on the single purchase read.',
};

const purchaseGrantBatchBody = {
  type: 'object',
  additionalProperties: false,
  required: ['grantIds'],
  properties: {
    grantIds: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PURCHASE_REVERSALS,
      uniqueItems: true,
      items: { type: 'string', description: 'Purchase reward grant ID (RWD_…)' },
    },
  },
};

function purchaseGrantBatchResponse(item: ApiResponseSchemaHost['schema']): ApiResponseOptions {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['organizationId', 'userId', 'items'],
      properties: {
        organizationId: { type: 'string' },
        userId: { type: 'string' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PURCHASE_REVERSALS,
          items: item,
        },
      },
    },
  };
}

const purchaseDetailSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['organizationId', 'userId', 'totalPoints', 'grossPoints', 'grants'],
  properties: {
    organizationId: { type: 'string' },
    userId: { type: 'string' },
    totalPoints: { type: 'integer', minimum: 0 },
    grossPoints: { type: 'integer', minimum: 1 },
    reversal: purchaseReversalSchema,
    reservationShortfallPoints: {
      type: 'integer',
      minimum: 0,
      description:
        'With includeReservedPoints=true, sum of reserved minus posted points for matched grants below their reservation. Excludes unposted rules.',
    },
    reservationExcessPoints: {
      type: 'integer',
      minimum: 0,
      description:
        'With includeReservedPoints=true, sum of posted minus reserved points for matched grants above their reservation. Excludes unposted rules.',
    },
    outstandingRuleCount: {
      type: 'integer',
      minimum: 0,
      description:
        'Distinct frozen rules without a grant for this member. Omitted with matchesEvaluation when the member has no usable frozen evaluation.',
    },
    outstandingPoints: {
      type: 'integer',
      minimum: 0,
      description:
        'Sum of frozen post-cap points for rules without a grant. Only returned with includeReservedPoints=true and complete evidence for the remaining rules. Zero when none remain. Excluded from grossPoints and totalPoints.',
    },
    grants: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['organizationId', 'userId', 'id', 'triggerEvent', 'points', 'grantedAt'],
        properties: {
          organizationId: { type: 'string' },
          userId: { type: 'string' },
          id: { type: 'string' },
          triggerEvent: { type: 'string', enum: ['ORDER_COMPLETED'] },
          points: { type: 'integer', minimum: 1 },
          grantedAt: { type: 'string', format: 'date-time' },
          matchesEvaluation: {
            type: 'boolean',
            description:
              'Whether the grant rule belongs to the frozen evaluation. Present on every grant only when outstandingRuleCount is available.',
          },
          matchesReservationPoints: {
            type: 'boolean',
            description:
              'Whether posted points equal the frozen reservation after caps. Omitted unless the rule matched and reservation detail exists.',
          },
          reservedPoints: {
            type: 'integer',
            minimum: 1,
            maximum: 1_000_000,
            description:
              'Frozen points after caps. Only returned with includeReservedPoints=true and matchesReservationPoints present. Subtract from posted points for the signed difference.',
          },
        },
      },
    },
  },
};

const purchaseLookupOrderId = {
  type: 'string',
  description: 'ORD_ followed by a 26-character ULID',
};
const purchaseLookupEvaluation = {
  type: 'object',
  additionalProperties: false,
  required: ['evaluatedAt', 'evaluationRef'],
  properties: {
    evaluatedAt: {
      type: 'string',
      format: 'date-time',
      description: 'Original UTC timestamp with milliseconds',
    },
    evaluationRef: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  },
};
const lookupReservedPoints = {
  name: 'includeReservedPoints',
  required: false,
  enum: ['true'],
  description: 'Include the verified unposted total before the first grant.',
};
const purchaseLookupFields = {
  grantId: { type: 'string', nullable: true },
  reversal: {
    ...purchaseReversalSchema,
    description:
      'Verified settlement reversal for an owned grant or an applied reversal backed by a complete reservation before posting. Unposted points remain outside the balance. This read does not issue or deduct points.',
  },
  evaluation: {
    type: 'string',
    enum: ['NO_RULE', 'EVALUATED'],
    description:
      'Only for an owned evaluation with no posted grant. NO_RULE means no rule applied. EVALUATED does not imply earned points.',
  },
  outstandingRuleCount: {
    type: 'integer',
    minimum: 1,
    description:
      'Distinct frozen rules for EVALUATED purchases with no posted grant. Omitted if the frozen list is empty or invalid.',
  },
  outstandingPoints: {
    type: 'integer',
    minimum: 1,
    description:
      'Sum of frozen post-cap points, excluded from the balance. Only returned with includeReservedPoints=true for EVALUATED purchases with complete evidence and no posted grant.',
  },
};

const appliedReversalSchema = {
  ...purchaseReversalSchema,
  description: 'Verified coverage across all cases for this purchase.',
  properties: {
    ...purchaseReversalSchema.properties,
    status: { type: 'string', enum: ['APPLIED', 'PARTIALLY_APPLIED'] },
  },
};

const reversalGrantsSchema = {
  type: 'array',
  minItems: 1,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['grantId', 'points', 'compensationPoints'],
    properties: {
      grantId: { type: 'string' },
      points: { type: 'integer', minimum: 1 },
      compensationPoints: {
        type: 'integer',
        maximum: -1,
        nullable: true,
        description: 'Stored signed points for this grant. Null if no offset is recorded.',
      },
    },
  },
};

const reversalPageLimit = {
  name: 'limit',
  required: false,
  schema: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_PURCHASE_REVERSALS,
    default: MAX_PURCHASE_REVERSALS,
  },
};
const reversalPageCursor = {
  name: 'cursor',
  required: false,
  description: 'Opaque nextCursor from the previous page for this owner.',
};

const pendingReversalSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'hasPendingCase'],
  properties: {
    status: { type: 'string', enum: ['PENDING'] },
    hasPendingCase: { type: 'boolean', enum: [true] },
  },
};

const reversalLookupId = { type: 'string', description: 'SRV_ followed by a 26-character ULID' };
const reversalLookupBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reversalId'],
  properties: { reversalId: reversalLookupId },
};
const reversalLookupsBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reversalIds'],
  properties: {
    reversalIds: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PURCHASE_REVERSALS,
      uniqueItems: true,
      items: reversalLookupId,
    },
  },
};
const reversalLookupPending = {
  name: 'includePending',
  required: false,
  enum: ['true'],
  description:
    'Return PENDING for this open or proposed case, even with an applied sibling. No grants, amounts or balance changes. Before the first grant, includeUnposted=true is also required.',
};
const reversalLookupUnposted = {
  name: 'includeUnposted',
  required: false,
  enum: ['true'],
  description:
    'Before the first grant, include evaluation and reversal only for a complete owned reservation. The grantId stays null and no grants or point amounts are returned.',
};
const reversalLookupFields = {
  grantId: { type: 'string', nullable: true },
  evaluation: {
    type: 'string',
    enum: ['EVALUATED'],
    description: 'Only for a verified unposted reservation with includeUnposted=true.',
  },
  reversal: { oneOf: [appliedReversalSchema, pendingReversalSchema] },
  grants: reversalGrantsSchema,
};

const postedGrantId = { type: 'string', description: 'Newest posted grant for purchase detail.' };
const purchaseGrantDetail = purchaseDetailSchema.properties.grants.items;
const reversalDetailItem: ApiResponseSchemaHost['schema'] = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['grantId'],
      properties: { grantId: { type: 'string', nullable: true, enum: [null] } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['grantId', 'detail'],
      properties: {
        grantId: postedGrantId,
        detail: {
          ...purchaseDetailSchema,
          required: [...purchaseDetailSchema.required, 'reversal', 'outstandingRuleCount'],
          properties: {
            ...purchaseDetailSchema.properties,
            reversal: appliedReversalSchema,
            grants: {
              ...purchaseDetailSchema.properties.grants,
              items: {
                ...purchaseGrantDetail,
                required: [
                  ...purchaseGrantDetail.required,
                  'matchesEvaluation',
                  'matchesReservationPoints',
                  'compensationPoints',
                ],
                properties: {
                  ...purchaseGrantDetail.properties,
                  compensationPoints: reversalGrantsSchema.items.properties.compensationPoints,
                },
              },
            },
          },
        },
      },
    },
  ],
};
const unpostedReversalItem = {
  type: 'object',
  additionalProperties: false,
  required: ['evaluatedAt', 'evaluationRef', 'grantId', 'evaluation', 'reversal'],
  properties: {
    evaluatedAt: { type: 'string', format: 'date-time' },
    evaluationRef: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    grantId: { type: 'string', nullable: true, description: 'Always null before posting.' },
    evaluation: { type: 'string', enum: ['EVALUATED'] },
    reversal: appliedReversalSchema,
  },
};
const reversalPageItems = {
  posted: {
    type: 'object',
    additionalProperties: false,
    required: ['grantId', 'reversal', 'grants'],
    properties: {
      grantId: postedGrantId,
      reversal: appliedReversalSchema,
      grants: reversalGrantsSchema,
    },
  },
  unposted: unpostedReversalItem,
  pending: {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['grantId', 'reversal'],
        properties: { grantId: postedGrantId, reversal: pendingReversalSchema },
      },
      {
        ...unpostedReversalItem,
        properties: { ...unpostedReversalItem.properties, reversal: pendingReversalSchema },
      },
    ],
  },
};

function reversalPageResponse(view: keyof typeof reversalPageItems): ApiResponseOptions {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['organizationId', 'userId', 'items'],
      properties: {
        organizationId: { type: 'string' },
        userId: { type: 'string' },
        items: {
          type: 'array',
          maxItems: MAX_PURCHASE_REVERSALS,
          items: reversalPageItems[view],
        },
        nextCursor: { type: 'string' },
      },
    },
  };
}

function rulePreviewApiSchema(
  schema: z.ZodType,
  io: 'input' | 'output',
): ApiResponseSchemaHost['schema'] {
  // Zod's generic output type also covers 3.1. The 3.0 target emits a single schema type.
  return z.toJSONSchema(schema, { target: 'openapi-3.0', io }) as ApiResponseSchemaHost['schema'];
}

// Describe the accepted subset in OpenAPI. Both routes parse the full creation
// schema below, including its recursive condition and paired cap refinement.
const purchaseDraftApi = z
  .strictObject({
    ...createRewardRuleSchema.shape,
    organizationId: createRewardRuleSchema.shape.organizationId.unwrap(),
    triggerEvent: z.literal(PURCHASE_TRIGGER),
    rewardType: z.literal('POINTS').prefault('POINTS'),
    status: z.literal('INACTIVE'),
    condition: z
      .record(z.string(), z.unknown())
      .describe('Same condition as creation. Use decimal strings for numeric comparisons.')
      .optional(),
  })
  .omit({ creditPerPointMinor: true });
const purchaseDraftPreviewApi = z.strictObject({
  previewOnly: z.literal(true),
  proposed: purchaseDraftApi,
});
const purchaseDraftPreviewQuery = z.strictObject({});

function parseRewardRule(raw: unknown): CreateRewardRuleDto {
  return zodPipe(createRewardRuleSchema).transform(
    canonicalPipe(createRewardRuleSchema).transform(raw, { type: 'body' }),
    { type: 'body' },
  );
}

function participationScoreView({
  window,
  score,
  lines,
}: ParticipationScore): ParticipationPreviewView['proposed'] {
  return {
    status: 'SCORED',
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    score,
    breakdown: lines,
  };
}

const previewOutcome = z.strictObject({
  status: z.enum(['NO_BASIS', 'EVALUATED']),
  basis: z.strictObject({
    kind: createRecognitionRuleSchema.shape.basis,
    value: z.number().int().nullable(),
    participationRuleVersion: z.number().int().positive().nullable(),
  }),
  level: createRecognitionRuleSchema.shape.levels.element
    .extend({ rank: z.number().int().positive() })
    .nullable(),
  badges: createRecognitionRuleSchema.shape.badges,
});
const previewResponse = z.strictObject({
  previewOnly: z.literal(true),
  organizationId: z.string(),
  userId: z.string(),
  asOf: z.iso.datetime(),
  currentVersion: createRecognitionRuleSchema.shape.expectedCurrentVersion,
  current: previewOutcome.extend({
    status: z.enum(['NO_RULE', ...previewOutcome.shape.status.options]),
    basis: previewOutcome.shape.basis.nullable(),
  }),
  proposed: previewOutcome,
}) satisfies z.ZodType<RecognitionPreviewView>;

/**
 * The reward API (docs/06 § 6.10, docs/10 § 10.8).
 *
 * ## Points and money are separate, and the API says which is which
 *
 * A reward always carries points. It carries rial **only** when its rule has a
 * configured `creditPerPointMinor`, which nothing in this repository sets:
 * docs/24 Q-09 — what share of commission funds rewards — is open, and a
 * default would be an invented commercial term (ADR-033). So `monetised` is on
 * every reward, and a `creditAmountMinor` of "0" with `monetised: false` means
 * "points only", not "worth nothing".
 *
 * ## No gamification
 *
 * The product document constrains the presentation: "از الگوهای کودکانه یا
 * سرگرمی‌محور پرهیز کند" (docs/10 § 10.8). This API returns a point total and a
 * level name. It exposes no streaks and no celebratory state, because an API
 * that offered them would invite a UI to use them. Levels and badges
 * (`me/recognition`) say only what the caller holds and why: never the next
 * level, the distance to it, or a badge not held.
 */
@ApiTags('rewards')
@ApiForbiddenResponse({
  description:
    'Access denied or rewards disabled. Rule writes are unavailable pending approval of provincial reward events.',
})
@Controller({ path: 'rewards', version: '1' })
export class RewardController {
  constructor(
    private readonly rewards: RewardService,
    private readonly participation: ParticipationService,
    private readonly recognition: RecognitionService,
    private readonly idempotency: IdempotencyStore,
    prisma: PrismaService,
  ) {
    this.replays = new RuleReplay(prisma);
  }

  private readonly replays: RuleReplay;

  // A retained receipt is a read. Check the current profile before touching any key.
  private assertAccess(): void {
    assertNotAuditor();
    if (this.rewards.moduleEnabled !== true) throw RastaError.forbidden();
  }

  // ---- The caller's own standing -------------------------------------------

  @Post('me/issuance/eligibility')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Preview the caller’s eligibility for insurance issuance points',
    description:
      'Local fixture only. Rechecks the issuance with its owner and applies the configured rule and remaining period cap. Points are decimal strings. No reservation, award or spendable credit.',
  })
  @ApiBody({ schema: issuanceStatementBody })
  @ApiBadRequestResponse({
    description: 'Expected only a valid issuanceId in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance preview is unavailable.' })
  @ApiOkResponse({ schema: rulePreviewApiSchema(issuanceEligibilityApi, 'output') })
  async myIssuanceEligibility(
    @Body(zodPipe(issuanceStatementRequest)) body: z.infer<typeof issuanceStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): Promise<z.infer<typeof issuanceEligibilityApi>> {
    const eligibility = await this.rewards.myIssuanceEligibility(body.issuanceId);
    return issuanceEligibilityApi.parse({ source: 'FIXTURE', previewOnly: true, ...eligibility });
  }

  @Post('me/issuance/statement')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated points for one insurance issuance',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. Returns decimal strings with a signed revocation offset, or a null statement for missing or unowned awards. No spendable credit.',
  })
  @ApiBody({ schema: issuanceStatementBody })
  @ApiBadRequestResponse({
    description: 'Expected only a valid issuanceId in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceDetailResponse('statement', issuancePointFields))
  myIssuanceStatement(
    @Body(zodPipe(issuanceStatementRequest)) body: z.infer<typeof issuanceStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; statement: PersonalIssuanceStatement | null } {
    return { source: 'FIXTURE', statement: this.rewards.myIssuanceStatement(body.issuanceId) };
  }

  @Post('me/issuance/statements')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated points for a batch of insurance issuances',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. Returns one item per requested ID in input order from one snapshot. Missing, unowned and pre-award revoked issuances return a null statement. Points and signed revocation offsets are decimal strings with no spendable credit.',
  })
  @ApiBody(issuanceBatchBody)
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range issuance list, unexpected fields or query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceBatchResponse('statement', issuancePointFields))
  myIssuanceStatements(
    @Body(zodPipe(issuanceBatchRequest)) body: z.infer<typeof issuanceBatchRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; items: PersonalIssuanceStatementItem[] } {
    return { source: 'FIXTURE', items: this.rewards.myIssuanceStatements(body.issuanceIds) };
  }

  @Post('me/issuance/breakdown')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated insurance grant and cap reduction for one issuance',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. The stored grantPoints minus capReductionPoints gives the frozen originalPoints. Adding signed compensationPoints gives remainingPoints. All values are decimal strings with no spendable credit. Missing and unowned awards return a null statement.',
  })
  @ApiBody({ schema: issuanceStatementBody })
  @ApiBadRequestResponse({
    description: 'Expected only a valid issuanceId in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceDetailResponse('statement', issuanceBreakdownFields))
  myIssuanceBreakdown(
    @Body(zodPipe(issuanceStatementRequest)) body: z.infer<typeof issuanceStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; statement: PersonalIssuanceBreakdown | null } {
    return { source: 'FIXTURE', statement: this.rewards.myIssuanceBreakdown(body.issuanceId) };
  }

  @Post('me/issuance/breakdowns')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated reward breakdowns for a batch of insurance issuances',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. Returns one item per requested ID in input order. Missing, unowned and pre-award revoked issuances return a null statement. Grant points minus the cap reduction give original points. Adding signed compensation gives remaining points. All values are decimal strings with no spendable credit.',
  })
  @ApiBody(issuanceBatchBody)
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range issuance list, unexpected fields or query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceBatchResponse('statement', issuanceBreakdownFields))
  myIssuanceBreakdowns(
    @Body(zodPipe(issuanceBatchRequest)) body: z.infer<typeof issuanceBatchRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; items: PersonalIssuanceBreakdownItem[] } {
    return { source: 'FIXTURE', items: this.rewards.myIssuanceBreakdowns(body.issuanceIds) };
  }

  @Post('me/issuance/outcome')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated reward outcome for one insurance issuance',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. POSTED and COMPENSATED show the frozen grant breakdown and signed offset. REVOKED_BEFORE_AWARD added zero points and has no grant. All point values are decimal strings with no spendable credit. Missing and unowned outcomes return null.',
  })
  @ApiBody({ schema: issuanceStatementBody })
  @ApiBadRequestResponse({
    description: 'Expected only a valid issuanceId in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceDetailResponse('outcome', ...issuanceOutcomeVariants))
  myIssuanceOutcome(
    @Body(zodPipe(issuanceStatementRequest)) body: z.infer<typeof issuanceStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; outcome: PersonalIssuanceOutcome | null } {
    return { source: 'FIXTURE', outcome: this.rewards.myIssuanceOutcome(body.issuanceId) };
  }

  @Post('me/issuance/compensation-receipt')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated compensation receipt for one insurance issuance',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. Returns a receipt only for a frozen award fully offset by a confirmed revocation. Missing, foreign, active and revoked-before-award issuances return null. Point values are decimal strings with no spendable credit.',
  })
  @ApiBody({ schema: issuanceStatementBody })
  @ApiBadRequestResponse({
    description: 'Expected only a valid issuanceId in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceDetailResponse('receipt', issuanceReceiptFields))
  myIssuanceCompensationReceipt(
    @Body(zodPipe(issuanceStatementRequest)) body: z.infer<typeof issuanceStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; receipt: PersonalIssuanceCompensationReceipt | null } {
    return {
      source: 'FIXTURE',
      receipt: this.rewards.myIssuanceCompensationReceipt(body.issuanceId),
    };
  }

  @Post('me/issuance/compensation-receipts')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated compensation receipts for reviewed insurance issuances',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. Returns one item per requested ID in input order from one snapshot. Only a fully offset frozen award has a receipt. Missing, foreign, active and revoked-before-award issuances return null. Point values are decimal strings with no spendable credit.',
  })
  @ApiBody(issuanceBatchBody)
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range issuance list, unexpected fields or query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceBatchResponse('receipt', issuanceReceiptFields))
  myIssuanceCompensationReceipts(
    @Body(zodPipe(issuanceBatchRequest)) body: z.infer<typeof issuanceBatchRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; items: PersonalIssuanceCompensationReceiptItem[] } {
    return {
      source: 'FIXTURE',
      items: this.rewards.myIssuanceCompensationReceipts(body.issuanceIds),
    };
  }

  @Post('me/issuance/outcomes')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated reward outcomes for a batch of insurance issuances',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. Returns one item per requested ID in input order. Missing and unowned outcomes return null. Point values are decimal strings with no spendable credit.',
  })
  @ApiBody(issuanceBatchBody)
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range issuance list, unexpected fields or query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceBatchResponse('outcome', ...issuanceOutcomeVariants))
  myIssuanceOutcomes(
    @Body(zodPipe(issuanceBatchRequest)) body: z.infer<typeof issuanceBatchRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; items: PersonalIssuanceOutcomeItem[] } {
    return { source: 'FIXTURE', items: this.rewards.myIssuanceOutcomes(body.issuanceIds) };
  }

  @Post('me/issuance/revocation')
  @HttpCode(200)
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s confirmed fixture revocation before an issuance award',
    description:
      'Read only. Requires insurance, rewards and an explicitly supplied or restored fixture. A revocation retained before any award added zero points. Missing or unowned evidence and revocations after an award return a null revocation.',
  })
  @ApiBody({ schema: issuanceStatementBody })
  @ApiBadRequestResponse({
    description: 'Expected only a valid issuanceId in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceDetailResponse('revocation', issuanceRevocationFields))
  myIssuanceRevocation(
    @Body(zodPipe(issuanceStatementRequest)) body: z.infer<typeof issuanceStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; revocation: PersonalIssuanceRevocation | null } {
    return { source: 'FIXTURE', revocation: this.rewards.myIssuanceRevocation(body.issuanceId) };
  }

  @Get('me/issuance/revocations')
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s fixture revocations retained before an issuance award',
    description:
      'Read only, in first retention order within the active organization. Requires insurance, rewards and an explicitly supplied or restored fixture. Each row added zero points and is separate from grants and compensations.',
  })
  @ApiQuery(issuancePageLimit)
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: issuanceStatementBody.properties.issuanceId,
    description: 'Pass nextCursor to resume after your last retained pre-award revocation.',
  })
  @ApiBadRequestResponse({ description: 'Invalid query or cursor outside this list.' })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'revocations'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        nextCursor: issuanceStatementBody.properties.issuanceId,
        revocations: {
          type: 'array',
          maxItems: issuanceHistoryMaxLimit,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['issuanceId', 'status', 'addedPoints'],
            properties: { ...issuanceStatementBody.properties, ...issuanceRevocationFields },
          },
        },
      },
    },
  })
  myIssuanceRevocations(
    @Query(zodPipe(issuancePageQuery)) query: z.infer<typeof issuancePageQuery>,
  ): { source: 'FIXTURE' } & PersonalIssuanceRevocationPage {
    const { revocations, nextCursor } = this.rewards.myIssuanceRevocations(query);
    return { source: 'FIXTURE', revocations, ...(nextCursor ? { nextCursor } : {}) };
  }

  @Get('me/issuance/outcomes')
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s issuance outcomes in the active organization',
    description:
      'Read-only fixture. Requires insurance and rewards. One row per issuance. At each position, the pre-award revocation in retention order precedes the grant in posting order. Compensation updates the grant in place. No spendable credit.',
  })
  @ApiQuery(issuancePageLimit)
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: issuanceStatementBody.properties.issuanceId,
    description: 'Pass nextCursor to resume after your last issuance, even if later compensated.',
  })
  @ApiBadRequestResponse({ description: 'Invalid query or cursor outside this list.' })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(
    issuanceOutcomePageResponse(
      issuancePostedFields,
      issuanceCompensationFields,
      issuanceRevocationFields,
    ),
  )
  myIssuanceOutcomeHistory(
    @Query(zodPipe(issuancePageQuery)) query: z.infer<typeof issuancePageQuery>,
  ): { source: 'FIXTURE' } & PersonalIssuanceOutcomePage {
    const { items, nextCursor } = this.rewards.myIssuanceOutcomeHistory(query);
    return { source: 'FIXTURE', items, ...(nextCursor ? { nextCursor } : {}) };
  }

  @Get('me/issuance/revoked-outcomes')
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s revoked issuance outcomes in the active organization',
    description:
      'Read-only fixture. Requires insurance and rewards. Interleaves first-retained refusals and posted grants by position, refusal first, skipping active grants. Refusals added zero points. Compensations offset the frozen award in full. No spendable credit.',
  })
  @ApiQuery(issuancePageLimit)
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: issuanceStatementBody.properties.issuanceId,
    description: 'Pass nextCursor to resume after your last revoked outcome.',
  })
  @ApiBadRequestResponse({ description: 'Invalid query or cursor outside this list.' })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOkResponse(issuanceOutcomePageResponse(issuanceRevocationFields, issuanceCompensationFields))
  myRevokedIssuanceOutcomes(
    @Query(zodPipe(issuancePageQuery)) query: z.infer<typeof issuancePageQuery>,
  ): { source: 'FIXTURE' } & PersonalRevokedIssuancePage {
    const { items, nextCursor } = this.rewards.myRevokedIssuanceOutcomes(query);
    return { source: 'FIXTURE', items, ...(nextCursor ? { nextCursor } : {}) };
  }

  @Get('me/issuance')
  @Roles(...issuanceReaderRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiQuery({
    name: 'cappedOnly',
    required: false,
    schema: { type: 'boolean', default: false },
    description:
      'Only include awards with a positive capReductionPoints at posting, even if later compensated. Can be combined with compensatedOnly or retainedOnly. Totals still cover all awards. Keep this filter when following nextCursor.',
  })
  @ApiQuery({
    name: 'compensatedOnly',
    required: false,
    schema: { type: 'boolean', default: false },
    description:
      'Only include awards with a verified negative points offset. Cannot be combined with retainedOnly=true. Totals still cover all awards. Keep this filter when following nextCursor.',
  })
  @ApiQuery({
    name: 'retainedOnly',
    required: false,
    schema: { type: 'boolean', default: false },
    description:
      'Only include awards with zero compensation points. Cannot be combined with compensatedOnly=true. Totals still cover all awards. Keep this filter when following nextCursor.',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: issuanceHistoryMaxLimit },
    description: `Omit limit and cursor for full history. With cursor and no limit, returns up to ${issuanceHistoryDefaultLimit} rows.`,
  })
  @ApiQuery({
    name: 'sortDir',
    required: false,
    enum: personalIssuanceHistoryRequest.shape.sortDir.unwrap().options,
    description:
      'Posting order defaults to asc (oldest first). Use desc for latest first. Keep the same direction when following nextCursor.',
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    type: String,
    description:
      'Pass nextCursor to resume after that issuance. It must still match your selected history in the active organization.',
  })
  @ApiBadRequestResponse({ description: 'Invalid query or cursor outside this history.' })
  @ApiForbiddenResponse({ description: 'Personal issuance fixture access is unavailable.' })
  @ApiOperation({
    summary: 'The caller’s simulated insurance issuance points in the active organization',
    description:
      'Local fixtures only. One row per award in posting order, with a signed compensation for revocation. Totals are decimal strings across the entire history at read time. No spendable balance or credit. Requires insurance, rewards and an explicitly supplied or restored fixture.',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'history', 'summary'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        nextCursor: {
          type: 'string',
          description: 'Last issuance ID, present only when more matching rows exist.',
        },
        history: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['issuanceId', 'originalPoints', 'compensationPoints', 'remainingPoints'],
            properties: {
              issuanceId: { type: 'string' },
              originalPoints: { type: 'integer', minimum: 1 },
              compensationPoints: { type: 'integer', maximum: 0 },
              remainingPoints: { type: 'integer', minimum: 0 },
            },
          },
        },
        summary: {
          type: 'object',
          additionalProperties: false,
          required: ['originalPoints', 'compensationPoints', 'remainingPoints'],
          properties: issuancePointFields,
        },
      },
    },
  })
  myIssuance(@Query(zodPipe(issuanceQuery)) query: z.infer<typeof issuanceQuery>): IssuanceView {
    const { history, summary, nextCursor } = this.rewards.myIssuanceHistory(query);
    return {
      source: 'FIXTURE',
      history,
      ...(nextCursor ? { nextCursor } : {}),
      summary: {
        originalPoints: summary.originalPoints.toString(),
        compensationPoints: summary.compensationPoints.toString(),
        remainingPoints: summary.remainingPoints.toString(),
      },
    };
  }

  @Get('me')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER')
  @ApiQuery({
    name: 'discrepancy',
    required: false,
    enum: [...purchaseDiscrepancies],
    description:
      'Purchase history only. Include orders with a grant outside the member’s frozen evaluation (evaluation) or differing from its reserved points (points). Unknown attribution never qualifies. Rule and date filters still narrow the grants shown and summed.',
  })
  @ApiQuery({
    name: 'outstandingStatus',
    required: false,
    enum: [...outstandingStatuses],
    description:
      'On purchase history without grant filters or a grant cursor, narrow outstandingPurchases to no frozen grants posted (unposted) or some posted (partial). Does not narrow summaries or grant history.',
  })
  @ApiQuery({
    name: 'outstandingCursor',
    required: false,
    schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{32}[a-f0-9]{64}$' },
    description:
      'Pass nextOutstandingCursor with the same outstandingStatus and no grant filters or grant cursor.',
  })
  @ApiQuery({
    name: 'ruleGrantId',
    required: false,
    type: String,
    description:
      'Owned purchase grant from purchaseSummary.byRule identifying the rule, independent of dates.',
  })
  @ApiQuery({
    name: 'grantedFrom',
    required: false,
    schema: { type: 'string', format: 'date' },
    description: 'First grant day in Tehran, inclusive. Purchases only.',
  })
  @ApiQuery({
    name: 'grantedThrough',
    required: false,
    schema: { type: 'string', format: 'date' },
    description: 'Last grant day in Tehran, inclusive. Purchases only.',
  })
  @ApiQuery({
    name: 'includeReservedPoints',
    required: false,
    enum: ['true'],
    description:
      'Purchase history only. Include outstandingSummary across all purchases regardless of filters or pagination. orderCount counts purchases with missing grants. outstandingPoints is their frozen unposted sum, null if any amount is unknown. Neither affects balance.',
  })
  @ApiOperation({
    summary: 'The calling user points, level and reward history',
    description:
      'Grants are newest first, ordered by grantedAt then id descending. Pass the optional ' +
      'nextCursor as cursor for the next page. Use triggerEvent=ORDER_COMPLETED for purchase ' +
      'grants only. In this view limit counts distinct orders by newest matching grant. All ' +
      'matching grants for those orders are returned, and the cursor identifies the newest ' +
      'matching grant of the last order. Rule and Tehran date filters also limit purchaseSummary.grossPoints and ' +
      'purchaseSummary.orderCount (distinct rewarded orders) across every page, including ' +
      'zero totals for empty histories. purchaseSummary.byRule lists ruleGrantId, grossPoints and grantCount ' +
      'per earning rule across the same range, highest points first. Positions are local to ' +
      'the filter and reveal no rule metadata. Reset the cursor when changing filters. The balance ' +
      'remains independent of the filter. The first unfiltered purchase page also returns ' +
      'outstandingPurchases, up to five EVALUATED purchases by descending evaluation time with ' +
      'a stable order tie-breaker. nextOutstandingCursor continues only this list if more remain. Each row has ' +
      'outstandingRuleCount distinct frozen rules still lacking grants. matchedGrantId is ' +
      'null if none have posted, with evaluationRef for rechecking by evaluatedAt. Outstanding rules add no points to totals or balance. ' +
      'Scoped to the authenticated user within the active organization. There is no endpoint ' +
      'that reads another user standing: it is behavioural data about a person, and nothing ' +
      'in the product document asks for it to be visible to anyone else. ' +
      '`balance.level` is the unversioned legacy ladder (`reward_level`), which no API ' +
      'configures and nothing seeds, so it is null; levels and badges are ' +
      'GET /v1/rewards/me/recognition, ' +
      'read on the basis their version names (COM-012, docs/24 Q-140). Neither grants a ' +
      'benefit (docs/24 Q-13).',
  })
  @ApiBadRequestResponse({ description: 'Invalid filter, limit or cursor outside this history.' })
  async me(@Query(zodPipe(myRewardsQuerySchema)) query: MyRewardsQuery): Promise<{
    balance: RewardBalanceView | null;
    purchaseSummary?: PurchaseSummary;
    outstandingSummary?: OutstandingSummary;
    outstandingPurchases?: OutstandingPurchase[];
    nextOutstandingCursor?: string;
    rewards: RewardView[];
    nextCursor?: string;
  }> {
    this.assertAccess();
    const { limit, cursor, triggerEvent, ...range } = query;
    const result = await this.rewards.myRewards(limit, cursor, triggerEvent, range);
    assertOwnRewardStanding(result, query.triggerEvent);
    return {
      balance: result.balance ? toRewardBalanceView(result.balance) : null,
      ...(result.purchaseSummary ? { purchaseSummary: result.purchaseSummary } : {}),
      ...(query.includeReservedPoints === 'true' && result.outstandingSummary
        ? { outstandingSummary: result.outstandingSummary }
        : {}),
      ...(result.outstandingPurchases ? { outstandingPurchases: result.outstandingPurchases } : {}),
      ...(result.nextOutstandingCursor
        ? { nextOutstandingCursor: result.nextOutstandingCursor }
        : {}),
      rewards: result.rewards.map(toRewardView),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  @Post('me/purchase/outcome')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s confirmed purchase reward outcome for one order',
    description:
      'Read only. Requires parts, rewards and a fixture. Returns the current outcome from the caller’s purchase history, including any confirmed offset. Missing, foreign and unconfirmed orders return null. Points are decimal strings with no spendable credit.',
  })
  @ApiBody({ schema: purchaseStatementBody })
  @ApiBadRequestResponse({ description: 'Expected only a valid orderId in the body and no query.' })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'outcome'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        outcome: nullablePurchaseOutcome,
      },
    },
  })
  myPurchaseOutcome(
    @Body(zodPipe(purchaseStatementRequest)) body: z.infer<typeof purchaseStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; outcome: PersonalPurchaseOutcome | null } {
    return { source: 'FIXTURE', outcome: this.rewards.myPurchaseOutcome(body.orderId) };
  }

  @Post('me/purchase/outcomes/batch')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s purchase reward outcomes for a batch of orders',
    description:
      'Read only. Requires parts, rewards and a fixture. Returns one outcome per requested order in input order from one checkpoint. Missing, foreign and unconfirmed orders return null. Point totals include confirmed offsets and confer no spendable credit.',
  })
  @ApiBody({ schema: purchaseBatchBody })
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range order list, unexpected fields or query.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse(purchaseBatchResponse('outcome', nullablePurchaseOutcome))
  myPurchaseOutcomes(
    @Body(zodPipe(purchaseLookupsRequest)) body: z.infer<typeof purchaseLookupsRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; items: PersonalPurchaseOutcomeItem[] } {
    return { source: 'FIXTURE', items: this.rewards.myPurchaseOutcomes(body.orderIds) };
  }

  @Post('me/purchase/outcomes')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s purchase reward outcomes in first recorded order',
    description:
      'Read only. Requires parts, rewards and a fixture. Eligibility reflects the frozen source evaluation. Unconfirmed orders are absent and remain unknown. Confirmed offsets update the original row. No spendable credit. Pass nextCursor as cursor to resume after that order.',
  })
  @ApiBody({
    schema: { type: 'object', additionalProperties: false, properties: purchasePageFields },
  })
  @ApiBadRequestResponse({
    description: 'Invalid body, unexpected query or cursor outside this history.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'items'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        nextCursor: purchaseStatementBody.properties.orderId,
        items: {
          type: 'array',
          maxItems: purchaseHistoryMaxLimit,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['orderId', 'outcome'],
            properties: {
              ...purchaseStatementBody.properties,
              outcome: { oneOf: purchaseOutcomeVariants },
            },
          },
        },
      },
    },
  })
  myPurchaseOutcomeHistory(
    @Body(zodPipe(purchaseHistoryRequest)) body: z.infer<typeof purchaseHistoryRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE' } & PersonalPurchaseOutcomePage {
    return { source: 'FIXTURE', ...this.rewards.myPurchaseOutcomeHistory(body) };
  }

  @Post('me/purchase/history')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated purchase statements in posting order',
    description:
      'Read only. Requires parts, rewards and an explicitly supplied or restored fixture. Only seeded orders appear. Offsets update the signed decimal totals in place. No spendable credit. Pass nextCursor as cursor to resume after that order.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...purchasePageFields,
        compensatedOnly: {
          type: 'boolean',
          default: false,
          description:
            'Only include purchases with a verified negative points offset, in original posting order. Keep this filter when following nextCursor. The cursor must belong to the selected history.',
        },
        sortDir: {
          type: 'string',
          enum: personalPurchaseHistoryRequest.shape.sortDir.unwrap().options,
          default: 'asc',
          description:
            'Use desc for newest postings first. Keep the same direction when following nextCursor.',
        },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Invalid body, unexpected query or cursor outside this history.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'items'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        items: {
          type: 'array',
          maxItems: purchaseHistoryMaxLimit,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['orderId', ...Object.keys(purchasePointFields)],
            properties: { orderId: { type: 'string' }, ...purchasePointFields },
          },
        },
        nextCursor: { type: 'string' },
      },
    },
  })
  myPurchaseHistory(
    @Body(zodPipe(personalPurchaseHistoryRequest))
    body: z.infer<typeof personalPurchaseHistoryRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE' } & PersonalPurchaseHistory {
    return { source: 'FIXTURE', ...this.rewards.myPurchaseHistory(body) };
  }

  @Post('me/purchase/statement')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated purchase points for one order',
    description:
      'Read only. Requires parts, rewards and an explicitly supplied or restored fixture. Points are decimal strings, with signed offsets and no spendable credit. Returns null for the statement unless the caller owns a posting with seeded grants for reversal tracking.',
  })
  @ApiBody({ schema: purchaseStatementBody })
  @ApiBadRequestResponse({ description: 'Expected only a valid orderId in the body and no query.' })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'statement'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        statement: { ...purchasePointSchema, nullable: true },
      },
    },
  })
  myPurchaseStatement(
    @Body(zodPipe(purchaseStatementRequest)) body: z.infer<typeof purchaseStatementRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; statement: PersonalPurchaseStatement | null } {
    return { source: 'FIXTURE', statement: this.rewards.myPurchaseStatement(body.orderId) };
  }

  @Post('me/purchase/compensation-receipt')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated compensation receipt for one purchase',
    description:
      'Read only. Requires parts, rewards and an explicitly supplied or restored fixture. Use an order ID or an exact applied reversal ID. Recovery by reversal requires full reversal with no pending case and a match for every posted grant. Missing, foreign or unconfirmed evidence returns a null receipt. Point values are decimal strings with no spendable credit.',
  })
  @ApiBody({ schema: { oneOf: [purchaseStatementBody, reversalLookupBody] } })
  @ApiBadRequestResponse({
    description: 'Expected exactly one valid orderId or reversalId in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'receipt'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        receipt: nullablePurchaseReceipt,
      },
    },
  })
  async myPurchaseCompensationReceipt(
    @Body(zodPipe(purchaseReceiptRequest)) body: z.infer<typeof purchaseReceiptRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): Promise<{ source: 'FIXTURE'; receipt: PersonalPurchaseCompensationReceipt | null }> {
    return {
      source: 'FIXTURE',
      receipt:
        'reversalId' in body
          ? await this.rewards.myPurchaseCompensationReceiptByReversal(body.reversalId)
          : this.rewards.myPurchaseCompensationReceipt(body.orderId),
    };
  }

  @Post('me/purchase/compensation-receipts')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated compensation receipts by purchase order or reversal',
    description:
      'Read only. Requires parts, rewards and an explicitly supplied or restored fixture. Supply either orderIds or reversalIds. Returns one item per ID in input order from one posting snapshot. Order lookups echo orderId. Reversal lookups verify each reversal separately and return only the receipt field. Only fully offset awards with confirmed evidence have a receipt. Missing, foreign, pending or unconfirmed evidence yields null. Point values are decimal strings with no spendable credit.',
  })
  @ApiBody({ schema: { oneOf: [purchaseBatchBody, reversalLookupsBody] } })
  @ApiBadRequestResponse({
    description: 'Invalid, mixed, duplicate or out-of-range ID lists, unexpected fields or query.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse(purchaseBatchResponse('receipt', nullablePurchaseReceipt))
  async myPurchaseCompensationReceipts(
    @Body(zodPipe(purchaseReceiptsRequest)) body: z.infer<typeof purchaseReceiptsRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): Promise<{
    source: 'FIXTURE';
    items: PersonalPurchaseCompensationReceiptItem[] | PersonalPurchaseReversalReceiptItem[];
  }> {
    const items =
      'reversalIds' in body
        ? await this.rewards.myPurchaseCompensationReceiptsByReversal(body.reversalIds)
        : this.rewards.myPurchaseCompensationReceipts(body.orderIds);
    return { source: 'FIXTURE', items };
  }

  @Post('me/purchase/statements')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated purchase points for a batch of orders',
    description:
      'Read only. Requires parts, rewards and an explicitly supplied or restored fixture. Returns one item per requested ID in order, with a null statement for missing, foreign or unseeded postings. Signed point offsets confer no spendable credit.',
  })
  @ApiBody({ schema: purchaseBatchBody })
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range order list, unexpected fields or query.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse(purchaseBatchResponse('statement', { ...purchasePointSchema, nullable: true }))
  myPurchaseStatements(
    @Body(zodPipe(purchaseLookupsRequest)) body: z.infer<typeof purchaseLookupsRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; items: PersonalPurchaseStatementItem[] } {
    return { source: 'FIXTURE', items: this.rewards.myPurchaseStatements(body.orderIds) };
  }

  @Post('me/purchase/breakdown')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated purchase statement with one line per grant',
    description:
      'Read only. Requires parts, rewards and an explicitly supplied or restored fixture. Each line shows the awarded points, its matched signed compensation and the remaining net points in posting order. A partial reversal alone leaves compensation at zero. Points are decimal strings with no spendable credit. Missing, foreign and unseeded orders return a null statement.',
  })
  @ApiBody({
    schema: {
      ...purchaseStatementBody,
      properties: {
        ...purchaseStatementBody.properties,
        includeLineRefs: includeLineRefsField,
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Expected orderId and optional boolean includeLineRefs in the body and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'statement'],
      properties: {
        source: { type: 'string', enum: ['FIXTURE'] },
        statement: purchaseBreakdownSchema,
      },
    },
  })
  myPurchaseBreakdown(
    @Body(zodPipe(purchaseBreakdownRequest)) body: z.infer<typeof purchaseBreakdownRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; statement: PersonalPurchaseBreakdown | null } {
    return {
      source: 'FIXTURE',
      statement: this.rewards.myPurchaseBreakdown(body.orderId, body.includeLineRefs),
    };
  }

  @Post('me/purchase/breakdowns')
  @HttpCode(200)
  @Roles(...purchaseStatementRoles)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'The caller’s simulated purchase award lines for a batch of orders',
    description:
      'Read only. Requires parts, rewards and an explicitly supplied or restored fixture. Returns one item per requested order in input order. Missing, foreign and unseeded postings have a null statement. Lines retain posting order and signed compensation in decimal strings. Points confer no spendable credit.',
  })
  @ApiBody({
    schema: {
      ...purchaseBatchBody,
      properties: { ...purchaseBatchBody.properties, includeLineRefs: includeLineRefsField },
    },
  })
  @ApiBadRequestResponse({
    description: 'Expected distinct order IDs, an optional boolean includeLineRefs and no query.',
  })
  @ApiForbiddenResponse({ description: 'Personal purchase fixture access is unavailable.' })
  @ApiOkResponse(purchaseBatchResponse('statement', purchaseBreakdownSchema))
  myPurchaseBreakdowns(
    @Body(zodPipe(purchaseBreakdownsRequest)) body: z.infer<typeof purchaseBreakdownsRequest>,
    @Query(zodPipe(statementQuery)) _query: z.infer<typeof statementQuery>,
  ): { source: 'FIXTURE'; items: PersonalPurchaseBreakdownItem[] } {
    return {
      source: 'FIXTURE',
      items: this.rewards.myPurchaseBreakdowns(body.orderIds, body.includeLineRefs),
    };
  }

  @Post('me/purchase/lookup')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER')
  @ApiOperation({
    summary: 'Find an owned purchase grant or evaluation by order ID or evaluation reference',
    description:
      'Read only. POST keeps the order reference out of URLs. Absent and foreign orders both return null grantId without an evaluation.',
  })
  @ApiQuery(lookupReservedPoints)
  @ApiBody({
    schema: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['orderId'],
          properties: {
            orderId: purchaseLookupOrderId,
          },
        },
        purchaseLookupEvaluation,
      ],
    },
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['organizationId', 'userId', 'grantId'],
      properties: {
        organizationId: { type: 'string' },
        userId: { type: 'string' },
        ...purchaseLookupFields,
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Invalid order identifier, evaluation reference or unexpected fields.',
  })
  async lookupPurchase(
    @Body(zodPipe(purchaseLookupSchema)) body: PurchaseLookupDto,
    @Query(zodPipe(purchaseLookupQuery))
    query: Pick<MyPurchaseQuery, 'includeReservedPoints'>,
  ): Promise<PurchaseLookup> {
    this.assertAccess();
    const result = await this.rewards.lookupPurchase(
      'orderId' in body ? body.orderId : body,
      query.includeReservedPoints === 'true',
    );
    assertOwnRewardRows([result]);
    return result;
  }

  @Post('me/purchase/lookups')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'Find my purchase grants or evaluations by order IDs or evaluation references',
    description:
      'Read only. Supply either order IDs or evaluation pairs from outstanding purchases. One result per input in request order from a single snapshot. Inputs are never echoed. Absent and foreign purchases both return only a null grantId.',
  })
  @ApiQuery(lookupReservedPoints)
  @ApiBody({
    schema: {
      oneOf: [
        purchaseBatchBody,
        {
          type: 'object',
          additionalProperties: false,
          required: ['evaluations'],
          properties: {
            evaluations: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_PURCHASE_LOOKUPS,
              uniqueItems: true,
              items: purchaseLookupEvaluation,
            },
          },
        },
      ],
    },
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['organizationId', 'userId', 'items'],
      properties: {
        organizationId: { type: 'string' },
        userId: { type: 'string' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PURCHASE_LOOKUPS,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['grantId'],
            properties: purchaseLookupFields,
          },
        },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range purchase keys or unexpected fields.',
  })
  async lookupPurchases(
    @Body(zodPipe(purchaseLookupBatchRequest)) body: z.infer<typeof purchaseLookupBatchRequest>,
    @Query(zodPipe(purchaseLookupQuery)) query: z.infer<typeof purchaseLookupQuery>,
  ): Promise<PurchaseLookups> {
    this.assertAccess();
    const result = await this.rewards.lookupPurchases(
      'orderIds' in body ? body.orderIds : body.evaluations,
      query.includeReservedPoints === 'true',
    );
    assertOwnRewardRows([result]);
    return result;
  }

  @Get('me/purchase/reversals/pending')
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'List my purchases with pending reversals and no applied refund',
    description:
      'One purchase per entry, newest evaluation first. Use grantId for purchase detail or evaluatedAt and evaluationRef before posting. Purchases with an applied case stay in applied history. This read never awards or deducts points.',
  })
  @ApiQuery(reversalPageLimit)
  @ApiQuery(reversalPageCursor)
  @ApiOkResponse(reversalPageResponse('pending'))
  @ApiBadRequestResponse({ description: 'Invalid limit, cursor or unexpected query fields.' })
  async listPendingPurchaseReversals(
    @Query(zodPipe(reversalPageQuery)) query: z.infer<typeof reversalPageQuery>,
  ): Promise<PendingPurchaseReversals> {
    this.assertAccess();
    const result = await this.rewards.listPendingPurchaseReversals(query.limit, query.cursor);
    assertOwnRewardRows([result]);
    return result;
  }

  @Get('me/purchase/reversals/unposted')
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'List my applied purchase refunds before the first reward grant',
    description:
      'One entry per verified reservation, newest evaluation first. Send evaluatedAt and evaluationRef together to the purchase lookup for current detail. No points are awarded or deducted by this read.',
  })
  @ApiQuery(reversalPageLimit)
  @ApiQuery(reversalPageCursor)
  @ApiOkResponse(reversalPageResponse('unposted'))
  @ApiBadRequestResponse({ description: 'Invalid limit, cursor or unexpected query fields.' })
  async listUnpostedPurchaseReversals(
    @Query(zodPipe(reversalPageQuery)) query: z.infer<typeof reversalPageQuery>,
  ): Promise<UnpostedPurchaseReversals> {
    this.assertAccess();
    const result = await this.rewards.listUnpostedPurchaseReversals(query.limit, query.cursor);
    assertOwnRewardRows([result]);
    return result;
  }

  @Get('me/purchase/reversals/posted')
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'List my applied purchase refunds with posted reward grants',
    description:
      'One purchase per entry, newest evaluation first. Use grantId for purchase detail. Includes partial refunds without a points offset. This read never awards or deducts points.',
  })
  @ApiQuery(reversalPageLimit)
  @ApiQuery(reversalPageCursor)
  @ApiOkResponse(reversalPageResponse('posted'))
  @ApiBadRequestResponse({ description: 'Invalid limit, cursor or unexpected query fields.' })
  async listPostedPurchaseReversals(
    @Query(zodPipe(reversalPageQuery)) query: z.infer<typeof reversalPageQuery>,
  ): Promise<PostedPurchaseReversals> {
    this.assertAccess();
    const result = await this.rewards.listPostedPurchaseReversals(query.limit, query.cursor);
    assertOwnRewardRows([result]);
    return result;
  }

  @Post('me/purchase/reversals/lookup')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'Find my purchase by an exact settlement reversal ID',
    description:
      'Read only. Applied cases by default. The newest grantId opens the purchase detail. Missing, foreign, rejected and unverified references return a null grantId without evaluation or reversal. Only applied references return purchase-wide compensation evidence.',
  })
  @ApiQuery(reversalLookupPending)
  @ApiQuery(reversalLookupUnposted)
  @ApiBody({ schema: reversalLookupBody })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['organizationId', 'userId', 'grantId'],
      properties: {
        organizationId: { type: 'string' },
        userId: { type: 'string' },
        ...reversalLookupFields,
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid reversal ID or unexpected fields.' })
  async lookupPurchaseReversal(
    @Body(zodPipe(reversalLookupRequest)) body: z.infer<typeof reversalLookupRequest>,
    @Query(zodPipe(reversalLookupQuery)) query: z.infer<typeof reversalLookupQuery>,
  ): Promise<PurchaseReversalLookup> {
    this.assertAccess();
    const result = await this.rewards.lookupPurchaseReversal(
      body.reversalId,
      query.includeUnposted === 'true',
      query.includePending === 'true',
    );
    assertOwnRewardRows([result]);
    return result;
  }

  @Post('me/purchase/reversals/lookups')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'Find my purchases by exact settlement reversal IDs',
    description:
      'Read only. One result per ID in request order from a single snapshot. IDs are not echoed. Only applied, posted cases are visible by default. Missing, foreign, rejected or unverified references return only a null grantId.',
  })
  @ApiQuery(reversalLookupPending)
  @ApiQuery(reversalLookupUnposted)
  @ApiBody({ schema: reversalLookupsBody })
  @ApiOkResponse({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['organizationId', 'userId', 'items'],
      properties: {
        organizationId: { type: 'string' },
        userId: { type: 'string' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PURCHASE_REVERSALS,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['grantId'],
            properties: reversalLookupFields,
          },
        },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range reversal IDs or unexpected fields.',
  })
  async lookupPurchaseReversals(
    @Body(zodPipe(reversalLookupsRequest)) body: z.infer<typeof reversalLookupsRequest>,
    @Query(zodPipe(reversalLookupQuery)) query: z.infer<typeof reversalLookupQuery>,
  ): Promise<PurchaseReversalLookups> {
    this.assertAccess();
    const result = await this.rewards.lookupPurchaseReversals(
      body.reversalIds,
      query.includeUnposted === 'true',
      query.includePending === 'true',
    );
    assertOwnRewardRows([result]);
    return result;
  }

  @Post('me/purchase/reversals/details')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'Recover my posted purchase details by exact applied reversal IDs',
    description:
      'Read only. One item per ID in request order from one snapshot. IDs are never echoed. Missing, foreign, pending, rejected, unposted or unverified cases return only a null grantId. Multiple applied cases for a purchase repeat its coverage and stored per-grant offsets. The balance is shared across all purchases.',
  })
  @ApiBody({ schema: reversalLookupsBody })
  @ApiQuery(reservedPointsQuery)
  @ApiOkResponse(purchaseGrantBatchResponse(reversalDetailItem))
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range reversal IDs or unexpected fields.',
  })
  async purchaseReversalDetails(
    @Body(zodPipe(reversalLookupsRequest)) body: z.infer<typeof reversalLookupsRequest>,
    @Query(zodPipe(purchaseLookupQuery)) query: z.infer<typeof purchaseLookupQuery>,
  ): Promise<PurchaseReversalDetails> {
    this.assertAccess();
    const result = await this.rewards.myPurchaseReversalDetails(
      body.reversalIds,
      query.includeReservedPoints === 'true',
    );
    assertOwnRewardRows([result]);
    for (const item of result.items) {
      if (item.grantId !== null) assertOwnRewardRows([item.detail, ...item.detail.grants]);
    }
    return result;
  }

  @Post('me/purchase/reversals')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER')
  @ApiOperation({
    summary: 'Review settlement reversals for the caller’s purchase grants',
    description:
      'Read only. One item per submitted ID in request order. Unknown, foreign and unverified grants return only the submitted ID.',
  })
  @ApiBody({ schema: purchaseGrantBatchBody })
  @ApiOkResponse(
    purchaseGrantBatchResponse({
      type: 'object',
      additionalProperties: false,
      required: ['grantId'],
      properties: { grantId: { type: 'string' }, reversal: purchaseReversalSchema },
    }),
  )
  @ApiBadRequestResponse({
    description: 'Invalid, duplicate or out-of-range grant list or unexpected fields.',
  })
  async purchaseReversals(
    @Body(zodPipe(purchaseReversalsSchema)) body: PurchaseReversalsDto,
    @Query(zodPipe(purchaseReversalsQuery)) _query: z.infer<typeof purchaseReversalsQuery>,
  ): Promise<PurchaseReversals> {
    this.assertAccess();
    const result = await this.rewards.myPurchaseReversals(body.grantIds);
    assertOwnRewardRows([result]);
    return result;
  }

  @Post('me/purchase/details')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequirePlatformUserId()
  @Roles(...purchaseStatementRoles)
  @ApiOperation({
    summary: 'Recover the caller’s purchase details by grant in one snapshot',
    description:
      'Read only. One detail per distinct grant ID in request order. Sibling grants repeat the same purchase totals. The balance is shared across all items. If any grant is unknown or outside the caller’s purchase history the entire request fails.',
  })
  @ApiBody({ schema: purchaseGrantBatchBody })
  @ApiQuery(reservedPointsQuery)
  @ApiOkResponse(
    purchaseGrantBatchResponse({
      type: 'object',
      additionalProperties: false,
      required: ['grantId', 'detail'],
      properties: { grantId: { type: 'string' }, detail: purchaseDetailSchema },
    }),
  )
  @ApiBadRequestResponse({
    description:
      'Invalid, duplicate, out-of-range or unavailable purchase grants or unexpected fields.',
  })
  async purchaseDetails(
    @Body(zodPipe(purchaseReversalsSchema)) body: PurchaseReversalsDto,
    @Query(zodPipe(purchaseLookupQuery)) query: z.infer<typeof purchaseLookupQuery>,
  ): Promise<PurchaseDetails> {
    this.assertAccess();
    const result = await this.rewards.myPurchaseDetails(
      body.grantIds,
      query.includeReservedPoints === 'true',
    );
    assertOwnRewardRows([result]);
    for (const { detail } of result.items) assertOwnRewardRows([detail, ...detail.grants]);
    return result;
  }

  @Get('me/purchase')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER')
  @ApiOperation({
    summary: 'All of the caller’s completed-purchase grants for one order',
    description:
      'Returns every posted grant newest first. grossPoints includes all grants, even those outside the frozen evaluation. totalPoints is the independent current balance. No order reference, rule IDs or credit amounts are returned.',
  })
  @ApiQuery({
    name: 'grantId',
    required: true,
    description: 'An owned ORDER_COMPLETED reward ID from /me.',
  })
  @ApiQuery({
    name: 'includeReservedPoints',
    required: false,
    enum: ['true'],
    description:
      'Include post-cap reservations, separate posted shortfall and excess totals, and the unposted remainder. Both posted totals require at least one matched grant and complete evidence for every matched grant. They do not affect gross points or balance.',
  })
  @ApiOkResponse({ schema: purchaseDetailSchema })
  @ApiBadRequestResponse({ description: 'Invalid grant or outside the caller’s purchase history.' })
  async purchase(
    @Query(zodPipe(myPurchaseQuerySchema)) query: MyPurchaseQuery,
  ): Promise<PurchaseDetail> {
    this.assertAccess();
    const detail = await this.rewards.myPurchase(
      query.grantId,
      query.includeReservedPoints === 'true',
    );
    assertOwnRewardRows([detail, ...detail.grants]);
    return detail;
  }

  @Get('me/participation')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER')
  @ApiOperation({
    summary: 'The calling user participation score, explained — not spendable',
    description:
      'ParticipationScore is a rolling index of the verified facts the caller did in the ' +
      'active organization (ADR-047): never spent, granted or converted, and separate from the ' +
      'reward points of GET /v1/rewards/me. `spendable` is always false. The score is the sum ' +
      'of `breakdown[].contribution`, each `counted × weight`, under the participation rule ' +
      'version named in `rule`, over `window`; `recentFacts` says which recent facts counted ' +
      'and what each added. Only facts the owning service confirmed and attributed to the ' +
      'caller count. `status` is NO_RULE, with a null score, while no participation rule has ' +
      'been created (docs/24 Q-139). Own score only: there is no parameter naming another ' +
      'user, and no comparison with anybody else.',
  })
  async myParticipation(@Query(zodPipe(myParticipationQuerySchema)) query: MyParticipationQuery) {
    this.assertAccess();
    const result = await this.participation.myParticipation(query.limit);
    assertOwnRewardRows([result]);
    return toParticipationView(result);
  }

  @Get('me/recognition')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER')
  @ApiOperation({
    summary: 'The level and badges the calling user holds, and why',
    description:
      'Read under the levels-and-badges version in force (`rule`), on the basis that version ' +
      'names — `REWARD_POINTS_CUMULATIVE` (the caller reward points in the active ' +
      'organization) or `PARTICIPATION_SCORE` (the caller participation score, under the ' +
      'participation rule version in `basis.participationRuleVersion`). `basis.value` is the ' +
      'number every threshold was compared with. `level` is the highest level whose threshold ' +
      'it meets, or null; `badges` every badge whose threshold it meets. Only what is held: ' +
      'never the levels above, the distance to them, or the badges not held. Nothing is ' +
      'granted by holding either (docs/24 Q-13). `status` is NO_RULE while no version exists ' +
      '(docs/24 Q-140), and NO_BASIS when the version is read on the participation score and ' +
      'no participation rule exists (Q-139). Own standing only: no parameter names another ' +
      'user, and no route lists who holds what (docs/24 Q-30).',
  })
  async myRecognition(@Query(zodPipe(myRecognitionQuerySchema)) _query: MyRecognitionQuery) {
    this.assertAccess();
    const result = await this.recognition.myRecognition();
    assertOwnRewardRows([result]);
    return toRecognitionView(result);
  }

  // ---- Levels-and-badges versions ------------------------------------------

  @Get('recognition-rules')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Levels-and-badges versions, newest first',
    description: 'Platform-wide. The first item is the version in force. Names no person.',
  })
  async listRecognitionRules() {
    this.assertAccess();
    const rows = await this.recognition.listRules();
    return { items: rows.map(toRecognitionRuleApiView) };
  }

  @Post('recognition-rules/preview')
  @HttpCode(200)
  @Roles(...RULE_ADMIN_ROLES)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Preview an author’s own recognition before submitting a version',
    description:
      'Uses the same body as creation. Set expectedCurrentVersion to the latest version or 0 ' +
      'when none exists. Both outcomes use the caller’s verified facts in the active organization ' +
      'at one asOf instant. No rule, approval, award or idempotency key is recorded.',
  })
  @ApiBody({ schema: rulePreviewApiSchema(createRecognitionRuleSchema, 'input') })
  @ApiOkResponse({
    schema: rulePreviewApiSchema(previewResponse, 'output'),
    description:
      'previewOnly is true. currentVersion identifies the version compared. current and proposed ' +
      'each include status, basis, level and badges as in me/recognition. NO_RULE means no ' +
      'current version. NO_BASIS means a participation rule is unavailable.',
  })
  @ApiBadRequestResponse({
    description: 'Invalid recognition terms or unexpected query parameters.',
  })
  @ApiConflictResponse({
    description: 'OPTIMISTIC_LOCK_FAILED if expectedCurrentVersion is stale.',
  })
  @ApiServiceUnavailableResponse({ description: 'The evidence could not be read.' })
  async previewRecognitionRule(
    @Body(canonicalBodyPipe(createRecognitionRuleSchema)) dto: CreateRecognitionRuleDto,
    @Query(zodPipe(myRecognitionQuerySchema)) _query: MyRecognitionQuery,
  ): Promise<RecognitionPreviewView> {
    this.assertAccess();
    const result = await this.recognition.previewRule(dto);
    assertOwnRewardRows([result]);
    return toRecognitionPreviewView(result);
  }

  @Post('recognition-rules')
  @HttpCode(201)
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({
    summary: 'Create the next levels-and-badges version',
    description:
      '`basis` — what every threshold is measured on — has no default: ADR-047 § 1 requires ' +
      'it explicit in the version. Levels are given lowest first, thresholds rising strictly; ' +
      'badges are named thresholds on the same basis, held while met. No threshold, name or ' +
      'badge has a default and none is seeded — the product document gives none (docs/24 ' +
      'Q-140). There is no benefit field (Q-13). In force from now for every organization; ' +
      'the previous version stays as the record and is never edited. Publishes ' +
      'RECOGNITION_RULE_CHANGED with the actor and the terms before and after. ' +
      '`expectedCurrentVersion` is the version being replaced (0 while none exists); if another ' +
      'version was created since, 409 OPTIMISTIC_LOCK_FAILED and nothing is written. Requires ' +
      'an `Idempotency-Key`: a retry returns the version the first request created, never ' +
      'another one.',
  })
  async createRecognitionRule(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(createRecognitionRuleSchema)) dto: CreateRecognitionRuleDto,
  ) {
    this.assertAccess();
    this.rewards.assertAwardsAvailable();
    const key = requireIdempotencyKey(idempotencyKey);

    return this.idempotency.run(
      RULE_ENDPOINT.recognition,
      key,
      dto,
      201,
      (answer) => this.recognition.createRule(dto, answer.map(toRecognitionRuleApiView)),
      ruleReplay((stored) => this.replays.recognition(key, dto, stored)),
    );
  }

  // ---- Participation rule versions -----------------------------------------

  @Get('participation-rules')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Participation rule versions, newest first',
    description: 'Platform-wide. The first item is the version in force.',
  })
  async listParticipationRules() {
    this.assertAccess();
    const rows = await this.participation.listRules();
    return { items: rows.map(toParticipationRuleApiView) };
  }

  @Post('participation-rules/preview')
  @HttpCode(200)
  @Roles(...RULE_ADMIN_ROLES)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Compare current and proposed participation scores for the rule author',
    description:
      'Use the creation body with expectedCurrentVersion set to the latest version or 0 ' +
      'when none exists. Both scores use the caller’s verified activity in the active ' +
      'organization. Each window excludes its start and includes the same asOf instant. ' +
      'No rule, approval, points or idempotency key is recorded.',
  })
  @ApiBody({ schema: rulePreviewApiSchema(createParticipationRuleSchema, 'input') })
  @ApiOkResponse({
    schema: rulePreviewApiSchema(participationPreviewSchema, 'output'),
    description:
      'Non-spendable scores with aggregate counts, caps and weights. NO_RULE means ' +
      'there is no current version. A score of zero means no qualifying activity.',
  })
  @ApiBadRequestResponse({
    description: 'Invalid participation terms or unexpected query parameters.',
  })
  @ApiConflictResponse({
    description: 'OPTIMISTIC_LOCK_FAILED if expectedCurrentVersion is stale.',
  })
  @ApiServiceUnavailableResponse({ description: 'The evidence could not be read.' })
  async previewParticipationRule(
    @Body(canonicalBodyPipe(createParticipationRuleSchema)) dto: CreateParticipationRuleDto,
    @Query(zodPipe(previewParticipationRuleQuerySchema)) _query: PreviewParticipationRuleQuery,
  ): Promise<ParticipationPreviewView> {
    this.assertAccess();
    const result = await this.participation.previewRule(dto);
    assertOwnRewardRows([result]);
    const response = participationPreviewSchema.safeParse({
      previewOnly: true,
      spendable: false,
      organizationId: result.organizationId,
      userId: result.userId,
      asOf: result.asOf.toISOString(),
      currentVersion: result.currentVersion,
      current: result.current
        ? participationScoreView(result.current)
        : { status: 'NO_RULE', score: null, window: null, breakdown: [] },
      proposed: participationScoreView(result.proposed),
    } satisfies ParticipationPreviewView);
    if (!response.success) throw RastaError.upstreamUnavailable(SERVICE_NAME);
    return response.data;
  }

  @Post('participation-rules')
  @HttpCode(201)
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({
    summary: 'Create the next participation rule version',
    description:
      'Which verified facts count toward ParticipationScore, the weight of each, at most how ' +
      'many per window, and the window in days. In force from now for every organization; the ' +
      'previous version stays as the record and is never edited. No number has a default — the ' +
      'product document gives none (docs/24 Q-139). Publishes PARTICIPATION_RULE_CHANGED with ' +
      'the actor and the terms before and after. Weights are positive: no penalties. ' +
      '`expectedCurrentVersion` is the version being replaced (0 while none exists); if another ' +
      'version was created since, 409 OPTIMISTIC_LOCK_FAILED and nothing is written. Requires ' +
      'an `Idempotency-Key`: a retry returns the version the first request created, never ' +
      'another one.',
  })
  async createParticipationRule(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(createParticipationRuleSchema)) dto: CreateParticipationRuleDto,
  ) {
    this.assertAccess();
    this.rewards.assertAwardsAvailable();
    const key = requireIdempotencyKey(idempotencyKey);

    return this.idempotency.run(
      RULE_ENDPOINT.participation,
      key,
      dto,
      201,
      (answer) => this.participation.createRule(dto, answer.map(toParticipationRuleApiView)),
      ruleReplay((stored) => this.replays.participation(key, dto, stored)),
    );
  }

  // ---- Rules ---------------------------------------------------------------

  @Get('rules')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Reward rules that could apply to this organization',
    description: 'Platform-wide rules and rules for the current organization.',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: [
        'items',
        'grantsAvailable',
        'purchasePostingAvailable',
        'purchaseTriggerAvailable',
        'orderRuleCreationAvailable',
      ],
      properties: {
        items: { type: 'array', items: { type: 'object' } },
        grantsAvailable: {
          type: 'boolean',
          description: 'Whether the legacy reward worker can issue grants.',
        },
        purchasePostingAvailable: {
          type: 'boolean',
          description:
            'Whether verified ORDER_COMPLETED events can post non-monetary points. An eligible order and an applicable active rule are still required.',
        },
        purchaseTriggerAvailable: {
          type: 'boolean',
          description:
            'Whether the rule schema supports ORDER_COMPLETED, independently of grant availability.',
        },
        orderRuleCreationAvailable: {
          type: 'boolean',
          description:
            'Whether the service accepts tenant-scoped inactive ORDER_COMPLETED points drafts. SYSTEM_ADMIN is still required.',
        },
      },
    },
  })
  async listRules(
    @Query(zodPipe(listRewardRulesQuerySchema)) query: ListRewardRulesQuery,
  ): Promise<{
    items: ReturnType<typeof toRewardRuleView>[];
    grantsAvailable: boolean;
    purchasePostingAvailable: boolean;
    purchaseTriggerAvailable: boolean;
    orderRuleCreationAvailable: boolean;
  }> {
    this.assertAccess();
    const rows = await this.rewards.listRules(query.triggerEvent);
    assertVisibleRewardRules(rows, query.triggerEvent);
    return {
      items: rows.map(toRewardRuleView),
      grantsAvailable: this.rewards.grantsAvailable,
      purchasePostingAvailable: this.rewards.purchasePostingAvailable,
      purchaseTriggerAvailable: this.rewards.purchaseTriggerAvailable,
      orderRuleCreationAvailable: this.rewards.orderRuleCreationAvailable,
    };
  }

  @Post('rules/preview')
  @HttpCode(200)
  @Roles(...RULE_ADMIN_ROLES)
  @RequirePlatformUserId()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Preview an inactive ORDER_COMPLETED points draft for the current organization',
    description:
      'Uses the creation validators. Supply periodCap and periodType together or omit both. ' +
      'Returns previewOnly=true and normalized terms in proposed. An omitted validFrom stays ' +
      'unset until creation. Submit proposed to POST /v1/rewards/rules with an Idempotency-Key. ' +
      'Preview stores no key or rule, grants no points and posts no journal or event.',
  })
  @ApiBody({ schema: rulePreviewApiSchema(purchaseDraftApi, 'input') })
  @ApiOkResponse({
    schema: rulePreviewApiSchema(purchaseDraftPreviewApi, 'output'),
    description: 'Normalized terms only. An omitted validFrom is determined at creation.',
  })
  @ApiBadRequestResponse({ description: 'Invalid reward terms or unexpected query parameters.' })
  @ApiForbiddenResponse({
    description: 'Requires a draft administrator, current organization and inactive points only.',
  })
  previewRule(
    @Body() raw: unknown,
    @Query(zodPipe(purchaseDraftPreviewQuery)) _query: z.infer<typeof purchaseDraftPreviewQuery>,
  ): PurchaseDraftPreview {
    this.assertAccess();
    return this.rewards.previewRule(parseRewardRule(raw));
  }

  @Post('rules')
  @HttpCode(201)
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({
    summary: 'Define a reward rule',
    description:
      'ORDER_COMPLETED requires the current organizationId, explicit INACTIVE status, ' +
      'POINTS and no creditPerPointMinor. It cannot be activated or grant rewards. ' +
      'Omit `creditPerPointMinor` — the expected case — and the rule grants points only and ' +
      'posts no ledger journal. Supply it and each grant becomes a real recorded platform ' +
      'expense, debited to reward expense and credited to the organization wallet, exactly as ' +
      'docs/10 § 10.4 describes. `periodCap` and `periodType` must be given together: a cap ' +
      'with no window is not a cap, and the cap is an anti-fraud control (docs/10 § 10.9). ' +
      'CASHBACK rules are refused while the feature flag is off — the product document ' +
      'conditions cashback on a regulatory review (docs/24 Q-07). `creditPerPointMinor` is ' +
      'answered as a decimal string in minor units, or null. Requires an `Idempotency-Key`: a ' +
      'retry returns the rule the first request created, never a second rule paying for the ' +
      'same fact again.',
  })
  async createRule(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() raw: unknown,
  ) {
    this.assertAccess();
    const purchase = z.object({ triggerEvent: z.literal(PURCHASE_TRIGGER) }).safeParse(raw).success;
    if (!purchase) this.rewards.assertAwardsAvailable();
    const key = requireIdempotencyKey(idempotencyKey);

    // Purchase drafts have no pre-v2 receipts.
    if (!purchase) {
      const legacyBody = () =>
        zodPipe(legacyCreateRewardRuleSchema).transform(
          canonicalPipe(legacyCreateRewardRuleSchema).transform(raw, { type: 'body' }),
          { type: 'body' },
        );
      const legacy = ruleReplay((stored) => this.replays.reward(key, legacyBody(), stored));
      const retained = await this.idempotency.replayLegacy(
        RULE_ENDPOINT.reward,
        key,
        legacyBody,
        legacy.mayReplay,
      );
      if (retained) return legacy.stored();
    }
    const dto = parseRewardRule(raw);
    this.rewards.assertRuleCreationAllowed(dto, key);

    return this.idempotency.run(
      RULE_ENDPOINT.reward,
      key,
      dto,
      201,
      (answer) => this.rewards.createRule(dto, answer.map(toRewardRuleView), key),
      {
        ...ruleReplay((stored) => this.replays.reward(key, dto, stored)),
        fingerprintVersion: REWARD_FINGERPRINT_VERSION,
      },
    );
  }

  @Patch('rules/:id')
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({
    summary: 'Correct the label or end date of an inactive purchase points draft',
    description:
      'While grants are disabled, a system administrator may patch only `label` and ' +
      '`validTo` on an inactive, non-monetary ORDER_COMPLETED points rule owned by the ' +
      'current organization. Status changes, backdating and reopening ended rules are ' +
      'forbidden. Economic terms are immutable. Every change publishes ' +
      '`REWARD_RULE_CHANGED` with the actor and the terms before and after. Answers the rule ' +
      'as POST does. Retry with the same Idempotency-Key to recover the original response.',
  })
  async updateRule(
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(canonicalBodyPipe(updateRewardRuleSchema)) dto: UpdateRewardRuleDto,
  ): Promise<RewardRuleApiView> {
    this.assertAccess();
    const key = requireIdempotencyKey(idempotencyKey);
    const scope = this.rewards.ruleUpdateScope(dto, key);
    return this.idempotency.run<RewardRuleApiView>(
      RULE_ENDPOINT.update,
      key,
      targeted(id, dto),
      200,
      (answer) => this.rewards.updateRule(id, dto, answer.map(toRewardRuleView), key),
      ruleReplay((stored) => this.replays.update(key, id, dto, stored, scope)),
    );
  }
}
