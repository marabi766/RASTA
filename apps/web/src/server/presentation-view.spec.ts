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
