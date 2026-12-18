import test from 'node:test';
import assert from 'node:assert/strict';
import { dateInTimezone, zonedDateTimeToUtcMs } from './mechanicalTraining.ts';
import { createSyntheticAcceptanceDataset } from './mechanicalSeed.ts';
import { buildDevicePlans } from './mechanicalDevicePlan.ts';

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

test('device plans expose only each active player today schedule with targets and no attempts', () => {
  const date = dateInTimezone(Date.now(), TZ);
  const nowMs = zonedDateTimeToUtcMs(date, '12:00:00', TZ);
  const dataset = createSyntheticAcceptanceDataset({ today: date, nowMs });
  const workspace = {
    ...dataset,
    profiles: dataset.profiles.map((profile, index) => (index === 4 ? { ...profile, active: false } : profile)),
    attempts: [],
    batches: [],
  };
  const snapshot = buildDevicePlans(workspace as any, 'Equipo QA', nowMs);
  assert.equal(snapshot.teamName, 'Equipo QA');
  assert.equal(snapshot.generatedAtMs, nowMs);
  assert.equal(snapshot.plans.length, 4, 'inactive players do not receive a plan');
  assert.ok(!snapshot.plans.some((plan) => plan.playerId === workspace.profiles[4].id));
  for (const plan of snapshot.plans) {
    assert.equal(plan.date, date);
    assert.equal(plan.mode, 'train');
    assert.ok(plan.routineName);
    assert.equal(plan.exercises.length, 15);
    assert.deepEqual(plan.exercises.map((exercise) => exercise.order), Array.from({ length: 15 }, (_, index) => index + 1));
    assert.ok(plan.exercises.every((exercise) => typeof exercise.scenarioName === 'string' && exercise.scenarioName.length > 0));
    assert.equal(JSON.stringify(plan).includes('score'), false, 'plans carry routine metadata, never results');
  }
  const playerIds = new Set(snapshot.plans.map((plan) => plan.playerId));
  assert.equal(playerIds.size, snapshot.plans.length);
});
