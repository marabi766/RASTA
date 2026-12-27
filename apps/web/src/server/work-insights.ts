import { provincePageEnabled } from './province';
import { withContext } from '@/lib/page-context';
import { canUseDemands } from './demand-commands';
import { fetchDemands, fetchDemandAggregation, type DemandRecord, type AggregationRecord } from './demands';
import { webServerEnv } from './env';
import { pageContext } from './page-context';
import type { WebSession } from './session';
import { actingOrganizationId, sessionWriteRoles } from './session-organization';

export function buyer(session:WebSession){
 return provincePageEnabled('/fleet-insights') && provincePageEnabled('/procurement/demands') && !!actingOrganizationId(session)&&canUseDemands(sessionWriteRoles(session),webServerEnv());
}
export type BuyWindow={
 id:string; product:string; title:string; amount:number; needs:number; threshold:number;
 closes:string; opened:string; status:string; href:string;
};
export function summarize(demands:DemandRecord[],windows:AggregationRecord[],context:string){
 return windows.flatMap((w):BuyWindow[]=>{
  const first=demands.find(d=>d.aggregationId===w.id&&d.organizationId===w.organizationId&&d.productId===w.productId);
  if(!first)return [];
  return [{id:w.id,product:w.productId,title:first.note?.trim()||'کالای '+w.productId.slice(-6),amount:w.totalQuantity,needs:w.demandCount,
   threshold:w.setting.minQuantity,closes:w.closesAt,opened:w.openedAt,status:w.status,
   href:withContext(context,'/procurement/demands/'+encodeURIComponent(first.id))}];
 });
}
export async function purchasing(session:WebSession){
 if(!buyer(session))return null;
 const demands:DemandRecord[]=[];
 let cursor:string|undefined;
 let partial=false;
 const seen=new Set<string>();
 for(let i=0;i<5;i++){
  const result=await fetchDemands(session,{cursor});
  if(result.kind!=='OK')return null;
  demands.push(...result.data.items);
  cursor=result.data.nextCursor??undefined;
  if(!cursor)break;
  if(seen.has(cursor))return null;
  seen.add(cursor);
 }
 partial=!!cursor;
 const active = actingOrganizationId(session);
 if (!active || demands.some(d => d.organizationId !== active)) return null;
 const byId = new Map<string, DemandRecord>();
 for (const demand of demands) {
   const known = byId.get(demand.aggregationId);
   if (known && (known.productId !== demand.productId || known.organizationId !== demand.organizationId)) return null;
   byId.set(demand.aggregationId, demand);
 }
 const distinct = [...byId.values()];
 const ids=distinct.slice(0,40);
 if(ids.length!==distinct.length)partial=true;
 const windows:AggregationRecord[]=[];
 for(let i=0;i<ids.length;i+=4){
  const batch=await Promise.all(ids.slice(i,i+4).map(demand=>fetchDemandAggregation(session,demand)));
  for(const entry of batch){
    if(entry.kind==='OK')windows.push(entry.data);
    else if(entry.kind==='FORBIDDEN'||entry.kind==='MALFORMED')return null;
    else partial=true;
  }
 }
 const ctx=pageContext(session);
 const groups=summarize(demands,windows,ctx);
 return {groups,partial:partial||groups.length!==windows.length,entries:demands.map(d=>({
   id:d.id,status:d.status,date:d.submittedAt,title:d.note?.trim()||'ثبت نیاز خرید',href:withContext(ctx,'/procurement/demands/'+encodeURIComponent(d.id)),
 }))};
}
