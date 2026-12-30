import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { MAX_CONTENT_BYTES } from '@rasta/sealing';
import type { z } from 'zod';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { authoredFiles } = require('../../../../scripts/authored-source-inventory.cjs') as {
  authoredFiles: (
    dir: string,
    options?: { skip?: (name: string) => boolean; optional?: boolean },
  ) => string[];
};

import { largestQuotationBody } from '../../test/quotation-body';
import { cancelAggregationSchema, submitDemandSchema, withdrawDemandSchema } from '../demand/dto';
import { policyCommand, policyDraft, policyRejection } from '../policy/dto';
import { approvalRequestSchema } from '../purchase-order/approval-request';
import { approvalDetailSchema } from '../purchase-order/approver-inbox';
import { selectionSchema } from '../purchase-order/selection';
import {
  QUOTATION_BODY_MAX_BYTES,
  putQuotationSchema,
  withdrawQuotationSchema,
} from '../quotation/dto';
import { cancelRfqSchema, issueRfqSchema } from '../rfq/dto';
import { openQuotationsSchema } from '../rfq/opening.dto';
import { evaluateSchema, evaluationSchema } from '../rfq/qualification.dto';
import { recordAggregationSettingSchema } from '../setting/dto';
import { JSON_BODY_LIMIT_BYTES } from './body-parser';

/** The heaviest character for JSON: U+0001 is `\u0001`, six bytes for one character. */
const HEAVY = '\u0001';
const heavy = (length: number) => `x${HEAVY.repeat(length - 2)}x`;
const REASON = heavy(500);
/** The longest identifier `organizationIdSchema` takes: a seed id of 48 characters. */
const organizationId = (index: number) => `ORG-${String(index).padStart(48, '0')}`;
const MAX_INT32 = 2_147_483_647;
const MAX_STEPS = 20;
const MAX_LABEL = 200;
const MAX_JUSTIFICATION = 2_000;
const policyStep = (index: number) => ({
  authorityOrganizationId: organizationId(index + 1),
  role: 'ORGANIZATION_ADMIN',
  label: heavy(MAX_LABEL),
  minAmountMinor: (MAX_AMOUNT_MINOR - 1n).toString(),
  maxAmountMinor: MAX_AMOUNT_MINOR.toString(),
});
const selection = {
  expectedVersion: MAX_INT32,
  quotationId: 'QOT_01H00000000000000000000000',
  justification: heavy(MAX_JUSTIFICATION),
};
const unitPrice = MAX_AMOUNT_MINOR / BigInt(MAX_INT32);
// The detail echoes the reviewed selection. The inbox revalidates its justification
// with selectionSchema before comparing terms. The detail DTO alone only checks min(1).
const reviewedTerms = {
  organizationId: organizationId(0),
  rfqId: 'RFQ_01H00000000000000000000000',
  rfqVersion: selection.expectedVersion,
  quotationId: selection.quotationId,
  revision: Number.MAX_SAFE_INTEGER,
  supplierOrganizationId: organizationId(1),
  quantity: MAX_INT32,
  // The wire schema allows leading zeros up to 30 digits, unlike policy thresholds.
  unitPriceMinor: unitPrice.toString().padStart(30, '0'),
  amountMinor: (unitPrice * BigInt(MAX_INT32)).toString().padStart(30, '0'),
  matrixDigest: 'a'.repeat(64),
  rank: Number.MAX_SAFE_INTEGER,
  tied: false,
  justification: selection.justification,
};

/** Every command body at the bound of each of its fields, by the schema's name. */
const LARGEST: Record<
  string,
  { schema: z.ZodType; body: unknown; accepted: boolean; references?: number }
> = {
  policyDraft: {
    schema: policyDraft,
    body: {
      organizationId: organizationId(0),
      steps: Array.from({ length: MAX_STEPS }, (_, index) => policyStep(index)),
    },
    accepted: true,
  },
  policyCommand: {
    schema: policyCommand,
    body: { expectedVersion: MAX_INT32 },
    accepted: true,
    references: 3, // Submit, approve and retire all take the version-bound command.
  },
  policyRejection: {
    schema: policyRejection,
    body: { expectedVersion: MAX_INT32, reason: REASON },
    accepted: true,
  },
  selectionSchema: { schema: selectionSchema, body: selection, accepted: true },
  approvalRequestSchema: {
    schema: approvalRequestSchema,
    body: { ...selection, expectedRevision: Number.MAX_SAFE_INTEGER },
    accepted: true,
    references: 2, // Initial request and receipt lookup.
  },
  approvalDetailSchema: {
    schema: approvalDetailSchema,
    body: {
      approvalId: 'POA_01H00000000000000000000000',
      currentStepOrder: Number.MAX_SAFE_INTEGER,
      terms: reviewedTerms,
    },
    accepted: true,
  },
  submitDemandSchema: {
    schema: submitDemandSchema,
    body: {
      productId: `PRD_${'A'.repeat(26)}`,
      quantity: 2_147_483_647,
      note: heavy(500),
    },
    accepted: true,
  },
  withdrawDemandSchema: {
    schema: withdrawDemandSchema,
    body: { expectedVersion: Number.MAX_SAFE_INTEGER, reason: REASON },
    accepted: true,
  },
  cancelAggregationSchema: {
    schema: cancelAggregationSchema,
    body: { expectedVersion: Number.MAX_SAFE_INTEGER, reason: REASON },
    accepted: true,
  },
  recordAggregationSettingSchema: {
    schema: recordAggregationSettingSchema,
    body: {
      windowHours: 8760,
      minQuantity: 2_147_483_647,
      shortfallPolicy: 'EXTEND',
      expectedCurrentVersion: Number.MAX_SAFE_INTEGER,
    },
    accepted: true,
  },
  issueRfqSchema: {
    schema: issueRfqSchema,
    body: {
      expectedVersion: Number.MAX_SAFE_INTEGER,
      procurementNature: 'INQUIRY',
      quotationClosingAt: '2031-03-01T08:00:00.000Z',
      criteria: Array.from({ length: 50 }, (_, index) => ({
        code: `C${String(index).padStart(49, '0')}`,
        label: heavy(200),
        weightBp: 200,
        scoringMethod: 'MANUAL_SCORE',
        maxScore: 1_000_000,
      })),
      invitedSupplierOrganizationIds: Array.from({ length: 500 }, (_, i) => organizationId(i)),
    },
    accepted: true,
  },
  openQuotationsSchema: {
    schema: openQuotationsSchema,
    body: {
      expectedVersion: 2_147_483_647,
      proposal: {
        rfqId: 'RFQ_01H00000000000000000000000',
        version: 2_147_483_647,
        proposedBy: heavy(64),
        proposedAt: '2031-03-01T08:00:00.000Z',
        salt: 'bf9826f8-3159-406c-8110-929364f07f01',
        issuerHash: 'a'.repeat(64),
        subjectHash: 'b'.repeat(64),
        digest: ['hmac-v1', 'c'.repeat(32), 'a'.repeat(64), 'b'.repeat(64)].join(':'),
      },
    },
    accepted: true,
  },
  evaluateSchema: {
    schema: evaluateSchema,
    body: { expectedVersion: 2_147_483_647 },
    accepted: true,
  },
  evaluationSchema: {
    schema: evaluationSchema,
    body: {
      kind: 'SCORE',
      quotationId: 'QOT_01H00000000000000000000000',
      criterionCode: 'C'.repeat(50),
      scoreScaled: 100_000_000,
      expectedRevision: Number.MAX_SAFE_INTEGER,
    },
    accepted: true,
  },
  cancelRfqSchema: {
    schema: cancelRfqSchema,
    body: {
      expectedVersion: Number.MAX_SAFE_INTEGER,
      reasonCode: `A${'B'.repeat(63)}`,
      reason: REASON,
    },
    accepted: true,
  },
  // Within every field's bound, above the budget: the parser must let the schema say so. Persian:
  // heavier text can pass the parser's limit, which is the documented 413 (quotation.int-spec.ts).
  putQuotationSchema: {
    schema: putQuotationSchema,
    body: largestQuotationBody('ب'),
    accepted: false,
  },
  withdrawQuotationSchema: {
    schema: withdrawQuotationSchema,
    body: { expectedRevision: 2_147_483_647 },
    accepted: true,
  },
};

const sources = (directory: string): string[] =>
  authoredFiles(directory).filter(
    (path) => basename(path).endsWith('.ts') && !basename(path).endsWith('.spec.ts'),
  );

const SRC = join(__dirname, '..');

describe('the JSON parser limit against every command body (PR-605 r1 F1)', () => {
  it.each(Object.entries(LARGEST))('%s, at every field bound, fits it', (_, largest) => {
    const parsed = largest.schema.safeParse(largest.body);
    expect(parsed.success).toBe(largest.accepted);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.code)).toEqual(['too_big']);
    }
    expect(Buffer.byteLength(JSON.stringify(largest.body))).toBeLessThanOrEqual(
      JSON_BODY_LIMIT_BYTES,
    );
  });

  it('rejects policy inputs immediately beyond the tested bounds', () => {
    const steps = Array.from({ length: MAX_STEPS + 1 }, (_, index) => policyStep(index));
    expect(policyDraft.shape.steps.safeParse(steps).success).toBe(false);
    const step = policyDraft.shape.steps.element;
    expect(step.safeParse({ ...policyStep(0), label: heavy(MAX_LABEL + 1) }).success).toBe(false);
    expect(
      step.safeParse({ ...policyStep(0), maxAmountMinor: (MAX_AMOUNT_MINOR + 1n).toString() })
        .success,
    ).toBe(false);
    expect(policyCommand.safeParse({ expectedVersion: MAX_INT32 + 1 }).success).toBe(false);
    expect(policyRejection.shape.reason.safeParse(REASON + 'x').success).toBe(false);
  });

  it('rejects oversized selection, approval request and reviewed amount fields', () => {
    const oversized = { ...selection, justification: heavy(MAX_JUSTIFICATION + 1) };
    expect(selectionSchema.safeParse(oversized).success).toBe(false);
    expect(approvalRequestSchema.safeParse({ ...oversized, expectedRevision: 1 }).success).toBe(
      false,
    );
    expect(
      approvalRequestSchema.safeParse({
        ...selection,
        expectedRevision: Number.MAX_SAFE_INTEGER + 1,
      }).success,
    ).toBe(false);
    const terms = approvalDetailSchema.shape.terms;
    expect(terms.safeParse({ ...reviewedTerms, quantity: MAX_INT32 + 1 }).success).toBe(false);
    expect(
      terms.safeParse({ ...reviewedTerms, amountMinor: (MAX_AMOUNT_MINOR + 1n).toString() })
        .success,
    ).toBe(false);
  });

  it('is the gateway’s limit and the seal’s, and three budgets fit it', () => {
    const gateway = readFileSync(join(SRC, '../../api-gateway/src/main.ts'), 'utf8');
    expect(gateway).toContain("app.useBodyParser('json', { limit: '256kb' });");
    expect(JSON_BODY_LIMIT_BYTES).toBe(256 * 1024);
    expect(JSON_BODY_LIMIT_BYTES).toBe(MAX_CONTENT_BYTES);
    expect(3 * QUOTATION_BODY_MAX_BYTES).toBeLessThanOrEqual(JSON_BODY_LIMIT_BYTES);
  });

  it('covers every body a controller validates: a new command must be added above', () => {
    const named = sources(SRC)
      .filter((path) => path.endsWith('.controller.ts'))
      .flatMap((path) =>
        [...readFileSync(path, 'utf8').matchAll(/@Body\(zodPipe\((\w+)\)\)/g)].map(
          (match) => match[1]!,
        ),
      );
    const expected = Object.entries(LARGEST).flatMap(([name, { references = 1 }]) =>
      Array.from({ length: references }, () => name),
    );
    expect(named.sort()).toEqual(expected.sort());
  });

  it('is configured in one place, which main.ts and the harness call', () => {
    const parsers = sources(SRC).filter((path) =>
      readFileSync(path, 'utf8').includes('.useBodyParser('),
    );
    expect(parsers).toEqual([join(SRC, 'shared/body-parser.ts')]);
    for (const path of [join(SRC, 'main.ts'), join(SRC, '../test/api-helpers.ts')]) {
      const source = readFileSync(path, 'utf8');
      expect(source).toMatch(/^\s*useProcurementBodyParser\((app|created)\);$/m);
      expect(source).not.toContain('.useBodyParser(');
    }
  });
});
