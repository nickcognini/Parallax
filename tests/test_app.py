"""Offline tests. All candle and position data here is synthetic."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from main import Engine, create_app, group_summary
from studies import Q,H,analyze,stage,settle,candle


def bars():
    a=[[i*Q,100,101,99,100,10] for i in range(120)]
    a[-1]=[119*Q,100,103,99,102,10]
    return a


def plan():
    return dict(limit=101,stop=99,target=105,side=1,cursor=0,start=0,state='Waiting')


class Scans(unittest.TestCase):
    def test_broken_level(self):
        a=bars()
        br=analyze(a)['br']
        self.assertEqual(br['level'],101)
        self.assertEqual(stage(br,101.2,120*Q),'WATCH')
        self.assertEqual(stage(br,101.5,120*Q),'')
        self.assertEqual(stage(br,101,120*Q),'')
        a.append([120*Q,102,102,100.9,101.1,11.99])
        self.assertEqual(stage(analyze(a)['br'],101.1,121*Q),'WATCH')
        a[-1][-1]=12
        br=analyze(a)['br']
        self.assertEqual(stage(br,101.1,121*Q),'RETEST')
        self.assertEqual(stage(br,101.1,125*Q+1),'WATCH')
        a.extend([i*Q,101,101,99,100,10] for i in range(121,124))
        self.assertIsNone(analyze(a)['br'])

    def test_reject_wrong_symbol_and_gap(self):
        a=bars()
        del a[50]
        a.append([120*Q,102,102,100.9,101.1,12])
        self.assertIsNone(analyze(a))
        with self.assertRaises(ValueError):
            candle(dict(t=0,T=Q-1,i='15m',s='BTC',o=1,h=1,l=1,c=1,v=1),'SOL')

    def test_entry_bar_and_ties(self):
        p=plan()
        settle(p,[0,102,106,100,102,5])
        self.assertEqual(p['state'],'Open')
        settle(p,[Q,102,106,98,100,5])
        self.assertEqual(p['state'],'Stop')
        self.assertLess(p['score'],-1)
        p=plan()
        settle(p,[Q,100,105,98,100,5])
        self.assertEqual(p['state'],'Gap')
        self.assertNotIn('score',p)

    def test_short_and_expiration(self):
        p=dict(plan(),side=-1,stop=103,target=97)
        settle(p,[0,100,102,99,101,10])
        settle(p,[Q,101,102,96,97,10])
        self.assertEqual(p['state'],'Target')
        self.assertTrue(1.9<p['score']<2)
        p=plan()
        for t in range(0,H,Q):
            settle(p,[t,103,104,102,103,10])
        self.assertEqual(p['state'],'Expired')

    def test_coverage(self):
        sample={(i,''):(0,[('BTC',1 if i%2==0 else -1,100)]) for i in range(20)}
        sample[0,'xyz']=(0,[])
        groups,cover=group_summary(sample,0)
        self.assertEqual(cover,[20,1])
        self.assertEqual(groups['BTC']['bias'],1)
        del sample[1,'']
        self.assertEqual(group_summary(sample,0)[0]['BTC']['bias'],0)
        self.assertEqual(group_summary(sample,2*H),({},[0,0]))

    def test_recovery_and_offline(self):
        with tempfile.TemporaryDirectory() as tmp,patch('main.now',return_value=121*Q+10000):
            for i in range(2):
                e=Engine(Path(tmp))
                try:
                    if i==0:
                        e.save('BTC',bars()+[[120*Q,102,102,100.9,101.1,12]])
                    e.markets['BTC']=dict(vol=50000000,meta=121*Q,p=101.1)
                    e.price_at['BTC']=e.last_ws=121*Q
                    e.evaluate()
                    self.assertEqual(len(e.active),i)
                    e.up=True
                    e.evaluate()
                    self.assertEqual(len(e.active),1)
                    p=next(iter(e.active.values()))
                    self.assertEqual(p['limit'],101)
                    self.assertEqual(p['start'],122*Q)
                    self.assertTrue(p['stop']<101<p['target'])
                finally:
                    e.db.close()


class Routes(unittest.IsolatedAsyncioTestCase):
    async def test_offline_routes(self):
        with tempfile.TemporaryDirectory() as tmp:
            e=Engine(Path(tmp))
            try:
                async with TestClient(TestServer(create_app(e,False))) as c:
                    r=await c.get('/health')
                    self.assertEqual(r.status,200)
                    self.assertFalse((await r.json())['stream'])
                    for path in ('/','/style.css','/desk.js','/api/board','/api/bars?s=BTC'):
                        self.assertEqual((await c.get(path)).status,200)
                    self.assertEqual((await c.get('/server/main.py')).status,404)
                    self.assertEqual((await c.post('/api/board')).status,405)
                    ws=await c.ws_connect('/api/live')
                    self.assertFalse((await ws.receive_json(timeout=2))['health']['stream'])
                    await ws.close()
            finally:
                e.db.close()


class WalletEvidence(unittest.TestCase):
    def test_holder_bias_not_dollar_bias(self):
        sample={(i,''):(i,[('BTC',1 if i%2==0 else -1,100,110+i)]) for i in range(20)}
        sample[0,'']=(0,[('BTC',-1,999999,120)])
        g=group_summary(sample,100)[0]['BTC']
        self.assertEqual(g['bias'],1)
        self.assertEqual(g['entries'][0],[120,120])
        self.assertEqual([g['oldest'],g['latest']],[0,19])

    def test_persist_summary_only_and_expire(self):
        t=120*Q
        with tempfile.TemporaryDirectory() as tmp,patch('main.now',return_value=t+1000):
            e=Engine(Path(tmp))
            e.pool_size=20
            e.sample={(i,venue):(t,[('BTC',1 if i%2==0 else -1,100,111)] if not venue else [])
                      for i in range(20) for venue in ('','xyz')}
            e.refresh_groups(t)
            e.db.close()
            e=Engine(Path(tmp))
            self.assertEqual(e.groups['BTC']['bias'],1)
            self.assertFalse(e.sample)
            self.assertEqual(e.cover,[20,20])
            e.refresh_groups(t+2*H)
            self.assertFalse(e.groups)
            self.assertEqual(e.cover,[0,0])
            e.db.close()

    def test_breakdown(self):
        with tempfile.TemporaryDirectory() as tmp:
            e=Engine(Path(tmp))
            for i,bias in enumerate([1,0,-1]):
                e.put(str(i),dict(name='Break',posted=i,state='Target',score=1,side=1,bias=bias))
            stat=e.scorecard()['stats']['Break · Long']
            self.assertEqual([stat['n'],stat['aligned'],stat['alignedWins'],stat['alignedR']],[3,1,1,1])
            e.db.close()
