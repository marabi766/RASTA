import { ulid } from 'ulid';
import { insuranceClaimSettlementRecorded } from '../../test/insurance-claim-opened';
import { emailTemplateForRule } from '../channels/email-templates';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference, type PreferenceRow } from '../preferences/precedence';
import { renderInApp } from '../rules/render';
import { INSURANCE_CLAIM_SETTLEMENT_RECORDED_RULE as rule, SOURCE_TOPICS } from '../rules/rules';
import { decideIntake, PoisonEventError } from './intake';

const delivery = { topic: SOURCE_TOPICS.insurance, partition: 0 };
const event = insuranceClaimSettlementRecorded('ORG_' + ulid());

describe('recorded claim settlement intake', () => {
  it.each([{}, { approvedAmountMinor: null, settlementReference: null }])(
    'retains only the asset link and renders only the recorded status %#',
    (change) => {
      const payload = { ...event.payload, ...change };
      const result = decideIntake({ ...event, payload }, delivery);
      if (result.kind !== 'INTENT') throw new Error('Expected settlement intent');
      expect(result.intent).toMatchObject({
        organizationId: event.tenantId,
        subjectType: 'InsuranceClaim',
        subjectId: event.aggregateId,
        ruleKey: 'insurance.claim-settlement-recorded',
      });
      expect(result.intent.contextData).toEqual({ assetId: event.payload.assetId });
      expect(renderInApp(result.rule.template, result.intent.contextData)).toEqual({
        title: 'پروندهٔ خسارت بیمه',
        body: 'وضعیت تسویه در پروندهٔ خسارت ثبت شد.',
        actionPath: `/assets/${event.payload.assetId}#insurance-claims`,
      });
      expect(emailTemplateForRule(result.rule.ruleKey)).toBeUndefined();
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
  ])('refuses mismatched claim provenance %#', (change) => {
    expect(() => decideIntake({ ...event, ...change }, delivery)).toThrow(PoisonEventError);
  });

  it('refuses a settlement on another topic', () => {
    expect(() => decideIntake(event, { ...delivery, topic: SOURCE_TOPICS.economic })).toThrow(
      PoisonEventError,
    );
  });

  it.each([
    { assetId: 'AST-1/../foreign' },
    { approvedAmountMinor: 123 },
    { approvedAmountMinor: '9'.repeat(31) },
    { approvedAmountMinor: '10.5' },
    { settlementReference: 'private'.repeat(18) },
    { settlementReference: undefined },
    { settledAt: 'invalid' },
    { recordedBy: ' ' },
  ])('rejects malformed settlement %# without disclosing values', (change) => {
    const attempt = (): unknown =>
      decideIntake({ ...event, payload: { ...event.payload, ...change } }, delivery);
    expect(attempt).toThrow(PoisonEventError);
    expect(attempt).not.toThrow(/9876543210|9999999999|foreign|invalid|private|REF_|USR_/);
  });

  it('requires a claims or settlement opt-in and honours a settlement opt-out', () => {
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
    expect(eligible({ ...subscription, scopeKey: 'insurance.claim-decided' })).toBe(false);
    expect(eligible({ ...subscription, channel: 'EMAIL' })).toBe(false);
    expect(eligible(category)).toBe(true);
    expect(eligible(subscription)).toBe(true);
    expect(eligible(category, { ...subscription, enabled: false })).toBe(false);
  });
});
