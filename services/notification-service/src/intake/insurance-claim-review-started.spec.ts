import { ulid } from 'ulid';
import { insuranceClaimReviewStarted } from '../../test/insurance-claim-opened';
import { emailTemplateForRule } from '../channels/email-templates';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference, type PreferenceRow } from '../preferences/precedence';
import { renderInApp } from '../rules/render';
import { INSURANCE_CLAIM_REVIEW_STARTED_RULE as rule, SOURCE_TOPICS } from '../rules/rules';
import { decideIntake, PoisonEventError } from './intake';

const delivery = { topic: SOURCE_TOPICS.insurance, partition: 0 };
const source = insuranceClaimReviewStarted('ORG_' + ulid());

describe('claim review start intake', () => {
  it('retains only the asset link and deduplicates retries by tenant and claim', () => {
    const payload = { ...source.payload, notes: 'private', claimedAmountMinor: '9876543210' };
    const first = decideIntake({ ...source, payload }, delivery);
    const retry = decideIntake(
      { ...source, eventId: ulid() },
      {
        ...delivery,
        topic: delivery.topic + '.retry',
      },
    );
    const tenantId = 'ORG_' + ulid();
    const other = decideIntake(
      {
        ...source,
        tenantId,
        payload: { ...source.payload, organizationId: tenantId },
      },
      delivery,
    );
    if (first.kind !== 'INTENT' || retry.kind !== 'INTENT' || other.kind !== 'INTENT')
      throw new Error('Expected review intents');
    expect(first.intent.dedupeKey).toBe(retry.intent.dedupeKey);
    expect(first.intent.dedupeKey).not.toBe(other.intent.dedupeKey);
    expect(first.intent).toMatchObject({
      organizationId: source.tenantId,
      subjectType: 'InsuranceClaim',
      subjectId: source.aggregateId,
      ruleKey: rule.ruleKey,
    });
    expect(first.intent.contextData).toEqual({ assetId: source.payload.assetId });
    expect(renderInApp(first.rule.template, first.intent.contextData)).toEqual({
      title: 'پروندهٔ خسارت بیمه',
      body: 'بررسی پروندهٔ خسارت آغاز شد.',
      actionPath: `/assets/${source.payload.assetId}#insurance-claims`,
    });
    expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
  });

  it.each([
    { tenantId: 'ORG_' + ulid() },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateType: 'InsurancePolicy' },
    { aggregateId: 'CLM_' + ulid() },
    { streamKey: 'CLM_' + ulid() },
    { streamSeq: undefined },
    { payload: { ...source.payload, claimId: 'CLM_' + ulid() } },
  ])('refuses mismatched claim identity or provenance %#', (change) => {
    expect(() => decideIntake({ ...source, ...change }, delivery)).toThrow(PoisonEventError);
  });

  it('refuses malformed claim IDs even when the stream and aggregate agree', () => {
    const claimId = 'invalid-claim';
    const payload = { ...source.payload, claimId };
    const attempt = (): unknown =>
      decideIntake({ ...source, aggregateId: claimId, streamKey: claimId, payload }, delivery);
    expect(attempt).toThrow(PoisonEventError);
    expect(attempt).not.toThrow(claimId);
  });

  it.each([
    { assetId: 'AST-1/../foreign' },
    { policyId: 'invalid' },
    { reviewedBy: undefined },
    { reviewedBy: '   ' },
    { reviewedBy: 123 },
  ])('rejects invalid review data %#', (change) => {
    const payload = { ...source.payload, ...change };
    expect(() => decideIntake({ ...source, payload }, delivery)).toThrow(PoisonEventError);
  });

  it('requires explicit in-app consent and respects a narrower opt-out', () => {
    const enabled = (...rows: PreferenceRow[]): boolean =>
      resolvePreference(rows, rule, 'IN_APP', CHANNEL_DEFAULTS).enabled;
    const category: PreferenceRow = {
      scope: 'CATEGORY',
      scopeKey: 'CLAIMS',
      channel: 'IN_APP',
      enabled: true,
    };
    const subscription: PreferenceRow = { ...category, scope: 'RULE', scopeKey: rule.ruleKey };
    expect(enabled()).toBe(false);
    expect(enabled({ ...category, scope: 'GLOBAL', scopeKey: null })).toBe(false);
    expect(enabled({ ...subscription, channel: 'EMAIL' })).toBe(false);
    expect(enabled(category)).toBe(true);
    expect(enabled(subscription)).toBe(true);
    expect(enabled(category, { ...subscription, enabled: false })).toBe(false);
  });
});
