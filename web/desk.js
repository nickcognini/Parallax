'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=v=>v==null||!Number.isFinite(v)?'—':v.toLocaleString('en-US',{maximumSignificantDigits:6});
const cash=v=>v==null?'—':'$'+Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1}).format(v);
const pct=v=>v==null?'—':(v>0?'+':'')+v.toFixed(2)+'%';
const et=t=>t?new Date(t).toLocaleString('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit'})+' ET':'Pending';
const color=d=>d>0?'up':d<0?'down':'neutral';
const signed=v=>'<span class="'+color(v)+'">'+pct(v)+'</span>';
const side=d=>'<b class="'+color(d)+'">'+(d===1?'Long':d===-1?'Short':'Mixed')+'</b>';
const delta=x=>x.prev?100*(x.p/x.prev-1):null;
const token=s=>'<span class="symbol"><span class="token '+s+'">'+({BTC:'₿',ETH:'◆',SOL:'≋',HYPE:'H'}[s]||s.split(':').pop()[0])+'</span><b>'+s+'</b></span>';
const rules={
 'Volume retest':'An hourly close broke its preceding 24-hour high or low. A later 15m bar touched the fixed level and held within 0.30% on at least 1.2× prior 20-bar volume.',
 'Range rejection':'The previous 24 quarter-hours alternated between the outer fifths at least four times with limited drift. The latest bar pierced an edge and reversed into its outer quarter.',
 'Failed break':'A reversing 15m bar pierced a six-hour edge and finished back in the outer quarter. The range did not meet the rotation test.',
 'Compression break':'The previous eight candles fit within three average true ranges. A 15m close broke that box on at least 1.5× average volume.',
 'Trend pullback':'The 20- and 80-bar averages were in trend order. Price tested the faster average and closed through the previous bar in the trend direction.',
 'BTC divergence':'BTC moved at least 0.30% in one hour. This market moved the other way and cleared the prior four bars.',
 'VWAP return':'After 16 UTC session bars, price crossed a two-deviation band and closed back toward the volume-weighted average on 1.5× volume.'
};
const pages=['Plans','Markets','Wallets','Results'];
let page='Plans',kind='All',view='Waiting',limit=30,selected='',focusPlan=null,chart=[],chartEnd=0;
let data={markets:[],plans:[],stats:{},recent:[],health:{}},by=new Map(),connected=false,last=0,busy=false;
let filters=[],saved=[];
try{saved=JSON.parse(localStorage.getItem('px.scans')||'[]')}catch{}
const tests={
 'Liquid':x=>x.vol>=25e6&&x.oi>=1e7,
 '1.2× volume':x=>x.study?.rv>=1.2,'2× volume':x=>x.study?.rv>=2,
 'Stronger vs BTC':x=>x.study?.rs>0,'Weaker vs BTC':x=>x.study?.rs<0,
 'Uptrend':x=>x.study?.trend===1,'Downtrend':x=>x.study?.trend===-1,
 '6h rotation':x=>x.study?.box[3],'Hourly watch':x=>!!badge(x),'Wallet split':x=>bias(x),
 'Aligned':(x,p)=>p&&p.side===bias(x),
 'Long':(x,p)=>p?.side===1,'Short':(x,p)=>p?.side===-1,
 ...Object.fromEntries(Object.keys(rules).map(n=>[n,(x,p)=>p?p.name===n:x.study?.hits.some(h=>h.name===n)]))
};
function buttons(items,current,act){
 return items.map(n=>'<button data-'+act+'="'+esc(n)+'" class="'+(n===current?'active':'')+'" aria-pressed="'+(n===current)+'">'+esc(n)+'</button>').join('');
}
function controls(){
 $('nav').innerHTML=buttons(pages,page,'page');
 $('title').textContent=({'Plans':'Paper plans','Markets':'All perpetuals','Wallets':'Wallet positioning','Results':'Paper results'})[page];
 $('types').innerHTML=buttons(['All','Crypto','TradFi','Other'],kind,'type');
 $('views').innerHTML=page==='Plans'?buttons(['Waiting','With wallets','Open','All plans'],view,'view'):'';
 $('results').hidden=page!=='Results';
 $('tools').hidden=$('work').hidden=page==='Results';
 $('filterToggle').textContent='Filters'+(filters.length?' · '+filters.length:'');
 if(page==='Results')$('filters').hidden=true;
 $('pulse').hidden=page==='Results';
 $('sort').options[0].text=page==='Plans'?'Wallets first':page==='Wallets'?'Split first':'Watch first';
 $('filters').innerHTML='<p>Match every selected filter. Saved combinations stay on this device.</p>'+
 Object.keys(tests).map(k=>'<button data-test="'+k+'" class="'+(filters.includes(k)?'active':'')+'">'+k+'</button>').join('')+
 '<div class="line"><div><button data-clear>Reset</button><button data-save>Save combination</button></div><div>'+saved.map((a,i)=>'<button data-use="'+i+'">'+esc(a.join(' + '))+'</button><button aria-label="Remove saved combination" data-drop="'+i+'">×</button>').join('')+'</div></div>';
}
function spark(a){
 if(!a?.length)return '';
 const lo=Math.min(...a),hi=Math.max(...a),c=a.at(-1)>=a[0]?'#51d5ad':'#ff8c82';
 return '<svg viewBox="0 0 116 46" aria-hidden="true"><polyline fill="none" stroke="'+c+'" stroke-width="1.8" points="'+a.map((y,i)=>[i*115/(a.length-1||1),43-40*(y-lo)/(hi-lo||1)].join(',')).join(' ')+'"/></svg>';
}
let snapshot=0;
const streaming=()=>connected&&Date.now()-last<10000;
const available=()=>data.health.stream&&(streaming()||Date.now()-snapshot<12000);
function fresh(x){
 return available()&&x?.live&&Date.now()-x.at<90000;
}
function badge(x){
 const br=x.study?.br;
 if(!fresh(x)||!br||Date.now()>=br.at+14400000)return '';
 let d=(x.p/br.level-1)*br.side;
 if(d<=0||d>.00300000001)return '';
 if(br.touch&&Date.now()-br.touch<=3600000)return 'RETEST';
 return br.away?'WATCH':'';
}
function renderTop(){
 const h=data.health,ok=available();
 $('status').innerHTML='<span class="'+(ok?'up':'down')+'">● '+(ok?(streaming()?'Streaming':'Snapshot'):'Feed pending')+'</span>'+(ok&&h.lag!=null?' · '+h.lag+' ms median':'')+'<small>'+(h.studied||0)+' / '+(h.perps||0)+' studied · '+(h.priced||0)+' fresh marks</small>';
 $('pulse').innerHTML=['BTC','ETH','SOL','HYPE'].map(s=>{
  const x=by.get(s);
  return '<button data-coin="'+s+'"><div>'+token(s)+'<strong>'+fmt(x?.p)+'</strong>'+(fresh(x)?signed(delta(x))+' <span class="sub">24h</span>':'<small>Awaiting mark</small>')+'</div>'+spark(x?.spark)+'</button>';
 }).join('');
}
function chartSVG(a,p){
 if(!a.length)return '<div class="empty sub">Waiting for verified candle history</div>';
 const lines=p?[[p.limit,'Limit','#afc5ff'],[p.target,'TP','#51d5ad'],[p.stop,'Stop','#ff8c82']]:[];
 let lo=Math.min(...a.map(b=>b[3]),...lines.map(z=>z[0])),hi=Math.max(...a.map(b=>b[2]),...lines.map(z=>z[0]));
 const y=v=>16+(hi-v)/(hi-lo||1)*190,dx=406/a.length;
 let html='<svg class="chart" role="img" aria-label="Completed 15 minute candles with price levels" viewBox="0 0 488 250">';
 for(let i=0;i<5;i++){
  let v=lo+(hi-lo)*i/4;
  html+='<path stroke="#263440" d="M0 '+y(v)+'h408"/><text x="414" y="'+(y(v)+4)+'" fill="#9aaaba" font-size="12">'+fmt(v)+'</text>';
 }
 a.forEach(([t,o,h,l,c,v],i)=>{
  const col=c>=o?'#51d5ad':'#f57e76',x=(i+.5)*dx;
  html+='<g fill="'+col+'"><title>'+et(t)+' · O '+fmt(o)+' H '+fmt(h)+' L '+fmt(l)+' C '+fmt(c)+' · Vol '+fmt(v)+'</title><path d="M'+x+' '+y(l)+'V'+y(h)+'" stroke="'+col+'"/><rect x="'+(x-dx*.34)+'" y="'+Math.min(y(o),y(c))+'" width="'+dx*.68+'" height="'+Math.max(1,Math.abs(y(c)-y(o)))+'"/></g>';
 });
 for(let [v,n,c] of lines)html+='<path stroke="'+c+'" stroke-dasharray="4 3" d="M0 '+y(v)+'h408"/><rect x="0" y="'+(y(v)-9)+'" width="44" height="18" fill="#111920"/><text x="4" y="'+(y(v)+4)+'" font-size="12" fill="'+c+'">'+n+'</text>';
 return html+'<text x="0" y="235" fill="#9aaaba" font-size="12">'+et(a[0][0])+'</text><text x="406" y="235" text-anchor="end" fill="#9aaaba" font-size="12">'+et(a.at(-1)[0]+900000)+'</text></svg>';
}
function share(row){
 if(!row||!row[0]&&!row[1])return null;
 return row[0]/(row[0]+row[1])*100;
}
function split(row){
 let a=share(row);
 return a==null?'—':'<span class="'+color(a-50)+'">'+Math.max(a,100-a).toFixed(1)+'% '+(a===50?'even':a>50?'long':'short')+'</span>';
}
const ratio=p=>Math.abs((p.target-p.limit)/(p.limit-p.stop));
const titleSide=p=>p.side===1?'LONG':'SHORT';
const price=v=>Number.isFinite(v)?'$'+fmt(v):'—';
const names=['Smart · profitable','Stupid · losing'];
const age=t=>!t?'unknown':Math.max(0,Math.floor((Date.now()-t)/60000))+'m ago';
const usable=g=>g&&(!g.oldest||Date.now()-g.oldest<=5400000)&&Date.now()-snapshot<60000;
const bias=x=>usable(x.group)?x.group.bias:0;
const groupLabel=(a,d)=>a===d?'Wallets agree':a===-d?'Wallets oppose':'No clear split';
const planKey=p=>[p.s,p.name,p.side,p.posted].join('/');
const held=(x,p)=>fresh(x)&&x.study&&x.study.end>=Math.floor((Date.now()-8000)/900000)*900000&&p.cursor>=x.study.end;
const ready=(x,p)=>held(x,p)&&p.state==='Waiting'&&Date.now()<p.start+3600000&&(x.p-p.limit)*p.side>0&&(p.target-x.p)*p.side>0;
const qualifies=(x,p)=>ready(x,p)&&bias(x)===p.side;
const statusText=(x,p)=>{
 if(!['Open','Waiting'].includes(p.state))return p.state;
 if(!held(x,p))return p.state==='Open'?'Paper open · delayed':'Data delayed';
 if(p.state==='Open')return 'Open on paper';
 if(Date.now()>=p.start+3600000)return 'Checking expiry';
 if((x.p-p.limit)*p.side<=0)return 'Check next close';
 if((p.target-x.p)*p.side<=0)return 'Past target';
 return (100*Math.abs(x.p/p.limit-1)).toFixed(2)+'% to entry';
};
function reason(p){
 const up=p.side===1,level=price(p.limit),way=up?'above':'below',edge=up?'low':'high',dir=up?'rose':'fell';
 const end=p.close?' at '+price(p.close):'';
 const rv=p.rv.toFixed(2)+'× normal volume';
 switch(p.name){
 case 'Volume retest':return 'Price broke the 24h '+(up?'high':'low')+', came back to '+level+' and closed '+way+' it on '+rv+'.';
 case 'Range rejection':return 'Price crossed the 6h '+edge+' at '+level+' and closed back inside a range it had crossed repeatedly.';
 case 'Failed break':return 'Price pushed past the 6h '+edge+' at '+level+' but closed back inside'+end+'. The idea tests a return to the middle.';
 case 'Compression break':return 'After two quiet hours, price closed '+way+' the tight range at '+level+' on '+rv+'.';
 case 'Trend pullback':return 'Price tested its 20-bar average at '+level+' and closed '+way+' the previous candle’s '+(up?'high':'low')+', back with the trend.';
 case 'BTC divergence':return 'BTC '+(up?'fell':'rose')+' at least 0.30% in an hour. '+esc(p.s)+' '+dir+' and closed '+way+' its prior hour’s '+(up?'high':'low')+' at '+level+'.';
 case 'VWAP return':return 'Price reversed through the '+(up?'lower':'upper')+' band at '+level+' on '+rv+'. The target is the day’s volume-weighted average.';
 default:return esc(p.name);
 }
}
function levels(p){
 return '<span class="prices">'+[['Entry · limit',p.limit,''],['TP · target',p.target,'up'],['SL · stop',p.stop,'down']].map(([k,v,c])=>'<span><small>'+k+'</small><strong class="'+c+'">'+price(v)+'</strong></span>').join('')+'</span>';
}
function groupText(x,p){
 const g=x.group;
 if(!['Native','xyz'].includes(x.venue))return 'No wallet coverage on '+esc(x.venue);
 if(!usable(g))return g?'Wallet sample delayed':'No sampled holders';
 const [a,b]=g.rows,tag=bias(x);
 return '<b class="'+color(tag*p.side)+'">'+(tag?groupLabel(tag,p.side):Math.min(a[0]+a[1],b[0]+b[1])<10?'Small sample':'Mixed')+'</b> <span>Smart '+split(a)+'</span> <span>Stupid '+split(b)+'</span>';
}
function planRow(x,p,i,history=false){
 const selectedPlan=page==='Plans'&&focusPlan&&planKey(focusPlan)===planKey(p);
 const st=history?p.state+(p.score!=null?' · '+p.score.toFixed(2)+'R':''):statusText(x,p);
 const note=history?et(p.closed):p.state==='Open'?'Paper entry · '+et(p.fill):'Posted '+age(p.posted);
 return '<button class="plan '+(selectedPlan&&!history?'chosen':'')+'" data-'+(history?'history':'row')+'="'+i+'">'+
 '<span class="planTop">'+token(esc(p.s))+'<b class="dir '+color(p.side)+'">'+titleSide(p)+'</b><span class="distance">'+st+'</span></span>'+
 '<span class="planSub">'+esc(p.name)+' <span>· '+(history?'':(fresh(x)?'Mark ':'Last seen ')+price(x.p)+' · ')+note+'</span></span>'+levels(p)+
 '<span class="why">'+reason(p)+'</span>'+
 '<span class="vote">'+(history?'At posting · '+groupLabel(p.bias,p.side):groupText(x,p))+'</span></button>';
}
function wallets(g){
 return names.map((n,i)=>{
  const a=g?.rows[i],part=share(a);
  const entry=g?.entries?.[i];
  const positions=a&&[0,1].map(j=>'<span>'+a[j]+(j?' short':' long')+' · '+cash(a[j+2])+(entry?.[j]?'<small>Avg entry '+price(entry[j])+'</small>':'')+'</span>').join('');
  return '<div class="cohort"><div class="line"><b>'+n+'</b>'+split(a)+'</div>'+(part==null?'<small>No sampled holders</small>':'<div class="meter"><i style="width:'+part+'%"></i></div><div class="line amounts">'+positions+'</div>')+'</div>';
 }).join('')+(g?.oldest?'<small>'+'Position observations'+' · '+et(g.oldest)+' – '+et(g.latest)+'</small>':'');
}
function summary(x,p){
 const q=p.side,score=data.stats[p.name+' · '+(q>0?'Long':'Short')];
 const support=[p.rv>=1.2?'Volume was at least 20% above normal.':'',p.rs*p.side>0&&p.s!=='BTC'?'It '+(p.side>0?'outperformed':'underperformed')+' BTC over the last hour.':'',p.trend===p.side?'The short and long averages pointed the same way as the plan.':''].filter(Boolean).join(' ');
 const band=/rejection|Failed/.test(p.name)?'The entry is the old range edge. The stop is beyond the reversal candle by 0.15× average range. The target is halfway across the range.':p.name==='VWAP return'?'Entry is the outer price band. The stop is one average range away. The target is session VWAP.':'The entry is the tested level. The stop is one average range away and the target is two.';

 const event=p.state==='Waiting'?'Fill check starts '+et(p.start)+' and ends '+et(p.start+3600000)+'.':p.state==='Open'?'Paper entry touched during the 15m bar starting '+et(p.fill)+'.':'Closed '+et(p.closed)+' · '+(p.score==null?'Unscored':p.score.toFixed(2)+'R');
 return '<div class="line lead"><h2>'+esc(p.name)+'</h2>'+side(q)+'</div>'+levels(p)+
 '<div class="line"><b>'+statusText(x,p)+'</b><small>'+ratio(p).toFixed(2)+'R to target before costs</small></div>'+
 '<h3>Why it appeared</h3><p>'+reason(p)+'</p>'+(support?'<p>'+support+'</p>':'')+'<p>'+band+'</p>'+
 '<h3>At posting · '+et(p.posted)+'</h3><p>'+groupLabel(p.bias,q)+' · '+p.rv.toFixed(2)+'× volume'+(p.rs==null?'':' · '+p.rs.toFixed(2)+' pp vs BTC')+'</p>'+
 (p.atPost?'<p>Smart '+split(p.atPost.rows[0])+' · Stupid '+split(p.atPost.rows[1])+'</p>':'')+
 '<p>'+event+'</p><p>'+(score?score.wins+' wins in '+score.n+' scored cases for this setup and direction · '+(score.r/score.n).toFixed(2)+'R mean.':'No scored cases for this setup and side yet.')+'</p>';
}

const metric=(n,v,c='')=>'<div><small>'+n+'</small><b class="'+c+'">'+v+'</b></div>';
function detail(){
 const x=by.get(selected),p=focusPlan,t=x?.study,h=data.health;
 if(!x){$('detailContent').innerHTML='<div class="empty">Select a market or plan</div>';return}
 const b=t?.br;
 const explanation=p?summary(x,p):'';
 const related=!p?data.plans.filter(a=>a.s===x.s):[];
 const links=related.map(a=>'<button class="related" data-related="'+esc(planKey(a))+'">'+a.state+' · '+titleSide(a)+' · '+esc(a.name)+levels(a)+'</button>').join('');
 $('detailContent').innerHTML='<div class="line">'+token(x.s)+'<h2>'+fmt(x.p)+'</h2></div><div class="line"><small>'+x.venue+' · '+x.kind+' · 15m</small><small>'+(fresh(x)?'Mark':'Last seen')+' '+et(x.at)+'</small></div>'+explanation+links+'<h3>Price · closed 15m candles</h3>'+chartSVG(chart,p)+
 (t?'<div class="trio">'+metric('1h vs BTC',t.rs==null?'—':t.rs.toFixed(2)+' pp',color(t.rs))+metric('Volume',t.rv.toFixed(2)+'×')+metric('1h change',pct(t.ret),color(t.ret))+'</div><p>Prior 6h · '+fmt(t.box[0])+' – '+fmt(t.box[1])+' · '+t.box[2]+' alternating visits · '+(t.box[3]?'Rotating':'Unconfirmed')+'</p><p>Prior 24h · '+fmt(t.day[0])+' – '+fmt(t.day[1])+'</p>'+(b?'<p class="accent">'+(badge(x)||'Hourly break')+' · '+(b.side>0?'Above ':'Below ')+fmt(b.level)+' at '+et(b.at)+'. An hourly close back across cancels it.</p>':''):'<p>Study pending a continuous candle history.</p>')+
 '<div class="trio">'+metric('24h volume',cash(x.vol))+metric('Open interest',cash(x.oi))+metric('Funding',x.fund.toFixed(4)+'%')+'</div><hr><div class="line"><h2>Wallet positions</h2>'+ (bias(x)?side(bias(x)):'<small>No qualified split</small>')+'</div>'+(!['Native','xyz'].includes(x.venue)?'<p>No wallet coverage for this venue.</p>':(x.group&&!usable(x.group)?'<p>Sample delayed</p>':wallets(x.group)))+'<small>Native '+(h.coverage?.[0]||0)+' · xyz '+(h.coverage?.[1]||0)+' / '+(h.sample||0)+' sampled per venue · rolling 90m</small><small>'+(h.snapshotTime?'Saved pass':'Latest sample')+' '+et(h.groupTime)+'</small>';
}
function pick(s,p,mobile=true){
 if(!by.has(s))return;
 if(chartSymbol!==s){chart=[];chartEnd=0;chartSymbol=s}
 selected=s;focusPlan=p;
 if(mobile)$('detail').scrollTop=0;
 if(mobile&&matchMedia('(max-width:860px)').matches){
  $('detail').classList.add('focused');$('detail').scrollTop=0;$('back').focus();
 }
 loadChart();detail();
}
let loadingChart='',chartSymbol='';
async function loadChart(){
 const s=selected,end=by.get(s)?.study?.end;
 if(!s||loadingChart===s||chartEnd&&chartEnd===end)return;
 loadingChart=s;
 try{
  const res=await fetch('api/bars?s='+encodeURIComponent(s));
  if(!res.ok)return;
  const a=await res.json();
  if(s===selected){chart=a.slice(-60);chartEnd=chart.at(-1)?.[0]+900000;detail()}
 }catch{}finally{if(loadingChart===s)loadingChart=''}
}
let visible=[];
function rows(){
 if($('rows').contains(document.activeElement)&&document.activeElement.matches(':focus-visible'))return;
 if(page==='Results'){results();return}
 const query=$('query').value.trim().toLowerCase(),sort=$('sort').value;
 const plans=page==='Plans',wallet=page==='Wallets';
 const arr=plans?data.plans.map(p=>({p,x:by.get(p.s)})):data.markets.map(x=>({x}));
 const rank=({x,p})=>p?(bias(x)*p.side*12)+(p.rv>=1.2?1:0)+(p.rs*p.side>0?1:0)+(x.vol>=25e6&&x.oi>=1e7?2:0):wallet?(bias(x)?5:0):badge(x)==='RETEST'?12:badge(x)?10:bias(x)?5:0;
 const dist=({x,p})=>Math.abs(x.p/(p?.limit||x.study?.br?.level||Infinity)-1);
 visible=arr.filter(({x,p})=>x&&(kind==='All'||kind===x.kind)&&
 (x.s+' '+x.sector+' '+x.venue+' '+(p?.name||'')).toLowerCase().includes(query)&&
 (!wallet||usable(x.group))&&(!plans||view==='All plans'||(view==='Waiting'&&ready(x,p))||
 (view==='With wallets'&&qualifies(x,p))||(view==='Open'&&p.state==='Open'))&&
 filters.every(k=>tests[k]?.(x,p))).sort((a,b)=>
 (sort==='rank'?rank(b)-rank(a):sort==='dist'?dist(a)-dist(b):sort==='vol'?0:(b.x.study?.[sort]??-Infinity)-(a.x.study?.[sort]??-Infinity))||
 (plans?dist(a)-dist(b):0)||b.x.vol-a.x.vol);
 const h=data.health;
 const hints={'Waiting':'Waiting for entry.'+ (sort==='rank'?' Wallet agreement ranks first.':''),'With wallets':'Profitable holders favor this side. Losing holders favor the opposite side.','Open':'A completed 15m candle touched entry. These simulated positions are already open.','All plans':'Includes delayed data and levels awaiting a candle close.'};
 $('context').innerHTML=plans?'<b>'+visible.length+' plans</b> · '+hints[view]:wallet?'<b>Wallet positions by holder count</b> · '+(h.snapshotTime?'Saved sample':'Rolling sample')+' · Native '+(h.coverage?.[0]||0)+' and xyz '+(h.coverage?.[1]||0)+' of '+(h.sample||0)+' each. Up to 90 min old. Smart = profitable, Stupid = losing over both week and month.':'Select any market for levels and related plans. <button data-watch>Hourly watches</button>';
 const empty='<div class="empty"><h2>'+(h.perps?'No matches here':'Loading markets')+'</h2><p>'+(wallet?'Wallet readings build in batches.':view==='With wallets'?'No waiting plan has a qualifying wallet split in these filters.':'Try a different market or remove filters.')+'</p><button data-page="Plans" data-reset>All waiting plans</button> <button data-page="Markets" data-reset>All markets</button></div>';
 const tail=(visible.length>limit?'<button id="more">Show more · '+(visible.length-limit)+' remaining</button>':'')+(!visible.length?empty:'');
 if(plans){
  $('rows').innerHTML=visible.slice(0,limit).map(({x,p},i)=>planRow(x,p,i)).join('')+tail;
 }else{
 const labels=wallet?['Market','Smart','Stupid','Holders']:['Market','Mark / 24h','1h vs BTC','24h volume'];
 $('rows').innerHTML=
 '<div class="grid col">'+labels.map((k,i)=>'<span>'+k+(i?'':' · '+visible.length)+'</span>').join('')+'</div>'+
 visible.slice(0,limit).map(({x,p},i)=>{
  const g=x.group,t=x.study;
  return '<button data-row="'+i+'" class="grid row '+(x.s===selected&&(!p||p.posted===focusPlan?.posted&&p.name===focusPlan?.name)?'picked':'')+'"><span>'+token(x.s)+'<small>'+x.venue+' · '+(fresh(x)?x.kind:'Stale')+'</small></span>'+
  (   wallet?'<span>'+split(g.rows[0])+'</span><span>'+split(g.rows[1])+'</span><span>'+g.rows.reduce((n,a)=>n+a[0]+a[1],0)+'</span>':
   '<span>'+fmt(x.p)+'<small>'+signed(delta(x))+'</small></span><span class="'+color(t?.rs)+'">'+(t?.rs==null?'—':t.rs.toFixed(2)+' pp')+'<small>'+(badge(x)||(t?t.rv.toFixed(2)+'× vol':'Pending'))+'</small></span><span>'+cash(x.vol)+'</span>')+'</button>';
 }).join('')+tail;
 }
 if(selected&&focusPlan&&page==='Plans'&&!visible.some(r=>r.p===focusPlan)&&!$('detail').classList.contains('focused')){
  selected='';focusPlan=null;
 }
 if(!selected&&visible.length)pick(visible[0].x.s,visible[0].p,false);
 else if(!selected)$('detailContent').innerHTML='<div class="empty">Select a market or plan to see the chart.</div>';
}
function results(){
 const stats=Object.entries(data.stats).map(([s,r])=>[s.replace(/[^a-zA-Z ]+ /,'· '),r]),total=stats.reduce((a,[,r])=>a+r.n,0);
 const row=(a,c='')=>'<div class="grid score '+c+'">'+a.map(v=>'<span>'+v+'</span>').join('')+'</div>';
 $('results').innerHTML='<div class="panel">'+row(['Setup · '+total+' scored','Cases','Win rate','Mean R'],'col')+
 stats.map(([k,r])=>row([k+'<small>'+(r.alignedWins!=null&&r.aligned?'Wallet agreement at posting · '+r.alignedWins+' wins / '+r.aligned+' · '+(r.alignedR/r.aligned).toFixed(2)+'R mean':'No scored wallet breakdown')+'</small>',r.n,(100*r.wins/r.n).toFixed(1)+'%','<b class="'+color(r.r)+'">'+(r.r/r.n).toFixed(2)+'</b>'])).join('')+
 (!total?'<div class="empty">Waiting for the first scored paper outcome.</div>':'')+'</div><h3>Recent paper history</h3><div class="panel">'+data.recent.map((p,i)=>planRow(by.get(p.s),p,i,true)).join('')+'</div><p>6.5 bps per side · Funding excluded · Up to 10,000 scored cases. Gaps and expired limits are unscored.</p>';
}
function refresh(){limit=30;controls();rows();detail()}
document.addEventListener('click',e=>{
 const b=e.target.closest('button');if(!b)return;
 let d=b.dataset;
 if(b.id==='help'||b.id==='explain')return $('guide').showModal();
 if(b.id==='back')return $('detail').classList.remove('focused');
 if(b.id==='filterToggle'){$('filters').hidden=!$('filters').hidden;return}
 if(b.id==='more'){limit+=40;rows();return}
 if('watch'in d){filters=filters.includes('Hourly watch')?filters.filter(k=>k!=='Hourly watch'):[...filters,'Hourly watch'];selected='';refresh();return}
 if(d.related){const p=data.plans.find(p=>planKey(p)===d.related);if(p)pick(p.s,p);return}
 if(d.page){if(page!==d.page){filters=[];$('query').value=''}page=d.page;selected='';focusPlan=null;if('reset'in d){view='Waiting';kind='All';filters=[];$('query').value=''}}
 else if(d.type){kind=d.type;selected=''}
 else if(d.view){view=d.view;selected=''}
 else if(d.coin||d.row!=null||d.history!=null){
  let p=d.history!=null?data.recent[d.history]:visible[d.row]?.p;
  if(page==='Results'){page='Markets';kind='All';controls();window.scrollTo(0,0)}
  pick(d.coin||p?.s||visible[d.row]?.x.s,p);rows();return;
 }else if(d.test){selected='';filters=filters.includes(d.test)?filters.filter(x=>x!==d.test):[...filters,d.test]}
 else if('clear'in d)filters=[];
 else if('save'in d&&filters.length)saved=[filters,...saved.filter(a=>a.join()!=filters.join())].slice(0,12);
 else if('drop'in d)saved.splice(+d.drop,1);
 else if('use'in d)filters=saved[d.use].slice();
 else return;
 try{localStorage.setItem('px.scans',JSON.stringify(saved))}catch{}
 refresh();
});
$('query').oninput=$('sort').onchange=()=>{selected='';focusPlan=null;limit=30;rows()};
$('legend').innerHTML=Object.entries(rules).map(([k,v])=>'<h3>'+k+'</h3><p>'+v+'</p>').join('');
$('detail').innerHTML='<button id="back" class="mobile">← Back to desk</button><div id="detailContent"></div>';
document.addEventListener('keydown',e=>{if(e.key==='Escape')$('detail').classList.remove('focused')});
async function load(){
 if(busy)return;busy=true;
 try{
  const r=await fetch('api/board',{cache:'no-store',signal:AbortSignal.timeout(9500)});
  if(!r.ok)throw Error();
  const next=await r.json();
  for(const x of next.markets){const old=by.get(x.s);if(old&&old.at>x.at)Object.assign(x,{p:old.p,at:old.at,live:old.live})}
  snapshot=Date.now();data=next;by=new Map(data.markets.map(x=>[x.s,x]));
  if(focusPlan)focusPlan=[...data.plans,...data.recent].find(p=>p.s===focusPlan.s&&p.name===focusPlan.name&&p.posted===focusPlan.posted)||null;
  renderTop();rows();detail();loadChart();
 }catch{$('status').textContent='Data unavailable · retrying'}finally{busy=false}
}
let delay=1000,rev,ws;
function connect(){
 let u=new URL('api/live',document.baseURI);u.protocol=u.protocol==='https:'?'wss:':'ws:';
 ws=new WebSocket(u);
 ws.onmessage=ev=>{
  const msg=JSON.parse(ev.data);connected=true;last=Date.now();delay=1000;
  data.health=msg.health;
  for(const [s,[p,at]] of Object.entries(msg.quotes)){
   const x=by.get(s);
   if(x&&at>=x.at){Object.assign(x,{p,at,live:true});const b=x.study?.br;if(b&&(p/b.level-1)*b.side>.003)b.away=true}
  }
  if(rev!==msg.rev){rev=msg.rev;load()}
 };
 ws.onclose=()=>{connected=false;renderTop();setTimeout(connect,delay);delay=Math.min(30000,delay*2)};
}
controls();load();connect();
setInterval(()=>{if(!document.hidden){renderTop();if(page!=='Results'){if(!$('rows').contains(document.activeElement))rows();detail()}}},1500);
setInterval(()=>{if(!document.hidden&&(!streaming()||Date.now()-snapshot>=19000))load()},5000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){load();if(last&&Date.now()-last>15000)ws.close()}});
