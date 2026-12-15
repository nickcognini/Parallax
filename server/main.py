"""Parallax. Public data in, read-only snapshots out."""
import asyncio
import base64
import json
import logging
import math
import os
import random
import re
import sqlite3
import sys
import time
import zlib
from email.utils import parsedate_to_datetime
from collections import defaultdict, deque
from pathlib import Path

import aiohttp
from aiohttp import web
from studies import Q, H, analyze, candle, settle, stage

WEB = Path(__file__).resolve().parent.parent / 'web'
CORE = ('BTC','ETH','SOL','HYPE')
INFO = 'https://api.hyperliquid.xyz/info'
WS = 'wss://api.hyperliquid.xyz/ws'
LEADERS = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard'
logging.basicConfig(stream=sys.stdout,level=logging.INFO,format='%(asctime)s %(message)s')
log = logging.getLogger('parallax')


def now():
    return int(time.time()*1000)


def dump(obj):
    return json.dumps(obj,separators=(',',':'),allow_nan=False)


def number(x):
    try:
        f=float(x)
        return f if math.isfinite(f) else 0
    except (ValueError,TypeError):
        return 0


def group_summary(sample,at):
    sums = {}
    times = {}
    entries = {}
    coverage = [0,0]
    for (index,venue),(stamp,positions) in sample.items():
        if not -5000<=at-stamp<=90*60000:
            continue
        coverage[int(bool(venue))]+=1
        for s,d,value,*entry in positions:
            first,last=times.get(s,(stamp,stamp))
            times[s]=min(first,stamp),max(last,stamp)
            avg=entries.setdefault(s,[[[0,0],[0,0]],[[0,0],[0,0]]])[index%2][int(d<0)]
            if entry and entry[0]>0:
                avg[0]+=abs(d)*entry[0]
                avg[1]+=abs(d)
            groups = sums.setdefault(s,[[0,0,0,0],[0,0,0,0]])
            row=groups[index%2]
            row[int(d<0)]+=1
            row[2+int(d<0)]+=value
    out={}
    for s,groups in sums.items():
        p,n=groups
        bias=0
        if min(sum(p[:2]),sum(n[:2]))>=10:
            a,b=p[0]/sum(p[:2]),n[0]/sum(n[:2])
            bias=int(a>=.6 and b<=.4)-int(a<=.4 and b>=.6)
        out[s]=dict(rows=groups,bias=bias,oldest=times[s][0],latest=times[s][1],
                    entries=[[cost/qty if qty else None for cost,qty in row] for row in entries[s]])
    return out,coverage


class Engine:
    def __init__(self,folder):
        folder.mkdir(exist_ok=True,parents=True)
        self.db=sqlite3.connect(folder/'parallax.sqlite',timeout=1)
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA cache_size=-4096;
        CREATE TABLE IF NOT EXISTS grouped(id INTEGER PRIMARY KEY, payload TEXT);
        CREATE TABLE IF NOT EXISTS history(s TEXT PRIMARY KEY, bars TEXT);
        CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, posted INTEGER, state TEXT, payload TEXT);
        CREATE INDEX IF NOT EXISTS recent ON plans(posted);
        """)
        self.bars={s:json.loads(v) for s,v in self.db.execute('SELECT s,bars FROM history')}
        self.active={k:json.loads(v) for k,v in self.db.execute(
            "SELECT id,payload FROM plans WHERE state IN ('Waiting','Open')")}
        self.markets={}
        self.study={}
        self.forming={}
        self.sample={}
        self.groups={}
        self.cover=[0,0]
        self.pool_size=self.group_time=self.last_ws=self.last_eval=self.catalog_time=0
        self.latency=deque(maxlen=500)
        self.lock=asyncio.Lock()
        self.next_call=0
        self.up=False
        self.retry={}
        self.live_since=0
        self.last_stats=0
        self.cache={}
        self.revision=0
        self.failed=[]
        self.price_at={}
        self.leader_time=0
        self.snapshot_time=0
        self.saved=None
        row=self.db.execute('SELECT payload FROM grouped WHERE id=1').fetchone()
        if row:
            self.saved=json.loads(row[0])
            self.refresh_groups(now())

    def refresh_groups(self,ts):
        groups,cover=group_summary(self.sample,ts)
        # Keep one anonymous, unexpired pass while a new pool warms up.
        if self.saved and -5000<=ts-self.saved['oldest']<=90*60000 and min(cover)<min(self.saved['cover']):
            self.groups,self.cover=self.saved['groups'],self.saved['cover']
            self.snapshot_time=self.saved['stamp']
            return
        self.saved=None
        self.snapshot_time=0
        self.groups,self.cover=groups,cover
        if self.pool_size and min(cover)==self.pool_size and ts-getattr(self,'saved_at',0)>60000:
            self.saved_at=ts
            block=dict(groups=groups,cover=cover,stamp=ts,oldest=min(v[0] for v in self.sample.values()))
            self.db.execute('INSERT OR REPLACE INTO grouped VALUES (1,?)',(dump(block),))
            self.db.commit()

    async def info(self,**body):
        # One shared queue for venue discovery, backfills and public samples.
        async with self.lock:
            await asyncio.sleep(max(0,self.next_call-time.monotonic()))
            self.next_call=time.monotonic()+(.35 if body['type']=='clearinghouseState' else 2.7)
            async with self.http.post(INFO,json=body,allow_redirects=False) as r:
                if r.status==429:
                    self.next_call=time.monotonic()+max(65,number(r.headers.get('Retry-After')))
                r.raise_for_status()
                return await r.json(content_type=None)

    async def catalog(self):
        metas=await self.info(type='allPerpMetas')
        try:
            cats=dict(await self.info(type='perpCategories'))
        except Exception:
            cats={}
        failed=[]
        for i,m in enumerate(metas):
            if not any(not x.get('isDelisted') for x in m['universe']):
                continue
            dex=m['universe'][0]['name'].split(':')[0] if i else ''
            try:
                meta,ctx=await self.info(type='metaAndAssetCtxs',dex=dex)
                if not ctx or len(meta['universe'])!=len(ctx):
                    raise ValueError()
                rows={}
                for x,y in zip(meta['universe'],ctx):
                    s=x['name']
                    if x.get('isDelisted') or not re.fullmatch(r'[a-zA-Z0-9_.:-]{1,64}',s):
                        continue
                    cat=cats.get(s,'crypto' if not dex else 'other')
                    if isinstance(cat,dict):
                        cat=cat.get('category','other')
                    kind='Crypto' if cat=='crypto' else 'TradFi' if str(cat).lower() in ('stocks','stock','indices','commodities','fx','preipo','gold','rates','etf','metals') else 'Other'
                    px=number(y['markPx'])
                    rows[s]=dict(s=s,venue=dex or 'Native',kind=kind,sector=str(cat),
                        vol=number(y['dayNtlVlm']),oi=px*number(y['openInterest']),
                        prev=number(y['prevDayPx']),fund=100*number(y['funding']),
                        p=px,at=now(),meta=now())
                obsolete=[s for s,x in self.markets.items() if x['venue']==(dex or 'Native') and s not in rows]
                for s in obsolete:
                    del self.markets[s]
                for s,x in rows.items():
                    if s in self.markets and self.price_at.get(s,0)>now()-60000:
                        x.update(p=self.markets[s]['p'],at=self.markets[s]['at'])
                    self.markets[s]=x
                if dex=='':
                    for s in list(self.markets):
                        if ':' in s and not any(m['universe'] and m['universe'][0]['name'].split(':')[0]==s.split(':')[0]
                                                and any(not a.get('isDelisted') for a in m['universe']) for m in metas[1:]):
                            del self.markets[s]
                self.catalog_time=now()
            except Exception:
                failed.append(dex or 'Native')
        self.failed=failed
        log.info('Catalog %d perps, %d unavailable venues',len(self.markets),len(failed))

    def priority(self):
        return sorted(self.markets,key=lambda s:(CORE.index(s) if s in CORE else 4,-self.markets[s]['vol']))

    async def subscribe(self,ws):
        await ws.send_json(dict(method='subscribe',subscription=dict(type='fastAssetCtxs')))
        for s in CORE:
            await ws.send_json(dict(method='subscribe',subscription=dict(type='trades',coin=s)))
        sent=set()
        while True:
            for s in self.priority()[:850]:
                if s not in sent and len(sent)<850:
                    await ws.send_json(dict(method='subscribe',subscription=dict(type='candle',coin=s,interval='15m')))
                    sent.add(s)
                    await asyncio.sleep(.085)
            await asyncio.sleep(5)
            if now()-self.last_ws>35000:
                await ws.close()
                return

    def ingest(self,msg):
        ch,d=msg.get('channel'),msg.get('data')
        ts=now()
        if ch=='fastAssetCtxs':
            updates=json.loads(zlib.decompress(base64.b64decode(d),-15))
            self.last_ws=ts
            self.up=True
            for s,delta in updates.items():
                x=self.markets.get(s)
                if x and (p:=number(delta.get('markPx')))>0:
                    x.update(p=p,at=ts)
                    self.price_at[s]=ts
                    br=self.study.get(s,{}).get('br')
                    if br and br['side']*(p/br['level']-1)>.003:
                        br['away']=True
        elif ch=='trades' and d:
            t=d[-1]['time']
            if d[-1]['coin'] in self.first:
                self.first.remove(d[-1]['coin'])
            elif 0<=ts-t<=60000:
                self.latency.append(ts-t)
        elif ch=='candle':
            s=d['s']
            if s not in self.markets:
                return
            b=candle(d,s)
            current=self.forming.get(s)
            if current and b[0]>current[0] and ts>=current[0]+Q:
                self.append(s,current)
            if not current or b[0]>=current[0]:
                self.forming[s]=b

    async def stream(self):
        delay=1
        while True:
            start=now()
            try:
                async with self.http.ws_connect(WS,heartbeat=18,max_msg_size=4*1024**2) as ws:
                    self.first=set(CORE)
                    self.forming.clear()
                    self.last_ws=self.live_since=now()
                    sender=asyncio.create_task(self.subscribe(ws))
                    try:
                        while not sender.done():
                            msg=await ws.receive(timeout=35)
                            if msg.type!=aiohttp.WSMsgType.TEXT:
                                break
                            self.ingest(msg.json())
                    finally:
                        sender.cancel()
                        await asyncio.gather(sender,return_exceptions=True)
            except Exception as e:
                log.warning('Feed interrupted %s',type(e).__name__)
            self.up=False
            self.forming.clear()
            self.price_at.clear()
            if now()-start>60000:
                delay=1
            await asyncio.sleep(delay+random.random())
            delay=min(90,delay*2)

    def append(self,s,b):
        a=self.bars.get(s)
        if a and a[-1][0]+Q==b[0]:
            self.save(s,(a+[b])[-144:])

    def save(self,s,a):
        self.bars[s]=a
        self.db.execute('INSERT OR REPLACE INTO history VALUES (?,?)',(s,dump(a)))
        self.db.commit()
        self.study.pop(s,None)

    async def backfill(self):
        while True:
            ts=now()
            end=(ts-8000)//Q*Q
            due=[s for s in self.priority() if self.retry.get(s,0)<ts and
                 (not self.bars.get(s) or self.bars[s][-1][0]+Q<end or len(self.bars[s])<120)]
            if not due:
                await asyncio.sleep(4)
                continue
            # Preserve volume priority on ties, but give every market a first pass.
            s=min(due,key=lambda symbol:self.retry.get(symbol,0))
            try:
                raw=await self.info(type='candleSnapshot',req=dict(coin=s,interval='15m',startTime=end-144*Q,endTime=end-1))
                rows={b[0]:b for b in (candle(x,s) for x in raw) if b[0]<end}
                a=[]
                for t in range(end-Q,end-145*Q,-Q):
                    if t not in rows:
                        break
                    a.append(rows[t])
                if a and (not self.bars.get(s) or self.bars[s][-1][0]<end):
                    self.save(s,a[::-1])
                self.retry[s]=ts+(Q if len(a)<120 else 20000)
            except Exception as e:
                self.retry[s]=ts+120000
                log.warning('History deferred %s',type(e).__name__)

    def put(self,key,p):
        self.db.execute('INSERT OR REPLACE INTO plans VALUES (?,?,?,?)',(key,p['posted'],p['state'],dump(p)))
        if p['state'] in ('Waiting','Open'):
            self.active[key]=p
        else:
            self.active.pop(key,None)
        self.revision+=1

    def evaluate(self):
        ts=now()
        end=(ts-4000)//Q*Q
        if self.up and ts-self.last_ws<15000 and ts-end<60000:
            for s,b in list(self.forming.items()):
                if b[0]+Q==end:
                    self.append(s,b)
        base=self.bars.get('BTC',[])
        btc=100*(base[-1][4]/base[-5][4]-1) if len(base)>=120 and base[-1][0]+Q==end else None
        for key,p in list(self.active.items()):
            a=self.bars.get(p['s'])
            if a and a[-1][0]>=p['cursor']:
                for b in a:
                    if b[0]>=p['cursor']:
                        settle(p,b)
                self.put(key,p)
            elif ts-p['cursor']>6*H:
                p.update(state='Gap',closed=ts)
                self.put(key,p)
        for s,x in self.markets.items():
            a=self.bars.get(s)
            if not a or len(a)<120 or a[-1][0]+Q!=end or btc is None:
                continue
            if self.study.get(s,{}).get('end')!=end:
                st=analyze(a,btc)
                if not st:
                    continue
                self.study[s]=st
            st=self.study[s]
            if st.get('checked') or not self.fresh(s,ts) or ts-x['meta']>30*60000 or x['vol']<=0 or ts>=end+Q:
                continue
            st['checked']=ts
            self.last_eval=ts
            for hit in st['hits']:
                d=hit['side']
                key=f"{s}/{end}/{hit['name']}/{d}"
                if (x['p']-hit['limit'])*d<=0 or (hit['target']-x['p'])*d<=0:
                    continue
                if hit['name']=='Volume retest' and stage(st['br'],x['p'],ts)!='RETEST':
                    continue
                if self.db.execute('SELECT 1 FROM plans WHERE id=?',(key,)).fetchone():
                    continue
                start=(ts//Q+1)*Q
                self.put(key,dict(**hit,s=s,posted=ts,end=end,start=start,cursor=start,state='Waiting',
                    price=x['p'],rv=st['rv'],rs=st['rs'],bias=self.groups.get(s,{}).get('bias',0),
                    atPost=self.groups.get(s),trend=st['trend'],ret=st['ret'],close=a[-1][4],
                    vol=x['vol'],oi=x.get('oi'),atr=st['atr'],box=st['box']))
        self.db.commit()

    def fresh(self,s,ts):
        return self.up and ts-self.last_ws<15000 and ts-self.price_at.get(s,0)<90000

    async def pool(self):
        plus,minus=[],[]
        seen=set()
        async with self.http.get(LEADERS,allow_redirects=False,timeout=aiohttp.ClientTimeout(total=35)) as r:
            r.raise_for_status()
            self.leader_time=int(parsedate_to_datetime(r.headers.get('Last-Modified') or r.headers['Date']).timestamp()*1000)
            if abs(now()-self.leader_time)>24*H:
                raise ValueError('Old public list')
            buf=b''
            size=0
            async for chunk in r.content.iter_chunked(65536):
                size+=len(chunk)
                parts=re.split(rb'(?=\{\s*"ethAddress"\s*:)',buf+chunk)
                buf=parts.pop()
                for part in parts:
                    if not re.match(rb'\{\s*"ethAddress"',part):
                        continue
                    try:
                        row=json.loads(part.rstrip(b', \r\n'))
                        a=row['ethAddress'].lower()
                        if a in seen or not re.fullmatch('0x[0-9a-f]{40}',a) or number(row['accountValue'])<10000:
                            continue
                        seen.add(a)
                        w=dict(row['windowPerformances'])
                        v=[w['week'],w['month']]
                        if all(number(i['vlm'])>0 for i in v):
                            if all(number(i['pnl'])>0 for i in v):
                                plus.append(a)
                            if all(number(i['pnl'])<0 for i in v):
                                minus.append(a)
                    except (KeyError,ValueError,TypeError):
                        continue
                if size>4000000 or min(len(plus),len(minus))>=240:
                    break
        return [a for pair in zip(plus[:240],minus[:240]) for a in pair]

    async def flow(self):
        while not self.markets:
            await asyncio.sleep(2)
        pool=await self.pool()
        if len(pool)<40:
            raise ValueError()
        self.sample.clear()
        row=self.db.execute('SELECT payload FROM grouped WHERE id=1').fetchone()
        self.saved=json.loads(row[0]) if row else None
        self.pool_size=len(pool)
        start=now()
        while now()-start<6*H:
            for i,user in enumerate(pool):
                for dex in ('','xyz'):
                    try:
                        data=await self.info(type='clearinghouseState',user=user,dex=dex)
                        stamp=data['time']
                        if abs(now()-stamp)>300000:
                            continue
                        positions=[]
                        for entry in data['assetPositions']:
                            pos=entry['position']
                            s=pos['coin']
                            size,value=number(pos['szi']),number(pos['positionValue'])
                            if size and value>0 and s in self.markets and (s.startswith('xyz:') if dex else ':' not in s):
                                positions.append((s,size,value,number(pos.get('entryPx'))))
                        self.sample[i,dex]=stamp,positions
                        self.group_time=stamp
                    except Exception:
                        pass
                    await asyncio.sleep(2.8)

    async def compute(self):
        last=0
        while True:
            if now()-last>15000:
                self.refresh_groups(now())
                last=now()
            self.evaluate()
            await asyncio.sleep(1)

    def scorecard(self):
        if now()-self.last_stats<10000:
            return self.cache
        stats=defaultdict(lambda:dict(n=0,wins=0,r=0,aligned=0,alignedWins=0,alignedR=0))
        rows=self.db.execute("SELECT payload FROM plans WHERE state IN ('Stop','Target','Timeout') ORDER BY posted DESC LIMIT 10000")
        for row in rows:
            p=json.loads(row[0])
            x=stats[p['name']+(' · Long' if p['side']==1 else ' · Short')]
            x['n']+=1
            x['wins']+=int(p['score']>0)
            x['r']+=p['score']
            if p.get('bias')==p['side']:
                x['aligned']+=1
                x['alignedWins']+=int(p['score']>0)
                x['alignedR']+=p['score']
        recent=[json.loads(r[0]) for r in self.db.execute("SELECT payload FROM plans WHERE state NOT IN ('Waiting','Open') ORDER BY posted DESC LIMIT 100")]
        self.cache=dict(stats=stats,recent=recent)
        self.last_stats=now()
        return self.cache

    def health(self):
        t=now()
        return dict(ok=True,stream=self.up and t-self.last_ws<15000,asOf=t,lastFeed=self.last_ws,
            perps=len(self.markets),priced=sum(self.fresh(s,t) for s in self.markets),
            studied=sum(self.study.get(s,{}).get('end')==(t-4000)//Q*Q for s in self.markets),
            evaluated=self.last_eval,catalog=self.catalog_time,failed=self.failed,
            sample=max(self.pool_size,max(self.cover)),coverage=self.cover,snapshotTime=self.snapshot_time,
            groupTime=max((g['latest'] for g in self.groups.values()),default=0) if self.snapshot_time else self.group_time,leaderTime=self.leader_time,
            active=len(self.active),lag=sorted(self.latency)[len(self.latency)//2] if self.latency else None)

    def board(self):
        health=self.health()
        t=health['asOf']
        markets=[]
        for s,x in self.markets.items():
            st=self.study.get(s)
            if st and st['end']!=(t-4000)//Q*Q:
                st=None
            spark=[b[4] for b in self.bars.get(s,[])[-32:]] if s in CORE else []
            markets.append(dict(**x,live=self.fresh(s,t),study=st,group=self.groups.get(s),spark=spark))
        return dict(health=health,markets=markets,plans=list(self.active.values()),**self.scorecard())

    async def supervise(self,work,pause):
        while True:
            try:
                await work()
                await asyncio.sleep(pause)
            except Exception as e:
                log.warning('%s deferred %s',work.__name__,type(e).__name__)
                await asyncio.sleep(30 if work!=self.flow else 300)

    async def run(self,app):
        async with aiohttp.ClientSession(trust_env=True,timeout=aiohttp.ClientTimeout(total=18)) as self.http:
            tasks=[asyncio.create_task(self.supervise(f,t)) for f,t in [
                (self.catalog,600),(self.stream,2),(self.backfill,5),(self.compute,1),(self.flow,3)]]
            try:
                yield
            finally:
                for t in tasks:
                    t.cancel()
                await asyncio.gather(*tasks,return_exceptions=True)
                self.db.close()


def create_app(engine,online=True):
    app=web.Application(client_max_size=4096)
    if online:
        app.cleanup_ctx.append(engine.run)
    async def static(request):
        name=request.match_info['file'] or 'index.html'
        if name not in ('index.html','desk.js','style.css'):
            raise web.HTTPNotFound()
        return web.FileResponse(WEB/name,headers={'Cache-Control':'no-cache','Content-Security-Policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"})
    async def api(request):
        what=request.match_info.get('what')
        if not what:
            result=engine.health()
        elif what=='board':
            result=engine.board()
        elif what=='bars':
            result=engine.bars.get(request.query.get('s'),[])
        else:
            raise web.HTTPNotFound()
        return web.json_response(result,dumps=dump,headers={'Cache-Control':'no-store'})
    async def live(request):
        if len(clients)>=24:
            raise web.HTTPServiceUnavailable()
        ws=web.WebSocketResponse(heartbeat=25,max_msg_size=1024)
        await ws.prepare(request)
        clients.add(ws)
        try:
            async for msg in ws:
                break
        finally:
            clients.discard(ws)
        return ws
    clients=set()
    async def push():
        last=0
        while True:
            await asyncio.sleep(.5)
            if not clients:
                continue
            ts=now()
            delta={s:[x['p'],x['at']] for s,x in engine.markets.items() if x['at']>=last and engine.fresh(s,ts)}
            packet=dump(dict(quotes=delta,health=engine.health(),rev=engine.revision))
            last=ts
            async def send(ws):
                try:
                    await asyncio.wait_for(ws.send_str(packet),2)
                except Exception:
                    clients.discard(ws)
            await asyncio.gather(*(send(ws) for ws in list(clients)))
    async def sockets(app):
        task=asyncio.create_task(push())
        yield
        task.cancel()
        await asyncio.gather(task,return_exceptions=True)
    async def shutdown(app):
        await asyncio.gather(*(w.close() for w in list(clients)),return_exceptions=True)
    app.cleanup_ctx.append(sockets)
    app.on_shutdown.append(shutdown)
    app.router.add_get('/health',api)
    app.router.add_get('/api/live',live)
    app.router.add_get('/api/{what}',api)
    app.router.add_get('/{file:.*}',static)
    return app


if __name__=='__main__':
    engine=Engine(Path(os.environ['DATA_DIR']))
    web.run_app(create_app(engine),host=os.environ['HOST'],port=int(os.environ['PORT']),access_log=None)
