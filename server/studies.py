"""Closed UTC candle studies. No exchange client or order functionality."""
from math import isfinite

Q = 900_000
H = 4 * Q


def candle(raw, symbol):
    t = int(raw['t'])
    o,h,l,c,v = (float(raw[k]) for k in 'ohlcv')
    if (raw['s'] != symbol or raw['i'] != '15m' or t % Q or int(raw['T']) != t+Q-1
            or not all(map(isfinite, (o,h,l,c,v))) or v<0
            or not 0<l<=min(o,c)<=max(o,c)<=h):
        raise ValueError('invalid candle')
    return [t,o,h,l,c,v]


def bounds(a):
    return min(b[3] for b in a), max(b[2] for b in a)


def rotation(a):
    lo,hi = bounds(a)
    width = hi-lo
    visits = last = 0
    for b in a:
        side = int(b[2]>=hi-width*.2)-int(b[3]<=lo+width*.2)
        if side and side != last:
            visits += 1
            last = side
    return [lo,hi,visits,bool(width and visits>=4 and abs(a[0][1]-a[-1][4])<=.4*width)]


def broken(a):
    end = len(a) - ((a[-1][0]//Q+1)%4)
    for k in range(end,end-16,-4):
        lo,hi = bounds(a[k-100:k-4])
        close = a[k-1][4]
        side = int(close>hi)-int(close<lo)
        if not side:
            continue
        level = hi if side==1 else lo
        if any((a[j][4]-level)*side<=0 for j in range(k+3,end,4)):
            return None
        away = side*(close/level-1)>.003
        touch = 0
        for i in range(k,len(a)):
            t,o,h,l,c,v = a[i]
            away |= side*((h if side==1 else l)/level-1)>.003
            avg = sum(b[5] for b in a[i-20:i])/20
            if l<=level<=h and side*(c-level)>0 and avg>0 and v>=1.2*avg:
                touch = t+Q
        return dict(side=side, level=level, at=a[k-1][0]+Q, away=away, touch=touch)


def stage(br,p,now):
    if not br or not p or now>=br['at']+4*H:
        return ''
    gap = br['side']*(p-br['level'])
    if not 0<gap<=.003*br['level']+1e-12:
        return ''
    if br['touch'] and 0<=now-br['touch']<=H:
        return 'RETEST'
    return 'WATCH' if br['away'] else ''


def analyze(a,btc=None):
    if len(a)<120 or any(y[0]-x[0]!=Q for x,y in zip(a,a[1:])):
        return None
    t,o,h,l,c,v = a[-1]
    end = t+Q
    prior = a[:-1]
    avg = sum(b[5] for b in prior[-20:])/20
    rv = v/avg if avg else 0
    atr = sum(max(b[2],p[4])-min(b[3],p[4]) for p,b in zip(a[-16:-2],a[-15:-1]))/14
    ret = 100*(c/a[-5][4]-1)
    rs = ret-btc if btc is not None else None
    lo,hi,n,balanced = rotation(prior[-24:])
    daylo,dayhi = bounds(prior[-96:])
    fast = sum(b[4] for b in prior[-20:])/20
    slow = sum(b[4] for b in prior[-80:])/80
    bottom,top = bounds(prior[-8:])
    br = broken(a)
    hits = []
    def add(name,side,level,stop,goal):
        risk = side*(level-stop)
        if (atr>0 and v>0 and min(level,stop,goal)>0 and risk>0
                and (goal-level)*side>risk and (goal-c)*side>0):
            hits.append(dict(name=name,side=side,limit=level,stop=stop,target=goal))
    def edge(name,d,price):
        add(name,d,price,price-d*atr,price+d*2*atr)
    if br and br['touch']==end and stage(br,c,end)=='RETEST':
        edge('Volume retest',br['side'],br['level'])
    for d in (1,-1):
        wick = l if d>0 else h
        wall = lo if d>0 else hi
        mid = (hi+lo)/2
        if ((wick-wall)*d<0 and 0<(c-wall)*d<=(hi-lo)*.25
                and (c-o)*d>0 and l<hi and h>lo and not (h>=hi and l<=lo)):
            add('Range rejection' if balanced else 'Failed break',d,wall,wick-d*.15*atr,mid)
        wall = top if d>0 else bottom
        if top-bottom<=3*atr and (c-wall)*d>0 and rv>=1.5:
            edge('Compression break',d,wall)
        if (fast-slow)*d>0 and (prior[-1][4]-fast)*d>0 and (wick-fast)*d<=0 and (c-fast)*d>0 and (c-(prior[-1][2] if d>0 else prior[-1][3]))*d>0:
            edge('Trend pullback',d,fast)
        boundary = bounds(prior[-4:])[int(d>0)]
        if btc is not None and btc*d<=-.3 and ret*d>0 and d*(c-boundary)>0:
            edge('BTC divergence',d,boundary)
    session = [b for b in prior if b[0]//86400000==t//86400000]
    total = sum(b[5] for b in session)
    vw = None
    if total and len(session)>=16:
        pairs = [(sum(b[2:5])/3,b[5]) for b in session]
        vw = sum(p*w for p,w in pairs)/total
        sd = (sum((p-vw)**2*w for p,w in pairs)/total)**.5
        for d in (1,-1):
            band = vw-d*2*sd
            if rv>=1.5 and ((l if d>0 else h)-band)*d<0 and (c-band)*d>0 and (vw-c)*d>0:
                add('VWAP return',d,band,band-d*atr,vw)
    return dict(end=end,rv=round(rv,3),atr=atr,rs=round(rs,3) if rs is not None else None,
                ret=round(ret,3),box=[lo,hi,n,balanced],day=[daylo,dayhi],br=br,hits=hits,
                trend=int(c>fast>slow)-int(c<fast<slow),vw=vw)


def settle(p,b):
    """One complete 15m interval. Entry bar cannot win. Stop wins ties."""
    t,o,h,l,c,v = b
    if t<p['cursor'] or p['state'] not in ('Waiting','Open'):
        return
    if t!=p['cursor']:
        p.update(state='Gap',closed=t)
        return
    d = p['side']
    p['cursor'] = t+Q
    if p['state']=='Waiting':
        if v and (l<=p['limit'] if d==1 else h>=p['limit']):
            p.update(state='Open',fill=t)
        elif t+Q>=p['start']+H:
            p.update(state='Expired',closed=t+Q)
            return
        else:
            return
    if l<=p['stop'] if d==1 else h>=p['stop']:
        state,price='Stop',o if (o-p['stop'])*d<0 else p['stop']
    elif t>p['fill'] and (h>=p['target'] if d==1 else l<=p['target']):
        state,price='Target',p['target']
    elif t+Q>=p['fill']+4*H:
        state,price='Timeout',c
    else:
        return
    r = (d*(price-p['limit'])-.00065*(p['limit']+price))/abs(p['limit']-p['stop'])
    p.update(state=state,closed=t+Q,score=round(r,4),exit=price)

