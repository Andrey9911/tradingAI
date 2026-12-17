import assert from 'node:assert/strict';
import test from 'node:test';
import { replaySmartMoney } from '../scripts/replay-smart-money.mjs';

const at = 20000;
const options = { topK:1,horizonSec:100,executionLagSec:10,quoteToleranceSec:0, minClosedPositions:3 };
const event = { kind:'verified_swap', walletRole:'verified_token_owner', network:'solana',
  side:'buy', mint:'SMART', wallet:'W', txId:'Tx123', atSec:at-60, availableAtSec:at-30 };
const rows = ['A','B','C'].map((mint,i)=>({ wallet:'W', positionId:'P'+i,mint,
  openedAtSec:1000+i, closedAtSec:1500+i, availableAtSec:1600+i, netReturnBps:500 }));
const make = () => ({
  quoteNotionalUsd:100, walletPositions:structuredClone(rows),
  snapshots:[{ atSec:at, tokens:[
    { network:'solana', mint:'BASE', availableAtSec:at-2, marketScore:20 },
    { network:'solana', mint:'SMART', availableAtSec:at-2, marketScore:10,
      riskLevel:'LOW',riskAvailableAtSec:at-2,swaps:[{...event}] },
  ] }],
  quotes:[...['BASE','SMART'].flatMap(mint=>[
    {mint,atSec:at+10,buyUsd:100,sellUsd:99},
    {mint,atSec:at+110,buyUsd:106,sellUsd:mint==='SMART'?105:100},
  ])],
});

test('rankings share a universe and the same execution and fee conventions',()=>{
  const r = replaySmartMoney(make(),options);
  assert.deepEqual(r.windows[0].baseline,['BASE']);
  assert.deepEqual(r.windows[0].smart,['SMART']);
  assert.deepEqual(r.windows[0].evidencePicks,['SMART']);
  assert.equal(r.counts.completePaired,1);
  assert.equal(r.pairedMeanNetBps.baseline,-59.82);
  assert.equal(r.pairedMeanNetBps.smart,437.19);
});

test('no token or observation learned after decision can improve its rank',()=>{
  for (const mutate of [
    d=>d.snapshots[0].tokens[1].availableAtSec=at+1,
    d=>d.snapshots[0].tokens[1].riskAvailableAtSec=at+1,
    d=>d.snapshots[0].tokens[1].swaps[0].availableAtSec=at+1,
    d=>d.walletPositions[0].availableAtSec=at+1,
    d=>d.walletPositions[0].closedAtSec=at+1,
  ]) {
    const d = make(); mutate(d);
    assert.deepEqual(replaySmartMoney(d,options).windows[0].smart,['BASE']);
  }
});

test('unverified sender, target-token history, duplicate trades and high-risk candidate get no boost',()=>{
  for (const mutate of [
    d=>d.snapshots[0].tokens[1].swaps[0].walletRole='transaction_sender',
    d=>d.walletPositions[0].mint='SMART',
    d=>d.walletPositions[1]={...d.walletPositions[0]},
    d=>d.snapshots[0].tokens[1].riskLevel='HIGH',
  ]) {
    const d=make(); mutate(d);
    const r=replaySmartMoney(d,options);
    assert.deepEqual(r.windows[0].smart,['BASE']);
    assert.equal(r.counts.smartEvidencePicks,0);
  }
});

test('missing exit does not rerank or disappear from the coverage denominator',()=>{
  const d=make(); d.quotes=d.quotes.filter(q=>q.mint!=='SMART'||q.atSec===at+10);
  const r=replaySmartMoney(d,options);
  assert.deepEqual(r.windows[0].smart,['SMART']);
  assert.equal(r.counts.smartMissingQuotes,1);
  assert.equal(r.counts.completePaired,0);
  assert.deepEqual(r.pairedMeanNetBps,{baseline:null,smart:null,difference:null});
});

test('missing or sparse history falls back to the exact baseline and duplicate snapshots fail',()=>{
  const d=make(); d.walletPositions=[];
  const r=replaySmartMoney(d,options);
  assert.deepEqual(r.windows[0].baseline,r.windows[0].smart);
  assert.equal(r.pairedMeanNetBps.difference,0);
  d.snapshots.push(d.snapshots[0]);
  assert.throws(()=>replaySmartMoney(d,options), /Duplicate snapshot/);
});
