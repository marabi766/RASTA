/** @jest-environment node */
import { summarize } from './work-insights';
import type { DemandRecord,AggregationRecord } from './demands';
const one={id:'D_1',organizationId:'ORG_A',productId:'X',aggregationId:'A',note:'ابزار'} as DemandRecord;
const group={id:'A',organizationId:'ORG_A',productId:'X',setting:{minQuantity:12},totalQuantity:23,demandCount:2,status:'OPEN'} as AggregationRecord;
it('uses the server total once and does not add totals for different products',()=>{
 const rows=summarize([one,{...one,id:'D_2'}],[group],'abc');
 expect(rows).toHaveLength(1);
 expect(rows[0]?.amount).toBe(23);
});
it('does not pair a demand to a foreign organization or another product',()=>{
 expect(summarize([one],[{...group,organizationId:'ORG_B'},{...group,productId:'Y'}],'abc')).toEqual([]);
});
