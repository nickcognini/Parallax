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
const pages=['Desk','Markets','Wallets','Results'];
let page='Desk',kind='All',view='Waiting',limit=30,selected='',focusPlan=null,chart=[],chartEnd=0;
let data={markets:[],plans:[],stats:{},recent:[],health:{}},by=new Map(),connected=false,last=0,busy=false;
let filters=[],saved=[];
try{saved=JSON.parse(localStorage.getItem('px.scans')||'[]')}catch{}
const tests={
 'Liquid':x=>x.vol>=25e6&&x.oi>=1e7,
 '1.2× volume':x=>x.study?.rv>=1.2,'2× volume':x=>x.study?.rv>=2,
 'Stronger vs BTC':x=>x.study?.rs>0,'Weaker vs BTC':x=>x.study?.rs<0,
 'Uptrend':x=>x.study?.trend===1,'Downtrend':x=>x.study?.trend===-1,
 '6h rotation':x=>x.study?.box[3],'Wallet split':x=>x.group?.bias,
 'Aligned':(x,p)=>p&&p.side===x.group?.bias,
 'Long':(x,p)=>p?.side===1,'Short':(x,p)=>p?.side===-1,
 ...Object.fromEntries(Object.keys(rules).map(n=>[n,(x,p)=>p?p.name===n:x.study?.hits.some(h=>h.name===n)]))
};
function buttons(items,current,act){
 return items.map(n=>'<button data-'+act+'="'+esc(n)+'" class="'+(n===current?'active':'')+'" aria-pressed="'+(n===current)+'">'+esc(n)+'</button>').join('');
}
function controls(){
 $('nav').innerHTML=buttons(pages,page,'page');
 $('title').textContent=({'Desk':'Setup desk','Markets':'All perpetuals','Wallets':'Wallet positioning','Results':'Paper results'})[page];
 $('types').innerHTML=buttons(['All','Crypto','TradFi','Other'],kind,'type');
 $('views').innerHTML=page==='Desk'?buttons(['Waiting','Watching','Open','All plans'],view,'view'):'';
 $('results').hidden=page!=='Results';
 $('tools').hidden=$('work').hidden=page==='Results';
 $('filterToggle').textContent='Filters'+(filters.length?' · '+filters.length:'');
 if(page==='Results')$('filters').hidden=true;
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
function wallets(g){
 return ['Profitable','Losing'].map((n,i)=>{
  let a=g?.rows[i],part=share(a);
  return '<div class="cohort"><div class="line"><b>'+n+'</b>'+split(a)+'</div>'+(part==null?'<small>No fresh holders in sample</small>':'<div class="meter"><i style="width:'+part+'%"></i></div><small>'+a[0]+' long · '+cash(a[2])+' &nbsp; / &nbsp; '+a[1]+' short · '+cash(a[3])+'</small>')+'</div>';
 }).join('');
}
const metric=(n,v,c='')=>'<div><small>'+n+'</small><b class="'+c+'">'+v+'</b></div>';
function detail(){
 const x=by.get(selected),p=focusPlan,t=x?.study,h=data.health;
 if(!x){$('detailContent').innerHTML='<div class="empty">Waiting for market data</div>';return}
 const b=t?.br,score=p&&data.stats[p.name+(p.side>0?' · Long':' · Short')];
 const explanation=p?'<div class="levelhead"><h2>'+p.name+'</h2>'+side(p.side)+'</div><small>'+p.state+' · Posted '+et(p.posted)+'</small><div class="levels">'+metric('Limit',fmt(p.limit),'')+metric('Stop',fmt(p.stop),'down')+metric('Target',fmt(p.target),'up')+'</div><p>'+rules[p.name]+'</p><p>'+(/rejection|Failed/.test(p.name)?'The prior boundary sets the limit. The stop sits 0.15 ATR beyond the wick and the target is the box midpoint.':p.name==='VWAP return'?'The band sets the limit. The stop is one ATR out and the target is session VWAP.':'The tested level sets the limit. The stop is one prior 14-bar ATR away and the target is two.')+'</p><p>'+ (p.state==='Waiting'?'Paper fill window starts '+et(p.start)+' and lasts one hour.':p.state==='Open'?'Simulated fill in the bar starting '+et(p.fill):'Closed '+et(p.closed)+' · '+(p.score==null?'Unscored':p.score.toFixed(2)+'R'))+'</p><p>At detection · '+p.rv.toFixed(2)+'× volume · '+(p.bias===p.side?'wallets aligned':p.bias?'wallets opposed':'no qualified split')+'</p><p>'+(score?score.wins+' wins in '+score.n+' cases · '+(score.r/score.n).toFixed(2)+'R mean':'No scored cases for this setup and side yet.')+'</p>':'';
 $('detailContent').innerHTML='<div class="line">'+token(x.s)+'<h2>'+fmt(x.p)+'</h2></div><div class="line"><small>'+x.venue+' · '+x.kind+' · 15m</small><small>'+(fresh(x)?'Mark':'Last seen')+' '+et(x.at)+'</small></div>'+chartSVG(chart,p)+explanation+
 (t?'<div class="trio">'+metric('1h vs BTC',t.rs==null?'—':t.rs.toFixed(2)+' pp',color(t.rs))+metric('Volume',t.rv.toFixed(2)+'×')+metric('1h change',pct(t.ret),color(t.ret))+'</div><p>Prior 6h · '+fmt(t.box[0])+' – '+fmt(t.box[1])+' · '+t.box[2]+' alternating visits · '+(t.box[3]?'Rotating':'Unconfirmed')+'</p><p>Prior 24h · '+fmt(t.day[0])+' – '+fmt(t.day[1])+'</p>'+(b?'<p class="accent">'+(badge(x)||'Hourly break')+' · '+(b.side>0?'Above ':'Below ')+fmt(b.level)+' at '+et(b.at)+'. An hourly close back across cancels it.</p>':''):'<p>Study pending a continuous candle history.</p>')+
 '<div class="trio">'+metric('24h volume',cash(x.vol))+metric('Open interest',cash(x.oi))+metric('Funding',x.fund.toFixed(4)+'%')+'</div><hr><div class="line"><h2>Wallets</h2>'+ (x.group?.bias?side(x.group.bias):'<small>No qualified split</small>')+'</div>'+wallets(x.group)+'<small>Native '+(h.coverage?.[0]||0)+' · xyz '+(h.coverage?.[1]||0)+' / '+(h.sample||0)+' sampled per venue · rolling 90m</small><small>Latest sample '+et(h.groupTime)+'</small>';
}
function pick(s,p,mobile=true){
 if(!by.has(s))return;
 if(selected!==s){chart=[];chartEnd=0}
 selected=s;focusPlan=p;
 if(mobile&&matchMedia('(max-width:860px)').matches){
  $('detail').classList.add('focused');$('detail').scrollTop=0;$('back').focus();
 }
 loadChart();detail();
}
let loadingChart='';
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
 if(page==='Results'){results();return}
 const query=$('query').value.trim().toLowerCase(),sort=$('sort').value;
 let plans=page==='Desk'&&view!=='Watching',wallet=page==='Wallets';
 const arr=plans?data.plans.map(p=>({p,x:by.get(p.s)})):data.markets.map(x=>({x}));
 const rank=({x,p})=>p?(x.group?.bias===p.side?8:x.group?.bias?-8:0)+(p.bias===p.side?2:0)+(p.rv>=1.2?1:0):badge(x)==='RETEST'?12:badge(x)?10:x.group?.bias?5:0;
 const dist=({x,p})=>Math.abs(x.p/(p?.limit||x.study?.br?.level||Infinity)-1);
 visible=arr.filter(({x,p})=>x&&(kind==='All'||kind===x.kind)&&
 (x.s+' '+x.sector+' '+x.venue+' '+(p?.name||'')).toLowerCase().includes(query)&&
 (!wallet||x.group)&&(!plans||view==='All plans'||view===p.state)&&
 (page!=='Desk'||view!=='Watching'||badge(x))&&
 (!plans||view==='All plans'||fresh(x)&&x.study&&p.cursor>=x.study.end&&
 (view!=='Waiting'||Date.now()<p.start+3600000&&(x.p-p.limit)*p.side>0&&(p.target-x.p)*p.side>0))&&
 filters.every(k=>tests[k]?.(x,p))).sort((a,b)=>
 (sort==='rank'?rank(b)-rank(a):sort==='dist'?dist(a)-dist(b):sort==='vol'?0:(b.x.study?.[sort]??-Infinity)-(a.x.study?.[sort]??-Infinity))||
 (plans?dist(a)-dist(b):0)||b.x.vol-a.x.vol);
 const labels=plans?['Market','Setup','Limit / gap','Wallets']:wallet?['Market','Profitable','Losing','Holders']:['Market','Mark / 24h','1h vs BTC','24h volume'];
 let h=data.health;
 $('rows').innerHTML=(wallet?'<div style="padding:16px"><b>Native '+h.coverage?.[0]+' · xyz '+h.coverage?.[1]+' of '+(h.sample||0)+'</b><small>Rolling 90-minute coverage · shares by holder count</small></div>':'')+
 '<div class="grid col">'+labels.map((k,i)=>'<span>'+k+(i?'':' · '+visible.length)+'</span>').join('')+'</div>'+
 visible.slice(0,limit).map(({x,p},i)=>{
  const g=x.group,t=x.study,d=dist({x,p}),status=g?.bias===p?.side&&p&&g?.bias?'Aligned':g?.bias?'Opposed':'No split';
  return '<button data-row="'+i+'" class="grid row '+(x.s===selected&&(!p||p.posted===focusPlan?.posted&&p.name===focusPlan?.name)?'picked':'')+'"><span>'+token(x.s)+'<small>'+x.venue+' · '+(fresh(x)?x.kind:'Stale')+'</small></span>'+
  (plans?'<span>'+side(p.side)+'<small>'+p.name+'</small></span><span>'+fmt(p.limit)+'<small>'+(!fresh(x)?'Stale':p.state==='Open'?'Paper fill':(x.p-p.limit)*p.side<=0?'Check close':(100*d).toFixed(2)+'% away')+'</small></span><span class="'+(status==='Aligned'?'up':status==='Opposed'?'down':'neutral')+'">'+status+'<small>'+p.rv.toFixed(2)+'× vol</small></span>':
   wallet?'<span>'+split(g.rows[0])+'</span><span>'+split(g.rows[1])+'</span><span>'+g.rows.reduce((n,a)=>n+a[0]+a[1],0)+'</span>':
   '<span>'+fmt(x.p)+'<small>'+signed(delta(x))+'</small></span><span class="'+color(t?.rs)+'">'+(t?.rs==null?'—':t.rs.toFixed(2)+' pp')+'<small>'+(badge(x)||(t?t.rv.toFixed(2)+'× vol':'Pending'))+'</small></span><span>'+cash(x.vol)+'</span>')+'</button>';
 }).join('')+(visible.length>limit?'<button id="more">Show more · '+(visible.length-limit)+' remaining</button>':'')+
 (!visible.length?'<div class="empty"><h2>'+(h.perps?'No matches in this view':'Loading markets')+'</h2><p>'+(wallet?'Wallet coverage builds gradually across native and xyz markets.':(h.studied||0)+' markets have complete studies. Watch for price to return to a broken hourly level or review all markets.')+'</p><button data-page="Markets" data-reset>Browse markets</button></div>':'');
 if(!selected&&by.size)pick(visible[0]?.x.s||by.keys().next().value,visible[0]?.p,false);
}
function results(){
 const stats=Object.entries(data.stats),total=stats.reduce((a,[,r])=>a+r.n,0);
 const row=(a,c='')=>'<div class="grid score '+c+'">'+a.map(v=>'<span>'+v+'</span>').join('')+'</div>';
 $('results').innerHTML='<div class="panel">'+row(['Setup · '+total+' scored','Cases','Win rate','Mean R'],'col')+
 stats.map(([k,r])=>row([k,r.n,(100*r.wins/r.n).toFixed(1)+'%','<b class="'+color(r.r)+'">'+(r.r/r.n).toFixed(2)+'</b>'])).join('')+
 (!total?'<div class="empty">Waiting for the first scored paper outcome.</div>':'')+'</div><h3>Recent paper history</h3><div class="panel">'+row(['Market / setup','Side','Outcome','Net R'],'col')+
 data.recent.map((p,i)=>'<button class="grid score row" data-history="'+i+'"><span>'+p.s+'<small>'+p.name+'</small></span>'+side(p.side)+'<span>'+p.state+'</span><span>'+(p.score==null?'—':p.score.toFixed(2))+'</span></button>').join('')+'</div><p>6.5 bps per side · Funding excluded · Up to 10,000 scored cases. Gaps and expired limits are unscored.</p>';
}
function refresh(){limit=30;controls();rows();detail()}
document.addEventListener('click',e=>{
 const b=e.target.closest('button');if(!b)return;
 let d=b.dataset;
 if(b.id==='help'||b.id==='explain')return $('guide').showModal();
 if(b.id==='back')return $('detail').classList.remove('focused');
 if(b.id==='filterToggle'){$('filters').hidden=!$('filters').hidden;return}
 if(b.id==='more'){limit+=40;rows();return}
 if(d.page){page=d.page;selected='';focusPlan=null;if('reset'in d){kind='All';filters=[];$('query').value=''}}
 else if(d.type){kind=d.type;selected=''}
 else if(d.view){view=d.view;selected=''}
 else if(d.coin||d.row!=null||d.history!=null){
  let p=d.history!=null?data.recent[d.history]:visible[d.row]?.p;
  if(page==='Results'){page='Markets';controls()}
  pick(d.coin||p?.s||visible[d.row]?.x.s,p);rows();return;
 }else if(d.test){filters=filters.includes(d.test)?filters.filter(x=>x!==d.test):[...filters,d.test]}
 else if('clear'in d)filters=[];
 else if('save'in d&&filters.length)saved=[filters,...saved.filter(a=>a.join()!=filters.join())].slice(0,12);
 else if('drop'in d)saved.splice(+d.drop,1);
 else if('use'in d)filters=saved[d.use].slice();
 else return;
 try{localStorage.setItem('px.scans',JSON.stringify(saved))}catch{}
 refresh();
});
$('query').oninput=$('sort').onchange=()=>{limit=30;rows()};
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
  if(focusPlan)focusPlan=[...data.plans,...data.recent].find(p=>p.s===focusPlan.s&&p.name===focusPlan.name&&p.posted===focusPlan.posted)||focusPlan;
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

