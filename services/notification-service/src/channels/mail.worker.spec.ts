import { MailWorker, MAIL_ERROR_CLASSES } from './mail.worker';
import { localMinuteOfDay, MINUTES_PER_DAY, type QuietWindow } from './quiet-hours';
import {
  LeaseLostError,
  NotificationRepository,
  type SendableDelivery,
} from '../notification/notification.repository';
import type { EventPublisher } from '../events/publisher';
import type { MailChannel, MailSendResult } from './mail.channel.port';
import { INSURANCE_EXPIRING_EMAIL } from './email-templates';
import type { EmailTemplate } from './email-render';
import { templateReader, type TemplateReader } from './template.reader';
import type { PrismaService } from '../prisma/prisma.service';
import type { ScrubbedLogger } from '../logging/scrub';

/**
 * The send path, exercised without a mail server.
 *
 * What is proved here is the decisions this repository makes: which failures
 * are worth another attempt, when a delivery is finally dead, what is
 * published and — as much as it matters — what is *not*. Whether a message
 * arrives is proved against a real Mailpit in `test/email-delivery.int-spec.ts`;
 * a stubbed server would only prove the stub was called.
 */

const TEMPLATE: EmailTemplate = {
  key: 'insurance.expiring.email',
  version: 1,
  locale: 'fa-IR',
  subject: 'بیمهٔ {{assetId}}',
  body: 'دستگاه {{assetId}} تا {{daysRemaining}} روز دیگر.',
  variables: [
    { name: 'assetId', format: 'TEXT' },
    { name: 'daysRemaining', format: 'NUMBER' },
  ],
};

function delivery(overrides: Partial<SendableDelivery> = {}): SendableDelivery {
  return {
    id: 'NTD_1',
    organizationId: 'ORG_A',
    userId: 'USR_1',
    intentId: 'NTI_1',
    templateKey: TEMPLATE.key,
    templateVersion: 1,
    attemptCount: 0,
    maxAttempts: 6,
    claimToken: 'token-1',
    email: 'someone@example.invalid',
    locale: 'fa-IR',
    timezone: 'Asia/Tehran',
    severity: 'WARNING',
    ruleKey: 'insurance.expiring',
    contextData: { assetId: 'AST_1', daysRemaining: 7 },
    correlationId: 'COR_1',
    ...overrides,
  };
}

type Settled = Parameters<NotificationRepository['settleAttempt']>[0];

/**
 * A quiet window that holds the moment the test runs: an hour either side of
 * the local minute now. Not 00:00–23:59: the window is half-open, so that one
 * left the minute 23:59 outside, and the suite failed every night at 23:59
 * Tehran time (CI, 2026-10-03 20:29 UTC).
 */
function quietAroundNow(timezone: string): QuietWindow {
  const minute = localMinuteOfDay(new Date(), timezone);
  return {
    startMinute: (minute - 60 + MINUTES_PER_DAY) % MINUTES_PER_DAY,
    endMinute: (minute + 60) % MINUTES_PER_DAY,
    timezone,
  };
}

function fakeRepository(options: { quiet?: boolean; leaseLost?: boolean } = {}) {
  const settled: Settled[] = [];
  const released: { at: Date }[] = [];
  const published: { eventName: string; payload: Record<string, unknown> }[] = [];

  const publisher = {
    enqueue: jest.fn(async (_tx: unknown, input: { eventName: string; payload: unknown }) => {
      published.push({
        eventName: input.eventName,
        payload: input.payload as Record<string, unknown>,
      });
      return 'OBX_1';
    }),
  } as unknown as EventPublisher;

  const repository = {
    claimSendable: jest.fn(async () => []),
    renewMailClaim: jest.fn(async () => true),
    quietWindowFor: jest.fn(async () => (options.quiet ? quietAroundNow('Asia/Tehran') : null)),
    releaseUntil: jest.fn(async (_d: unknown, at: Date) => {
      released.push({ at });
      return true;
    }),
    settleAttempt: jest.fn(async (input: Settled) => {
      settled.push(input);
      if (options.leaseLost) throw new LeaseLostError(input.delivery.id);
      // The real one runs `publish` inside its transaction; the fake runs it
      // in the same order so an event the worker never passes stays absent.
      if (input.publish) await input.publish({} as never);
      if (input.outcome === 'SUCCESS') return 'SENT' as const;
      if (input.outcome === 'PERMANENT_FAILURE') return 'FAILED' as const;
      return input.delivery.attemptCount + 1 >= input.delivery.maxAttempts
        ? ('DEAD' as const)
        : ('RETRY' as const);
    }),
  } as unknown as NotificationRepository;

  return { repository, publisher, settled, released, published };
}

function fakeMail(result: Partial<MailSendResult>) {
  const sent: { to: string; subject: string }[] = [];
  const channel = {
    send: jest.fn(async (message: { to: string; subject: string }) => {
      sent.push({ to: message.to, subject: message.subject });
      return {
        outcome: 'SENT',
        channel: 'smtp',
        providerMessageId: null,
        failureReason: null,
        attemptedAt: new Date(),
        ...result,
      } as MailSendResult;
    }),
    health: jest.fn(),
  } as unknown as MailChannel;
  return { channel, sent };
}

const silent = (): ScrubbedLogger =>
  ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }) as unknown as ScrubbedLogger;

const options = {
  pollIntervalMs: 1_000,
  batchSize: 10,
  leaseSeconds: 120,
  processingBudgetMs: 1_000,
  backoffMaxSeconds: 600,
  owner: 'test',
};

function worker(
  repo: ReturnType<typeof fakeRepository>,
  mail: ReturnType<typeof fakeMail>,
  readTemplate: TemplateReader = async () => TEMPLATE,
): MailWorker {
  return new MailWorker(
    repo.repository,
    mail.channel,
    repo.publisher,
    readTemplate,
    options,
    silent(),
  );
}

describe('a message that is accepted', () => {
  it('records one successful attempt and announces it', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'SENT' });

    await worker(repo, mail).sendOne(delivery());

    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe('someone@example.invalid');
    expect(repo.settled[0]!.outcome).toBe('SUCCESS');
    expect(repo.settled[0]!.nextAttemptAt).toBeNull();

    expect(repo.published).toHaveLength(1);
    expect(repo.published[0]!.eventName).toBe('NOTIFICATION_SENT');
    expect(repo.published[0]!.payload.renderedHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('puts no address and no message text in the event', async () => {
    // `docs/07` § 7.3 — carry an identifier, not personal data. The event log
    // is read by every service that subscribes; a subject line in it spreads a
    // tenant's operational detail further than any consumer needs.
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'SENT' });

    await worker(repo, mail).sendOne(delivery());

    const serialised = JSON.stringify(repo.published[0]!.payload);
    expect(serialised).not.toContain('example.invalid');
    expect(serialised).not.toContain('بیمهٔ');
    expect(serialised).not.toContain('AST_1');
  });
});

describe('settlement after SMTP acceptance', () => {
  function fixture() {
    const repo = fakeRepository();
    const mail = fakeMail({});
    const logger = { ...silent(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const current = new MailWorker(
      repo.repository,
      mail.channel,
      repo.publisher,
      async () => TEMPLATE,
      options,
      logger,
    );
    const settle = jest.mocked(repo.repository.settleAttempt);
    return { current, repo, mail, logger, settle };
  }

  it('repairs a rolled-back success with the same fenced evidence and one SMTP call', async () => {
    const { current, repo, mail, logger, settle } = fixture();
    const claimed = delivery({ attemptCount: 5, maxAttempts: 6 });
    settle.mockRejectedValueOnce(new Error('private database detail'));

    await current.sendOne(claimed);

    expect(mail.sent).toHaveLength(1);
    expect(settle).toHaveBeenCalledTimes(2);
    const first = settle.mock.calls[0]![0];
    expect(settle.mock.calls[1]![0]).toEqual(first);
    expect(first).toMatchObject({
      delivery: claimed,
      outcome: 'SUCCESS',
      nextAttemptAt: null,
      renderedHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(repo.released).toHaveLength(0);
    expect(repo.published).toEqual([
      {
        eventName: 'NOTIFICATION_SENT',
        payload: expect.objectContaining({
          organizationId: claimed.organizationId,
          deliveryId: claimed.id,
          attemptNo: 6,
          occurredAt: first.finishedAt.toISOString(),
          renderedHash: first.renderedHash,
        }),
      },
    ]);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private database detail');
  });

  it('keeps a lost commit acknowledgement unconfirmed when the fence refuses replay', async () => {
    const { current, repo, mail, logger, settle } = fixture();
    const claimed = delivery();
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });
    const create = jest.fn(async ({ data }: { data: unknown }) => data);
    const tx = { notificationDelivery: { updateMany }, deliveryAttempt: { create } };
    const transaction = async (work: (client: typeof tx) => Promise<unknown>): Promise<never> => {
      await work(tx);
      throw new Error('private database detail');
    };
    const repository = new NotificationRepository({ transaction } as unknown as PrismaService);
    settle.mockImplementation((input) => repository.settleAttempt(input));

    await expect(current.sendOne(claimed)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Delivery NTD_1 accepted by SMTP; settlement UNCONFIRMED',
    });

    expect(updateMany).toHaveBeenCalledTimes(2);
    for (const [query] of updateMany.mock.calls) {
      expect(query).toEqual({
        where: {
          id: claimed.id,
          organizationId: claimed.organizationId,
          claimToken: claimed.claimToken,
          status: 'SENDING',
        },
        data: expect.objectContaining({ status: 'SENT', claimToken: null }),
      });
    }
    expect(create).toHaveBeenCalledTimes(1);
    expect(repo.published).toHaveLength(1);
    expect(repo.released).toHaveLength(0);
    expect(mail.sent).toHaveLength(1);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('bounds a persistent outage and exposes no database detail or success', async () => {
    const { current, repo, mail, logger, settle } = fixture();
    settle.mockRejectedValue(new Error('private database detail'));

    await expect(current.sendOne(delivery())).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Delivery NTD_1 accepted by SMTP; settlement UNCONFIRMED',
    });

    expect(settle).toHaveBeenCalledTimes(2);
    expect(mail.sent).toHaveLength(1);
    expect(repo.released).toHaveLength(0);
    expect(repo.published).toHaveLength(0);
    expect(logger.info).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private database detail');
  });
});

describe('which failures are worth another attempt', () => {
  it('schedules a retry on a transient failure and announces nothing', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'TRANSIENT_FAILURE', failureReason: 'CONNECTION_FAILED' });
    const started = Date.now();

    await worker(repo, mail).sendOne(delivery({ attemptCount: 0 }));

    expect(repo.settled[0]!.outcome).toBe('TRANSIENT_FAILURE');
    expect(repo.settled[0]!.errorClass).toBe('CONNECTION_FAILED');
    // First rung of the ladder is 1s, jittered to [0.5s, 1s].
    const wait = (repo.settled[0]!.nextAttemptAt as Date).getTime() - started;
    expect(wait).toBeGreaterThanOrEqual(500 - 50);
    expect(wait).toBeLessThanOrEqual(1_000 + 50);
    // A server that is briefly away must not fill the audit log with events
    // about a message that arrives five minutes later.
    expect(repo.published).toHaveLength(0);
  });

  it('climbs the ladder with the attempts', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'TRANSIENT_FAILURE', failureReason: 'TIMEOUT' });
    const started = Date.now();

    // Three attempts already spent → the fourth wait is the 2m rung.
    await worker(repo, mail).sendOne(delivery({ attemptCount: 3 }));

    const wait = (repo.settled[0]!.nextAttemptAt as Date).getTime() - started;
    expect(wait).toBeGreaterThanOrEqual(60_000 - 50);
    expect(wait).toBeLessThanOrEqual(120_000 + 50);
  });

  it('stops at the end of the ladder and says so once', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'TRANSIENT_FAILURE', failureReason: 'RATE_LIMITED' });

    // Five attempts spent, six allowed: this is the last one.
    await worker(repo, mail).sendOne(delivery({ attemptCount: 5 }));

    expect(repo.settled[0]!.nextAttemptAt).toBeNull();
    expect(repo.published).toHaveLength(1);
    expect(repo.published[0]!.eventName).toBe('NOTIFICATION_FAILED');
    expect(repo.published[0]!.payload.finalStatus).toBe('DEAD');
    expect(repo.published[0]!.payload.attempts).toBe(6);
    expect(repo.published[0]!.payload.errorClass).toBe('RATE_LIMITED');
  });

  it('gives up immediately on a permanent refusal', async () => {
    // 5xx is "not ever". Re-sending turns one rejected message into six, and
    // a mailbox that does not exist will not exist in ten minutes.
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'PERMANENT_FAILURE', failureReason: 'RECIPIENT_REJECTED' });

    await worker(repo, mail).sendOne(delivery({ attemptCount: 0 }));

    expect(repo.settled[0]!.outcome).toBe('PERMANENT_FAILURE');
    expect(repo.settled[0]!.nextAttemptAt).toBeNull();
    expect(repo.published[0]!.payload.finalStatus).toBe('FAILED');
    expect(repo.published[0]!.payload.attempts).toBe(1);
  });
});

describe('template lookup outages', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['primary', 'fallback'])(
    'defers a %s read failure without spending the last attempt, then sends once',
    async (lookup) => {
      jest.useFakeTimers();
      const repo = fakeRepository();
      const mail = fakeMail({ outcome: 'SENT' });
      const claimed = delivery({ locale: 'en-US', attemptCount: 5, maxAttempts: 6 });
      const locales = lookup === 'primary' ? [claimed.locale] : [claimed.locale, TEMPLATE.locale];
      const read = jest.fn<ReturnType<TemplateReader>, Parameters<TemplateReader>>();
      if (lookup === 'fallback') read.mockResolvedValueOnce(null);
      read.mockRejectedValueOnce(new Error('database unavailable'));
      if (lookup === 'fallback') read.mockResolvedValueOnce(null);
      read.mockResolvedValueOnce(
        lookup === 'primary' ? { ...TEMPLATE, locale: claimed.locale } : TEMPLATE,
      );
      const current = worker(repo, mail, read);
      const reads = locales.map((locale) => [claimed.templateKey, claimed.templateVersion, locale]);

      await current.sendOne(claimed);

      expect(read.mock.calls).toEqual(reads);
      expect(mail.sent).toHaveLength(0);
      expect(repo.settled).toHaveLength(0);
      expect(repo.published).toHaveLength(0);
      expect(repo.released).toHaveLength(1);
      const retryAt = repo.released[0]!.at;
      expect(repo.repository.releaseUntil).toHaveBeenCalledWith(claimed, retryAt, null);
      expect(retryAt.getTime()).toBeGreaterThan(Date.now());
      expect(retryAt.getTime() - Date.now()).toBeLessThanOrEqual(options.backoffMaxSeconds * 1000);

      jest.setSystemTime(retryAt);
      await current.sendOne({ ...claimed, claimToken: 'token-reclaimed' });

      expect(read.mock.calls).toEqual([...reads, ...reads]);
      expect(repo.released).toHaveLength(1);
      expect(mail.sent).toHaveLength(1);
      expect(repo.settled).toMatchObject([{ outcome: 'SUCCESS', nextAttemptAt: null }]);
      expect(repo.published).toMatchObject([
        {
          eventName: 'NOTIFICATION_SENT',
          payload: { deliveryId: claimed.id, organizationId: claimed.organizationId, attemptNo: 6 },
        },
      ]);
    },
  );

  it('leaves a lost lease alone and keeps the database error out of logs', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'SENT' });
    const logger = { ...silent(), warn: jest.fn(), error: jest.fn() };
    const read = async (): Promise<never> => {
      throw new Error('private database detail');
    };
    jest.mocked(repo.repository.releaseUntil).mockResolvedValueOnce(false);
    const current = new MailWorker(
      repo.repository,
      mail.channel,
      repo.publisher,
      read,
      options,
      logger,
    );

    await current.sendOne(delivery());

    expect(repo.repository.releaseUntil).toHaveBeenCalledTimes(1);
    expect(mail.sent).toHaveLength(0);
    expect(repo.settled).toHaveLength(0);
    expect(repo.published).toHaveLength(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('lease lost'));
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private database detail');
  });
});

describe('what is refused before a socket is opened', () => {
  it('fails permanently when the template cannot render', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'SENT' });

    // `daysRemaining` is declared and absent: a blank would travel to a person.
    await worker(repo, mail).sendOne(delivery({ contextData: { assetId: 'AST_1' } }));

    expect(mail.sent).toHaveLength(0);
    expect(repo.settled[0]!.outcome).toBe('PERMANENT_FAILURE');
    expect(repo.settled[0]!.errorClass).toBe(MAIL_ERROR_CLASSES.RENDER_FAILED);
  });

  it.each([
    { locale: 'en-US', expected: ['en-US', TEMPLATE.locale] },
    { locale: TEMPLATE.locale, expected: [TEMPLATE.locale] },
  ])(
    'fails permanently when no published version exists for $locale',
    async ({ locale, expected }) => {
      const repo = fakeRepository();
      const mail = fakeMail({ outcome: 'SENT' });

      const read = jest.fn(async () => null);
      await worker(repo, mail, read).sendOne(delivery({ locale }));

      expect(read.mock.calls).toEqual(
        expected.map((value) => [TEMPLATE.key, TEMPLATE.version, value]),
      );
      expect(mail.sent).toHaveLength(0);
      expect(repo.released).toHaveLength(0);
      expect(repo.settled).toMatchObject([
        {
          outcome: 'PERMANENT_FAILURE',
          errorClass: MAIL_ERROR_CLASSES.TEMPLATE_MISSING,
          nextAttemptAt: null,
        },
      ]);
      expect(repo.published).toMatchObject([
        { eventName: 'NOTIFICATION_FAILED', payload: { finalStatus: 'FAILED' } },
      ]);
    },
  );

  it('redacts malformed stored variables at the template reader boundary', async () => {
    const read = templateReader({
      client: {
        notificationTemplateVersion: {
          findUnique: async () => ({
            subjectTemplate: 'private subject',
            bodyTemplate: 'private body',
            requiredVariables: [{ name: 'sensitive-name', format: 'private-value' }],
          }),
        },
      },
    } as unknown as PrismaService);
    await expect(read(TEMPLATE.key, TEMPLATE.version, TEMPLATE.locale)).rejects.toMatchObject({
      name: 'EmailRenderError',
      reason: 'INVALID_VARIABLES',
      detail: 'invalid variable definitions',
      message: 'Template ' + TEMPLATE.key + ': INVALID_VARIABLES (invalid variable definitions)',
    });
  });

  it('rejects malformed stored variables permanently without trying another locale', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'SENT' });
    const findUnique = jest.fn(async () => ({
      subjectTemplate: TEMPLATE.subject,
      bodyTemplate: TEMPLATE.body,
      requiredVariables: [{ name: 'assetId', format: 'INVALID' }],
    }));
    const read = templateReader({
      client: { notificationTemplateVersion: { findUnique } },
    } as unknown as PrismaService);

    await worker(repo, mail, read).sendOne(delivery({ locale: 'en-US' }));

    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(mail.sent).toHaveLength(0);
    expect(repo.released).toHaveLength(0);
    expect(repo.settled).toMatchObject([
      { outcome: 'PERMANENT_FAILURE', errorClass: MAIL_ERROR_CLASSES.TEMPLATE_MISSING },
    ]);
    expect(repo.published).toMatchObject([{ eventName: 'NOTIFICATION_FAILED' }]);
  });

  it('fails permanently when the snapshot has no address', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({ outcome: 'SENT' });

    await worker(repo, mail).sendOne(delivery({ email: null }));

    expect(mail.sent).toHaveLength(0);
    expect(repo.settled[0]!.errorClass).toBe(MAIL_ERROR_CLASSES.NO_ADDRESS);
  });
});

describe('quiet hours are re-checked at the moment of sending', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  const night = { startMinute: 22 * 60, endMinute: 7 * 60, timezone: 'Asia/Tehran' };

  function useQuietWindowLookup(repository: NotificationRepository, row: unknown): jest.Mock {
    const findUnique = jest.fn().mockResolvedValue(row);
    const preferences = new NotificationRepository({
      client: { notificationQuietHours: { findUnique } },
    } as unknown as PrismaService);
    repository.quietWindowFor = preferences.quietWindowFor.bind(preferences);
    return findUnique;
  }

  it('uses the recorded expiry when quiet hours outlast the insurance policy', async () => {
    jest.useFakeTimers({ now: new Date('2026-10-04T19:00:00Z') });
    const claimed = delivery({
      templateVersion: 2,
      contextData: {
        assetId: 'AST_1',
        insurerName: 'بیمه ایران',
        // 23:30 in Tehran, on the day before the deferred send.
        validTo: '2026-10-04T20:00:00.000Z',
        daysRemaining: 1,
      },
    });
    const repo = fakeRepository();
    jest.mocked(repo.repository.quietWindowFor).mockResolvedValue(night);
    const mail = fakeMail({});
    const read = jest.fn(async () => INSURANCE_EXPIRING_EMAIL);
    const sender = worker(repo, mail, read);
    await sender.sendOne(claimed);
    const morning = new Date('2026-10-05T03:30:00Z');
    expect(repo.released).toEqual([{ at: morning }]);
    expect(repo.settled).toHaveLength(0);
    expect(mail.channel.send).not.toHaveBeenCalled();

    jest.setSystemTime(morning);
    await sender.sendOne({ ...claimed, claimToken: 'token-2' });
    expect(read).toHaveBeenCalledWith(claimed.templateKey, 2, 'fa-IR');
    expect(mail.channel.send).toHaveBeenCalledTimes(1);
    const [message] = jest.mocked(mail.channel.send).mock.calls[0]!;
    for (const part of [message.subject, message.text, message.html]) {
      expect(part).toContain('۱۴۰۵/۰۷/۱۲');
      expect(part).not.toMatch(/روز دیگر|منقضی می‌شود/);
    }
  });

  it('never sends a v2 insurance notice with a missing expiry', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({});
    await worker(repo, mail, async () => INSURANCE_EXPIRING_EMAIL).sendOne(
      delivery({
        templateVersion: 2,
        contextData: { assetId: 'AST_1', insurerName: 'بیمه ایران' },
      }),
    );
    expect(mail.channel.send).not.toHaveBeenCalled();
    expect(repo.settled).toMatchObject([
      { outcome: 'PERMANENT_FAILURE', errorClass: MAIL_ERROR_CLASSES.RENDER_FAILED },
    ]);
  });

  it.each(['matching', 'absent'])('honours %s preferences at night', async (state) => {
    jest.useFakeTimers({ now: new Date('2026-12-17T19:00:00Z') });
    const claimed = delivery();
    const repo = fakeRepository();
    const mail = fakeMail({});
    const row = { organizationId: claimed.organizationId, userId: claimed.userId, ...night };
    useQuietWindowLookup(repo.repository, state === 'matching' ? row : null);

    await worker(repo, mail).sendOne(claimed);

    if (state === 'matching') {
      const end = new Date('2026-12-18T03:30:00Z');
      expect(repo.repository.releaseUntil).toHaveBeenCalledWith(claimed, end, end);
      expect(mail.channel.send).not.toHaveBeenCalled();
      expect(repo.repository.settleAttempt).not.toHaveBeenCalled();
    } else {
      expect(repo.repository.releaseUntil).not.toHaveBeenCalled();
      expect(mail.channel.send).toHaveBeenCalledTimes(1);
      expect(repo.settled).toMatchObject([{ outcome: 'SUCCESS' }]);
    }
  });

  it.each([
    ['initial', { organizationId: 'ORG_B' }],
    ['initial', { userId: 'USR_2' }],
    ['refresh', { organizationId: 'ORG_B' }],
    ['refresh', { userId: 'USR_2' }],
  ] as const)(
    'defers a mismatched %s quiet window (%j) without an attempt',
    async (stage, other) => {
      jest.useFakeTimers({ now: new Date('2026-12-17T12:00:00Z') });
      const claimed = delivery({ attemptCount: 2, maxAttempts: 3 });
      const repo = fakeRepository();
      const mail = fakeMail({});
      // Outside quiet hours, trusting this row or treating it as absent would send mail.
      const findUnique = useQuietWindowLookup(repo.repository, {
        organizationId: claimed.organizationId,
        userId: claimed.userId,
        ...other,
        ...night,
      });
      if (stage === 'refresh') findUnique.mockResolvedValueOnce(null);

      await worker(repo, mail).sendOne(claimed);

      expect(findUnique).toHaveBeenCalledTimes(stage === 'refresh' ? 2 : 1);
      const release = jest.mocked(repo.repository.releaseUntil);
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(claimed, expect.any(Date), null);
      expect(release.mock.calls[0]![1].getTime()).toBeGreaterThan(Date.now());
      expect(mail.channel.send).not.toHaveBeenCalled();
      expect(repo.repository.settleAttempt).not.toHaveBeenCalled();
      expect(repo.publisher.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each(['released', 'lease lost', 'unconfirmed'])(
    'defers on an unreadable quiet window and processes the next claim (%s)',
    async (result) => {
      jest.useFakeTimers();
      const repo = fakeRepository();
      const mail = fakeMail({});
      const logger = { ...silent(), warn: jest.fn(), error: jest.fn(), info: jest.fn() };
      const read = jest.fn(async () => TEMPLATE);
      const blocked = delivery({ attemptCount: 2, maxAttempts: 3 });
      const next = delivery({
        id: 'NTD_2',
        intentId: 'NTI_2',
        organizationId: 'ORG_B',
        userId: 'USR_2',
        claimToken: 'token-2',
        email: 'next@example.invalid',
      });
      jest
        .mocked(repo.repository.claimSendable)
        .mockResolvedValueOnce([blocked])
        .mockResolvedValueOnce([next]);
      const lookup = jest.mocked(repo.repository.quietWindowFor);
      lookup.mockRejectedValueOnce(new Error('private read detail'));
      const release = jest.mocked(repo.repository.releaseUntil);
      if (result === 'lease lost') release.mockResolvedValueOnce(false);
      if (result === 'unconfirmed')
        release.mockRejectedValueOnce(new Error('private write detail'));
      const current = new MailWorker(
        repo.repository,
        mail.channel,
        repo.publisher,
        read,
        options,
        logger,
      );

      await expect(current.tick()).resolves.toBe(2);

      expect(lookup.mock.calls).toEqual([
        [blocked.organizationId, blocked.userId],
        [next.organizationId, next.userId],
        [next.organizationId, next.userId],
      ]);
      expect(release).toHaveBeenCalledTimes(1);
      const retryAt = release.mock.calls[0]![1];
      expect(release).toHaveBeenCalledWith(blocked, retryAt, null);
      // Two spent attempts put this claim on the 30s rung, with half-to-full jitter.
      expect(retryAt.getTime() - Date.now()).toBeGreaterThanOrEqual(15_000);
      expect(retryAt.getTime() - Date.now()).toBeLessThanOrEqual(30_000);
      const outcome = result === 'released' ? `retry at ${retryAt.toISOString()}` : result;
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(outcome));
      if (result !== 'released') {
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('retry at'));
      }
      expect(logger.error).not.toHaveBeenCalled();
      const logs = JSON.stringify([logger.warn.mock.calls, logger.info.mock.calls]);
      expect(logs).not.toContain('private');
      expect(logs).not.toContain(blocked.claimToken);
      expect(logs).not.toContain(blocked.email);
      expect(read).toHaveBeenCalledTimes(1);
      expect(mail.sent).toMatchObject([{ to: next.email }]);
      expect(repo.settled).toMatchObject([{ delivery: next, outcome: 'SUCCESS' }]);
      expect(repo.published).toMatchObject([
        {
          eventName: 'NOTIFICATION_SENT',
          payload: { deliveryId: next.id, organizationId: next.organizationId, attemptNo: 1 },
        },
      ]);
    },
  );

  it.each(['enabled', 'removed', 'unavailable', 'critical'])(
    'refreshes quiet hours after a delayed template read (%s)',
    async (change) => {
      jest.useFakeTimers({ now: new Date('2026-12-17T18:29:59Z') });
      const repo = fakeRepository();
      const mail = fakeMail({});
      const claimed = delivery({
        severity: change === 'critical' ? 'CRITICAL' : 'WARNING',
        attemptCount: 2,
        maxAttempts: 3,
      });
      const window = { startMinute: 22 * 60, endMinute: 7 * 60, timezone: 'Asia/Tehran' };
      const lookup = jest.mocked(repo.repository.quietWindowFor);
      if (change === 'removed') lookup.mockResolvedValue(window);
      const renew = jest.mocked(repo.repository.renewMailClaim);
      const delayMs = 1_000;
      const read = jest.fn(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        return TEMPLATE;
      });
      const running = worker(repo, mail, read).sendOne(claimed);
      await jest.advanceTimersByTimeAsync(delayMs - 1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(renew).not.toHaveBeenCalled();

      if (change === 'unavailable') lookup.mockRejectedValue(new Error('private read detail'));
      else lookup.mockResolvedValue(change === 'removed' ? null : window);
      await jest.advanceTimersByTimeAsync(1);
      await running;

      expect(lookup.mock.calls).toEqual([
        [claimed.organizationId, claimed.userId],
        [claimed.organizationId, claimed.userId],
      ]);
      if (change !== 'unavailable') {
        expect(renew).toHaveBeenCalledTimes(1);
        expect(lookup.mock.invocationCallOrder[1]!).toBeLessThan(
          renew.mock.invocationCallOrder[0]!,
        );
      }
      if (change === 'removed' || change === 'critical') {
        expect(repo.repository.releaseUntil).not.toHaveBeenCalled();
        expect(mail.sent).toMatchObject([{ to: claimed.email }]);
        expect(repo.settled).toMatchObject([{ outcome: 'SUCCESS' }]);
        return;
      }
      expect(mail.channel.send).not.toHaveBeenCalled();
      expect(repo.repository.settleAttempt).not.toHaveBeenCalled();
      expect(repo.publisher.enqueue).not.toHaveBeenCalled();
      const release = jest.mocked(repo.repository.releaseUntil);
      expect(release).toHaveBeenCalledTimes(1);
      if (change === 'unavailable') {
        expect(renew).not.toHaveBeenCalled();
        const retryAt = release.mock.calls[0]![1];
        expect(release).toHaveBeenCalledWith(claimed, retryAt, null);
        expect(retryAt.getTime()).toBeGreaterThan(Date.now());
      } else {
        const end = new Date('2026-12-18T03:30:00Z');
        expect(release).toHaveBeenCalledWith(claimed, end, end);
      }
    },
  );

  it.each(['template lookup', 'claim renewal', 'neither'])(
    'honours the resolved window when %s crosses 22:00 in Tehran',
    async (crossing) => {
      const repo = fakeRepository();
      const mail = fakeMail({});
      const claimed = delivery();
      const window = { startMinute: 22 * 60, endMinute: 7 * 60, timezone: 'Asia/Tehran' };
      const start = new Date('2026-12-17T18:30:00Z');
      const end = new Date('2026-12-18T03:30:00Z');
      let now = new Date('2026-12-17T18:29:59Z');
      jest.mocked(repo.repository.quietWindowFor).mockResolvedValue(window);
      const read = jest.fn(async () => {
        if (crossing === 'template lookup') now = start;
        return TEMPLATE;
      });
      jest.mocked(repo.repository.renewMailClaim).mockImplementationOnce(async () => {
        if (crossing === 'claim renewal') now = start;
        return true;
      });
      const current = new MailWorker(
        repo.repository,
        mail.channel,
        repo.publisher,
        read,
        { ...options, now: () => now },
        silent(),
      );

      await current.sendOne(claimed);

      expect(repo.repository.quietWindowFor).toHaveBeenCalledTimes(2);
      expect(repo.repository.quietWindowFor).toHaveBeenCalledWith(
        claimed.organizationId,
        claimed.userId,
      );
      expect(read).toHaveBeenCalledTimes(1);
      if (crossing === 'neither') {
        expect(repo.repository.releaseUntil).not.toHaveBeenCalled();
        expect(mail.sent).toHaveLength(1);
        expect(repo.settled).toMatchObject([{ outcome: 'SUCCESS' }]);
        expect(repo.published).toMatchObject([{ eventName: 'NOTIFICATION_SENT' }]);
        return;
      }

      expect(repo.repository.releaseUntil).toHaveBeenCalledTimes(1);
      expect(repo.repository.releaseUntil).toHaveBeenCalledWith(claimed, end, end);
      expect(mail.channel.send).not.toHaveBeenCalled();
      expect(repo.repository.settleAttempt).not.toHaveBeenCalled();
      expect(repo.publisher.enqueue).not.toHaveBeenCalled();
    },
  );

  it('defers without recording an attempt', async () => {
    // A deferral is not a failure. Recording one would spend a rung of the
    // retry ladder on somebody being asleep, and six nights would kill a
    // delivery nobody ever tried to send.
    const repo = fakeRepository({ quiet: true });
    const mail = fakeMail({ outcome: 'SENT' });

    await worker(repo, mail).sendOne(delivery());

    expect(mail.sent).toHaveLength(0);
    expect(repo.settled).toHaveLength(0);
    expect(repo.released).toHaveLength(1);
  });

  it('sends a CRITICAL notification inside the window anyway', async () => {
    const repo = fakeRepository({ quiet: true });
    const mail = fakeMail({ outcome: 'SENT' });

    await worker(repo, mail).sendOne(delivery({ severity: 'CRITICAL' }));

    expect(mail.sent).toHaveLength(1);
    expect(repo.released).toHaveLength(0);
  });
});

describe('a lease taken over mid-send', () => {
  it("is somebody else's work, not an error", async () => {
    // The message may well have been sent. The attempt is still not recorded:
    // an attempt written by a worker that no longer owns the row is a second
    // opinion in an append-only table.
    const repo = fakeRepository({ leaseLost: true });
    const mail = fakeMail({ outcome: 'SENT' });

    await expect(worker(repo, mail).sendOne(delivery())).resolves.toBeUndefined();
    expect(repo.repository.settleAttempt).toHaveBeenCalledTimes(1);
    expect(repo.published).toHaveLength(0);
  });
});

describe('stopping on shutdown (OutboxShutdown)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  function loggedWorker(repo: ReturnType<typeof fakeRepository>) {
    const lines: string[] = [];
    const logger = { ...silent(), warn: (message: string) => void lines.push(message) };
    const mailWorker = new MailWorker(
      repo.repository,
      fakeMail({}).channel,
      repo.publisher,
      async () => TEMPLATE,
      { ...options, pollIntervalMs: 100 },
      logger,
    );
    return { mailWorker, lines };
  }

  it('stops polling at once and abandons a batch that outlives the deadline, with a warning', async () => {
    jest.useFakeTimers();
    const repo = fakeRepository();
    (repo.repository.claimSendable as jest.Mock).mockImplementation(
      () => new Promise(() => undefined),
    );
    const { mailWorker, lines } = loggedWorker(repo);
    mailWorker.start();
    await jest.advanceTimersByTimeAsync(100);
    expect(repo.repository.claimSendable).toHaveBeenCalledTimes(1);

    let returned = false;
    const stopping = mailWorker.stop({ deadlineAt: Date.now() + 5_000 }).then(() => {
      returned = true;
    });
    await jest.advanceTimersByTimeAsync(4_999);
    expect(returned).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await stopping;

    expect(lines.join('\n')).toContain('abandoned');
    // The later hook joins the stop rather than waiting again, unbounded.
    await expect(mailWorker.onApplicationShutdown()).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(repo.repository.claimSendable).toHaveBeenCalledTimes(1);
  });

  it('waits for a batch that ends in time, and every caller joins the one stop', async () => {
    jest.useFakeTimers();
    const repo = fakeRepository();
    let finish!: (rows: SendableDelivery[]) => void;
    (repo.repository.claimSendable as jest.Mock).mockImplementation(
      () => new Promise<SendableDelivery[]>((resolve) => (finish = resolve)),
    );
    const { mailWorker, lines } = loggedWorker(repo);
    mailWorker.start();
    await jest.advanceTimersByTimeAsync(100);

    const first = mailWorker.stop({ deadlineAt: Date.now() + 5_000 });
    expect(mailWorker.stop()).toBe(first);
    await jest.advanceTimersByTimeAsync(1_000);
    finish([]);
    await first;

    expect(lines).toEqual([]);
  });
});

// FU-320/FU-321: deferred I/O and the monotonic clock exercise the actual worker.
describe('claim admission and abandonment', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('never retries a settlement rejected after abandonment', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({});
    const current = worker(repo, mail);
    const settle = jest.mocked(repo.repository.settleAttempt);
    let reject!: (error: Error) => void;
    settle.mockImplementationOnce(
      () =>
        new Promise((_, refuse) => {
          reject = refuse;
        }),
    );
    const running = current.sendOne(delivery());
    await jest.advanceTimersByTimeAsync(0);
    expect(settle).toHaveBeenCalledTimes(1);
    await current.stop({ deadlineAt: Date.now() });
    reject(new Error('late rejection'));
    await expect(running).rejects.toThrow('Worker abandoned');
    expect(settle).toHaveBeenCalledTimes(1);
    expect(repo.published).toHaveLength(0);
    expect(mail.sent).toHaveLength(1);
  });

  it.each([
    ['expiry', 'quiet window'],
    ['takeover', 'quiet window refresh'],
    ['takeover', 'fallback template'],
    ['renewal failure', 'fallback template'],
    ['foreign tenant', 'quiet window'],
    ['near expiry', 'quiet window'],
  ])('checks for %s after a slow %s lookup', async (scenario, lookup) => {
    const repo = fakeRepository();
    const mail = fakeMail({});
    const claimed = delivery({ locale: 'en-US' });
    const logger = { ...silent(), warn: jest.fn(), error: jest.fn() };
    const leaseMs = options.leaseSeconds * 1000;
    const delayMs = scenario === 'expiry' ? leaseMs : leaseMs - 1;
    const delay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, delayMs));
    if (lookup === 'quiet window' || lookup === 'quiet window refresh') {
      const preference = jest.mocked(repo.repository.quietWindowFor);
      if (lookup === 'quiet window refresh') preference.mockResolvedValueOnce(null);
      preference.mockImplementationOnce(async () => {
        await delay();
        return null;
      });
    }
    const read: TemplateReader = async (_key, _version, locale) => {
      if (locale === claimed.locale) return null;
      if (lookup === 'fallback template') await delay();
      return TEMPLATE;
    };
    const renew = jest.mocked(repo.repository.renewMailClaim);
    jest.mocked(repo.repository.claimSendable).mockResolvedValueOnce([claimed]);
    const current = new MailWorker(
      repo.repository,
      mail.channel,
      repo.publisher,
      read,
      options,
      logger,
    );
    const running = current.tick();
    await jest.advanceTimersByTimeAsync(delayMs - 1);
    expect(renew).not.toHaveBeenCalled();
    expect(mail.channel.send).not.toHaveBeenCalled();

    // The claim was valid when loaded. Change its state while the lookup is pending.
    if (scenario === 'renewal failure')
      renew.mockRejectedValueOnce(new Error('private renewal detail'));
    else renew.mockResolvedValueOnce(scenario === 'near expiry');
    await jest.advanceTimersByTimeAsync(1);
    await running;

    expect(renew).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledWith(claimed, options.leaseSeconds);
    const sends = scenario === 'near expiry' ? 1 : 0;
    expect(mail.channel.send).toHaveBeenCalledTimes(sends);
    expect(repo.repository.settleAttempt).toHaveBeenCalledTimes(sends);
    expect(repo.published).toHaveLength(sends);
    expect(repo.released).toHaveLength(0);
    expect(logger.error).not.toHaveBeenCalled();
    const warnings = JSON.stringify(logger.warn.mock.calls);
    expect(warnings).not.toContain('private renewal detail');
    expect(warnings).not.toContain(claimed.claimToken);
    expect(warnings).not.toContain(claimed.email);
  });

  it('refuses a renewal acknowledged after the shutdown deadline', async () => {
    const repo = fakeRepository();
    const mail = fakeMail({});
    const current = worker(repo, mail);
    const renew = jest.mocked(repo.repository.renewMailClaim);
    renew.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(true), 100)),
    );
    jest.mocked(repo.repository.claimSendable).mockResolvedValueOnce([delivery()]);
    const refused = expect(current.tick()).rejects.toThrow('Worker abandoned');
    await jest.advanceTimersByTimeAsync(0);
    expect(renew).toHaveBeenCalledTimes(1);
    const stopping = current.stop({ deadlineAt: Date.now() + 50 });
    await jest.advanceTimersByTimeAsync(50);
    await stopping;
    await jest.advanceTimersByTimeAsync(50);
    await refused;
    expect(mail.channel.send).not.toHaveBeenCalled();
    expect(repo.repository.settleAttempt).not.toHaveBeenCalled();
    expect(repo.released).toHaveLength(0);
    expect(repo.published).toHaveLength(0);
  });

  it.each([0, 1, options.leaseSeconds * 1000])(
    'waits for renewal and requires the full send budget after acknowledgement (+%s ms)',
    async (extra) => {
      const repo = fakeRepository();
      const mail = fakeMail({});
      const delayMs = options.leaseSeconds * 1000 - options.processingBudgetMs + extra;
      jest
        .mocked(repo.repository.renewMailClaim)
        .mockImplementationOnce(
          () => new Promise((resolve) => setTimeout(() => resolve(true), delayMs)),
        );

      const running = worker(repo, mail).sendOne(delivery());
      await jest.advanceTimersByTimeAsync(delayMs - 1);
      expect(mail.channel.send).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await running;

      const sends = extra === 0 ? 1 : 0;
      expect(mail.channel.send).toHaveBeenCalledTimes(sends);
      expect(repo.settled).toHaveLength(sends);
      expect(repo.published).toHaveLength(sends);
      expect(repo.released).toHaveLength(0);
    },
  );

  it.each([0, 1, options.leaseSeconds * 1000])(
    'checks remaining lease after claim acknowledgement (+%s)',
    async (extra) => {
      const repo = fakeRepository();
      const mail = fakeMail({});
      const current = worker(repo, mail);
      let finish!: (rows: unknown[]) => void;
      (repo.repository.claimSendable as jest.Mock)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValue([]);
      const running = current.tick();
      await jest.advanceTimersByTimeAsync(
        options.leaseSeconds * 1000 - options.processingBudgetMs + extra,
      );
      finish([delivery()]);
      expect(await running).toBe(extra === 0 ? 1 : 0);
      expect(repo.settled).toHaveLength(extra === 0 ? 1 : 0);
      expect(repo.repository.claimSendable).toHaveBeenCalledWith(
        options.owner,
        1,
        options.leaseSeconds,
      );
    },
  );

  it.each(['grace', 'late success', 'late failure', 'late rejection'])(
    '%s: submitted work never records a late outcome',
    async (scenario) => {
      const repo = fakeRepository();
      const mail = fakeMail({});
      const current = worker(repo, mail);
      let finish!: (value: unknown) => void;
      let reject!: (error: Error) => void;
      (mail.channel.send as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve, refuse) => {
            finish = resolve;
            reject = refuse;
          }),
      );
      (repo.repository.claimSendable as jest.Mock)
        .mockResolvedValueOnce([delivery()])
        .mockResolvedValue([]);
      const running = current.tick().then(
        () => 'completed',
        () => 'refused',
      );
      await jest.advanceTimersByTimeAsync(0);
      expect(mail.channel.send).toHaveBeenCalledTimes(1);
      const stopping = current.stop({ deadlineAt: Date.now() + 1000 });
      await jest.advanceTimersByTimeAsync(scenario === 'grace' ? 999 : 1000);
      if (scenario !== 'grace') await stopping;
      if (scenario === 'late rejection') reject(new Error('late response'));
      else
        finish({
          outcome: scenario === 'late failure' ? 'PERMANENT_FAILURE' : 'SENT',
          failureReason: null,
        });
      expect(await running).toBe(scenario === 'grace' ? 'completed' : 'refused');
      await stopping;
      expect(repo.settled).toHaveLength(scenario === 'grace' ? 1 : 0);
      expect(repo.released).toHaveLength(0);
      expect(repo.published).toHaveLength(scenario === 'grace' ? 1 : 0);
      expect(await current.tick()).toBe(0);
      current.start();
      expect(current.isRunning()).toBe(false);
      expect(repo.repository.claimSendable).toHaveBeenCalledTimes(1);
    },
  );
});
