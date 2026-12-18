import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MECHANICAL_WEEKDAYS,
  addDaysIso,
  createMechanicalEngine,
  createRoutineWithVersion,
  emptyMechanicalWorkspace,
  mechanicalId,
  routineExerciseFromScenario,
  scenarioKeyFor,
  startOfDayUtcMs,
  zonedDateTimeToUtcMs,
  type RoutineExercise,
  type TrainingAttempt,
} from './mechanicalTraining.ts';
import { encodeAttemptChunks } from './mechanicalAttemptCodec.ts';
import {
  computeComplianceSummary,
  computeScenarioAnalytics,
  computeTeamDaySummary,
} from './mechanicalAnalytics.ts';

/**
 * Reference volume scenario: 5 players × 15 scenarios/day × 365 days =
 * 27,375 official first attempts, plus 3 additional repetitions for every
 * scheduled exercise = 109,500 stored attempts (> 100,000 synthetic attempts).
 *
 * This test measures the pure domain engine (indices, resolution, analytics).
 * Browser localStorage quota and SQLite receiver volume are reported separately
 * in TEST_AND_CERTIFICATION_REPORT.md / KNOWN_LIMITATIONS.md.
 */
test('volume: 109,500 synthetic attempts resolve 365 days for 5 players within budget', () => {
  const today = '2027-01-01';
  const dayCount = 365;
  const firstDay = addDaysIso(today, -dayCount);
  const timezone = 'America/Mexico_City';
  const nowMs = zonedDateTimeToUtcMs(today, '12:00:00', timezone);
  const workspace = emptyMechanicalWorkspace();
  workspace.settings.push({
    id: 'default',
    teamTimezone: timezone,
    defaultExerciseCount: 15,
    syncGraceMinutes: 0,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  for (let playerIndex = 0; playerIndex < 5; playerIndex += 1) {
    const playerId = `p-vol-${playerIndex}`;
    workspace.profiles.push({
      id: playerId,
      player: `Volume ${playerIndex}`,
      timezone,
      active: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const exercises: RoutineExercise[] = [];
    for (let index = 0; index < 15; index += 1) {
      const name = `P${playerIndex} Scenario ${String(index + 1).padStart(2, '0')}`;
      const scenario = {
        id: mechanicalId('sc', name),
        name,
        category: 'Precision' as const,
        scenarioKey: scenarioKeyFor(name),
        scenarioHash: `vol-${playerIndex}-${index}`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      workspace.scenarios.push(scenario);
      exercises.push(routineExerciseFromScenario(scenario, { minutes: 4 }));
    }
    const perDay = Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, exercises.map((exercise) => exercise.id)]));
    const created = createRoutineWithVersion({
      routineId: `rt-vol-${playerIndex}`,
      name: `Volume routine ${playerIndex}`,
      ownerPlayerId: playerId,
      isTemplate: false,
      timezone,
      exercises,
      days: perDay,
      effectiveFrom: firstDay,
      nowIso: '2026-01-01T00:00:00.000Z',
    });
    if (!created.ok || !created.routine) throw new Error('volume routine');
    workspace.routines.push(created.routine);
    workspace.assignments.push({
      id: `as-vol-${playerIndex}`,
      playerId,
      routineId: `rt-vol-${playerIndex}`,
      startDate: firstDay,
      endDate: null,
      active: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  }

  const buildStart = performance.now();
  let attemptsCount = 0;
  for (let dayOffset = 0; dayOffset < dayCount; dayOffset += 1) {
    const date = addDaysIso(firstDay, dayOffset);
    const dayStart = startOfDayUtcMs(date, timezone);
    for (let playerIndex = 0; playerIndex < 5; playerIndex += 1) {
      const playerId = `p-vol-${playerIndex}`;
      for (let exerciseIndex = 0; exerciseIndex < 15; exerciseIndex += 1) {
        const scenarioName = `P${playerIndex} Scenario ${String(exerciseIndex + 1).padStart(2, '0')}`;
        const scenarioKey = scenarioKeyFor(scenarioName);
        const baseStart = dayStart + (9 * 60 + exerciseIndex * 3) * 60_000;
        for (let rep = 0; rep < 4; rep += 1) {
          const startMs = baseStart + rep * 45_000;
          const score = 500 + dayOffset * 0.5 + exerciseIndex * 2 + (rep === 0 ? 0 : rep * 15);
          const sourceKey = `vol:${scenarioKey}:${startMs}:${score}:${rep}`;
          const attempt: TrainingAttempt = {
            id: mechanicalId('att', `${playerId}|${sourceKey}`),
            playerId,
            scenarioName,
            scenarioHash: `vol-${playerIndex}-${exerciseIndex}`,
            scenarioKey,
            challengeStartUtcMs: startMs,
            challengeEndUtcMs: startMs + 60_000,
            durationSeconds: 60,
            score,
            accuracy: 0.8,
            kills: 30,
            shotsFired: 100,
            shotsHit: 80,
            shotsMissed: 20,
            damageDone: 600,
            damagePossible: 800,
            avgTtk: 0.5,
            overshots: 1,
            pauses: 0,
            source: 'synthetic',
            confidence: 'confirmed',
            eligible: true,
            incomplete: false,
            warnings: [],
            sourceFiles: [],
            sourceKey,
            receivedAtMs: nowMs,
            origin: 'synthetic',
          };
          workspace.attempts.push(attempt);
          attemptsCount += 1;
        }
      }
    }
  }
  const buildMs = performance.now() - buildStart;
  assert.equal(attemptsCount, 109_500);

  for (let playerIndex = 0; playerIndex < 5; playerIndex += 1) {
    const playerId = `p-vol-${playerIndex}`;
    workspace.batches.push({
      id: `bat-vol-${playerIndex}`,
      playerId,
      source: 'synthetic',
      importedAt: new Date(nowMs).toISOString(),
      importedAtMs: nowMs,
      filesScanned: 0,
      attemptsReceived: attemptsCount / 5,
      attemptsAdded: attemptsCount / 5,
      duplicatesIgnored: 0,
      rejectedCount: 0,
      rejectedDetails: [],
      coverageStartUtcMs: startOfDayUtcMs(firstDay, timezone),
      coverageEndUtcMs: nowMs,
      fullScan: true,
      warnings: [],
    });
  }

  const engineStart = performance.now();
  const engine = createMechanicalEngine(workspace, { today, nowMs });
  let completedSlots = 0;
  for (let playerIndex = 0; playerIndex < 5; playerIndex += 1) {
    const days = engine.resolveRange(`p-vol-${playerIndex}`, firstDay, addDaysIso(today, -1));
    assert.equal(days.length, dayCount);
    for (const day of days) {
      assert.equal(day.state, 'COMPLETED');
      completedSlots += day.completed;
    }
  }
  const resolveMs = performance.now() - engineStart;
  assert.equal(completedSlots, 27_375);

  const analyticsStart = performance.now();
  const analytics = computeScenarioAnalytics(engine, 'p-vol-0', firstDay, addDaysIso(today, -1));
  const analyticsMs = performance.now() - analyticsStart;
  assert.equal(analytics.scenarios.length, 15);
  assert.equal(analytics.scenarios[0].sessions, 365);
  assert.equal(analytics.scenarios[0].practiceComparison?.totalAdditionalAttempts, 365 * 3);

  const complianceStart = performance.now();
  const compliance = computeComplianceSummary(engine, 'p-vol-0', firstDay, addDaysIso(today, -1));
  const complianceMs = performance.now() - complianceStart;
  assert.equal(compliance.totals.completed, 365 * 15);
  assert.equal(compliance.totals.observedRate, 1);
  assert.equal(compliance.streaks.current, 365);

  const teamStart = performance.now();
  const team = computeTeamDaySummary(engine, addDaysIso(today, -1));
  const teamMs = performance.now() - teamStart;
  assert.equal(team.completed, 75);
  assert.equal(team.observedRate, 1);

  // Generous ceilings catch accidental O(n²) regressions without being flaky
  // on slower machines; observed numbers are printed for the report.
  assert.ok(resolveMs < 30_000, `resolve took ${resolveMs}ms`);
  assert.ok(analyticsMs < 30_000, `analytics took ${analyticsMs}ms`);
  assert.ok(complianceMs < 30_000, `compliance took ${complianceMs}ms`);
  assert.ok(teamMs < 5_000, `team summary took ${teamMs}ms`);

  const serializedAttemptsBytes = Buffer.byteLength(JSON.stringify(workspace.attempts), 'utf8');
  const chunks = encodeAttemptChunks(workspace.attempts);
  const serializedChunksBytes = Buffer.byteLength(JSON.stringify(chunks), 'utf8');
  console.log(
    `[volume] attempts=${attemptsCount} buildMs=${buildMs.toFixed(0)} resolveMs=${resolveMs.toFixed(0)} ` +
      `analyticsMs=${analyticsMs.toFixed(0)} complianceMs=${complianceMs.toFixed(0)} teamMs=${teamMs.toFixed(0)} ` +
      `attemptsJsonMB=${(serializedAttemptsBytes / (1024 * 1024)).toFixed(2)} ` +
      `chunkJsonMB=${(serializedChunksBytes / (1024 * 1024)).toFixed(2)} ` +
      `firstYearChunkEstimateMB=${((serializedChunksBytes / 4) / (1024 * 1024)).toFixed(2)}`,
  );
});
