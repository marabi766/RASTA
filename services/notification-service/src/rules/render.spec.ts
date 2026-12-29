import { renderInApp, RenderError, type InAppTemplate } from './render';
import {
  INSURANCE_EXPIRING_RULE,
  RETURN_RESOLVED_RULE,
  RETURN_RESOLVED_SUPPLIER_RULE,
} from './rules';

const template: InAppTemplate = {
  key: 'test.in-app',
  version: 1,
  title: 'دستگاه {{assetId}}',
  body: 'بیمه {{insurerName}} تا {{daysRemaining}} روز دیگر منقضی می‌شود.',
  requiredVariables: ['assetId', 'insurerName', 'daysRemaining'],
  actionPath: '/assets/{{assetId}}',
};

describe('strict in-app rendering (ADR-054 § 10)', () => {
  describe('insurance expiry reminder', () => {
    const insuranceTemplate = INSURANCE_EXPIRING_RULE.template;
    const context = {
      assetId: 'asset-test-1',
      insurerName: 'بیمه آزمایشی',
      validTo: '2026-03-20T21:00:00Z',
    };

    it('renders the recorded expiry date in the Persian calendar and links to the asset', () => {
      expect(renderInApp(insuranceTemplate, context)).toEqual({
        title: 'تاریخ انقضای بیمه‌نامهٔ دستگاه',
        body: 'تاریخ انقضای ثبت‌شده برای بیمه‌نامهٔ دستگاه asset-test-1 نزد بیمه آزمایشی، 1405/01/01 است.',
        actionPath: '/assets/asset-test-1',
      });
    });

    it('neutralises angle brackets and line breaks in the insurer name', () => {
      const rendered = renderInApp(insuranceTemplate, {
        ...context,
        insurerName: '<بیمه آزمایشی>\r\n',
      });

      expect(rendered.body).toBe(
        'تاریخ انقضای ثبت‌شده برای بیمه‌نامهٔ دستگاه asset-test-1 نزد بیمه آزمایشی، 1405/01/01 است.',
      );
    });

    it.each(['assetId', 'insurerName', 'validTo'] as const)('rejects a missing %s', (missing) => {
      const incompleteContext: Partial<typeof context> = { ...context };
      delete incompleteContext[missing];

      expect(() => renderInApp(insuranceTemplate, incompleteContext)).toThrow(
        new RenderError('insurance.expiring.in-app', [missing]),
      );
    });
  });

  it.each([RETURN_RESOLVED_RULE, RETURN_RESOLVED_SUPPLIER_RULE])(
    'links $ruleKey to its request and renders only physical resolution copy',
    (rule) => {
      const rendered = renderInApp(rule.template, {
        returnRequestId: 'return-test-1',
        orderId: 'order-test-2',
        buyerOrganizationId: 'buyer-test-3',
        supplierOrganizationId: 'supplier-test-4',
        buyerName: 'خریدار آزمایشی',
        supplierName: 'تأمین‌کننده آزمایشی',
        refundAmount: '123456',
        paymentStatus: 'بازپرداخت انجام شد',
      });

      expect(rendered).toEqual({
        title: 'تکلیف کالای مرجوعی مشخص شد',
        body: 'برای مشاهدهٔ نتیجه، صفحهٔ درخواست مرجوعی را ببینید.',
        actionPath: '/returns/return-test-1',
      });
    },
  );

  it('links to the received return and renders receipt-only copy with extra context', async () => {
    const { RETURN_RECEIVED_RULE } = await import('./rules');
    const rendered = renderInApp(RETURN_RECEIVED_RULE.template, {
      returnRequestId: 'return-test-5',
      orderId: 'order-test-2',
      buyerOrganizationId: 'buyer-test-3',
      supplierOrganizationId: 'supplier-test-4',
      buyerName: 'خریدار آزمایشی',
      supplierName: 'تأمین‌کننده آزمایشی',
      trackingNumber: 'tracking-test-6',
      resolutionStatus: 'تکلیف کالای مرجوعی مشخص شد',
      refundAmount: '123456',
      paymentStatus: 'بازپرداخت انجام شد',
    });

    expect(rendered).toStrictEqual({
      title: 'تأمین‌کننده دریافت مرسولهٔ مرجوعی را ثبت کرد',
      body: 'برای مشاهدهٔ جزئیات، صفحهٔ درخواست مرجوعی را ببینید.',
      actionPath: '/returns/return-test-5',
    });
  });

  it('interpolates declared variables into title, body and path', () => {
    const rendered = renderInApp(template, {
      assetId: 'AST_1',
      insurerName: 'ایران',
      daysRemaining: 7,
    });

    expect(rendered.title).toBe('دستگاه AST_1');
    expect(rendered.body).toBe('بیمه ایران تا 7 روز دیگر منقضی می‌شود.');
    expect(rendered.actionPath).toBe('/assets/AST_1');
  });

  it('throws on a missing required variable rather than rendering a blank', () => {
    // "بیمه‌نامهٔ شما تا  روز دیگر" must never be produced.
    expect(() => renderInApp(template, { assetId: 'AST_1', insurerName: 'x' })).toThrow(
      RenderError,
    );
    try {
      renderInApp(template, { assetId: 'AST_1', insurerName: 'x' });
    } catch (error) {
      expect((error as RenderError).missing).toEqual(['daysRemaining']);
      expect((error as RenderError).templateKey).toBe('test.in-app');
    }
  });

  it('treats null and empty string as missing', () => {
    expect(() =>
      renderInApp(template, { assetId: 'AST_1', insurerName: '', daysRemaining: 1 }),
    ).toThrow(/insurerName/);
    expect(() =>
      renderInApp(template, { assetId: 'AST_1', insurerName: null, daysRemaining: 1 }),
    ).toThrow(/insurerName/);
  });

  it('throws for a placeholder the template forgot to declare', () => {
    const sloppy: InAppTemplate = {
      ...template,
      title: 'x',
      body: '{{undeclared}}',
      requiredVariables: [],
      actionPath: undefined,
    };
    expect(() => renderInApp(sloppy, {})).toThrow(/undeclared/);
  });

  it('keeps digits Latin: presentation is the web app, not this service', () => {
    const rendered = renderInApp(template, {
      assetId: 'AST_1',
      insurerName: 'x',
      daysRemaining: 14,
    });
    expect(rendered.body).toContain('14');
    expect(rendered.body).not.toContain('۱۴');
  });

  it('neutralises markup and control characters in values', () => {
    const rendered = renderInApp(template, {
      assetId: 'AST_1',
      insurerName: '<script>alert(1)</script>\r\n',
      daysRemaining: 3,
    });
    expect(rendered.body).not.toContain('<');
    expect(rendered.body).not.toContain('>');
    expect(rendered.body).not.toContain('\r');
    expect(rendered.body).toContain('scriptalert(1)/script');
  });

  it('URL-encodes path segments and refuses a non-relative result', () => {
    const rendered = renderInApp(template, {
      assetId: 'a b/../c',
      insurerName: 'x',
      daysRemaining: 3,
    });
    expect(rendered.actionPath).toBe('/assets/a%20b%2F..%2Fc');

    const absolute: InAppTemplate = { ...template, actionPath: 'https://evil.test/{{assetId}}' };
    expect(() =>
      renderInApp(absolute, { assetId: 'AST_1', insurerName: 'x', daysRemaining: 3 }),
    ).toThrow(/origin-relative/);

    const schemeRelative: InAppTemplate = { ...template, actionPath: '//evil.test/{{assetId}}' };
    expect(() =>
      renderInApp(schemeRelative, { assetId: 'AST_1', insurerName: 'x', daysRemaining: 3 }),
    ).toThrow(/origin-relative/);
  });

  it('renders no path when the template declares none', () => {
    const { actionPath: _ignored, ...withoutPath } = template;
    const rendered = renderInApp(withoutPath, {
      assetId: 'AST_1',
      insurerName: 'x',
      daysRemaining: 3,
    });
    expect(rendered.actionPath).toBeNull();
  });

  it('clamps title and body to the column widths', () => {
    const long: InAppTemplate = {
      ...template,
      title: 'x'.repeat(500),
      body: 'y'.repeat(5000),
      requiredVariables: [],
      actionPath: undefined,
    };
    const rendered = renderInApp(long, {});
    expect(rendered.title).toHaveLength(200);
    expect(rendered.body).toHaveLength(2000);
  });
});
