import { canonicalDateInput,displayJalaliInput,jalaliDaysInMonth,JALALI_MONTHS } from '@/lib/format/jalali-input';
import { toPersianDigits } from '@/lib/format';
export const fa=(n:number)=>toPersianDigits(String(n));
const date=new Intl.DateTimeFormat('en-US-u-ca-persian',{timeZone:'Asia/Tehran',year:'numeric',month:'numeric',day:'numeric'});
export function localDay(value:string):[number,number,number]{
 const parts=date.formatToParts(new Date(value));
 const part=(k:string)=>Number(parts.find(p=>p.type===k)?.value);
 return [part('year'),part('month'),part('day')];
}
export function stamp(value:string){
 const [y,m,d]=localDay(value);
 return fa(d)+' '+JALALI_MONTHS[m-1]+' '+fa(y);
}
export function monthGrid(y:number,m:number){
 const iso=canonicalDateInput(displayJalaliInput(y,m,1),false);
 if(!iso)throw new Error('Invalid calendar month');
 const offset=(new Date(iso+'T12:00:00Z').getUTCDay()+1)%7;
 return {offset,length:jalaliDaysInMonth(y,m)};
}
export type AgendaItem={key:string;kind:'registration'|'message'|'closing'|'submitted';title:string;body:string;date:string;href?:string;unread?:boolean;priority?:boolean};
