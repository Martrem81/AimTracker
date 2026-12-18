import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MECHANICAL_WEEKDAYS,
  createMechanicalEngine,
  createRoutineWithVersion,
  emptyMechanicalWorkspace,
  endOfDayUtcMs,
  mechanicalId,
  routineExerciseFromScenario,
  scenarioKeyFor,
  startOfDayUtcMs,
  zonedDateTimeToUtcMs,
  type MechanicalImportBatch,
  type MechanicalWorkspace,
  type TrainingAttempt,
  type TrainingScenario,
} from './mechanicalTraining.ts';

const TZ = 'America/Mexico_City';
const DATE = '2026-12-14';
const NOW = zonedDateTimeToUtcMs('2026-12-16', '12:00:00', TZ);

function buildWorkspace(config: { timezone?: string; batchCoverageEnd?: number; attempts?: Array<{ score: number; offsetSeconds: number; confidence?: TrainingAttempt['confidence']; source?: TrainingAttempt['source'] }> }): MechanicalWorkspace {
  const ws = emptyMechanicalWorkspace();
  const nowIso = new Date(NOW).toISOString();
  const profile = { id: 'p1', player: 'Jugadora QA', active: true, timezone: config.timezone ?? TZ, createdAt: nowIso, updatedAt: nowIso };
  const scenario: TrainingScenario = {
    id: 'sc1', name: 'Drill QA', category: 'Precision', scenarioKey: scenarioKeyFor('Drill QA'),
    source: 'synthetic', createdAt: nowIso, updatedAt: nowIso,
  };
  const exercise = routineExerciseFromScenario(scenario, { id: 'rex1' });
  const routineResult = createRoutineWithVersion({
    routineId: 'rt1', name: 'Rutina QA', ownerPlayerId: profile.id, isTemplate: false, timezone: profile.timezone,
    exercises: [exercise], days: Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, [exercise.id]])),
    effectiveFrom: '2026-12-01', nowIso,
  });
  assert.equal(routineResult.ok, true);
  const dayStart = startOfDayUtcMs(DATE, profile.timezone);
  const attempts: TrainingAttempt[] = (config.attempts ?? []).map((item, index) => {
    const start = dayStart + item.offsetSeconds * 1000;
    const sourceKey = `qa:${index}:${start}`;
    return {
      id: mechanicalId('att', `${sourceKey}`), playerId: profile.id,
      sourceKey, scenarioName: scenario.name, scenarioHash: '', scenarioKey: scenario.scenarioKey,
      challengeStartUtcMs: start, challengeEndUtcMs: start + 60_000, durationSeconds: 60,
      score: item.score, source: item.source ?? 'csv+perf', confidence: item.confidence ?? 'confirmed',
      eligible: true, incomplete: false, receivedAtMs: NOW, origin: 'manual',
    };
  });
  const batch: MechanicalImportBatch = {
    id: 'bat1', playerId: profile.id, source: 'sync-client', importedAt: new Date(NOW).toISOString(), importedAtMs: NOW,
    filesScanned: attempts.length, attemptsReceived: attempts.length, attemptsAdded: attempts.length,
    duplicatesIgnored: 0, rejectedCount: 0, rejectedDetails: [], fullScan: true,
    coverageStartUtcMs: dayStart, coverageEndUtcMs: config.batchCoverageEnd ?? endOfDayUtcMs(DATE, profile.timezone), warnings: [],
  };
  return {
    ...ws,
    profiles: [profile],
    scenarios: [scenario],
    routines: [routineResult.routine!],
    assignments: [{ id: 'as1', playerId: profile.id, routineId: 'rt1', startDate: '2026-12-01', endDate: null, active: true, createdAt: nowIso }],
    attempts,
    batches: [batch],
    devices: [{ id: 'dev1', playerId: profile.id, name: 'PC QA', platform: 'test', status: 'active', createdAt: nowIso, pairedAt: nowIso, lastSeenAt: nowIso, lastSyncAt: nowIso }],
  };
}

test('first-attempt certification: CSV-only/PERF-only is probable, never falsely confirmed', () => {
  const ws = buildWorkspace({ attempts: [{ score: 800, offsetSeconds: 3600, confidence: 'probable', source: 'csv' }] });
  const engine = createMechanicalEngine(ws, { today: '2026-12-16', nowMs: NOW });
  const day = engine.resolveDay('p1', DATE);
  assert.equal(day.state, 'COMPLETED');
  assert.equal(day.results[0].official?.firstAttemptStatus, 'probable');
  assert.equal(day.results[0].official?.firstAttemptConfirmed, true);
  // Unverified single-source-result confidence is not promoted.
  const unverified = buildWorkspace({ attempts: [{ score: 800, offsetSeconds: 3600, confidence: 'unverified', source: 'csv' }] });
  const unverifiedDay = createMechanicalEngine(unverified, { today: '2026-12-16', nowMs: NOW }).resolveDay('p1', DATE);
  assert.equal(unverifiedDay.state, 'UNVERIFIED');
  assert.equal(unverifiedDay.results[0].official, null, 'unverified confidence is never promoted to official');
  assert.equal(unverifiedDay.results[0].explanation.code, 'unverified_ineligible_attempt');
});

test('first-attempt certification: ambiguous/equal timestamps resolve deterministically while practice is preserved', () => {
  const ws = buildWorkspace({ attempts: [{ score: 900, offsetSeconds: 3600 }, { score: 900, offsetSeconds: 3600 }, { score: 1200, offsetSeconds: 7200 }] });
  const engine = createMechanicalEngine(ws, { today: '2026-12-16', nowMs: NOW });
  const day = engine.resolveDay('p1', DATE);
  assert.equal(day.state, 'COMPLETED');
  assert.equal(day.results[0].official?.attempt.score, 900);
  assert.equal(day.results[0].practice?.count, 2);
  assert.equal(day.results[0].practice?.bestScore, 1200);
  // Same inputs in a different array order give the same official attempt id.
  const reversed = { ...ws, attempts: [...ws.attempts].reverse() };
  const again = createMechanicalEngine(reversed, { today: '2026-12-16', nowMs: NOW }).resolveDay('p1', DATE);
  assert.equal(again.results[0].official?.attempt.id, day.results[0].official?.attempt.id);
});

test('first-attempt certification: timezone change re-groups deterministically without losing attempts', () => {
  // 2026-12-14 23:30 in Mexico City == 2026-12-15 05:30 UTC.
  const lateNight = zonedDateTimeToUtcMs(DATE, '23:30:00', TZ);
  const ws = buildWorkspace({ attempts: [{ score: 700, offsetSeconds: 23.5 * 3600 }] });
  assert.equal(ws.attempts[0].challengeStartUtcMs, lateNight);
  const mexicoEngine = createMechanicalEngine(ws, { today: '2026-12-16', nowMs: NOW });
  assert.equal(mexicoEngine.resolveDay('p1', DATE).state, 'COMPLETED');
  // Changing the timezone moves the instant to the next local day; the attempt remains stored once and resolves there.
  const shifted: MechanicalWorkspace = { ...ws, profiles: ws.profiles.map((profile) => ({ ...profile, timezone: 'UTC' })) };
  const utcEngine = createMechanicalEngine(shifted, { today: '2026-12-16', nowMs: NOW });
  assert.equal(utcEngine.resolveDay('p1', DATE).state, 'MISSED');
  assert.equal(utcEngine.resolveDay('p1', '2026-12-15').state, 'COMPLETED');
  assert.equal(shifted.attempts.length, 1);
  assert.equal(shifted.attempts[0].id, ws.attempts[0].id);
});
