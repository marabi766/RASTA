import { emailTemplateForRule } from '../channels/email-templates';
import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { resolveActor } from '../access/access';
import { type ActiveRules, type NotificationRule } from '../rules/rules';
import { CHANNEL_DEFAULTS } from './defaults';
import { isOverridable, resolvePreference, type Channel } from './precedence';
import { PreferencesRepository } from './preferences.repository';
import {
  clockToMinutes,
  minutesToClock,
  type EffectiveQuery,
  type PreferenceInput,
  type QuietHoursDto,
} from './preferences.dto';

/**
 * The preference API (ADR-054 § 5, NTF-003).
 *
 * Self-only, like the rest of this service's HTTP surface: the actor comes from
 * the verified token and no endpoint here can name a user or a tenant.
 *
 * ## The refusal is the interesting part
 *
 * Trying to turn off a channel that a `MANDATORY` rule delivers on is answered
 * `422 BUSINESS_RULE_VIOLATION`, not stored and quietly ignored. ADR-054 § 5
 * names the precedent, Q-07: *«یک قاعده که وجود دارد، `ACTIVE` است و کاری
 * نمی‌کند، کنترلی را ادعا می‌کند که ندارد.»* A settings screen showing "off"
 * while the notification still arrives is exactly that, and it is worse than a
 * refusal because the person believes they have acted.
 *
 * ## Why `effective` returns the winning layer
 *
 * Because a preference system nobody can inspect is a preference system nobody
 * believes. Somebody who turned something off and still receives it has to be
 * able to see whether their rule-level choice lost to a platform policy or
 * whether they never had one.
 */
export interface EffectivePreferenceView {
  readonly ruleKey: string;
  readonly channel: Channel;
  readonly enabled: boolean;
  /** Which rung decided: `MANDATORY_POLICY`, `RULE`, `CATEGORY`, `GLOBAL` or `CHANNEL_DEFAULT`. */
  readonly decidedBy: string;
  /** Whether the caller is allowed to change this at all. */
  readonly overridable: boolean;
}

export interface QuietHoursView {
  readonly quietHours: QuietHoursDto | null;
}

export interface PreferenceView {
  readonly scope: string;
  readonly scopeKey: string | null;
  readonly channel: Channel;
  readonly enabled: boolean;
}

@Injectable()
export class PreferencesService {
  private readonly rulesByKey: ReadonlyMap<string, NotificationRule>;
  private readonly activeRuleKeys: readonly string[];

  constructor(
    private readonly repository: PreferencesRepository,
    rules: ActiveRules,
  ) {
    this.rulesByKey = new Map(Array.from(rules.values(), (rule) => [rule.ruleKey, rule]));
    this.activeRuleKeys = [...this.rulesByKey.keys()];
  }

  /**
   * The caller's quiet window (NTF-004).
   *
   * Returned as `HH:MM` in the zone it was set in, which is how it was given.
   * Converting to the reader's zone would answer a question nobody asked and
   * make "the window I set" and "the window I see" two different strings.
   */
  async quietHours(): Promise<QuietHoursView> {
    const row = await this.repository.quietHours(resolveActor());
    return {
      quietHours: row
        ? {
            start: minutesToClock(row.startMinute),
            end: minutesToClock(row.endMinute),
            timezone: row.timezone,
          }
        : null,
    };
  }

  /**
   * Sets or clears it.
   *
   * No refusal here of the kind `replaceOwn` has, and that asymmetry is
   * deliberate: a quiet window never silences anything. It defers, and a
   * `CRITICAL` notification ignores it altogether, so there is no mandatory
   * policy for it to collide with.
   */
  async replaceQuietHours(window: QuietHoursDto | null): Promise<QuietHoursView> {
    const actor = resolveActor();
    await this.repository.replaceQuietHours(
      actor,
      window
        ? {
            startMinute: clockToMinutes(window.start),
            endMinute: clockToMinutes(window.end),
            timezone: window.timezone,
          }
        : null,
    );
    return { quietHours: window };
  }

  async listOwn(): Promise<{ preferences: PreferenceView[] }> {
    const actor = resolveActor();
    const rows = await this.repository.listOwn(actor, this.activeRuleKeys);
    return {
      preferences: rows.map((row) => ({
        scope: row.scope,
        scopeKey: row.scopeKey,
        channel: row.channel,
        enabled: row.enabled,
      })),
    };
  }

  /**
   * Replaces the caller's preferences, after refusing any the platform does
   * not allow.
   *
   * Every row is checked **before** anything is written, so a body with one bad
   * entry changes nothing. A partial application would leave the person with a
   * settings screen that disagrees with what they submitted and no way to tell
   * which half took.
   */
  async replaceOwn(
    preferences: readonly PreferenceInput[],
  ): Promise<{ preferences: PreferenceView[] }> {
    const actor = resolveActor();

    for (const preference of preferences) {
      if (preference.scope !== 'RULE') continue;
      const rule = this.requireActiveRule(preference.scopeKey, preference.channel);
      if (!preference.enabled && !isOverridable(rule, preference.channel)) {
        throw RastaError.businessRule(
          `${rule.ruleKey} is a mandatory notification and cannot be turned off on ${preference.channel}`,
          { rule: 'MANDATORY_NOTIFICATION', ruleKey: rule.ruleKey, channel: preference.channel },
        );
      }
    }

    await this.repository.replaceOwn(actor, preferences, this.activeRuleKeys);
    return this.listOwn();
  }

  async effective(query: EffectiveQuery): Promise<EffectivePreferenceView> {
    const actor = resolveActor();
    const rule = this.requireActiveRule(query.ruleKey, query.channel);
    const rows = await this.repository.listOwn(actor, this.activeRuleKeys);
    const decision = resolvePreference(rows, rule, query.channel, CHANNEL_DEFAULTS);

    return {
      ruleKey: rule.ruleKey,
      channel: query.channel,
      enabled: decision.enabled,
      decidedBy: decision.layer,
      overridable: isOverridable(rule, query.channel),
    };
  }

  private requireActiveRule(key: string | null | undefined, channel: Channel): NotificationRule {
    const rule = key ? this.rulesByKey.get(key) : undefined;
    // Keep paused and unknown keys indistinguishable and out of logs (S-09).
    // Never advertise an email setting for a notice that cannot be sent.
    if (!rule || (channel === 'EMAIL' && !emailTemplateForRule(rule.ruleKey))) {
      throw RastaError.notFound('NotificationRule');
    }
    return rule;
  }
}
