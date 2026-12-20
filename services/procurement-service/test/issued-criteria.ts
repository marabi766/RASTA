import type { RfqCriterion } from '../src/generated/prisma';
import { criteriaDigest, type Criterion } from '../src/rfq/dto';

const criteria: Criterion[] = [
  { code: 'PRICE', label: 'قیمت', weightBp: 6000, scoringMethod: 'MANUAL_SCORE', maxScore: 100 },
  { code: 'ISO', label: 'کیفیت', weightBp: 4000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
];

export const issuedCriteria = {
  criteriaCount: criteria.length,
  criteriaDigest: criteriaDigest(criteria),
};

export function criterionRows({
  organizationId,
  id,
}: {
  organizationId: string;
  id: string;
}): RfqCriterion[] {
  return criteria.map((criterion, index) => ({
    ...criterion,
    organizationId,
    rfqId: id,
    position: index + 1,
  }));
}
