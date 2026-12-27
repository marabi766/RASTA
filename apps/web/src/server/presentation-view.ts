import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { pageHref } from './page-context';
import type { WebSession } from './session';
import { actingOrganizationId, sessionRoles } from './session-organization';

export function canPresent(session: WebSession) {
  const subject=process.env.RASTA_VIEW_SUBJECT;
  const tenant=process.env.RASTA_VIEW_ORG;
  return !!subject && !!tenant && session.subject===subject &&
    actingOrganizationId(session)===tenant && !!sessionRoles(session)?.includes('ORGANIZATION_ADMIN');
}
const id=z.string().regex(/^[a-f0-9]{14}$/);
const date=z.string().datetime({offset:true});
const count=z.number().int().nonnegative();
const report=z.object({
  asOf:date,
  offices:z.array(z.object({id,name:z.string(),county:z.string(),district:z.string(),grade:count.nullable(),pending:count})),
  agenda:z.array(z.object({county:z.string(),date,count})),
  groups:z.array(z.object({id,product:id,title:z.string(),submitted:date,status:z.string(),amount:count,
    needs:count,threshold:count,opened:date,closes:date})),
});
export async function presentationView(session:WebSession){
  if (!canPresent(session)) return null;
  try {
    const data=report.parse(JSON.parse(await readFile('/var/lib/rasta-present/view.json','utf8')));
    const groups=data.groups.map(g=>({...g,href:pageHref(session, '/procurement/insights', { group: g.id })+'#selected-group'}));
    return {...data,groups};
  }catch{return null}
}
