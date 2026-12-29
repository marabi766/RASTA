import { ulid } from 'ulid';
import { offerPublished } from '../../test/offer-published';
import { emailTemplateForRule } from '../channels/email-templates';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference, type PreferenceRow } from '../preferences/precedence';
import { renderInApp } from '../rules/render';
import {
  OFFER_PUBLISHED_RULE,
  OFFER_UPDATED_RULE,
  RULES_BY_EVENT,
  SOURCE_TOPICS,
} from '../rules/rules';
import { decideIntake, PoisonEventError } from './intake';

const delivery = { topic: SOURCE_TOPICS.marketplace, partition: 0 };
const source = offerPublished('ORG_' + ulid());

describe('seller offer receipts', () => {
  it('redacts commercial details and deduplicates per published version', () => {
    const first = decideIntake(source, delivery, RULES_BY_EVENT);
    const replay = decideIntake({ ...source, eventId: ulid() }, delivery, RULES_BY_EVENT);
    const next = decideIntake(
      { ...source, eventId: ulid(), streamSeq: 2, payload: { ...source.payload, version: 2 } },
      delivery,
      RULES_BY_EVENT,
    );
    if (first.kind !== 'INTENT' || replay.kind !== 'INTENT' || next.kind !== 'INTENT')
      throw new Error('expected intents');
    expect(first.intent.dedupeKey).toBe(replay.intent.dedupeKey);
    expect(first.intent.dedupeKey).not.toBe(next.intent.dedupeKey);
    expect(first.intent.organizationId).toBe(source.tenantId);
    expect(first.intent.contextData).toEqual({});
    expect(renderInApp(OFFER_PUBLISHED_RULE.template, first.intent.contextData).title).toContain(
      'منتشر',
    );
  });
  it('ignores drafts', () =>
    expect(
      decideIntake({ ...source, eventName: 'OFFER_DRAFTED' }, delivery, RULES_BY_EVENT).kind,
    ).toBe('IGNORED'));
  it.each([
    { tenantId: 'ORG_' + ulid() },
    { producer: 'other-service' },
    { streamKey: 'foreign' },
    { aggregateType: 'Order' },
    { streamSeq: undefined },
    { payload: { ...source.payload, unitPriceMinor: 123 } },
  ])('rejects invalid source %#', (change) => {
    expect(() => decideIntake({ ...source, ...change }, delivery, RULES_BY_EVENT)).toThrow(
      PoisonEventError,
    );
  });
  it.each([OFFER_PUBLISHED_RULE, OFFER_UPDATED_RULE])(
    '$ruleKey requires explicit in-app consent and respects narrower opt-outs',
    (rule) => {
      expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
      const eligible = (...rows: PreferenceRow[]): boolean =>
        resolvePreference(rows, rule, 'IN_APP', CHANNEL_DEFAULTS).enabled;
      const category: PreferenceRow = {
        scope: 'CATEGORY',
        scopeKey: 'SUPPLIERS',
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
    },
  );
});
