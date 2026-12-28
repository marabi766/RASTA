import {canPresent,presentationView} from './presentation-view';
import {actingOrganizationId,sessionRoles} from './session-organization';
import type { WebSession } from './session';
import { readFile } from 'node:fs/promises';

jest.mock('./session-organization',()=>({actingOrganizationId:jest.fn(),sessionRoles:jest.fn()}));
jest.mock('node:fs/promises',()=>({readFile:jest.fn()}));
const approved={subject:'pinned'} as WebSession;
const env=process.env;
beforeEach(()=>{
 process.env={...env,RASTA_VIEW_SUBJECT:'pinned',RASTA_VIEW_ORG:'allowed'};
 jest.mocked(actingOrganizationId).mockReturnValue('allowed');
 jest.mocked(sessionRoles).mockReturnValue(['ORGANIZATION_ADMIN']);
 delete process.env.RASTA_VIEW_ADDITIONAL_SUBJECTS;
 jest.clearAllMocks();
});
afterEach(()=>{process.env=env});
it('matches only the configured presenter in the assigned tenant',()=>{
 expect(canPresent(approved)).toBe(true);
 expect(canPresent({...approved,subject:'different'})).toBe(false);
 jest.mocked(actingOrganizationId).mockReturnValue('other');
 expect(canPresent(approved)).toBe(false);
});
it('never loads a report without the role, even for the same subject',async()=>{
 jest.mocked(sessionRoles).mockReturnValue([]);
 expect(await presentationView(approved)).toBeNull();
 expect(readFile).not.toHaveBeenCalled();
});
it('fails closed without configuration and on invalid report',async()=>{
 delete process.env.RASTA_VIEW_SUBJECT;
 expect(canPresent(approved)).toBe(false);
 process.env.RASTA_VIEW_SUBJECT='pinned';
 jest.mocked(readFile).mockResolvedValueOnce('{}');
 expect(await presentationView(approved)).toBeNull();
});
it('drops extra fields on the public-facing projection',async()=>{
 jest.mocked(readFile).mockResolvedValueOnce(JSON.stringify({asOf:new Date().toISOString(),offices:[],agenda:[],groups:[],private:'omit'}));
 expect(await presentationView(approved)).toEqual({asOf:expect.any(String),offices:[],agenda:[],groups:[]});
});

describe('individual presentation assignments', () => {
  const alternate = { subject: '11111111-2222-4333-8444-555555555555' } as WebSession;

  beforeEach(() => {
    process.env.RASTA_VIEW_ADDITIONAL_SUBJECTS = JSON.stringify([alternate.subject]);
  });

  it('keeps the primary presenter and matches only an exact additional subject', () => {
    expect(canPresent(approved)).toBe(true);
    expect(canPresent(alternate)).toBe(true);
    expect(canPresent({ subject: alternate.subject.slice(0, -1) } as WebSession)).toBe(false);
    expect(canPresent({ subject: '11111111-2222-4333-8444-555555555556' } as WebSession)).toBe(false);
  });

  it('does not read tenant data for another organization or a different role', async () => {
    jest.mocked(actingOrganizationId).mockReturnValue('other');
    expect(await presentationView(alternate)).toBeNull();
    jest.mocked(actingOrganizationId).mockReturnValue('allowed');
    jest.mocked(sessionRoles).mockReturnValue(['SYSTEM_ADMIN']);
    expect(await presentationView(alternate)).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each(['RASTA_VIEW_SUBJECT', 'RASTA_VIEW_ORG'])('requires %s', (key) => {
    delete process.env[key];
    expect(canPresent(alternate)).toBe(false);
  });

  it.each(['bad json', '"*"', '["*"]', '[]', 'null', '["' + alternate.subject + '",null]'])(
    'rejects a non-list or invalid selection %s without affecting the primary presenter',
    (value) => {
      process.env.RASTA_VIEW_ADDITIONAL_SUBJECTS = value;
      expect(canPresent(alternate)).toBe(false);
      expect(canPresent(approved)).toBe(true);
    },
  );
});
