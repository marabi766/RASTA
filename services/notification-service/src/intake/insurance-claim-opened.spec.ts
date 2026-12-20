import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';
import { insuranceClaimOpened } from '../../test/insurance-claim-opened';
import { emailTemplateForRule } from '../channels/email-templates';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference, type PreferenceRow } from '../preferences/precedence';
import { renderInApp } from '../rules/render';
import { INSURANCE_CLAIM_OPENED_RULE as rule, SOURCE_TOPICS } from '../rules/rules';
import { decideIntake, PoisonEventError } from './intake';

const delivery = { topic: SOURCE_TOPICS.insurance, partition: 0 };
const source = insuranceClaimOpened('ORG_' + ulid());

describe('claim review intake', () => {
  it.each([null, source.payload.claimedAmountMinor])(
    'keeps only the asset link for a valid claim %#',
    (claimedAmountMinor) => {
      const event = {
        ...source,
        payload: { ...source.payload, claimedAmountMinor, notes: 'private' },
      };
      const first = decideIntake(event, delivery);
      const replay = decideIntake({ ...event, eventId: ulid() }, delivery);
      if (first.kind !== 'INTENT' || replay.kind !== 'INTENT') throw new Error('expected intents');
      expect(first.intent.dedupeKey).toBe(replay.intent.dedupeKey);
      expect(first.intent).toMatchObject({
        organizationId: source.tenantId,
        subjectType: 'InsuranceClaim',
        subjectId: source.aggregateId,
      });
      expect(first.intent.contextData).toEqual({ assetId: source.payload.assetId });
      const notice = renderInApp(rule.template, first.intent.contextData);
      expect(notice.actionPath).toBe(`/assets/${source.payload.assetId}#insurance-claims`);
      expect(notice.title).toContain('خسارت');
      expectNotDisclosed(
        notice,
        [
          ...(typeof claimedAmountMinor === 'string' ? [claimedAmountMinor] : []),
          String(source.payload.policyId),
          String(source.payload.claimId),
          event.payload.notes,
        ],
        { input: event.payload },
      );
      expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
    },
  );

  it.each([
    { tenantId: 'ORG_' + ulid() },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateType: 'InsurancePolicy' },
    { aggregateId: 'CLM_' + ulid() },
    { streamKey: 'CLM_' + ulid() },
    { streamSeq: undefined },
  ])('refuses a mismatched source %#', (change) => {
    expect(() => decideIntake({ ...source, ...change }, delivery)).toThrow(PoisonEventError);
  });

  it('refuses a different topic', () => {
    expect(() => decideIntake(source, { ...delivery, topic: SOURCE_TOPICS.maintenance })).toThrow(
      PoisonEventError,
    );
  });

  it.each([
    { assetId: 'AST-1/../foreign' },
    { policyId: 'invalid' },
    { claimId: 'invalid' },
    { incidentAt: 'invalid' },
    { claimedAmountMinor: 123 },
    { claimedAmountMinor: '-1' },
    { claimedAmountMinor: '9'.repeat(31) },
    { claimedAmountMinor: undefined },
  ])('refuses malformed payload %# without disclosing fields', (change) => {
    const attempt = (): unknown =>
      decideIntake({ ...source, payload: { ...source.payload, ...change } }, delivery);
    expect(attempt).toThrow(PoisonEventError);
    expect(attempt).not.toThrow(/9876543210|9999999999|foreign|invalid/);
  });

  it('requires explicit in-app consent to claims and respects narrower opt-outs', () => {
    const eligible = (...rows: PreferenceRow[]): boolean =>
      resolvePreference(rows, rule, 'IN_APP', CHANNEL_DEFAULTS).enabled;
    const category: PreferenceRow = {
      scope: 'CATEGORY',
      scopeKey: 'CLAIMS',
      channel: 'IN_APP',
      enabled: true,
    };
    const subscription: PreferenceRow = { ...category, scope: 'RULE', scopeKey: rule.ruleKey };
    expect(eligible()).toBe(false);
    expect(eligible({ ...category, scope: 'GLOBAL', scopeKey: null })).toBe(false);
    expect(eligible({ ...category, scopeKey: 'EXPIRY' })).toBe(false);
    expect(eligible({ ...subscription, channel: 'EMAIL' })).toBe(false);
    expect(eligible(category)).toBe(true);
    expect(eligible(subscription)).toBe(true);
    expect(eligible(category, { ...subscription, enabled: false })).toBe(false);
  });
});
