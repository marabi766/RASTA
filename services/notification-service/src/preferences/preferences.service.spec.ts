import { parseProvinceProfile } from '@rasta/config';
import { RastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import { INSURANCE_EXPIRING_RULE, rulesForProfile, type NotificationRule } from '../rules/rules';
import { PreferencesService } from './preferences.service';
import type { PreferencesRepository } from './preferences.repository';

/**
 * The refusal that answers Q-38, exercised at the layer that performs it.
 *
 * `precedence.spec.ts` proves `isOverridable` says *no* for a mandatory
 * channel. That is a different claim from the one this file makes: that the
 * service turns that *no* into `422 BUSINESS_RULE_VIOLATION` **and writes
 * nothing**. A version that computed the refusal correctly and then stored the
 * row anyway would pass every test in `precedence.spec.ts`, and the person who
 * set the preference would be told it was rejected while the database said
 * otherwise.
 *
 * ## Why this is a unit test and not an integration one
 *
 * **No rule the platform ships today is `MANDATORY`** — all three are
 * `ROUTINE` — so no HTTP request against the real service can reach this
 * branch, and `preferences-api.int-spec.ts` therefore cannot cover it. Q-38's
 * recorded answer is what makes that acceptable: it says the answer must be
 * changeable "بدون Migration، بدون تغییر دامنه", which is why
 * `mandatoryChannels` is a per-rule field rather than a constant. This suite
 * stands in for the first rule that sets it — the day account suspension or
 * membership revocation ships, the code below is already proven.
 *
 * The rule fixture is a copy of a real rule with its classification changed. It
 * is a test double for a rule shape, not a claim that such a notification
 * exists: inventing one would be inventing business fact, which AGENTS.md
 * forbids and which this service has no authority to do.
 */

const MANDATORY_RULE: NotificationRule = {
  ...INSURANCE_EXPIRING_RULE,
  ruleKey: 'test.mandatory',
  classification: 'MANDATORY',
  mandatoryChannels: ['IN_APP'],
};

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    correlationId: 'COR',
    requestId: 'REQ',
    roles: [],
    organizationIds: ['ORG_A'],
    authType: 'USER',
    startedAt: 0,
    userId: 'USR_1',
    organizationId: 'ORG_A',
    ...overrides,
  };
}

describe('PreferencesService — the refusal that answers Q-38', () => {
  let repository: { listOwn: jest.Mock; replaceOwn: jest.Mock };
  let service: PreferencesService;

  beforeEach(() => {
    repository = { listOwn: jest.fn().mockResolvedValue([]), replaceOwn: jest.fn() };
    service = new PreferencesService(
      repository as unknown as PreferencesRepository,
      new Map([[MANDATORY_RULE.eventName, MANDATORY_RULE]]),
    );
  });

  const replace = async (preferences: Parameters<PreferencesService['replaceOwn']>[0]) =>
    runWithContext(context(), () => service.replaceOwn(preferences));

  it('refuses to turn off a mandatory channel with 422, not a silent acceptance', async () => {
    await expect(
      replace([
        { scope: 'RULE', scopeKey: MANDATORY_RULE.ruleKey, channel: 'IN_APP', enabled: false },
      ]),
    ).rejects.toBeInstanceOf(RastaError);

    try {
      await replace([
        { scope: 'RULE', scopeKey: MANDATORY_RULE.ruleKey, channel: 'IN_APP', enabled: false },
      ]);
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as RastaError).code).toBe('BUSINESS_RULE_VIOLATION');
      expect((error as RastaError).status).toBe(422);
    }
  });

  it('writes nothing at all when one entry in the body is refused', async () => {
    await expect(
      replace([
        { scope: 'GLOBAL', scopeKey: null, channel: 'IN_APP', enabled: false },
        { scope: 'RULE', scopeKey: MANDATORY_RULE.ruleKey, channel: 'IN_APP', enabled: false },
      ]),
    ).rejects.toBeInstanceOf(RastaError);

    // The valid first entry must not have landed: a half-applied `PUT` leaves a
    // settings screen that disagrees with what the person submitted.
    expect(repository.replaceOwn).not.toHaveBeenCalled();
  });

  it('allows turning a mandatory channel back on — only the opt-out is refused', async () => {
    await replace([
      { scope: 'RULE', scopeKey: MANDATORY_RULE.ruleKey, channel: 'IN_APP', enabled: true },
    ]);

    expect(repository.replaceOwn).toHaveBeenCalledTimes(1);
  });

  it('allows a broad opt-out that a mandatory rule sits under', async () => {
    // Deliberate, and documented on `assertMayDisable`: a `CATEGORY` or
    // `GLOBAL` row covers rules that do not exist yet, and the ladder already
    // lets the platform policy win over it for the individual rules that need
    // it. Refusing the broad preference would take away a reasonable choice to
    // protect a narrow case the resolver protects anyway.
    await replace([
      { scope: 'CATEGORY', scopeKey: MANDATORY_RULE.category, channel: 'IN_APP', enabled: false },
    ]);

    expect(repository.replaceOwn).toHaveBeenCalledTimes(1);
  });

  it('is a 404, not a 422, for a rule key that names nothing', async () => {
    try {
      await replace([
        { scope: 'RULE', scopeKey: 'no.such.rule', channel: 'IN_APP', enabled: false },
      ]);
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as RastaError).code).toBe('NOT_FOUND');
    }
    expect(repository.replaceOwn).not.toHaveBeenCalled();
  });

  describe('an unrecognised key is not repeated into the log (S-09)', () => {
    // What a client may put where a rule key goes: a token pasted into a link.
    const PASTED = 'access_token=secret123';

    /** The refusal's message and `internalContext` — what the exception filter logs. */
    const refusalOf = async (call: () => Promise<unknown>): Promise<RastaError> => {
      const error = await runWithContext(context(), call).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(RastaError);
      return error as RastaError;
    };

    it('GET /v1/preferences/effective?ruleKey=…: 404, the key in neither message nor context', async () => {
      const error = await refusalOf(() =>
        service.effective({ ruleKey: PASTED, channel: 'IN_APP' }),
      );

      expect(error.code).toBe('NOT_FOUND');
      expect(error.internalContext).toEqual({ resourceType: 'NotificationRule' });
      expect(JSON.stringify([error.message, error.internalContext])).not.toContain('secret123');
    });

    it('a RULE-scoped opt-out in the body: the same', async () => {
      const error = await refusalOf(() =>
        service.replaceOwn([
          { scope: 'RULE', scopeKey: PASTED, channel: 'IN_APP', enabled: false },
        ]),
      );

      expect(error.code).toBe('NOT_FOUND');
      expect(error.internalContext).toEqual({ resourceType: 'NotificationRule' });
      expect(JSON.stringify([error.message, error.internalContext])).not.toContain('secret123');
    });
  });
});

describe('parts-only preferences', () => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
  );
  const repository = { listOwn: jest.fn().mockResolvedValue([]), replaceOwn: jest.fn() };
  const service = new PreferencesService(repository as unknown as PreferencesRepository, rules);

  it.each(['insurance.expiring', 'maintenance.due', 'unknown.rule'])(
    'rejects effective reads and both changes to %s before touching storage',
    async (ruleKey) => {
      await runWithContext(context(), async () => {
        await expect(service.effective({ ruleKey, channel: 'EMAIL' })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        for (const enabled of [true, false]) {
          await expect(
            service.replaceOwn([
              { scope: 'GLOBAL', channel: 'EMAIL', enabled: false },
              { scope: 'RULE', scopeKey: ruleKey, channel: 'EMAIL', enabled },
            ]),
          ).rejects.toMatchObject({
            code: 'NOT_FOUND',
            internalContext: { resourceType: 'NotificationRule' },
          });
        }
      });
      expect(repository.listOwn).not.toHaveBeenCalled();
      expect(repository.replaceOwn).not.toHaveBeenCalled();
    },
  );
});

const additionalReceipts = [
  'order.created-supplier',
  'order.funds-held-supplier',
  'order.confirmed-supplier',
  'order.failed-supplier',
  'order.cancelled-supplier',
  'order.disputed-supplier',
  'order.dispute-resolved-supplier',
  'order.fulfilled-supplier',
  'order.receipt-confirmed-supplier',
  'order.completed-supplier',
  'order.settlement-started-supplier',
  'order.settlement-failed-supplier',
  'return.requested-supplier',
  'return.rejected-supplier',
  'return.cancelled-supplier',
  'return.in-transit-supplier',
  'return.received-supplier',
  'return.inspected-supplier',
  'return.resolved-supplier',
  'settlement.completed-payee',
];
it.each(additionalReceipts)('keeps %s consent separate and in-app only', async (ruleKey) => {
  const primaryRuleKey = ruleKey.replace(/-(supplier|payee)$/, '');
  const repository = { listOwn: jest.fn().mockResolvedValue([]), replaceOwn: jest.fn() };
  const service = new PreferencesService(
    repository as unknown as PreferencesRepository,
    rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] })),
  );
  const optIn = { scope: 'RULE', scopeKey: ruleKey, channel: 'IN_APP', enabled: true } as const;
  await runWithContext(context(), async () => {
    const query = { ruleKey, channel: 'IN_APP' } as const;
    const primaryQuery = { ...query, ruleKey: primaryRuleKey };
    const primaryBefore = await service.effective(primaryQuery);
    await expect(service.effective(query)).resolves.toMatchObject({ enabled: false });
    await expect(service.replaceOwn([{ ...optIn, channel: 'EMAIL' }])).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(repository.replaceOwn).not.toHaveBeenCalled();
    repository.listOwn.mockResolvedValue([optIn]);
    await service.replaceOwn([optIn]);
    expect(repository.replaceOwn).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'ORG_A', userId: 'USR_1' }),
      [optIn],
      expect.arrayContaining([primaryRuleKey, ruleKey]),
    );
    await expect(service.effective(query)).resolves.toMatchObject({
      enabled: true,
      decidedBy: 'RULE',
    });
    await expect(service.effective(primaryQuery)).resolves.toEqual(primaryBefore);
  });
});

const paymentKeys = [
  'payment.failed',
  'payment.refund-unreconciled',
  'payment.refunded',
  'payment.refund-failed',
  'payment.capture-unreconciled',
  'payment.reconciliation-resolved',
  'payment.reconciliation-escalated',
];
describe.each(paymentKeys)('payment notice preferences for %s', (ruleKey) => {
  const optOut = { scope: 'RULE', scopeKey: ruleKey, channel: 'IN_APP', enabled: false } as const;
  function setup(module: string) {
    const repository = { listOwn: jest.fn().mockResolvedValue([]), replaceOwn: jest.fn() };
    const service = new PreferencesService(
      repository as unknown as PreferencesRepository,
      rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: [module] })),
    );
    return { repository, service };
  }

  it('defaults to in-app and honors the administrator’s own opt-out', async () => {
    const { repository, service } = setup('parts');
    await runWithContext(context(), async () => {
      const query = { ruleKey, channel: 'IN_APP' } as const;
      await expect(service.effective(query)).resolves.toMatchObject({
        enabled: true,
        overridable: true,
      });
      repository.listOwn.mockResolvedValue([optOut]);
      await service.replaceOwn([optOut]);
      expect(repository.replaceOwn).toHaveBeenCalledTimes(1);
      await expect(service.effective(query)).resolves.toMatchObject({
        enabled: false,
        decidedBy: 'RULE',
      });
    });
  });

  it.each([
    ['insurance', 'IN_APP'],
    ['parts', 'EMAIL'],
  ] as const)('rejects %s / %s before storage', async (module, channel) => {
    const { repository, service } = setup(module);
    await runWithContext(context(), async () => {
      await expect(service.effective({ ruleKey, channel })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(service.replaceOwn([{ ...optOut, channel }])).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });
    expect(repository.listOwn).not.toHaveBeenCalled();
    expect(repository.replaceOwn).not.toHaveBeenCalled();
  });
});
