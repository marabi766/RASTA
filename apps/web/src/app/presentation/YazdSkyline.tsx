import s from './province.module.css';

function Tower({x,y,h,w}:{x:number;y:number;h:number;w:number}){
 return <g transform={'translate('+x+' '+y+')'}>
   <path fill="var(--yazd-wall)" d={'M0 0h'+w+'v'+h+'H0z'}/>
   <path fill="var(--yazd-wall-shade)" d={'M'+w+' 0l11 6v'+h+'l-11 -6z'}/>
   <path d={'M-3 0H'+(w+2)+'l12 6M-2 5H'+w+'M-2 45H'+w+'l12 5M0 49H'+w} stroke="var(--yazd-stone)" fill="none" strokeWidth="1.5"/>
   {Array.from({length:5},(_,i)=><path key={i} fill="var(--yazd-recess)" d={'M'+(3+i*(w-4)/5)+' 41v-28l2 -4 2 4v28z'}/>)}
   {[2,6].map(i=><path key={i} fill="var(--yazd-foreground-shade)" d={'M'+(w+i)+' '+(10+i/2)+'l2 1v32l-2 -1z'}/>)}
   <path d={'M4 57H'+(w-4)+'v'+(h-59)+'H4Z'} fill="none" stroke="var(--yazd-outline)"/>
 </g>
}
export function YazdSkyline(){
 return <svg className={s.sky} aria-hidden="true" viewBox="0 0 420 166" preserveAspectRatio="xMidYMax meet">
  <circle cx="280" cy="83" r="52" fill="var(--yazd-sun)"/>
  {[62,71].map(r=><circle key={r} cx="280" cy="83" r={r} fill="none" stroke="var(--yazd-sunlight)" opacity=".22"/>)}
  <g className={s.flock} fill="none" stroke="var(--yazd-bird)" strokeWidth="1.6" strokeLinecap="round">
    <path d="M167 47q7-2 10 4q4-8 12-8m-39 17q5-1 8 3q2-6 7-6m33-21q4-1 7 3q3-5 8-5"/>
  </g>
  <path d="m0 87 54-22 49 24 61-16 46 20 57-10 34 8 63-28 56 13v90H0" fill="var(--yazd-dome)"/>
  <path d="m0 102 73-25 99 23 37-6 59 12 88-29 64 10v79H0" fill="var(--yazd-front)"/>
  <Tower x={61} y={38} w={33} h={107}/><Tower x={109} y={16} w={39} h={118}/>
  <Tower x={336} y={58} w={32} h={93}/>
  <path d="M166 135v-19h15q0-24 29-34v-6h3v6q29 10 29 34h17v20" fill="var(--yazd-upper)"/>
  <path d="M207 82q-16 15-14 34m20-34q22 18 15 34m-16-34v34" stroke="var(--yazd-sky)" fill="none"/>
  <path d="M0 119h14q12-43 50 0h25v-12h53v20h19v-10h98v-12h18q4-15 24-19 20 4 25 19h58v-7h36v68H0" fill="var(--yazd-roof)"/>
  <path d="M0 135h81v-13h46v16h26v-10h131v13h19v-21h53v11h64v35H0" fill="var(--yazd-foreground)"/>
  <path d="M0 135h81v-13h46v16h26v-10h131v13h19v-21h53v11h64" fill="none" stroke="var(--yazd-light)" strokeWidth="1.4"/>
  {[14,36,58,87,108,161,182,203,224,245,266,311,333,365,387].map((x,i)=><path key={x} transform={'translate('+x+' '+(x<80||x>350?7:0)+')'} d="M0 158v-14q0-6 6-9 6 3 6 9v14" fill={i%4===0?'var(--yazd-window)':'var(--yazd-plinth)'}/>)}
 </svg>
}
