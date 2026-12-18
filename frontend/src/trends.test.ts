import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCoverage, type TrainingAttempt } from './domain/mechanicalTraining.ts';
import { createSyntheticAcceptanceDataset } from './domain/mechanicalSeed.ts';
import { byScenario, daily, summarize, versionKey } from './trends.ts';

const ws = createSyntheticAcceptanceDataset({ today:'2026-12-15', nowMs: Date.UTC(2026,11,15,12), language:'en' });
const base = ws.attempts[0];
const coverage = {...computeCoverage(ws,base.playerId,'UTC'),complete:true,coveredFromDate:'2025-01-01'};
const attempt = (score:number, minutes:number, extra:Partial<TrainingAttempt>={}): TrainingAttempt => ({
  ...base, id:'a'+minutes, challengeStartUtcMs:Date.UTC(2026,0,1,0,minutes), score, durationSeconds:30, ...extra,
});

test('daily first survives a better score, invalid attempts, another player and duplicate IDs', () => {
  const first = attempt(21,2);
  const attempts = [
    attempt(100,3), attempt(44,4), first, first, attempt(85,1,{incomplete:true}),
    attempt(75,0,{confidence:'unverified'}), attempt(78,5,{playerId:'someone-else'}),
    attempt(39,6,{scenarioHash:'alternative-version'}),
  ];
  const grouped = byScenario(attempts,base.playerId);
  assert.equal(grouped.size,2);
  const day = daily(grouped.get(versionKey(base))!, 'UTC', coverage)[0];
  assert.equal(day.first,21);
  assert.equal(day.best,100);
  assert.equal(day.record,100);
  assert.equal(day.last,44);
  assert.equal(day.count,3);
  assert.equal(day.mean,55);
  assert.equal(day.median,44);
  assert.equal(day.seconds,90);
});

test('late files reorder by local start time and timezone changes move midnight attempts', () => {
  const seq = [attempt(90,60),attempt(10,-1)];
  const utc = daily(seq,'UTC',coverage);
  assert.deepEqual(utc.map(d=>d.date),['2025-12-31','2026-01-01']);
  const local = daily(seq,'America/Mexico_City',coverage);
  assert.equal(local.length,1);
  assert.equal(local[0].first,10);
  assert.equal(local[0].median,50);
});

test('unverified coverage does not contribute to first attempts, practice remains visible', () => {
  const history = daily([attempt(10,1),attempt(18,2)],'UTC',{...coverage,complete:false});
  assert.equal(history[0].status,'unverified');
  assert.equal(summarize(history,'2026-01-01',7,'first').mean,null);
  assert.equal(summarize(history,'2026-01-01',7,'best').mean,18);
});

test('rolling windows use calendar days, exclude future scores and avoid over-weighting practice', () => {
  const history = daily([attempt(10,0),attempt(88,2),attempt(60,1440*7),attempt(20,1440*8),attempt(150,1440*9)],'UTC',coverage);
  assert.equal(summarize(history,'2026-01-09',7,'first').mean,40);
  assert.equal(summarize(history,'2026-01-09',14,'first').mean,30);
  assert.equal(summarize(history,'2026-01-09',7,'first').sd,20);
  assert.equal(history[2].record,88);
});

test('a full year with 4380 attempts retains each first and requires 14 active days for a plateau', () => {
  const attempts = Array.from({length:365*12},(_,i)=>attempt(100+i%12,Math.floor(i/12)*1440+i%12));
  const history = daily(attempts,'UTC',coverage);
  assert.equal(history.length,365);
  assert.equal(history.at(-1)?.record,111);
  assert.equal(summarize(history,'2026-12-31',90,'first').n,90);
  assert.equal(summarize(history,'2026-12-31',30,'first').mean,100);
  assert.equal(summarize(history,'2026-12-31',13,'first').plateau,false);
  assert.equal(summarize(history,'2026-12-31',14,'first').plateau,true);
  const rising = history.map((d,i)=>({...d,first:d.first+i*2}));
  assert.equal(summarize(rising,'2026-12-31',14,'first').plateau,false);
});
