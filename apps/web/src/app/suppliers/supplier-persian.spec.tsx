import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { render } from '@testing-library/react';

import * as nav from '../nav';
import * as supplierCommands from '@/lib/supplier-commands';
import * as supplierFields from '@/lib/supplier-fields';
import * as unconfirmed from '@/lib/unconfirmed-write';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { SupplierFormState } from './supplier-form-state';
import {
  reviewDecision,
  reviewSuspension,
  reviewQualification,
  reviewRegistration,
} from './supplier-registration.fixture';
import { nonStandardSpelling } from '@/test/orthography';
import { actingAccessToken } from '@/test/session-token';
import type { WebSession } from '@/server/session';

/**
 * Persian wording (docs/16 § ۱۶٫۱۱, pre-review-checklist item 19): nothing the
 * supplier screens say is spelled in the standard orthography (hamza included, no U+0654). Not only the
 * new notice: every string the touched screens render — labels, messages,
 * statuses, the shared unconfirmed-write sentence, session refusals — is checked,
 * from the exported values and from the rendered forms in every state.
 */

jest.mock('./supplier-actions', () => ({
  submitRegisterSupplier: jest.fn(),
  submitQualificationRequest: jest.fn(),
  submitApproveQualification: jest.fn(),
  submitRejectQualification: jest.fn(),
  submitSuspendSupplier: jest.fn(),
  submitReinstateSupplier: jest.fn(),
  reconcileSupplierWrite: jest.fn(),
}));

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) strings(item, out);
  }
  return out;
}

describe('the exported wording of the supplier screens', () => {
  it.each([
    ['lib/supplier-fields', supplierFields],
    ['lib/supplier-commands', supplierCommands],
    ['lib/unconfirmed-write', unconfirmed],
    ['lib/session-refusal messages', SESSION_REFUSAL_MESSAGES],
    ['app/nav (the shared navigation)', nav],
  ])('%s uses the standard orthography', (_name, exported) => {
    const offending = strings(exported).filter((text) => nonStandardSpelling(text) !== null);
    expect(offending).toEqual([]);
  });
});

describe('the source of the touched screens', () => {
  const root = path.resolve(__dirname, '..');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) return walk(full);
      return /\.(ts|tsx)$/.test(entry) && !/\.spec\./.test(entry) ? [full] : [];
    });
  const files = [
    ...walk(path.join(root, 'suppliers')),
    path.join(root, '..', 'lib', 'supplier-fields.ts'),
    path.join(root, '..', 'lib', 'supplier-commands.ts'),
    path.join(root, '..', 'lib', 'unconfirmed-write.ts'),
    path.join(root, 'UnconfirmedWriteAlert.tsx'),
    path.join(root, 'nav.ts'),
    path.join(root, 'PortalSidebar.tsx'),
  ];

  it('covers the screens and is not empty', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(files.map((file) => [path.relative(root, file), file]))('%s', (_name, file) => {
    expect(nonStandardSpelling(readFileSync(file as string, 'utf8'))).toBeNull();
  });
});

describe('the forms, in every state', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const forms = require('./SupplierForms') as typeof import('./SupplierForms');
  const BOUND = {
    supplierId: 'SUP_1',
    csrfToken: 'csrf',
    submissionId: 'sub_AAAAAAAAAAAAAAAAAAAA',
    baseline: 'signed',
  };
  const SUSPENSION_BOUND = { ...BOUND, supplierName: 'کارگاه نمونه' };
  const draw = (held: boolean) => [
    <forms.RegisterSupplierForm
      key="r"
      csrfToken="csrf"
      submissionId={BOUND.submissionId}
      held={held}
    />,
    <forms.SubmitQualificationForm
      key="s"
      {...BOUND}
      held={held}
      capabilities={[...supplierFields.SUPPLIER_CAPABILITIES]}
    />,
    <forms.QualificationDecisionGroup key="a">
      <forms.QualificationDecisionForm
        command="APPROVE_QUALIFICATION"
        {...BOUND}
        held={held}
        capabilityLabel={supplierFields.supplierCapabilityLabel('GOODS_SUPPLY')}
      />
    </forms.QualificationDecisionGroup>,
    <forms.QualificationDecisionGroup key="j">
      <forms.QualificationDecisionForm
        command="REJECT_QUALIFICATION"
        {...BOUND}
        held={held}
        capabilityLabel={supplierFields.supplierCapabilityLabel('GOODS_SUPPLY')}
      />
    </forms.QualificationDecisionGroup>,
    <forms.SuspendSupplierForm key="u" {...SUSPENSION_BOUND} held={held} />,
    <forms.ReinstateSupplierForm key="i" {...SUSPENSION_BOUND} held={held} />,
  ];

  it.each([false, true])('use the standard orthography (held: %s)', (held) => {
    for (const element of draw(held)) {
      const { container, unmount } = render(element);
      expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
      unmount();
    }
  });

  const STATES: readonly SupplierFormState<unknown, string>[] = [
    { kind: 'BUSY' },
    { kind: 'NOT_CHECKED' },
    { kind: 'CAPACITY' },
    { kind: 'UNCONFIRMED', correlationId: 'c' },
    { kind: 'FAILED', status: 503, correlationId: 'c' },
    { kind: 'FAILED', status: 429, correlationId: 'c' },
    { kind: 'FORBIDDEN', correlationId: 'c' },
    { kind: 'NOT_FOUND', correlationId: 'c' },
    { kind: 'REFUSED', reason: 'BASELINE' },
    { kind: 'REFUSED', reason: 'CSRF' },
    { kind: 'REFUSED', reason: 'SUBMISSION' },
    { kind: 'REFUSED', reason: 'NO_SESSION' as never },
  ];

  // Every answer, on every form, drawn while the slot is held and while it is open.
  it.each(
    [false, true].flatMap((held) => STATES.map((state) => [held, state.kind, state] as const)),
  )(
    'use the standard orthography when held is %s and the answer is %s',
    async (held, _kind, state) => {
      const { act } = await import('@testing-library/react');
      const actions = jest.requireMock('./supplier-actions') as Record<string, jest.Mock>;
      for (const mock of Object.values(actions)) mock.mockResolvedValue(state);
      for (const element of draw(held)) {
        const { container, unmount } = render(element);
        if (!held && element.type === forms.RegisterSupplierForm) {
          await reviewRegistration(container);
          expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
        }
        if (!held && element.type === forms.SubmitQualificationForm) {
          await reviewQualification(container);
          expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
        }
        if (!held && element.type === forms.QualificationDecisionGroup) {
          await reviewDecision(container);
          expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
        }
        if (
          !held &&
          (element.type === forms.SuspendSupplierForm ||
            element.type === forms.ReinstateSupplierForm)
        ) {
          await reviewSuspension(container);
          expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
        }
        await act(async () => {
          container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
        });
        expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
        unmount();
      }
    },
  );
});

describe('the shared navigation both supplier screens render', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PortalSidebar } = require('../PortalSidebar') as typeof import('../PortalSidebar');
  function sessionWith(roles: readonly string[]): WebSession {
    const organizationId = roles.includes('SYSTEM_ADMIN') ? null : 'ORG-1';
    return {
      subject: 'user-1',
      username: 'u',
      organizationId,
      accessToken:
        organizationId === null
          ? actingAccessToken(null, [], { realm_access: { roles } })
          : actingAccessToken(organizationId, roles),
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 300,
      refreshToken: 'refresh-token-value',
      csrfToken: 'csrf-token-for-this-session',
      issuedAt: Math.floor(Date.now() / 1000) - 60,
    };
  }

  // Whatever the role, the sidebar of /suppliers and /suppliers/[id] is this component.
  it.each([
    ['a supplier', ['SUPPLIER']],
    ['a platform administrator', ['SYSTEM_ADMIN']],
    ['a project manager and contractor', ['PROJECT_MANAGER', 'CONTRACTOR', 'ORG_ADMIN']],
  ])(
    '%s sees the standard orthography in the sidebar, on either supplier screen',
    (_name, roles) => {
      // Both screens pass `currentHref="/suppliers"` (pinned in supplier-unresolved-pages.spec.ts).
      const { container, unmount } = render(
        <PortalSidebar session={sessionWith(roles)} currentHref="/suppliers" />,
      );
      expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
      unmount();
    },
  );

  it('refuses an organization that grants only unknown roles', () => {
    const invalid = sessionWith(['PLATFORM_OPERATOR', 'PLATFORM_ADMIN']);
    expect(() => render(<PortalSidebar session={invalid} currentHref="/suppliers" />)).toThrow(
      'The session organization cannot be resolved',
    );
  });

  it('draws the supplier entry, spelled with its hamza', () => {
    const { container } = render(
      <PortalSidebar session={sessionWith(['SUPPLIER'])} currentHref="/suppliers" />,
    );
    expect(container.textContent).toContain('تأمین‌کنندگان');
  });
});
