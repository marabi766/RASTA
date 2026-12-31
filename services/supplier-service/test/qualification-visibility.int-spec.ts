import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { runUnscoped } from '@rasta/nest-common';
import { cleanup } from './helpers';
import {
  actor,
  apiTenant,
  multiMemberActor,
  platformAdmin,
  supplierActor,
  systemAdminWithoutTenant,
  startApi,
  type ApiHarness,
} from './api-helpers';

/**
 * Who reads what on a decided qualification (Codex review of PR 366, findings
 * 1 and 4), end to end through the HTTP surface and PostgreSQL.
 *
 *   the reviewer's note     platform reviewers only. Never the supplier's own
 *                           organization — whichever role its member holds,
 *                           a platform role included — and the key is absent,
 *                           not null, so "no note" and "not yours" differ.
 *   the rejection reason    written for the supplier: stored on the row and
 *                           returned to every reader of the private record.
 */
describe('a decided qualification, as each reader sees it', () => {
  let api: ApiHarness;
  const supplierOrg = apiTenant('VIS-SUPPLIER');
  const otherSupplierOrg = apiTenant('VIS-OTHER-SUPPLIER');
  const unionOrg = apiTenant('VIS-UNION');
  const correctionOrg = apiTenant('VIS-CORRECTION');
  const retryOrg = apiTenant('VIS-RETRY');
  const lookupOrg = apiTenant('VIS-LOOKUP');
  const organizations = [supplierOrg, otherSupplierOrg, correctionOrg, retryOrg, lookupOrg];

  const REJECT_REASON = 'The submitted trade licence has expired';
  const REJECT_NOTE = 'Registry clerk confirmed the licence lapsed in spring';
  const APPROVE_NOTE = 'Called the referee on the second document';

  let supplierId: string;
  let otherSupplierId: string;
  let rejectedId: string;
  let approvedId: string;
  let rejectAnswer: Record<string, unknown>;

  const http = () => request(api.app.getHttpServer());
  const reviewer = () => `Bearer ${platformAdmin(unionOrg)}`;
  const decisionReviewer = reviewer();
  // Correlation IDs are not unique, even for one reviewer and supplier.
  const decisionCorrelationId = randomUUID();
  /** A union administrator who also belongs to the supplier organization. */
  const memberReviewer = () =>
    `Bearer ${multiMemberActor(unionOrg, [supplierOrg], ['UNION_ADMIN'])}`;

  async function registerAndSubmit(org: string, capabilities: string[]) {
    const registered = await http()
      .post('/v1/suppliers')
      .set('authorization', `Bearer ${supplierActor(org)}`)
      .send({ displayName: 'A workshop', capabilities })
      .expect(201);
    const submitted: string[] = [];
    for (const capability of capabilities) {
      const response = await http()
        .post(`/v1/suppliers/${registered.body.id}/qualifications`)
        .set('authorization', `Bearer ${supplierActor(org)}`)
        .send({ capability, evidence: [{ documentId: `DOC-VIS-${capability}` }] })
        .expect(201);
      submitted.push(response.body.id);
    }
    return { id: registered.body.id as string, submitted };
  }

  beforeAll(async () => {
    api = await startApi();
    await cleanup(api.prisma, organizations);

    const supplier = await registerAndSubmit(supplierOrg, ['WORKSHOP_SERVICE', 'GOODS_SUPPLY']);
    supplierId = supplier.id;
    [rejectedId, approvedId] = supplier.submitted as [string, string];

    const rejected = await http()
      .post(`/v1/suppliers/${supplierId}/qualifications/${rejectedId}/reject`)
      .set('authorization', decisionReviewer)
      .set('x-correlation-id', decisionCorrelationId)
      .send({ reason: REJECT_REASON, note: REJECT_NOTE })
      .expect(200);
    rejectAnswer = rejected.body;
    await http()
      .post(`/v1/suppliers/${supplierId}/qualifications/${approvedId}/approve`)
      .set('authorization', decisionReviewer)
      .set('x-correlation-id', decisionCorrelationId)
      .send({ note: APPROVE_NOTE })
      .expect(200);

    const other = await registerAndSubmit(otherSupplierOrg, ['CONTRACTING']);
    otherSupplierId = other.id;
    await http()
      .post(`/v1/suppliers/${otherSupplierId}/qualifications/${other.submitted[0]}/reject`)
      .set('authorization', reviewer())
      .send({ reason: 'No contracting references were named', note: 'Second attempt' })
      .expect(200);
  });

  afterAll(async () => {
    await cleanup(api.prisma, organizations);
    await api.close();
  });

  const read = async (token: string) =>
    (await http().get(`/v1/suppliers/${supplierId}`).set('authorization', token).expect(200))
      .body as { qualifications: Record<string, unknown>[] };
  const qualification = (body: { qualifications: Record<string, unknown>[] }, id: string) =>
    body.qualifications.find((row) => row.id === id)!;

  describe('the supplier’s own organization', () => {
    it('recovers a decided submission only for its applicant and refuses a reused correlation ID', async () => {
      const applicant = `Bearer ${multiMemberActor(lookupOrg, [otherSupplierOrg], ['SUPPLIER'])}`;
      const capability = 'GOODS_SUPPLY';
      const registered = await http()
        .post('/v1/suppliers')
        .set('authorization', applicant)
        .send({ displayName: 'A parts supplier', capabilities: [capability] })
        .expect(201);
      const supplierId = registered.body.id as string;
      const path = `/v1/suppliers/${supplierId}/qualifications`;
      const correlationId = randomUUID();
      const submit = (documentId: string) =>
        http()
          .post(path)
          .set('authorization', applicant)
          .set('x-correlation-id', correlationId)
          .send({ capability, evidence: [{ documentId }] })
          .expect(201);
      const lookup = (token: string) =>
        http().post(`${path}/lookup`).set('authorization', token).send({ correlationId });
      const original = await submit('DOC-ORIGINAL');
      await http()
        .post(`${path}/${original.body.id}/reject`)
        .set('authorization', reviewer())
        .send({ reason: REJECT_REASON, note: REJECT_NOTE })
        .expect(200);

      const recovered = await lookup(applicant)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(recovered.body).toEqual({
        id: original.body.id,
        supplierId,
        capability,
        submittedAt: original.body.submittedAt,
        state: 'REJECTED',
        supplierStatus: 'ACTIVE',
        current: false,
      });
      await lookup(applicant).expect(200, recovered.body);
      await lookup(`Bearer ${supplierActor(lookupOrg)}`).expect(404);
      await lookup(applicant).set('x-organization-id', otherSupplierOrg).expect(404);
      await lookup(reviewer()).expect(403);
      await http().post(`${path}/lookup`).send({ correlationId }).expect(401);

      await submit('DOC-CORRECTION');
      await lookup(applicant).expect(404);
    });

    it('checks all rejected documents on direct corrections and isolates concurrent retries', async () => {
      const capability = 'WORKSHOP_SERVICE';
      const owner = await registerAndSubmit(correctionOrg, [capability]);
      const other = await registerAndSubmit(retryOrg, [capability]);
      const reject = (id: string, attempt: string) =>
        http()
          .post(`/v1/suppliers/${id}/qualifications/${attempt}/reject`)
          .set('authorization', reviewer())
          .send({ reason: REJECT_REASON, note: REJECT_NOTE })
          .expect(200);
      const submit = (org: string, id: string, ...documents: string[]) =>
        http()
          .post(`/v1/suppliers/${id}/qualifications`)
          .set('authorization', `Bearer ${supplierActor(org)}`)
          .send({ capability, evidence: documents.map((documentId) => ({ documentId })) });

      await reject(owner.id, owner.submitted[0]!);
      await reject(other.id, other.submitted[0]!);
      const second = await submit(correctionOrg, owner.id, 'DOC-SECOND', 'DOC-EXTRA').expect(201);
      await reject(owner.id, second.body.id);

      for (const documents of [
        ['DOC-FRESH', ` DOC-VIS-${capability} `],
        ['DOC-EXTRA', 'DOC-FRESH'],
      ]) {
        const refused = await submit(correctionOrg, owner.id, ...documents).expect(422);
        expect(refused.body.code).toBe('BUSINESS_RULE_VIOLATION');
        expect(refused.text).not.toContain('DOC-');
        expect(refused.text).not.toContain(REJECT_NOTE);
      }

      const [first, retry] = await Promise.all([
        submit(correctionOrg, owner.id, 'DOC-FRESH'),
        submit(correctionOrg, owner.id, 'DOC-FRESH'),
        submit(retryOrg, owner.id, 'DOC-SECOND').expect(404),
        submit(retryOrg, other.id, 'DOC-SECOND').expect(201),
      ]);
      expect([first.status, retry.status].sort()).toEqual([201, 422]);
      const created = first.status === 201 ? first : retry;
      const duplicate = first.status === 422 ? first : retry;
      expect(created.body).toMatchObject({ state: 'SUBMITTED', current: false });
      expect(duplicate.body.code).toBe('BUSINESS_RULE_VIOLATION');

      for (const [org, id, count, documentId] of [
        [correctionOrg, owner.id, 3, 'DOC-FRESH'],
        [retryOrg, other.id, 2, 'DOC-SECOND'],
      ] as const) {
        const response = await http()
          .get(`/v1/suppliers/${id}`)
          .set('authorization', `Bearer ${supplierActor(org)}`)
          .expect(200);
        const history = response.body.qualifications as Record<string, unknown>[];
        expect(history).toHaveLength(count);
        expect(history.filter((row) => row.state === 'SUBMITTED')).toMatchObject([
          { current: false, evidence: [{ documentId }] },
        ]);
        expect(response.text).not.toContain(REJECT_NOTE);
      }
    });

    it.each([['SUPPLIER'], ['ORGANIZATION_ADMIN'], ['WORKSHOP']])(
      'as %s reads the rejection reason and no reviewer note',
      async (role) => {
        const body = await read(`Bearer ${actor(supplierOrg, [role])}`);

        expect(qualification(body, rejectedId).rejectionReason).toBe(REJECT_REASON);
        expect(qualification(body, approvedId).rejectionReason).toBeNull();
        for (const row of body.qualifications) {
          expect(Object.keys(row)).not.toContain('decisionNote');
        }
        expect(JSON.stringify(body)).not.toContain(REJECT_NOTE);
        expect(JSON.stringify(body)).not.toContain(APPROVE_NOTE);
      },
    );
  });

  describe('a platform reviewer', () => {
    it('recovers only its own decision for the exact tenant, supplier and application', async () => {
      const lookup = ({
        id = rejectedId,
        token = decisionReviewer,
        supplierOrganizationId = supplierOrg,
        supplier = supplierId,
        correlationId = decisionCorrelationId,
      }) =>
        http()
          .post(`/v1/suppliers/${supplier}/qualifications/${id}/decision/lookup`)
          .set('authorization', token)
          .send({ supplierOrganizationId, correlationId });

      for (const [id, capability, state] of [
        [approvedId, 'GOODS_SUPPLY', 'APPROVED'],
        [rejectedId, 'WORKSHOP_SERVICE', 'REJECTED'],
      ] as const) {
        const { body } = await lookup({ id })
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        expect(body).toEqual({
          id,
          supplierId,
          capability,
          state,
          decidedAt: expect.any(String),
          supplierStatus: 'ACTIVE',
          current: state === 'APPROVED',
        });
      }

      await lookup({ token: memberReviewer() }).expect(403);
      await lookup({ token: `Bearer ${supplierActor(supplierOrg)}` }).expect(403);
      for (const miss of [
        { token: reviewer() },
        { supplierOrganizationId: otherSupplierOrg },
        { supplier: otherSupplierId },
        { id: 'QLF_MISSING' },
        { correlationId: randomUUID() },
      ]) {
        const { body, text } = await lookup(miss).expect(404);
        expect(body.code).toBe('NOT_FOUND');
        for (const value of [REJECT_NOTE, REJECT_REASON, 'DOC-VIS', decisionCorrelationId]) {
          expect(text).not.toContain(value);
        }
      }
    });

    it('reads both, from another organization', async () => {
      const body = await read(reviewer());

      expect(qualification(body, rejectedId)).toMatchObject({
        rejectionReason: REJECT_REASON,
        decisionNote: REJECT_NOTE,
      });
      expect(qualification(body, approvedId).decisionNote).toBe(APPROVE_NOTE);
    });

    it('reads both as a system administrator with no tenant', async () => {
      const body = await read(`Bearer ${systemAdminWithoutTenant()}`);

      expect(qualification(body, rejectedId).decisionNote).toBe(REJECT_NOTE);
    });

    it('is answered the note on the decision it just made', () => {
      expect(rejectAnswer).toMatchObject({
        id: rejectedId,
        state: 'REJECTED',
        rejectionReason: REJECT_REASON,
        decisionNote: REJECT_NOTE,
      });
    });

    it('reads no note on the record of a supplier it belongs to', async () => {
      // Platform scope, so the record is readable — but this is the supplier's
      // side reading its own file (the membership-set rule of self-judgement).
      const body = await read(memberReviewer());

      expect(qualification(body, rejectedId).rejectionReason).toBe(REJECT_REASON);
      expect(JSON.stringify(body)).not.toContain(REJECT_NOTE);
      expect(JSON.stringify(body)).not.toContain(APPROVE_NOTE);
    });

    it('reads, in the review queue, the notes of every supplier but the one it belongs to', async () => {
      const queue = async (token: string) => {
        const rows: Record<string, unknown>[] = [];
        let cursor: string | null = null;
        for (let pages = 0; pages < 200; pages += 1) {
          const response: request.Response = await http()
            .get(
              `/v1/suppliers/qualifications?state=REJECTED&limit=100${cursor ? `&cursor=${cursor}` : ''}`,
            )
            .set('authorization', token)
            .expect(200);
          rows.push(...response.body.items);
          if (!response.body.hasMore) break;
          cursor = response.body.nextCursor;
        }
        return rows;
      };

      const member = await queue(memberReviewer());
      const own = member.find((row) => row.id === rejectedId)!;
      const other = member.find((row) => row.supplierId === otherSupplierId)!;
      expect(Object.keys(own)).not.toContain('decisionNote');
      expect(own.rejectionReason).toBe(REJECT_REASON);
      expect(other.decisionNote).toBe('Second attempt');

      const unrelated = await queue(reviewer());
      expect(unrelated.find((row) => row.id === rejectedId)!.decisionNote).toBe(REJECT_NOTE);
    });
  });

  describe('the row', () => {
    it('stores the reason beside the private note', async () => {
      const row = await runUnscoped('the suite reads the row directly', () =>
        api.prisma.client.qualification.findUniqueOrThrow({ where: { id: rejectedId } }),
      );

      expect(row.rejectionReason).toBe(REJECT_REASON);
      expect(row.decisionNote).toBe(REJECT_NOTE);
    });

    it('refuses a new rejection without a reason, and a reason on anything but a rejection', async () => {
      const { submitted } = await registerAndSubmit(apiTenant('VIS-CHECKS'), ['GOODS_SUPPLY']);
      const id = submitted[0]!;
      const decide = (state: string, reason: string | null) =>
        runUnscoped(
          'the suite writes past the service to reach the constraint',
          () =>
            api.prisma.client.$executeRaw`
            UPDATE "qualification"
               SET "state" = ${state}::"QualificationState",
                   "decided_by" = 'USR-CHECK',
                   "decided_at" = now(),
                   "decided_correlation_id" = 'corr-check',
                   "rejection_reason" = ${reason}
             WHERE "id" = ${id}`,
        );

      await expect(decide('REJECTED', null)).rejects.toThrow(
        /ck_qualification_rejected_has_reason/,
      );
      await expect(decide('APPROVED', 'A reason on an approval')).rejects.toThrow(
        /ck_qualification_rejection_reason_shape/,
      );
      await expect(decide('REJECTED', '   ')).rejects.toThrow(
        /ck_qualification_rejection_reason_shape/,
      );
      await expect(decide('REJECTED', 'A real stated reason')).resolves.toBe(1);

      const organizationId = (
        await runUnscoped('cleanup of the extra tenant', () =>
          api.prisma.client.qualification.findUniqueOrThrow({ where: { id } }),
        )
      ).organizationId;
      await cleanup(api.prisma, [organizationId]);
    });
  });
});
