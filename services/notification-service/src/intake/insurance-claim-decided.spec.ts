import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';
import { insuranceClaimDecided } from '../../test/insurance-claim-opened';
import { emailTemplateForRule } from '../channels/email-templates';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference, type PreferenceRow } from '../preferences/precedence';
import { RenderError, renderInApp } from '../rules/render';
import { INSURANCE_CLAIM_DECIDED_RULE as rule, SOURCE_TOPICS } from '../rules/rules';
import { decideIntake, PoisonEventError } from './intake';

const delivery = { topic: SOURCE_TOPICS.insurance, partition: 0 };
const source = insuranceClaimDecided('ORG_' + ulid(), 'APPROVED');

describe('claim decision intake', () => {
  it.each([
    ['APPROVED', 'درخواست خسارت تأیید شد.'],
    ['REJECTED', 'درخواست خسارت رد شد.'],
  ] as const)('renders only the %s outcome and protected asset link', (decision, label) => {
    const event = insuranceClaimDecided('ORG_' + ulid(), decision);
    const first = decideIntake(event, delivery);
    const replay = decideIntake({ ...event, eventId: ulid() }, delivery);
    if (first.kind !== 'INTENT' || replay.kind !== 'INTENT') throw new Error('expected intents');
    expect(first.intent.dedupeKey).toBe(replay.intent.dedupeKey);
    expect(first.intent).toMatchObject({
      organizationId: event.tenantId,
      subjectType: 'InsuranceClaim',
      subjectId: event.aggregateId,
      ruleKey: rule.ruleKey,
    });
    expect(first.intent.contextData).toEqual({ assetId: event.payload.assetId, decision });
    const notice = renderInApp(rule.template, first.intent.contextData);
    expect(notice.actionPath).toBe(`/assets/${event.payload.assetId}#insurance-claims`);
    expect(notice.body).toContain(label);
    expectNotDisclosed(
      notice,
      [
        event.payload.approvedAmountMinor,
        event.payload.notes,
        event.payload.decidedBy,
        event.payload.policyId,
        event.payload.claimId,
      ].filter((field): field is string => typeof field === 'string'),
      { input: event.payload },
    );
    expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
  });

  it('accepts an approval without an amount or notes', () => {
    const payload = { ...source.payload, approvedAmountMinor: null, notes: null };
    expect(decideIntake({ ...source, payload }, delivery).kind).toBe('INTENT');
  });

  it.each([
    { tenantId: 'ORG_' + ulid() },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateType: 'InsurancePolicy' },
    { aggregateId: 'CLM_' + ulid() },
    { streamKey: 'CLM_' + ulid() },
    { streamSeq: undefined },
  ])('refuses mismatched decision provenance %#', (change) => {
    expect(() => decideIntake({ ...source, ...change }, delivery)).toThrow(PoisonEventError);
  });

  it.each([
    { assetId: 'AST-1/../foreign' },
    { decision: 'PENDING' },
    { decision: 'REJECTED' },
    { decision: 'REJECTED', approvedAmountMinor: null, notes: null },
    { approvedAmountMinor: 123 },
    { approvedAmountMinor: '9'.repeat(31) },
    { decidedAt: 'invalid' },
    { decidedBy: '' },
  ])('refuses malformed decision %# without exposing payload values', (change) => {
    const attempt = (): unknown =>
      decideIntake({ ...source, payload: { ...source.payload, ...change } }, delivery);
    expect(attempt).toThrow(PoisonEventError);
    expect(attempt).not.toThrow(/9876543210|9999999999|foreign|invalid|private decision reason/);
  });

  it('refuses unrecognised stored outcome text', () => {
    expect(() =>
      renderInApp(rule.template, { assetId: String(source.payload.assetId), decision: 'private' }),
    ).toThrow(RenderError);
  });

  it('requires consent for decisions or claims and honours a decision opt-out', () => {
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
    expect(eligible({ ...subscription, scopeKey: 'insurance.claim-opened' })).toBe(false);
    expect(eligible({ ...subscription, channel: 'EMAIL' })).toBe(false);
    expect(eligible(category)).toBe(true);
    expect(eligible(subscription)).toBe(true);
    expect(eligible(category, { ...subscription, enabled: false })).toBe(false);
  });
});
