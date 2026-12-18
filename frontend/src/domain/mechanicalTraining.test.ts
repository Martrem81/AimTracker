import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MECHANICAL_DEFAULT_TIMEZONE,
  MECHANICAL_WEEKDAYS,
  addDaysIso,
  addRoutineVersion,
  archiveRoutine,
  assignRoutineToPlayer,
  buildRoutineWeek,
  cloneRoutine,
  createMechanicalEngine,
  createRoutineWithVersion,
  dateInTimezone,
  dateRange,
  emptyMechanicalWorkspace,
  endOfDayUtcMs,
  isValidIanaTimeZone,
  isValidIsoDate,
  mechanicalId,
  routineExerciseFromScenario,
  routineVersionForDate,
  scenarioKeyFor,
  startOfDayUtcMs,
  summarizeAdditionalPractice,
  validateMechanicalAuditEventCollection,
  validateMechanicalExcuseCollection,
  validateMechanicalImportBatchCollection,
  validateMechanicalProfileCollection,
  validateMechanicalSettingsCollection,
  validateMechanicalSyncDeviceCollection,
  validateRoutineAssignmentCollection,
  validateTrainingAttemptCollection,
  validateTrainingRoutineCollection,
  validateTrainingScenarioCollection,
  weekdayOfIso,
  zonedDateTimeToUtcMs,
  type MechanicalWorkspace,
  type RoutineExercise,
  type TrainingAttempt,
  type TrainingScenario,
} from './mechanicalTraining.ts';
import {
  attemptFromKovaaks,
  importKovaaksScan,
  mergeAttempts,
  mergeDevicesFromReceiver,
  scanAttemptFromReceiver,
  stableAttemptId,
} from './mechanicalIngestion.ts';
import {
  buildPlayerCalendar,
  buildTeamCalendar,
  collectOfficialPoints,
  computeCollectiveComparison,
  computeComplianceSummary,
  computeScenarioAnalytics,
  computeStreaks,
  computeTeamDaySummary,
} from './mechanicalAnalytics.ts';
import { createSyntheticAcceptanceDataset } from './mechanicalSeed.ts';
import {
  decodeAttemptChunks,
  encodeAttemptChunks,
  validateMechanicalAttemptChunkCollection,
} from './mechanicalAttemptCodec.ts';

const TZ = 'America/Mexico_City';
const TODAY = '2026-07-10';
const NOW_MS = Date.parse('2026-07-10T18:00:00-06:00');

const at = (date: string, time: string) => zonedDateTimeToUtcMs(date, `${time}:00`, TZ);

type ScenarioSpec = { name: string; category?: TrainingScenario['category']; hash?: string };

function makeWorkspace(players: Array<{ id: string; name?: string; timezone?: string; active?: boolean }> = [{ id: 'p-a', name: 'Ana' }]) {
  const workspace = emptyMechanicalWorkspace();
  for (const player of players) {
    workspace.profiles.push({
      id: player.id,
      player: player.name ?? player.id,
      timezone: player.timezone ?? TZ,
      active: player.active ?? true,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
  }
  workspace.settings.push({
    id: 'default',
    teamTimezone: TZ,
    defaultExerciseCount: 15,
    syncGraceMinutes: 0,
    updatedAt: '2026-06-01T00:00:00.000Z',
  });
  return workspace;
}

function addScenario(workspace: MechanicalWorkspace, spec: ScenarioSpec): TrainingScenario {
  const key = scenarioKeyFor(spec.name, spec.hash);
  const existing = workspace.scenarios.find((scenario) => scenario.scenarioKey === key);
  if (existing) return existing;
  const scenario: TrainingScenario = {
    id: mechanicalId('sc', key),
    name: spec.name,
    category: spec.category ?? 'Precision',
    scenarioKey: key,
    ...(spec.hash ? { scenarioHash: spec.hash } : {}),
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  };
  workspace.scenarios.push(scenario);
  return scenario;
}

let routineCounter = 0;
function addRoutine(
  workspace: MechanicalWorkspace,
  options: {
    playerId: string | null;
    specs: ScenarioSpec[];
    effectiveFrom: string;
    name?: string;
    template?: boolean;
    days?: Partial<Record<(typeof MECHANICAL_WEEKDAYS)[number], string[]>>;
    routineId?: string;
  },
): { routineId: string; exercises: RoutineExercise[] } {
  const exercises = options.specs.map((spec) => {
    const scenario = addScenario(workspace, spec);
    return routineExerciseFromScenario(scenario, { minutes: 5 });
  });
  const perDay: Partial<Record<(typeof MECHANICAL_WEEKDAYS)[number], string[]>> =
    options.days ?? Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, exercises.map((exercise) => exercise.id)]));
  const routineId = options.routineId ?? `rt-${++routineCounter}`;
  const created = createRoutineWithVersion({
    routineId,
    name: options.name ?? `Routine ${routineId}`,
    ownerPlayerId: options.playerId,
    isTemplate: Boolean(options.template),
    timezone: TZ,
    exercises,
    days: perDay,
    effectiveFrom: options.effectiveFrom,
    nowIso: '2026-06-30T12:00:00.000Z',
  });
  assert.equal(created.ok, true);
  assert.ok(created.routine);
  workspace.routines.push(created.routine);
  if (options.playerId && !options.template) {
    const assigned = assignRoutineToPlayer(workspace.assignments, {
      id: mechanicalId('as', `${options.playerId}|${routineId}`),
      playerId: options.playerId,
      routineId,
      startDate: options.effectiveFrom,
      routineExists: true,
      createdAt: '2026-06-30T12:00:00.000Z',
    });
    assert.equal(assigned.ok, true);
    workspace.assignments = assigned.assignments ?? [];
  }
  return { routineId, exercises };
}

function makeAttempt(
  playerId: string,
  scenarioName: string,
  date: string,
  time: string,
  score: number,
  options: {
    id?: string;
    sourceKey?: string;
    receivedAtMs?: number;
    confidence?: TrainingAttempt['confidence'];
    eligible?: boolean;
    incomplete?: boolean;
    accuracy?: number | null;
    hash?: string;
    origin?: TrainingAttempt['origin'];
    abandonedEvidence?: boolean;
    durationSeconds?: number;
  } = {},
): TrainingAttempt {
  const startMs = at(date, time);
  const sourceKey = options.sourceKey ?? `kovaaks:${options.hash ?? scenarioKeyFor(scenarioName)}:${startMs}:${score}:10`;
  return {
    id: options.id ?? stableAttemptId(playerId, sourceKey),
    playerId,
    scenarioName,
    scenarioHash: options.hash ?? '',
    scenarioKey: scenarioKeyFor(scenarioName, options.hash),
    challengeStartUtcMs: startMs,
    challengeEndUtcMs: startMs + (options.durationSeconds ?? 60) * 1000,
    durationSeconds: options.durationSeconds ?? 60,
    score,
    ...(options.accuracy !== undefined ? { accuracy: options.accuracy } : { accuracy: 0.8 }),
    kills: 20,
    deaths: 0,
    shotsFired: 100,
    shotsHit: 80,
    shotsMissed: 20,
    damageDone: 500,
    damagePossible: 700,
    avgTtk: 0.5,
    overshots: 1,
    pauses: 0,
    gameVersion: 'test',
    source: 'csv+perf',
    confidence: options.confidence ?? 'confirmed',
    eligible: options.eligible ?? true,
    incomplete: options.incomplete ?? false,
    warnings: [],
    sourceFiles: ['a Stats.csv', 'a Performance.perf'],
    sourceKey,
    receivedAtMs: options.receivedAtMs ?? startMs + 60_000,
    origin: options.origin ?? 'local-folder',
    ...(options.abandonedEvidence !== undefined ? { abandonedEvidence: options.abandonedEvidence } : {}),
  };
}

function addBatch(
  workspace: MechanicalWorkspace,
  playerId: string,
  options: {
    date?: string;
    coverageFromDate?: string;
    importedAtMs?: number;
    rejectedCount?: number;
    fullScan?: boolean;
    source?: MechanicalWorkspace['batches'][number]['source'];
  } = {},
): void {
  const date = options.date ?? TODAY;
  const coverageFrom = options.coverageFromDate ?? date;
  workspace.batches.push({
    id: mechanicalId('bat', `${playerId}|${options.importedAtMs ?? NOW_MS}|${workspace.batches.length}`),
    playerId,
    source: options.source ?? 'local-folder',
    importedAt: new Date(options.importedAtMs ?? NOW_MS).toISOString(),
    importedAtMs: options.importedAtMs ?? NOW_MS,
    filesScanned: 2,
    attemptsReceived: 0,
    attemptsAdded: 0,
    duplicatesIgnored: 0,
    rejectedCount: options.rejectedCount ?? 0,
    rejectedDetails: [],
    coverageStartUtcMs: startOfDayUtcMs(coverageFrom, TZ),
    coverageEndUtcMs: endOfDayUtcMs(date, TZ),
    fullScan: options.fullScan ?? true,
    warnings: [],
  });
}

function engineFor(workspace: MechanicalWorkspace, today = TODAY, nowMs = NOW_MS) {
  return createMechanicalEngine(workspace, { today, nowMs });
}

// ---------------------------------------------------------------------------
// Timezone and identity helpers
// ---------------------------------------------------------------------------

test('IANA timezone helpers: system default, midnight crossing and other zones', () => {
  assert.equal(MECHANICAL_DEFAULT_TIMEZONE, Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  assert.equal(isValidIanaTimeZone('America/Mexico_City'), true);
  assert.equal(isValidIanaTimeZone('Europe/Madrid'), true);
  assert.equal(isValidIanaTimeZone('Not/AZone'), false);
  // 2026-07-01 23:59:50 Mexico City = 2026-07-02 05:59:50 UTC.
  const instant = at('2026-07-01', '23:59:50');
  assert.equal(dateInTimezone(instant, 'America/Mexico_City'), '2026-07-01');
  assert.equal(dateInTimezone(instant, 'Europe/Madrid'), '2026-07-02');
  assert.equal(dateInTimezone(instant, 'UTC'), '2026-07-02');
  assert.equal(isValidIsoDate('2026-02-29'), false);
  assert.equal(isValidIsoDate('2028-02-29'), true);
  assert.equal(addDaysIso('2026-12-31', 1), '2027-01-01');
  assert.equal(weekdayOfIso('2026-07-10'), 'fri');
  assert.deepEqual(dateRange('2026-07-01', '2026-07-03'), ['2026-07-01', '2026-07-02', '2026-07-03']);
});

test('training day uses the challenge start clock, not the end clock or receive time', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'Scenario 1' }], effectiveFrom: '2026-07-01' });
  // Starts 23:59:30 on 2026-07-08, ends after midnight, received two days later.
  workspace.attempts.push(
    makeAttempt('p-a', 'Scenario 1', '2026-07-08', '23:59:30', 700, {
      receivedAtMs: at('2026-07-10', '08:00'),
      durationSeconds: 60,
    }),
  );
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  const engine = engineFor(workspace);
  const day = engine.resolveDay('p-a', '2026-07-08');
  assert.equal(day.state, 'COMPLETED');
  assert.equal(day.results[0].official?.attempt.score, 700);
  assert.equal(engine.resolveDay('p-a', '2026-07-09').state, 'MISSED');
});

test('the same instant belongs to different training days in different player timezones', () => {
  const workspace = makeWorkspace([
    { id: 'p-mx', timezone: 'America/Mexico_City' },
    { id: 'p-es', timezone: 'Europe/Madrid' },
  ]);
  addRoutine(workspace, { playerId: 'p-mx', specs: [{ name: 'MX Scenario' }], effectiveFrom: '2026-07-01' });
  addRoutine(workspace, { playerId: 'p-es', specs: [{ name: 'ES Scenario' }], effectiveFrom: '2026-07-01' });
  const startMs = Date.parse('2026-07-08T23:30:00Z'); // 17:30 Mexico, 01:30 Madrid (Jul 9)
  const mxAttempt: TrainingAttempt = {
    ...makeAttempt('p-mx', 'MX Scenario', '2026-07-08', '12:00', 500),
    challengeStartUtcMs: startMs,
  };
  const esAttempt: TrainingAttempt = {
    ...makeAttempt('p-es', 'ES Scenario', '2026-07-08', '12:00', 600),
    challengeStartUtcMs: startMs,
  };
  workspace.attempts.push(mxAttempt, esAttempt);
  addBatch(workspace, 'p-mx', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '12:00') });
  addBatch(workspace, 'p-es', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '12:00') });
  const engine = engineFor(workspace);
  assert.equal(engine.resolveDay('p-mx', '2026-07-08').state, 'COMPLETED');
  assert.equal(engine.resolveDay('p-mx', '2026-07-09').state, 'MISSED');
  assert.equal(engine.resolveDay('p-es', '2026-07-08').state, 'MISSED');
  assert.equal(engine.resolveDay('p-es', '2026-07-09').state, 'COMPLETED');
});

// ---------------------------------------------------------------------------
// First attempt engine
// ---------------------------------------------------------------------------

function singleExerciseWorkspace(scenarioName = 'Exercise 1'): MechanicalWorkspace {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: scenarioName }], effectiveFrom: '2026-07-01' });
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  return workspace;
}

test('first attempt lower than later attempts stays official (750 over 850 and 920)', () => {
  const workspace = singleExerciseWorkspace();
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:10', 920),
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 750),
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:05', 850),
  );
  const day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  const result = day.results[0];
  assert.equal(day.state, 'COMPLETED');
  assert.equal(result.official?.attempt.score, 750);
  assert.equal(result.official?.firstAttemptConfirmed, true);
  assert.equal(result.practice?.count, 2);
  assert.equal(result.practice?.bestScore, 920);
  assert.equal(result.practice?.diffAbs, 170);
  assert.equal(result.practice?.averageScore, 885);
  assert.ok(Math.abs((result.practice?.diffPct ?? 0) - 22.6667) < 0.01);
  assert.equal(day.completed, 1);
});

test('first attempt higher than later attempts stays official', () => {
  const workspace = singleExerciseWorkspace();
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 950),
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:05', 700),
  );
  const result = engineFor(workspace).resolveDay('p-a', '2026-07-09').results[0];
  assert.equal(result.official?.attempt.score, 950);
  assert.equal(result.practice?.bestScore, 700);
});

test('attempts received in reverse order still use the earliest challenge start', () => {
  const workspace = singleExerciseWorkspace();
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 700, { receivedAtMs: at('2026-07-10', '08:00') }),
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:05', 800, { receivedAtMs: at('2026-07-09', '16:06') }),
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:10', 900, { receivedAtMs: at('2026-07-09', '16:11') }),
  );
  const result = engineFor(workspace).resolveDay('p-a', '2026-07-09').results[0];
  assert.equal(result.official?.attempt.score, 700);
  assert.equal(result.practice?.count, 2);
});

test('a late-arriving earlier attempt recalculates the official result and audit shows no duplicate', () => {
  const workspace = singleExerciseWorkspace();
  const later = makeAttempt('p-a', 'Exercise 1', '2026-07-09', '18:00', 900);
  workspace.attempts.push(later);
  let result = engineFor(workspace).resolveDay('p-a', '2026-07-09').results[0];
  assert.equal(result.official?.attempt.score, 900);
  const earlier = makeAttempt('p-a', 'Exercise 1', '2026-07-09', '09:00', 600, { receivedAtMs: at('2026-07-10', '10:00') });
  const merged = mergeAttempts(workspace.attempts, [earlier, later]);
  assert.equal(merged.added, 1);
  assert.equal(merged.duplicatesIgnored, 1);
  workspace.attempts = merged.attempts;
  result = engineFor(workspace).resolveDay('p-a', '2026-07-09').results[0];
  assert.equal(result.official?.attempt.score, 600);
  assert.equal(result.practice?.bestScore, 900);
  assert.equal(result.practice?.count, 1);
});

test('duplicate delivery of the same attempt is idempotent', () => {
  const original = makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 750);
  const merged = mergeAttempts([], [original, { ...original, receivedAtMs: NOW_MS }]);
  assert.equal(merged.attempts.length, 1);
  assert.equal(merged.added, 1);
  assert.equal(merged.duplicatesIgnored, 1);
  // Higher-confidence companion upgrades the stored row instead of duplicating.
  const upgraded = mergeAttempts(merged.attempts, [{ ...original, confidence: 'confirmed' }]);
  assert.equal(upgraded.attempts.length, 1);
  assert.equal(upgraded.updated, 0);
  const probable = { ...original, confidence: 'probable' as const };
  const up2 = mergeAttempts([probable], [original]);
  assert.equal(up2.updated, 1);
  assert.equal(up2.attempts[0].confidence, 'confirmed');
});

test('distinct attempts with identical score are preserved; only the first is official', () => {
  const workspace = singleExerciseWorkspace();
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 800, { sourceKey: 'src-first' }),
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:08', 800, { sourceKey: 'src-second' }),
  );
  const result = engineFor(workspace).resolveDay('p-a', '2026-07-09').results[0];
  assert.equal(result.official?.attempt.sourceKey, 'src-first');
  assert.equal(result.practice?.count, 1);
  assert.equal(result.practice?.bestScore, 800);
  assert.equal(result.practice?.diffAbs, 0);
  assert.equal(workspace.attempts.length, 2);
});

test('coincident timestamps resolve deterministically by stable id', () => {
  const workspace = singleExerciseWorkspace();
  const first = makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 810, { id: 'att_aaa', sourceKey: 'k-aaa' });
  const second = makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 950, { id: 'att_bbb', sourceKey: 'k-bbb' });
  workspace.attempts.push(second, first);
  const result = engineFor(workspace).resolveDay('p-a', '2026-07-09').results[0];
  assert.equal(result.official?.attempt.id, 'att_aaa');
  assert.equal(result.practice?.bestScore, 950);
  // Reversing storage order yields the same official attempt.
  const workspace2 = singleExerciseWorkspace();
  workspace2.attempts.push(first, second);
  assert.equal(engineFor(workspace2).resolveDay('p-a', '2026-07-09').results[0].official?.attempt.id, 'att_aaa');
});

test('attempts on different calendar days never mix', () => {
  const workspace = singleExerciseWorkspace();
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-08', '10:00', 500),
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '23:59', 900, { durationSeconds: 120 }),
    makeAttempt('p-a', 'Exercise 1', '2026-07-10', '00:01', 100),
  );
  const engine = engineFor(workspace);
  assert.equal(engine.resolveDay('p-a', '2026-07-08').results[0].official?.attempt.score, 500);
  assert.equal(engine.resolveDay('p-a', '2026-07-09').results[0].official?.attempt.score, 900);
  assert.equal(engine.resolveDay('p-a', '2026-07-10').results[0].official?.attempt.score, 100);
});

test('incomplete or unverified attempts never count as completed', () => {
  const workspace = singleExerciseWorkspace();
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 900, { incomplete: true, eligible: false }),
  );
  let day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.results[0].state, 'UNVERIFIED');
  assert.equal(day.results[0].official, null);
  assert.equal(day.completed, 0);
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:05', 880, { confidence: 'unverified' }),
  );
  day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.results[0].state, 'UNVERIFIED');
  assert.equal(day.completed, 0);
});

test('abandoned is only reported with explicit evidence; missing files are never called abandoned', () => {
  const workspace = singleExerciseWorkspace();
  let day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.results[0].state, 'MISSED');
  workspace.attempts.push(
    makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 0, {
      eligible: false,
      incomplete: true,
      abandonedEvidence: true,
      confidence: 'unverified',
    }),
  );
  day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.results[0].state, 'ABANDONED');
  assert.equal(day.results[0].explanation.code, 'abandoned_explicit_evidence');
  assert.equal(day.completed, 0);
  // Only the explicit flag creates ABANDONED; a plain incomplete row does not.
  const workspace2 = singleExerciseWorkspace();
  workspace2.attempts.push(makeAttempt('p-a', 'Exercise 1', '2026-07-09', '16:00', 0, { incomplete: true, eligible: false }));
  assert.notEqual(engineFor(workspace2).resolveDay('p-a', '2026-07-09').results[0].state, 'ABANDONED');
});

// ---------------------------------------------------------------------------
// Coverage rules: never declare MISSED when data could be missing
// ---------------------------------------------------------------------------

test('player without sync coverage is UNVERIFIED, never MISSED', () => {
  const workspace = makeWorkspace([{ id: 'p-e' }]);
  addRoutine(workspace, { playerId: 'p-e', specs: [{ name: 'E1' }], effectiveFrom: '2026-07-01' });
  const day = engineFor(workspace).resolveDay('p-e', '2026-07-09');
  assert.equal(day.state, 'UNVERIFIED');
  assert.equal(day.results[0].state, 'UNVERIFIED');
  assert.equal(day.results[0].explanation.code, 'unverified_no_coverage');
  assert.equal(day.observedRate, 0);
  assert.equal(day.evaluableRate, null);
});

test('coverage that has not synced past the end of the day is SYNC_PENDING', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'X' }], effectiveFrom: '2026-07-01' });
  // Batch imported before the end of 2026-07-09 (day ends 2026-07-10 00:00 local).
  addBatch(workspace, 'p-a', {
    coverageFromDate: '2026-07-01',
    importedAtMs: at('2026-07-09', '20:00'),
  });
  const engine = createMechanicalEngine(workspace, { today: '2026-07-10', nowMs: at('2026-07-10', '10:00') });
  const day = engine.resolveDay('p-a', '2026-07-09');
  assert.equal(day.state, 'SYNC_PENDING');
  assert.equal(day.results[0].explanation.code, 'sync_pending_device_late');
});

test('incomplete scan (rejected files) keeps missing exercises UNVERIFIED', () => {
  const workspace = singleExerciseWorkspace();
  workspace.batches = [];
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00'), rejectedCount: 1 });
  const day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.results[0].state, 'UNVERIFIED');
  assert.equal(day.results[0].explanation.code, 'unverified_incomplete_scan');
});

test('an observed attempt before coverage started is not presented as a confirmed first attempt', () => {
  const workspace = singleExerciseWorkspace();
  workspace.batches = [];
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-09', importedAtMs: at('2026-07-10', '09:00') });
  workspace.attempts.push(makeAttempt('p-a', 'Exercise 1', '2026-07-08', '10:00', 800));
  const day = engineFor(workspace).resolveDay('p-a', '2026-07-08');
  assert.equal(day.results[0].state, 'UNVERIFIED');
  assert.equal(day.results[0].explanation.code, 'unverified_coverage_before_result');
  assert.equal(day.results[0].official?.firstAttemptConfirmed, false);
  assert.equal(day.completed, 0);
});

test('complete coverage after the day end allows MISSED', () => {
  const workspace = singleExerciseWorkspace();
  const day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.state, 'MISSED');
  assert.equal(day.results[0].explanation.code, 'missed_after_complete_coverage');
});

test('future scheduled exercises are PENDING and today is PENDING until results arrive', () => {
  const workspace = singleExerciseWorkspace();
  const engine = engineFor(workspace);
  assert.equal(engine.resolveDay('p-a', '2026-07-10').results[0].state, 'PENDING');
  assert.equal(engine.resolveDay('p-a', '2026-07-11').results[0].state, 'PENDING');
  assert.equal(engine.resolveDay('p-a', '2026-07-10').results[0].explanation.code, 'pending_today');
  assert.equal(engine.resolveDay('p-a', '2026-07-11').results[0].explanation.code, 'pending_future');
});

// ---------------------------------------------------------------------------
// Routines, versioning and individual schedules
// ---------------------------------------------------------------------------

test('five players own independent 15-exercise routines; one player results never touch another', () => {
  const workspace = makeWorkspace(['A', 'B', 'C', 'D', 'E'].map((key) => ({ id: `p-${key}`, name: `Jugadora ${key}` })));
  const exercisesByPlayer = new Map<string, RoutineExercise[]>();
  for (const key of ['A', 'B', 'C', 'D', 'E']) {
    const specs = Array.from({ length: 15 }, (_, index) => ({
      name: `${key} — Scenario ${String(index + 1).padStart(2, '0')}`,
      category: key === 'B' ? ('Smooth Tracking' as const) : ('Precision' as const),
    }));
    const created = addRoutine(workspace, { playerId: `p-${key}`, specs, effectiveFrom: '2026-07-01' });
    exercisesByPlayer.set(key, created.exercises);
    addBatch(workspace, `p-${key}`, { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  }
  assert.equal(new Set(workspace.routines.map((routine) => routine.id)).size, 5);
  assert.equal(workspace.scenarios.length, 75);
  // Only A completes all 15; B has 14 distinct + 30 repetitions of one exercise.
  for (const exercise of exercisesByPlayer.get('A') ?? []) {
    workspace.attempts.push(makeAttempt('p-A', exercise.scenarioName, '2026-07-09', '10:00', 700));
  }
  const bExercises = exercisesByPlayer.get('B') ?? [];
  for (const exercise of bExercises.slice(0, 14)) {
    workspace.attempts.push(makeAttempt('p-B', exercise.scenarioName, '2026-07-09', '10:00', 800));
  }
  for (let repetition = 0; repetition < 30; repetition += 1) {
    workspace.attempts.push(
      makeAttempt('p-B', bExercises[0].scenarioName, '2026-07-09', '11:00', 850 + repetition, {
        sourceKey: `rep-${repetition}`,
      }),
    );
  }
  // An exercise that is not assigned to C never counts for D either.
  workspace.attempts.push(makeAttempt('p-D', 'C — Scenario 01', '2026-07-09', '10:00', 999));
  const engine = engineFor(workspace);
  const dayA = engine.resolveDay('p-A', '2026-07-09');
  const dayB = engine.resolveDay('p-B', '2026-07-09');
  const dayC = engine.resolveDay('p-C', '2026-07-09');
  const dayD = engine.resolveDay('p-D', '2026-07-09');
  assert.equal(dayA.completed, 15);
  assert.equal(dayA.state, 'COMPLETED');
  assert.equal(dayB.completed, 14);
  assert.equal(dayB.state, 'PARTIAL');
  assert.equal(dayB.scheduled, 15);
  assert.equal(dayB.results[0].practice?.count, 30);
  assert.equal(dayC.completed, 0);
  assert.equal(dayC.state, 'MISSED');
  assert.equal(dayD.completed, 0);
  assert.equal(dayD.state, 'MISSED');
  // Other players' content does not appear in A's day.
  assert.ok(dayA.results.every((result) => result.scenarioName.startsWith('A —')));
});

test('two players sharing a scenario never share attempts or practice', () => {
  const workspace = makeWorkspace([{ id: 'p-a', name: 'Ana' }, { id: 'p-b', name: 'Beto' }]);
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'Shared Drill' }], effectiveFrom: '2026-07-01' });
  addRoutine(workspace, { playerId: 'p-b', specs: [{ name: 'Shared Drill' }], effectiveFrom: '2026-07-01' });
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  addBatch(workspace, 'p-b', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  workspace.attempts.push(makeAttempt('p-a', 'Shared Drill', '2026-07-09', '10:00', 500));
  const engine = engineFor(workspace);
  const dayA = engine.resolveDay('p-a', '2026-07-09');
  const dayB = engine.resolveDay('p-b', '2026-07-09');
  assert.equal(dayA.state, 'COMPLETED');
  assert.equal(dayA.results[0].official?.attempt.score, 500);
  assert.equal(dayA.results[0].practice, null);
  assert.equal(dayB.state, 'MISSED');
  assert.equal(dayB.results[0].state, 'MISSED');
  assert.equal(dayB.results[0].matchingAttemptCount, 0);
  // A later attempt by Beto attaches only to Beto; Ana still has a single attempt.
  workspace.attempts.push(makeAttempt('p-b', 'Shared Drill', '2026-07-09', '11:00', 650));
  const engine2 = engineFor(workspace);
  assert.equal(engine2.resolveDay('p-a', '2026-07-09').results[0].matchingAttemptCount, 1);
  const dayBAfter = engine2.resolveDay('p-b', '2026-07-09');
  assert.equal(dayBAfter.state, 'COMPLETED');
  assert.equal(dayBAfter.results[0].official?.attempt.score, 650);
});

test('routine versioning keeps past days on the old version and applies changes only from the effective date', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const initial = addRoutine(workspace, {
    playerId: 'p-a',
    specs: [{ name: 'Old Scenario 1' }, { name: 'Old Scenario 2' }],
    effectiveFrom: '2026-07-01',
  });
  workspace.attempts.push(makeAttempt('p-a', 'Old Scenario 1', '2026-07-09', '10:00', 700));
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '12:00') });
  const routine = workspace.routines.find((row) => row.id === initial.routineId)!;
  const newExercises = [
    routineExerciseFromScenario(addScenario(workspace, { name: 'New Scenario 1' }), { minutes: 5 }),
    routineExerciseFromScenario(addScenario(workspace, { name: 'Old Scenario 2' }), { minutes: 5 }),
  ];
  const versioned = addRoutineVersion(
    routine,
    {
      name: routine.name,
      timezone: TZ,
      exercises: newExercises,
      days: Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, newExercises.map((exercise) => exercise.id)])),
      effectiveFrom: '2026-07-10',
      nowIso: '2026-07-10T12:30:00.000Z',
    },
    TODAY,
  );
  assert.equal(versioned.ok, true);
  assert.equal(versioned.routine?.versions.length, 2);
  workspace.routines = workspace.routines.map((row) => (row.id === routine.id ? versioned.routine! : row));
  const engine = engineFor(workspace);
  // Past day still resolves version 1: Old Scenario 1 is completed and unchanged.
  const past = engine.resolveDay('p-a', '2026-07-09');
  assert.equal(past.routineVersionNumber, 1);
  assert.equal(past.results[0].scenarioName, 'Old Scenario 1');
  assert.equal(past.completed, 1);
  // Today resolves version 2: Old Scenario 1 is no longer scheduled; the new scenario is pending.
  const today = engine.resolveDay('p-a', '2026-07-10');
  assert.equal(today.routineVersionNumber, 2);
  assert.equal(today.results[0].scenarioName, 'New Scenario 1');
  assert.equal(today.results[0].state, 'PENDING');
  // Attempt on the removed scenario today cannot satisfy the new routine.
  workspace.attempts.push(makeAttempt('p-a', 'Old Scenario 1', '2026-07-10', '09:00', 999));
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '13:00') });
  const engine2 = engineFor(workspace);
  assert.equal(engine2.resolveDay('p-a', '2026-07-10').completed, 0);
  assert.equal(engine2.resolveDay('p-a', '2026-07-09').completed, 1);
});

test('editing a routine with an effective date in the past is refused to protect history', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const initial = addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'Old' }], effectiveFrom: '2026-07-01' });
  const routine = workspace.routines.find((row) => row.id === initial.routineId)!;
  const exercise = routineExerciseFromScenario(addScenario(workspace, { name: 'New' }), {});
  const result = addRoutineVersion(
    routine,
    {
      name: routine.name,
      timezone: TZ,
      exercises: [exercise],
      days: Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, [exercise.id]])),
      effectiveFrom: '2026-07-09',
      nowIso: '2026-07-10T12:00:00.000Z',
    },
    TODAY,
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'effective_from_before_today');
});

test('same-effective-date version replaces the schedule for that day while version numbers grow', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const initial = addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'V1' }], effectiveFrom: '2026-07-01' });
  const routine = workspace.routines.find((row) => row.id === initial.routineId)!;
  const exercise = routineExerciseFromScenario(addScenario(workspace, { name: 'V2' }), {});
  const versioned = addRoutineVersion(
    routine,
    {
      name: routine.name,
      timezone: TZ,
      exercises: [exercise],
      days: Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, [exercise.id]])),
      effectiveFrom: TODAY,
      nowIso: '2026-07-10T12:00:00.000Z',
    },
    TODAY,
  );
  assert.equal(versioned.ok, true);
  const v = routineVersionForDate(versioned.routine!, TODAY);
  assert.equal(v?.version, 2);
  const earlier = routineVersionForDate(versioned.routine!, '2026-07-09');
  assert.equal(earlier?.version, 1);
});

test('duplicate scenarios in one training day are detected when building a routine', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  addScenario(workspace, { name: 'Same' });
  const exercises = [
    routineExerciseFromScenario(workspace.scenarios[0], { id: 'ex-1' }),
    routineExerciseFromScenario(workspace.scenarios[0], { id: 'ex-2' }),
  ];
  const built = buildRoutineWeek(exercises, { mon: ['ex-1', 'ex-2'] });
  assert.deepEqual(built, { ok: false, error: 'duplicate_exercise_in_day' });
  const created = createRoutineWithVersion({
    routineId: 'rt-dup',
    name: 'Dup',
    ownerPlayerId: 'p-a',
    isTemplate: false,
    timezone: TZ,
    exercises,
    days: { mon: ['ex-1', 'ex-2'] },
    effectiveFrom: '2026-07-01',
    nowIso: '2026-07-01T12:00:00.000Z',
  });
  assert.equal(created.ok, false);
});

test('cloning a routine deep-copies ids and editing the copy never touches the template or another player', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }, { id: 'p-b' }]);
  const template = addRoutine(workspace, {
    playerId: null,
    template: true,
    specs: [{ name: 'T1' }, { name: 'T2' }],
    effectiveFrom: '2026-07-01',
    name: 'Plantilla base',
  });
  const source = workspace.routines.find((row) => row.id === template.routineId)!;
  const courseA = cloneRoutine(source, { newId: 'rt-a', ownerPlayerId: 'p-a', name: 'Rutina A', nowIso: '2026-07-01T12:00:00.000Z' });
  const courseB = cloneRoutine(source, { newId: 'rt-b', ownerPlayerId: 'p-b', name: 'Rutina B', nowIso: '2026-07-01T12:00:00.000Z' });
  assert.notEqual(courseA.id, source.id);
  assert.notEqual(courseA.versions[0].id, source.versions[0].id);
  assert.notEqual(courseA.versions[0].exercises[0].id, courseB.versions[0].exercises[0].id);
  assert.equal(source.ownerPlayerId, null);
  assert.equal(source.isTemplate, true);
  assert.equal(courseA.isTemplate, false);
  assert.equal(courseA.ownerPlayerId, 'p-a');
  workspace.routines.push(courseA, courseB);
  // Mutate A's exercise snapshot directly then add a new version for B only.
  courseA.versions[0].exercises[0].scenarioName = 'Mutated in A';
  assert.equal(courseB.versions[0].exercises[0].scenarioName, 'T1');
  assert.equal(source.versions[0].exercises[0].scenarioName, 'T1');
  const newExercise = routineExerciseFromScenario(addScenario(workspace, { name: 'B extra' }), {});
  const bVersion = addRoutineVersion(
    workspace.routines.find((row) => row.id === 'rt-b')!,
    {
      name: 'Rutina B',
      timezone: TZ,
      exercises: [newExercise],
      days: Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, [newExercise.id]])),
      effectiveFrom: TODAY,
      nowIso: '2026-07-10T12:00:00.000Z',
    },
    TODAY,
  );
  assert.equal(bVersion.ok, true);
  workspace.routines = workspace.routines.map((row) => (row.id === 'rt-b' ? bVersion.routine! : row));
  assert.equal(workspace.routines.find((row) => row.id === 'rt-a')!.versions.length, 1);
  assert.equal(workspace.routines.find((row) => row.id === source.id)!.versions.length, 1);
  assert.equal(archiveRoutine(courseA, '2026-07-10T13:00:00.000Z').status, 'archived');
});

test('different routines on different weekdays and rest days resolve from the same version', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const monEx = routineExerciseFromScenario(addScenario(workspace, { name: 'Monday drill' }), {});
  const tueEx = routineExerciseFromScenario(addScenario(workspace, { name: 'Tuesday drill' }), {});
  const created = createRoutineWithVersion({
    routineId: 'rt-week',
    name: 'Por día',
    ownerPlayerId: 'p-a',
    isTemplate: false,
    timezone: TZ,
    exercises: [monEx, tueEx],
    days: { mon: [monEx.id], tue: [tueEx.id], wed: [], thu: [], fri: [], sat: [], sun: [] },
    effectiveFrom: '2026-07-01',
    nowIso: '2026-07-01T12:00:00.000Z',
  });
  assert.equal(created.ok, true);
  workspace.routines.push(created.routine!);
  const assigned = assignRoutineToPlayer(workspace.assignments, {
    id: 'as-week',
    playerId: 'p-a',
    routineId: 'rt-week',
    startDate: '2026-07-01',
    routineExists: true,
    createdAt: '2026-07-01T12:00:00.000Z',
  });
  workspace.assignments = assigned.assignments ?? [];
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  const engine = engineFor(workspace);
  // 2026-07-06 is Monday, 2026-07-07 Tuesday, 2026-07-08 Wednesday.
  const monday = engine.resolveDay('p-a', '2026-07-06');
  assert.equal(monday.results[0].scenarioName, 'Monday drill');
  const tuesday = engine.resolveDay('p-a', '2026-07-07');
  assert.equal(tuesday.results[0].scenarioName, 'Tuesday drill');
  const wednesday = engine.resolveDay('p-a', '2026-07-08');
  assert.equal(wednesday.state, 'REST_DAY');
  assert.equal(wednesday.scheduled, 0);
  // An attempt on the rest day never creates compliance or removes REST_DAY.
  workspace.attempts.push(makeAttempt('p-a', 'Monday drill', '2026-07-08', '10:00', 800));
  assert.equal(engineFor(workspace).resolveDay('p-a', '2026-07-08').state, 'REST_DAY');
});

test('excused absence is not a failure and is excluded from compliance denominators', () => {
  const workspace = singleExerciseWorkspace();
  workspace.excuses.push({
    id: 'exc-1',
    playerId: 'p-a',
    date: '2026-07-09',
    reason: 'Viaje',
    createdAt: '2026-07-09T08:00:00.000Z',
  });
  const day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.state, 'EXCUSED');
  assert.equal(day.mode, 'excused');
  assert.equal(day.excused, 1);
  assert.equal(day.effectiveScheduled, 0);
  assert.equal(day.observedRate, null);
  assert.equal(day.evaluableRate, null);
  assert.equal(day.results[0].state, 'EXCUSED');
});

test('a player with no routine and a player deactivated are not counted as failing', () => {
  const workspace = makeWorkspace([
    { id: 'p-a', name: 'Active' },
    { id: 'p-none', name: 'Sin rutina' },
    { id: 'p-off', name: 'Inactiva', active: false },
  ]);
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'A1' }], effectiveFrom: '2026-07-01' });
  addRoutine(workspace, { playerId: 'p-off', specs: [{ name: 'O1' }], effectiveFrom: '2026-07-01' });
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  addBatch(workspace, 'p-off', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  const summary = computeTeamDaySummary(engineFor(workspace), '2026-07-09');
  assert.equal(summary.activePlayers, 2);
  assert.equal(summary.playersWithRoutine, 1);
  assert.equal(summary.playersWithoutRoutine, 1);
  assert.equal(summary.scheduled, 1);
  assert.equal(summary.missed, 1);
  assert.equal(summary.observedRate, 0);
  assert.equal(summary.evaluableRate, 0);
  const noRoutine = summary.players.find((player) => player.playerId === 'p-none')!;
  assert.equal(noRoutine.day.state, 'NO_ROUTINE');
  const inactive = summary.players.find((player) => player.playerId === 'p-off')!;
  assert.equal(inactive.active, false);
});

test('assignment start closes the previous assignment the day before and rejects overlaps', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const first = addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'R1' }], effectiveFrom: '2026-07-01' });
  const second = addRoutine(workspace, { playerId: null, template: true, specs: [{ name: 'R2' }], effectiveFrom: '2026-07-01' });
  const result = assignRoutineToPlayer(workspace.assignments, {
    id: 'as-2',
    playerId: 'p-a',
    routineId: second.routineId,
    startDate: '2026-07-10',
    routineExists: true,
    createdAt: '2026-07-10T12:00:00.000Z',
  });
  assert.equal(result.ok, true);
  const closed = result.assignments?.find((assignment) => assignment.routineId === first.routineId);
  assert.equal(closed?.endDate, '2026-07-09');
  assert.equal(closed?.active, false);
  const overlap = assignRoutineToPlayer(result.assignments ?? [], {
    id: 'as-3',
    playerId: 'p-a',
    routineId: first.routineId,
    startDate: '2026-07-10',
    routineExists: true,
    createdAt: '2026-07-10T13:00:00.000Z',
  });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error, 'overlapping_start');
});

test('history resolves the routine in force on an old date after a reassignment', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const first = addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'First routine drill' }], effectiveFrom: '2026-07-01' });
  const second = addRoutine(workspace, { playerId: null, template: true, specs: [{ name: 'Second routine drill' }], effectiveFrom: '2026-07-01' });
  const assigned = assignRoutineToPlayer(workspace.assignments, {
    id: 'as-new',
    playerId: 'p-a',
    routineId: second.routineId,
    startDate: '2026-07-09',
    routineExists: true,
    createdAt: '2026-07-09T08:00:00.000Z',
  });
  assert.equal(assigned.ok, true);
  workspace.assignments = assigned.assignments ?? [];
  const engine = engineFor(workspace);
  assert.equal(engine.resolveDay('p-a', '2026-07-08').results[0]?.scenarioName, 'First routine drill');
  assert.equal(engine.resolveDay('p-a', '2026-07-09').results[0]?.scenarioName, 'Second routine drill');
  assert.equal(engine.resolveDay('p-a', '2026-07-08').routineId, first.routineId);
});

// ---------------------------------------------------------------------------
// Ingestion mapping, dedup and validators
// ---------------------------------------------------------------------------

test('scan import maps, deduplicates, creates scenario catalog entries and audit events', () => {
  const workspace = makeWorkspace([{ id: 'p-a', name: 'Ana' }]);
  const scan = {
    attempts: [
      {
        source_key: 'kovaaks:hash1:1782950400000:750:100',
        scenario_name: 'Real Scenario',
        scenario_hash: 'hash1',
        challenge_start_utc_ms: 1782950400000,
        challenge_end_utc_ms: 1782950460000,
        duration_seconds: 60,
        score: 750,
        accuracy: 0.812,
        kills: 40,
        shots_fired: 120,
        shots_hit: 98,
        source: 'csv+perf',
        confidence: 'confirmed',
        eligible: true,
        incomplete: false,
        warnings: [],
        source_files: ['a Stats.csv', 'a Performance.perf'],
      },
      {
        source_key: 'kovaaks:hash2:1782950500000:0:0',
        scenario_name: 'Incomplete Scenario',
        challenge_start_utc_ms: 1782950500000,
        score: 0,
        confidence: 'unverified',
        eligible: false,
        incomplete: true,
      },
    ],
    rejected: [{ file: 'Broken Stats.csv', reason: 'incomplete:missing_score' }],
    coverage_start_utc_ms: 1782950400000,
    coverage_end_utc_ms: 1782950460000,
    files_scanned: 3,
    full_scan: true,
    warnings: [],
  };
  const first = importKovaaksScan({
    workspace,
    playerId: 'p-a',
    scan,
    source: 'local-folder',
    importedAtMs: NOW_MS,
    importedAtIso: new Date(NOW_MS).toISOString(),
    batchId: 'bat-1',
    auditId: 'aud-1',
    maxAttempts: 100,
  });
  assert.equal(first.ok, true);
  assert.equal(first.added, 1);
  assert.equal(first.eligibleSkipped, 1);
  assert.equal(first.rejectedCount, 1);
  assert.equal(first.attempts[0].playerId, 'p-a');
  assert.equal(first.attempts[0].accuracy, 0.812);
  assert.equal(first.attempts[0].origin, 'local-folder');
  assert.equal(first.scenarios.length, 1);
  assert.equal(first.scenarios[0].category, 'Other');
  assert.equal(first.batches[0].fullScan, true);
  assert.equal(first.audit.at(-1)?.type, 'import-batch');
  // Second identical import adds nothing.
  const workspace2 = { ...workspace, attempts: first.attempts, scenarios: first.scenarios, batches: first.batches, audit: first.audit };
  const second = importKovaaksScan({
    workspace: workspace2,
    playerId: 'p-a',
    scan,
    source: 'local-folder',
    importedAtMs: NOW_MS + 1000,
    importedAtIso: new Date(NOW_MS + 1000).toISOString(),
    batchId: 'bat-2',
    auditId: 'aud-2',
    maxAttempts: 100,
  });
  assert.equal(second.added, 0);
  assert.equal(second.duplicatesIgnored >= 2, true);
  assert.equal(second.attempts.length, 1);
  // Unknown player and oversized batches are refused.
  const unknown = importKovaaksScan({
    workspace,
    playerId: 'missing',
    scan,
    source: 'local-folder',
    importedAtMs: NOW_MS,
    importedAtIso: new Date(NOW_MS).toISOString(),
    batchId: 'bat-3',
    auditId: 'aud-3',
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown_player');
});

test('receiver API shape maps to a scan attempt and device mirror keeps revoked status', () => {
  const mapped = scanAttemptFromReceiver({
    sourceKey: 'kovaaks:hash:1:100:10',
    scenarioName: 'Remote Scenario',
    scenarioHash: 'hash',
    scenarioKey: 'remote-scenario',
    challengeStartUtcMs: 1782950400000,
    score: 100,
    accuracy: 0.75,
    shotsFired: 4,
    shotsHit: 3,
    source: 'csv+perf',
    confidence: 'confirmed',
    eligible: true,
    incomplete: false,
    warnings: [],
    sourceFiles: ['x Stats.csv'],
  });
  assert.ok(mapped);
  const attempt = attemptFromKovaaks('p-a', mapped!, { receivedAtMs: NOW_MS, batchId: 'b', origin: 'sync-client' });
  assert.equal(attempt?.shotsFired, 4);
  assert.equal(attempt?.origin, 'sync-client');
  const devices = mergeDevicesFromReceiver(
    [],
    [
      {
        id: 'dev-1',
        playerId: 'p-a',
        name: 'PC Ana',
        status: 'active',
        createdAtMs: NOW_MS,
        pairedAtMs: NOW_MS,
        lastSeenAtMs: NOW_MS,
        lastSyncAtMs: NOW_MS,
        sharedSteamProfiles: 2,
      },
      { id: 'dev-2', playerId: 'p-a', name: 'PC vieja', status: 'revoked', createdAtMs: NOW_MS },
    ],
    new Date(NOW_MS).toISOString(),
  );
  assert.equal(devices.length, 2);
  assert.equal(devices.find((device) => device.id === 'dev-1')?.sharedSteamProfiles, 2);
  assert.equal(devices.find((device) => device.id === 'dev-2')?.status, 'revoked');
  const updated = mergeDevicesFromReceiver(devices, [{ id: 'dev-1', playerId: 'p-a', name: 'PC Ana', status: 'revoked' }], new Date(NOW_MS + 1000).toISOString());
  assert.equal(updated.find((device) => device.id === 'dev-1')?.status, 'revoked');
  assert.equal(updated.length, 2);
});

test('additional practice summary: empty practice is null; best may be lower than first', () => {
  assert.equal(summarizeAdditionalPractice(100, []), null);
  const official = makeAttempt('p-a', 'X', '2026-07-09', '10:00', 500);
  const worst = makeAttempt('p-a', 'X', '2026-07-09', '10:05', 400);
  const summary = summarizeAdditionalPractice(500, [worst]);
  assert.ok(summary);
  assert.equal(summary.bestScore, 400);
  assert.equal(summary.diffAbs, -100);
  assert.equal(summary.diffPct, -20);
  assert.equal(summary.attempts[0].id, worst.id);
  assert.ok(official);
});

test('all ten collection validators accept the synthetic dataset and reject corrupt rows', () => {
  const dataset = createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: Date.parse('2026-12-15T12:00:00-06:00') });
  const checks: Array<[boolean, unknown]> = [
    [validateMechanicalProfileCollection(dataset.profiles), dataset.profiles],
    [validateTrainingScenarioCollection(dataset.scenarios), dataset.scenarios],
    [validateTrainingRoutineCollection(dataset.routines), dataset.routines],
    [validateRoutineAssignmentCollection(dataset.assignments), dataset.assignments],
    [validateTrainingAttemptCollection(dataset.attempts), dataset.attempts],
    [validateMechanicalSyncDeviceCollection(dataset.devices), dataset.devices],
    [validateMechanicalImportBatchCollection(dataset.batches), dataset.batches],
    [validateMechanicalAuditEventCollection(dataset.audit), dataset.audit],
    [validateMechanicalExcuseCollection(dataset.excuses), dataset.excuses],
    [validateMechanicalSettingsCollection(dataset.settings), dataset.settings],
  ];
  for (const [valid] of checks) assert.equal(valid, true);
  assert.equal(validateMechanicalProfileCollection([{ id: 'x' }]), false);
  assert.equal(validateTrainingScenarioCollection([{ ...dataset.scenarios[0], category: 'Made Up' }]), false);
  assert.equal(validateTrainingRoutineCollection([{ ...dataset.routines[0], versions: [] }]), false);
  assert.equal(validateRoutineAssignmentCollection([{ ...dataset.assignments[0], startDate: '10/12/2026' }]), false);
  assert.equal(validateTrainingAttemptCollection([{ ...dataset.attempts[0], score: '100' }]), false);
  assert.equal(validateTrainingAttemptCollection([{ ...dataset.attempts[0], accuracy: 1.4 }]), false);
  assert.equal(validateMechanicalSyncDeviceCollection([{ ...dataset.devices[0], status: 'weird' }]), false);
  assert.equal(validateMechanicalImportBatchCollection([{ ...dataset.batches[0], source: 'elsewhere' }]), false);
  assert.equal(validateMechanicalAuditEventCollection([{ ...dataset.audit[0], type: 4 }]), false);
  assert.equal(validateMechanicalExcuseCollection([{ ...dataset.excuses[0], date: 'nope' }]), false);
  assert.equal(validateMechanicalSettingsCollection([{ ...dataset.settings[0], defaultExerciseCount: 0 }]), false);
  assert.equal(validateMechanicalProfileCollection([null]), false);
});

// ---------------------------------------------------------------------------
// Mandatory acceptance dataset and analytics
// ---------------------------------------------------------------------------

test('mandatory acceptance case: 50/75 observed 66.67 %, evaluable 50/60 83.33 %, E independent', () => {
  const today = '2026-12-15';
  const nowMs = Date.parse('2026-12-15T18:00:00-06:00');
  const dataset = createSyntheticAcceptanceDataset({ today, nowMs });
  const workspace: MechanicalWorkspace = {
    profiles: dataset.profiles,
    scenarios: dataset.scenarios,
    routines: dataset.routines,
    assignments: dataset.assignments,
    attempts: dataset.attempts,
    batches: dataset.batches,
    devices: dataset.devices,
    excuses: dataset.excuses,
    audit: dataset.audit,
    settings: dataset.settings,
  };
  const engine = createMechanicalEngine(workspace, { today, nowMs });
  const summary = computeTeamDaySummary(engine, dataset.simulateDate);
  assert.equal(summary.activePlayers, 5);
  assert.equal(summary.scheduled, 75);
  assert.equal(summary.completed, 50);
  assert.equal(summary.missed, 10);
  assert.equal(summary.unverified, 15);
  assert.ok(summary.observedRate !== null && Math.abs(summary.observedRate - 50 / 75) < 1e-9);
  assert.ok(Math.abs((summary.observedRate ?? 0) * 100 - 66.6667) < 0.01);
  assert.equal(summary.evaluableRate, 50 / 60);
  const byName = new Map(summary.players.map((player) => [player.playerName, player.day]));
  assert.equal(byName.get('Jugadora A')?.completed, 15);
  assert.equal(byName.get('Jugadora B')?.completed, 12);
  assert.equal(byName.get('Jugadora C')?.completed, 15);
  assert.equal(byName.get('Jugadora D')?.completed, 8);
  assert.equal(byName.get('Jugadora E')?.completed, 0);
  const e = byName.get('Jugadora E')!;
  assert.equal(e.state, 'UNVERIFIED');
  assert.equal(e.unverified, 15);
  assert.equal(e.missed, 0);
  assert.equal(e.coverage.reason, 'no_source');
  // First attempt rule inside the demo: A's first score is lower than practice.
  const a = byName.get('Jugadora A')!;
  const aFirst = a.results[0];
  assert.ok(aFirst.practice && aFirst.practice.count === 2);
  assert.ok((aFirst.practice?.bestScore ?? 0) > (aFirst.official?.attempt.score ?? Infinity));
  // One player's results do not leak into another.
  assert.ok(a.results.every((result) => result.scenarioName.startsWith('A ·')));
  // Rest of world still populated.
  assert.equal(workspace.routines.length, 5);
  assert.equal(workspace.scenarios.length, 75);
  const validation = [
    validateMechanicalProfileCollection(workspace.profiles),
    validateTrainingScenarioCollection(workspace.scenarios),
    validateTrainingRoutineCollection(workspace.routines),
    validateRoutineAssignmentCollection(workspace.assignments),
    validateTrainingAttemptCollection(workspace.attempts),
    validateMechanicalSyncDeviceCollection(workspace.devices),
    validateMechanicalImportBatchCollection(workspace.batches),
    validateMechanicalAuditEventCollection(workspace.audit),
    validateMechanicalExcuseCollection(workspace.excuses),
    validateMechanicalSettingsCollection(workspace.settings),
  ];
  assert.ok(validation.every(Boolean));
  // History of a previous day remains resolvable after the case.
  const previous = computeTeamDaySummary(engine, dataset.previousDate);
  assert.equal(previous.scheduled, 75);
  assert.ok(previous.completed > 0);
  assert.equal(previous.unverified, 15);
});

test('scenario analytics: moving averages, median, deviation, trend, practice comparison and own baseline', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const spec = { name: 'Tracking A' };
  // 12 official days with known scores 100..1200 (100 * day index).
  // Plus one day with 3 attempts (first 500, practice 600, 700).
  const dates = Array.from({ length: 12 }, (_, index) => addDaysIso('2026-06-20', index));
  for (let index = 0; index < dates.length; index += 1) {
    const date = dates[index];
    if (index === 5) {
      workspace.attempts.push(
        makeAttempt('p-a', spec.name, date, '10:00', 500),
        makeAttempt('p-a', spec.name, date, '10:05', 600, { sourceKey: 'p1' }),
        makeAttempt('p-a', spec.name, date, '10:10', 700, { sourceKey: 'p2' }),
      );
    } else {
      workspace.attempts.push(makeAttempt('p-a', spec.name, date, '10:00', 100 * (index + 1)));
    }
  }
  addRoutine(workspace, { playerId: 'p-a', specs: [spec], effectiveFrom: '2026-06-20' });
  addBatch(workspace, 'p-a', {
    coverageFromDate: '2026-06-20',
    date: '2026-07-01',
    importedAtMs: at('2026-07-02', '10:00'),
  });
  const engine = createMechanicalEngine(workspace, { today: '2026-07-02', nowMs: at('2026-07-02', '12:00') });
  // Official scores: 100,200,300,400,500,500,700,800,900,1000,1100,1200.
  const analytics = computeScenarioAnalytics(engine, 'p-a', '2026-06-20', '2026-07-02');
  assert.equal(analytics.scenarios.length, 1);
  const scenario = analytics.scenarios[0];
  assert.equal(scenario.sessions, 12);
  assert.equal(scenario.points[5].score, 500);
  assert.equal(scenario.points[5].practice?.bestScore, 700);
  // last session 2026-07-01. 7-day window 06-25..07-01: scores 600? let's compute from series:
  // dates: 06-20..07-01 (12 days). Points index 0=06-20(100), 1=06-21(200), 2=06-22(300),
  // 3=06-23(400), 4=06-24(500), 5=06-25(500 first; 600/700 practice), 6=06-26(700),
  // 7=06-27(800), 8=06-28(900), 9=06-29(1000), 10=06-30(1100), 11=07-01(1200).
  const last7 = [500, 700, 800, 900, 1000, 1100, 1200];
  assert.equal(scenario.movingAverage7, last7.reduce((a, b) => a + b, 0) / 7);
  assert.equal(scenario.movingAverageSamples.days7, 7);
  assert.equal(scenario.movingAverageSamples.days14, 12);
  assert.equal(scenario.bestOfficialFirst, 1200);
  assert.equal(scenario.personalRecordObserved, 1200);
  assert.ok(Math.abs((scenario.meanAccuracy ?? 0) - 0.8) < 1e-9);
  // median of 12 scores (100,200,300,400,500,500,700,800,900,1000,1100,1200) = (500+700)/2
  assert.equal(scenario.median, 600);
  assert.ok(scenario.standardDeviation && scenario.standardDeviation > 0);
  assert.equal(scenario.consistency.sufficient, true);
  // trend window anchored at today 07-02: current 06-26..07-02 has 6 sessions, previous 06-19..06-25 has 6
  assert.ok(scenario.recentTrend);
  assert.equal(scenario.recentTrend?.currentN, 6);
  assert.equal(scenario.recentTrend?.previousN, 6);
  assert.equal(scenario.recentTrend?.currentAvg, 950);
  assert.ok(Math.abs((scenario.recentTrend?.previousAvg ?? 0) - 2000 / 6) < 1e-9);
  // baseline: first 5 [100..500] avg 300, last 5 [800..1200] avg 1000 → +233.33%
  assert.ok(Math.abs((scenario.baselineChangePct ?? 0) - ((1000 - 300) / 300) * 100) < 1e-9);
  assert.equal(scenario.baselineSessions.baseline, 5);
  // practice comparison over the one day with practice
  assert.ok(scenario.practiceComparison);
  assert.equal(scenario.practiceComparison?.daysWithPractice, 1);
  assert.equal(scenario.practiceComparison?.avgFirst, 500);
  assert.equal(scenario.practiceComparison?.avgBest, 700);
  assert.equal(scenario.practiceComparison?.avgAdditionalAverage, 650);
  assert.equal(scenario.practiceComparison?.avgDiffAbs, 200);
  assert.equal(scenario.practiceComparison?.avgDiffPct, 40);
  // official points exclude additional practice
  assert.equal(collectOfficialPoints(engine.resolveRange('p-a', '2026-06-20', '2026-07-02')).length, 12);
  // insufficient sample scenario
  workspace.attempts.push(makeAttempt('p-a', 'New Scenario', '2026-07-01', '11:00', 50));
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'New Scenario' }], effectiveFrom: '2026-07-01' });
  const analytics2 = computeScenarioAnalytics(createMechanicalEngine(workspace, { today: '2026-07-02', nowMs: at('2026-07-02', '12:00') }), 'p-a', '2026-06-20', '2026-07-02');
  const single = analytics2.scenarios.find((row) => row.scenarioName === 'New Scenario');
  assert.ok(single);
  assert.equal(single.consistency.sufficient, false);
  assert.equal(single.recentTrend, null);
  assert.equal(single.baselineChangePct, null);
});

test('compliance summary builds daily/weekly/monthly denominators and streaks skipping rest days', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  // Train Mon, Tue, Wed, Fri; rest Thu/Sat/Sun.
  const monEx = routineExerciseFromScenario(addScenario(workspace, { name: 'D1' }), {});
  const tueEx = routineExerciseFromScenario(addScenario(workspace, { name: 'D2' }), {});
  const wedEx = routineExerciseFromScenario(addScenario(workspace, { name: 'D3' }), {});
  const friEx = routineExerciseFromScenario(addScenario(workspace, { name: 'D4' }), {});
  const created = createRoutineWithVersion({
    routineId: 'rt-c',
    name: 'Calendar',
    ownerPlayerId: 'p-a',
    isTemplate: false,
    timezone: TZ,
    exercises: [monEx, tueEx, wedEx, friEx],
    days: { mon: [monEx.id], tue: [tueEx.id], wed: [wedEx.id], thu: [], fri: [friEx.id], sat: [], sun: [] },
    effectiveFrom: '2026-07-01',
    nowIso: '2026-07-01T00:00:00.000Z',
  });
  workspace.routines.push(created.routine!);
  workspace.assignments = assignRoutineToPlayer(workspace.assignments, {
    id: 'as-c',
    playerId: 'p-a',
    routineId: 'rt-c',
    startDate: '2026-07-01',
    routineExists: true,
    createdAt: '2026-07-01T00:00:00.000Z',
  }).assignments ?? [];
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-15', '09:00') });
  // Week 2026-07-06 (Mon) .. 07-12 (Sun)
  // Mon 07-06 completed, Tue 07-07 completed, Wed 07-08 missed, Thu rest, Fri 07-10 completed, Sat/Sun rest.
  workspace.attempts.push(
    makeAttempt('p-a', 'D1', '2026-07-06', '10:00', 100),
    makeAttempt('p-a', 'D2', '2026-07-07', '10:00', 110),
    makeAttempt('p-a', 'D4', '2026-07-10', '10:00', 120),
  );
  const engine = createMechanicalEngine(workspace, { today: '2026-07-15', nowMs: at('2026-07-15', '12:00') });
  const compliance = computeComplianceSummary(engine, 'p-a', '2026-07-06', '2026-07-12');
  assert.equal(compliance.totals.scheduled, 4);
  assert.equal(compliance.totals.effectiveScheduled, 4);
  assert.equal(compliance.totals.completed, 3);
  assert.equal(compliance.totals.missed, 1);
  assert.equal(compliance.totals.observedRate, 0.75);
  assert.equal(compliance.totals.evaluableRate, 0.75);
  assert.equal(compliance.totals.fullDays, 3);
  assert.equal(compliance.totals.partialDays, 0);
  assert.equal(compliance.totals.restDays, 3);
  assert.equal(compliance.weekly.length, 1);
  assert.equal(compliance.weekly[0].completed, 3);
  assert.equal(compliance.monthly.length, 1);
  assert.equal(compliance.monthly[0].scheduled, 4);
  // Streak: Mon,Tue completed (2), Wed breaks; Fri completed starts current streak (1).
  assert.equal(compliance.streaks.longest, 2);
  assert.equal(compliance.streaks.current, 1);
  // Calendar reflects rest days and states.
  const calendar = buildPlayerCalendar(engine, 'p-a', '2026-07-06', '2026-07-12');
  assert.equal(calendar.length, 7);
  assert.equal(calendar.find((cell) => cell.date === '2026-07-08')?.state, 'MISSED');
  assert.equal(calendar.find((cell) => cell.date === '2026-07-09')?.state, 'REST_DAY');
  assert.equal(calendar.find((cell) => cell.date === '2026-07-10')?.state, 'COMPLETED');
  const teamCalendar = buildTeamCalendar(engine, '2026-07-06', '2026-07-12');
  assert.equal(teamCalendar.length, 7);
  assert.equal(teamCalendar.find((cell) => cell.date === '2026-07-09')?.state, 'REST_DAY');
  // Streak skipping neutral days: rest-only days never produce a current streak.
  const emptyStreak = computeStreaks(engine.resolveRange('p-a', '2026-07-11', '2026-07-12'));
  assert.deepEqual(emptyStreak, { current: 0, longest: 0 });
});

test('collective comparison never sums raw scores across different scenarios; shared scenarios show side by side', () => {
  const workspace = makeWorkspace([{ id: 'p-a', name: 'Ana' }, { id: 'p-b', name: 'Beto' }]);
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'Shared Drill' }, { name: 'Only A' }], effectiveFrom: '2026-07-01' });
  addRoutine(workspace, { playerId: 'p-b', specs: [{ name: 'Shared Drill' }, { name: 'Only B' }], effectiveFrom: '2026-07-01' });
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  addBatch(workspace, 'p-b', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  workspace.attempts.push(
    makeAttempt('p-a', 'Shared Drill', '2026-07-09', '10:00', 100),
    makeAttempt('p-a', 'Only A', '2026-07-09', '10:05', 5000),
    makeAttempt('p-b', 'Shared Drill', '2026-07-09', '10:00', 120),
    makeAttempt('p-b', 'Only B', '2026-07-09', '10:05', 6000),
  );
  const comparison = computeCollectiveComparison(engineFor(workspace), '2026-07-09', '2026-07-09');
  assert.equal(comparison.players.length, 2);
  assert.equal(comparison.sharedScenarios.length, 1);
  assert.equal(comparison.sharedScenarios[0].scenarioName, 'Shared Drill');
  assert.equal(comparison.sharedScenarios[0].players.length, 2);
  const ana = comparison.players.find((player) => player.playerName === 'Ana')!;
  assert.equal(ana.compliance.totals.completed, 2);
  assert.equal(ana.compliance.totals.observedRate, 1);
  assert.equal(ana.baselineChangeAvgPct, null); // too few sessions for own baseline
  assert.equal(ana.consistencyMedianCv, null);
});


test('archiveRoutine is pure and does not mutate the input', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  const { routineId } = addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'X' }], effectiveFrom: '2026-07-01' });
  const routine = workspace.routines.find((row) => row.id === routineId)!;
  const archived = archiveRoutine(routine, '2026-07-10T00:00:00.000Z');
  assert.equal(routine.status, 'active');
  assert.equal(archived.status, 'archived');
  assert.equal(archived.id, routine.id);
});


test('attempt chunk codec round-trips all statistics and passes chunk validation', () => {
  const dataset = createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: Date.parse('2026-12-15T12:00:00-06:00') });
  const chunks = encodeAttemptChunks(dataset.attempts);
  assert.equal(validateMechanicalAttemptChunkCollection(chunks), true);
  assert.equal(chunks.length <= 5 * 3, true);
  assert.ok(JSON.stringify(chunks).length < JSON.stringify(dataset.attempts).length);
  const decoded = decodeAttemptChunks(chunks);
  assert.equal(decoded.length, dataset.attempts.length);
  const original = dataset.attempts.find((attempt) => attempt.id === decoded[0].id)!;
  assert.equal(decoded[0].score, original.score);
  assert.equal(decoded[0].challengeStartUtcMs, original.challengeStartUtcMs);
  assert.equal(decoded[0].accuracy, original.accuracy);
  assert.equal(decoded[0].kills, original.kills);
  assert.equal(decoded[0].shotsFired, original.shotsFired);
  assert.equal(decoded[0].shotsHit, original.shotsHit);
  assert.equal(decoded[0].damageDone, original.damageDone);
  assert.equal(decoded[0].avgTtk, original.avgTtk);
  assert.equal(decoded[0].overshots, original.overshots);
  assert.equal(decoded[0].confidence, original.confidence);
  assert.equal(decoded[0].source, original.source);
  assert.equal(decoded[0].origin, original.origin);
  assert.equal(decoded[0].eligible, original.eligible);
  assert.equal(decoded[0].scenarioName, original.scenarioName);
  // A decoded collection still resolves the mandatory case identically.
  const workspace: MechanicalWorkspace = {
    profiles: dataset.profiles,
    scenarios: dataset.scenarios,
    routines: dataset.routines,
    assignments: dataset.assignments,
    attempts: decoded,
    batches: dataset.batches,
    devices: dataset.devices,
    excuses: dataset.excuses,
    audit: dataset.audit,
    settings: dataset.settings,
  };
  const summary = computeTeamDaySummary(
    createMechanicalEngine(workspace, { today: '2026-12-15', nowMs: Date.parse('2026-12-15T18:00:00-06:00') }),
    dataset.simulateDate,
  );
  assert.equal(summary.completed, 50);
  assert.equal(summary.observedRate, 50 / 75);
  assert.equal(summary.evaluableRate, 50 / 60);
  // Corrupt chunks are rejected.
  assert.equal(validateMechanicalAttemptChunkCollection('not-an-array'), false);
  assert.equal(validateMechanicalAttemptChunkCollection([{ ...chunks[0], rows: [[null]] }]), false);
  assert.equal(validateMechanicalAttemptChunkCollection([{ ...chunks[0], month: '2026-13' }]), false);
  assert.equal(validateMechanicalAttemptChunkCollection([{ ...chunks[0], rows: [[...chunks[0].rows[0], 'extra']] }]), false);
  assert.equal(validateMechanicalAttemptChunkCollection([]), true);
});

test('manual selections cannot certify missing work or an unverified first after the last scan', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }]);
  addRoutine(workspace, { playerId: 'p-a', specs: [{ name: 'X' }, { name: 'Y' }], effectiveFrom: '2026-07-01' });
  addBatch(workspace, 'p-a', { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-08', '10:00') });
  addBatch(workspace, 'p-a', { source: 'manual', fullScan: false, importedAtMs: at('2026-07-10', '10:00') });
  workspace.attempts.push(makeAttempt('p-a', 'X', '2026-07-09', '09:00', 100, { origin: 'manual' }));
  const day = engineFor(workspace).resolveDay('p-a', '2026-07-09');
  assert.equal(day.results[0].official?.firstAttemptConfirmed, false);
  assert.equal(day.results[1].state, 'SYNC_PENDING');
});

test('revision mismatches and colliding slugs do not combine official scores, practice or records', () => {
  const workspace = makeWorkspace([{ id: 'p-a' }, { id: 'p-b' }]);
  for (const playerId of ['p-a', 'p-b']) {
    addRoutine(workspace, { playerId, specs: [{ name: 'Spin 3' }], effectiveFrom: '2026-07-01' });
    addBatch(workspace, playerId, { coverageFromDate: '2026-07-01', importedAtMs: at('2026-07-10', '09:00') });
  }
  workspace.attempts.push(
    makeAttempt('p-a', 'Spin-3', '2026-07-09', '09:00', 20000, { hash: 'A' }),
    makeAttempt('p-a', 'Spin 3', '2026-07-09', '10:00', 100, { hash: 'A' }),
    makeAttempt('p-a', 'Spin 3', '2026-07-09', '11:00', 5000, { hash: 'B' }),
    makeAttempt('p-b', 'Spin 3', '2026-07-09', '09:00', 3000, { hash: 'B' }),
  );
  const engine = engineFor(workspace);
  const a = computeScenarioAnalytics(engine, 'p-a', '2026-07-09', '2026-07-09').scenarios[0];
  assert.equal(a.bestOfficialFirst, 100);
  assert.equal(a.personalRecordObserved, 100);
  assert.equal(a.practiceComparison, null);
  assert.equal(computeCollectiveComparison(engine, '2026-07-09', '2026-07-09').sharedScenarios.length, 0);
  assert.equal(workspace.attempts.length, 4);
});
