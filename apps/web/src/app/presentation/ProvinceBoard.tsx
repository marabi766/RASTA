'use client';
import { ArrowLeft, ChevronLeft, ChevronRight, Clock3, Landmark, MapPin, Search, Users, X } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toPersianDigits } from '@/lib/format';
import type { ProvinceSnapshot } from '@/server/province-overview';
import { YazdMap } from './YazdMap';
import { YazdSkyline } from './YazdSkyline';
import s from './province.module.css';

const number=(n:number)=>toPersianDigits(String(n));
const normalize=(v:string)=>v.normalize('NFKC').replace(/[يى]/g,'ی').replace(/ك/g,'ک').replace(/[\s\u200c،]/g,'');
const size=8;
type Office=ProvinceSnapshot['offices'][number];
export function ProvinceBoard({data,readOnly=false,compact=false,initialCounty='',initialMap=false,initialPending=false}:{data:ProvinceSnapshot;readOnly?:boolean;compact?:boolean;initialCounty?:string;initialMap?:boolean;initialPending?:boolean}){
 const [county,setCounty]=useState(initialCounty);
 const [map,setMap]=useState(initialMap);
 const [byGrade,setByGrade]=useState(false);
 const [search,setSearch]=useState('');
 const [pending,setPending]=useState(initialPending);
 const [page,setPage]=useState(0);
 const counties=new Set(data.offices.map(row=>row.county));
 const dimension=(row:Office)=>byGrade?(row.grade===null?'بدون درجه':'درجه '+number(row.grade)):row.county;
 const totals=new Map<string,number>();
 for(const o of data.offices)totals.set(dimension(o),(totals.get(dimension(o))??0)+1);
 const groups=Array.from(totals.entries()).sort((a,b)=>b[1]-a[1]);
 const max=groups[0]?.[1]??1;
 const requested=data.offices.reduce((a,b)=>a+(b.pending??0),0);
 const filtered=data.offices.filter(row=>(!county||dimension(row)===county)&&(!pending||!!row.pending)&&normalize(row.name+row.county+row.district).includes(normalize(search)));
 const visible=filtered.slice(page*size,(page+1)*size);
 const showRows=map||!compact||county!==''||pending;
 function choose(k:string){
  setCounty(k===county?'':k);setPage(0);setSearch('');
 }
 function reset(){setPage(0);setSearch('');setCounty('');setPending(false)}
 return <section className={s.wrap} aria-label="نمای دهیاری‌های استان یزد">
  <div className={s.layout} data-map={map}>
   <div className={s.scene}>
    <div className={s.place}><MapPin size={17} aria-hidden/> استان یزد</div>
    <div className={s.value}><b>{number(data.offices.length)}</b> دهیاری <span>در {number(counties.size)} شهرستان</span></div>
    {map&&<div className={s.selection} aria-live="polite">
    <strong>{county?'شهرستان '+county:'همه شهرستان‌ها'}</strong>
    <p>{number(filtered.length)} دهیاری</p>
    <a href="#province-directory">مشاهده فهرست ↓</a></div>}
    <YazdSkyline/>
   </div>
   <div className={s.chart}>
    <div className={s.row}>
      <h2>توزیع دهیاری‌ها</h2>
      <div className={s.switch} role="group" aria-label="دسته‌بندی نمودار">
       {['شهرستان','درجه مصوب'].map((label,i)=><button type="button" key={label} aria-pressed={!map&&byGrade===!!i} onClick={()=>{setMap(false);setByGrade(!!i);reset()}}>{label}</button>)}
       <button type="button" aria-pressed={map} onClick={()=>{setByGrade(false);setMap(true);reset()}}>نقشه</button>
      </div>
    </div>
    {map?<YazdMap groups={groups} active={county} choose={choose}/>:<div className={s.bars} role="group" aria-label="فیلتر دهیاری‌ها">
     {groups.map(([label,count])=><button type="button" aria-pressed={county===label} aria-label={label+'، '+number(count)+' دهیاری'} className={s.bar} key={label} onClick={()=>choose(label)}>
       <span className={s.track}><b>{number(count)}</b>
          <svg aria-hidden="true" focusable="false" width="32" height={String(count*100/max)+'%'}><rect width="100%" height="100%" /></svg>
       </span>
       <span>{label}</span>
     </button>)}
    </div>}
   </div>
  </div>
  <div className={s.tools}>
   {readOnly?<a href="#province-directory" onClick={()=>{reset();setSearch('');setPending(false)}}><Landmark size={18}/> همه دهیاری‌ها <strong>{number(data.total)}</strong></a>:<Link href="/platform/organizations" prefetch={false}><Landmark size={18}/><span>همه سازمان‌ها</span><strong>{number(data.total)}</strong><ArrowLeft size={16}/></Link>}
   {data.pending!==null?<button type="button" aria-pressed={pending} onClick={()=>{reset();setPending(!pending)}}><Clock3 size={18}/><span>درخواست‌های عضویت دهیاری‌ها</span><strong>{number(requested)}</strong><ChevronLeft size={16}/></button>:<span>وضعیت درخواست‌ها در دسترس نیست.</span>}
   {compact&&<Link href="/platform"><span>مدیریت سامانه</span><ArrowLeft size={17}/></Link>}
  </div>
  {showRows&&<div className={s.list} id="province-directory">
   <div className={s.row}>
     <h2 aria-live="polite">{pending?'در انتظار تأیید هویت':'فهرست دهیاری‌ها'} <small>{number(filtered.length)} دهیاری</small></h2>
     {county&&<button className={s.chip} type="button" onClick={()=>choose(county)}>{county}<X size={15}/></button>}
     <label htmlFor="province-search" className={s.search}><Search size={18} aria-hidden/><input id="province-search" type="search" aria-label="جست‌وجوی دهیاری" placeholder="نام دهیاری، بخش یا شهرستان" value={search} onChange={e=>{setSearch(e.target.value);setPage(0)}}/></label>
   </div>
   <div className={s.line} aria-hidden="true"><span>دهیاری</span><span>شهرستان و بخش</span><span>درجه مصوب</span><span>درخواست عضویت</span><span>{readOnly?'سمت':'پرونده'}</span></div>
   {visible.map(o=><div key={o.id} className={s.line} data-office="">
     <b>{o.name}</b>
     <span>{o.county}{o.district?' / '+o.district:''}</span>
     <span>{o.grade===null?'—':number(o.grade)}</span>
     <span className={s.state} data-waiting={!!o.pending}>{o.pending===null?'نامشخص':o.pending?number(o.pending)+' در انتظار تأیید':'بدون درخواست'}</span>
     {readOnly?<span>دهیار</span>:<Link href={'/platform/organizations/'+encodeURIComponent(o.id)+'/members'} prefetch={false} aria-label={'اعضای '+o.name}><Users size={16}/> اعضا <ChevronLeft size={14}/></Link>}
   </div>)}
   {!visible.length&&<div className={s.empty}>دهیاری با این مشخصات پیدا نشد. <button onClick={reset}>پاک کردن فیلترها</button></div>}
   {filtered.length>size&&<div className={s.pages}>
     <button disabled={!page} onClick={()=>setPage(page-1)} aria-label="صفحه قبل"><ChevronRight size={17}/></button>
     <span aria-live="polite">صفحه {number(page+1)} از {number(Math.ceil(filtered.length/size))}</span>
     <button disabled={page+1>=Math.ceil(filtered.length/size)} onClick={()=>setPage(page+1)} aria-label="صفحه بعد"><ChevronLeft size={17}/></button>
   </div>}
  </div>}
 </section>
}
