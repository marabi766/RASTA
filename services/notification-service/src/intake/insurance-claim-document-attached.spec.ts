import { parseProvinceProfile } from '@rasta/config';
import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';
import { insuranceClaimDocumentAttached } from '../../test/insurance-claim-opened';
import { emailTemplateForRule } from '../channels/email-templates';
import { renderInApp } from '../rules/render';
import {
  INSURANCE_CLAIM_DOCUMENT_ATTACHED_RULE as rule,
  rulesForProfile,
  SOURCE_TOPICS,
} from '../rules/rules';
import { decideIntake, PoisonEventError } from './intake';

const delivery = { topic: SOURCE_TOPICS.insurance, partition: 0 };
const event = insuranceClaimDocumentAttached('ORG_' + ulid());

describe('claim document attachment intake', () => {
  it('ignores attachments when insurance is disabled', () => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    expect(decideIntake(event, delivery, rules)).toEqual({ kind: 'IGNORED' });
  });

  it('keeps only the asset link and discloses no document, actor or amount', () => {
    const payload = { ...event.payload, fileName: 'private.pdf', claimedAmountMinor: '9876543210' };
    const result = decideIntake({ ...event, payload }, delivery);
    if (result.kind !== 'INTENT') throw new Error('Expected an attachment intent');
    const { intent } = result;
    expect(intent.contextData).toEqual({ assetId: event.payload.assetId });
    const notice = renderInApp(result.rule.template, intent.contextData);
    expect(notice).toEqual({
      title: 'پروندهٔ خسارت بیمه',
      body: 'مدرک تازه‌ای به پروندهٔ خسارت افزوده شد.',
      actionPath: `/assets/${event.payload.assetId}#insurance-claims`,
    });
    expectNotDisclosed(
      { notice, intent: { ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) } },
      [
        String(event.payload.documentId),
        String(event.payload.attachedBy),
        payload.fileName,
        payload.claimedAmountMinor,
      ],
      { input: payload },
    );
    expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
  });

  it('deduplicates the same attachment within a tenant and claim only', () => {
    const key = (source: typeof event, topic: string = delivery.topic): string => {
      const result = decideIntake(source, { ...delivery, topic });
      if (result.kind !== 'INTENT') throw new Error('Expected an attachment intent');
      return result.intent.dedupeKey;
    };
    const replay = {
      ...event,
      eventId: ulid(),
      streamSeq: 3,
      payload: { ...event.payload, attachedBy: 'SYSTEM' },
    };
    const first = key(event);
    expect(key(replay, delivery.topic + '.retry')).toBe(first);
    expect(key({ ...replay, payload: { ...event.payload, documentId: 'other|ref' } })).not.toBe(
      first,
    );
    const tenantId = 'ORG_' + ulid();
    expect(
      key({ ...replay, tenantId, payload: { ...event.payload, organizationId: tenantId } }),
    ).not.toBe(first);
    const claimId = 'CLM_' + ulid();
    expect(
      key({
        ...replay,
        aggregateId: claimId,
        streamKey: claimId,
        payload: { ...event.payload, claimId },
      }),
    ).not.toBe(first);
  });

  it.each([
    { tenantId: 'ORG_' + ulid() },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateType: 'InsurancePolicy' },
    { aggregateId: 'CLM_' + ulid() },
    { streamKey: 'CLM_' + ulid() },
    { streamSeq: undefined },
    { payload: { ...event.payload, claimId: 'CLM_' + ulid() } },
    { payload: { ...event.payload, assetId: 'invalid' } },
    { payload: { ...event.payload, documentId: undefined } },
    { payload: { ...event.payload, documentId: ' ' } },
    { payload: { ...event.payload, documentId: 'x'.repeat(65) } },
    { payload: { ...event.payload, documentId: 'ref\u202e' } },
    { payload: { ...event.payload, attachedBy: undefined } },
    { payload: { ...event.payload, attachedBy: ' ' } },
  ])('refuses mismatched provenance or malformed fields %#', (change) => {
    expect(() => decideIntake({ ...event, ...change }, delivery)).toThrow(PoisonEventError);
  });
});
