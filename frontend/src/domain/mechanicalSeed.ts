/**
 * Synthetic data for the in-memory demo and isolated test fixtures.
 * Persistent identifiers are independent of the display language.
 *
 * Mandatory case (simulateDate = today - 1):
 *   Jugadora A 15/15 · B 12/15 · C 15/15 · D 8/15 · E 0/15 without coverage.
 *   Observed 50/75 = 66.67 % · Evaluable 50/60 = 83.33 % (E's 15 UNVERIFIED).
 * Each player has her own 15-scenario routine; scenarios are different across
 * players in this synthetic dataset.
 */
import {
  MECHANICAL_DEFAULT_TIMEZONE,
  MECHANICAL_WEEKDAYS,
  addDaysIso,
  createRoutineWithVersion,
  mechanicalId,
  routineExerciseFromScenario,
  scenarioKeyFor,
  startOfDayUtcMs,
  endOfDayUtcMs,
  type MechanicalAuditEvent,
  type MechanicalCategory,
  type MechanicalImportBatch,
  type MechanicalSyncDevice,
  type MechanicalTrainingProfile,
  type MechanicalWorkspace,
  type RoutineExercise,
  type RoutineVersion,
  type TrainingAttempt,
  type TrainingRoutine,
  type TrainingScenario,
} from './mechanicalTraining.ts';

interface SyntheticPlayerSpec {
  key: 'A' | 'B' | 'C' | 'D' | 'E';
  player: string;
  completedOnSimulateDate: number;
  categories: MechanicalCategory[];
  baseScore: number;
  withCoverage: boolean;
  practiceFirstExercises: number;
}

const PLAYER_SPECS: SyntheticPlayerSpec[] = [
  {
    key: 'A',
    player: 'Jugadora A',
    completedOnSimulateDate: 15,
    categories: ['Precision', 'Microadjustments', 'Static Clicking'],
    baseScore: 820,
    withCoverage: true,
    practiceFirstExercises: 3,
  },
  {
    key: 'B',
    player: 'Jugadora B',
    completedOnSimulateDate: 12,
    categories: ['Smooth Tracking', 'Reactive Tracking', 'Precise Tracking'],
    baseScore: 3600,
    withCoverage: true,
    practiceFirstExercises: 1,
  },
  {
    key: 'C',
    player: 'Jugadora C',
    completedOnSimulateDate: 15,
    categories: ['Dynamic Clicking', 'Linear Clicking', 'Target Switching'],
    baseScore: 690,
    withCoverage: true,
    practiceFirstExercises: 0,
  },
  {
    key: 'D',
    player: 'Jugadora D',
    completedOnSimulateDate: 8,
    categories: ['Speed', 'Precision', 'Dynamic Clicking'],
    baseScore: 540,
    withCoverage: true,
    practiceFirstExercises: 0,
  },
  {
    key: 'E',
    player: 'Jugadora E',
    completedOnSimulateDate: 0,
    categories: ['Target Switching', 'Microadjustments', 'Linear Clicking'],
    baseScore: 600,
    withCoverage: false,
    practiceFirstExercises: 0,
  },
];

export interface SyntheticDataset {
  simulateDate: string;
  previousDate: string;
  earlierDate: string;
  profiles: MechanicalTrainingProfile[];
  scenarios: TrainingScenario[];
  routines: TrainingRoutine[];
  assignments: MechanicalWorkspace['assignments'];
  attempts: TrainingAttempt[];
  batches: MechanicalImportBatch[];
  devices: MechanicalSyncDevice[];
  excuses: MechanicalWorkspace['excuses'];
  audit: MechanicalAuditEvent[];
  settings: MechanicalWorkspace['settings'];
}

export function createSyntheticAcceptanceDataset(input: {
  today: string;
  nowMs: number;
  nowIso?: string;
  language?: 'es' | 'en';
}): SyntheticDataset {
  const { today, nowMs } = input;
  const nowIso = input.nowIso ?? new Date(nowMs).toISOString();
  const timezone = MECHANICAL_DEFAULT_TIMEZONE;
  const simulateDate = addDaysIso(today, -1);
  const previousDate = addDaysIso(today, -2);
  const earlierDate = addDaysIso(today, -3);
  const assignmentStart = addDaysIso(today, -8);
  const profiles: MechanicalTrainingProfile[] = [];
  const scenarios: TrainingScenario[] = [];
  const routines: TrainingRoutine[] = [];
  const assignments: MechanicalWorkspace['assignments'] = [];
  const attempts: TrainingAttempt[] = [];
  const batches: MechanicalImportBatch[] = [];
  const devices: MechanicalSyncDevice[] = [];
  const audit: MechanicalAuditEvent[] = [];

  for (const spec of PLAYER_SPECS) {
    const en = input.language === 'en';
    const player = en ? `Player ${spec.key}` : spec.player;
    const profileId = mechanicalId('mp', `synthetic|${spec.player}`);
    profiles.push({
      id: profileId,
      player,
      timezone,
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
      notes: en ? 'Synthetic player profile.' : 'Perfil sintético de demostración.',
    });
    const exercises: RoutineExercise[] = [];
    for (let index = 1; index <= 15; index += 1) {
      const scenarioName = `${spec.key} · ${String(index).padStart(2, '0')} ${spec.categories[(index - 1) % spec.categories.length]}`;
      const scenarioId = mechanicalId('sc', `synthetic|${scenarioName}`);
      const category = spec.categories[(index - 1) % spec.categories.length];
      const nowScenario: TrainingScenario = {
        id: scenarioId,
        name: scenarioName,
        category,
        scenarioKey: scenarioKeyFor(scenarioName),
        scenarioHash: `synthetic-${spec.key.toLowerCase()}-${String(index).padStart(2, '0')}`,
        notes: en ? 'Fictional scenario, unavailable in KovaaK’s.' : 'Escenario sintético; no existe en KovaaK\'s.',
        source: 'synthetic',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      scenarios.push(nowScenario);
      exercises.push(routineExerciseFromScenario(nowScenario, { id: mechanicalId('rex', `${profileId}|${scenarioId}`), minutes: 4 }));
    }
    const perDay: Partial<Record<(typeof MECHANICAL_WEEKDAYS)[number], string[]>> = {};
    for (const day of MECHANICAL_WEEKDAYS) perDay[day] = exercises.map((exercise) => exercise.id);
    const routineId = mechanicalId('rt', `synthetic|${spec.player}`);
    const created = createRoutineWithVersion({
      routineId,
      name: en ? `Demo routine · ${player}` : `Rutina sintética · ${player}`,
      ownerPlayerId: profileId,
      isTemplate: false,
      timezone,
      exercises,
      days: perDay,
      effectiveFrom: assignmentStart,
      notes: en ? `Individual routine for ${player} with 15 fictional scenarios.` : `Rutina individual de ${player} con 15 escenarios sintéticos.`,
      nowIso,
    });
    if (!created.ok || !created.routine) throw new Error('synthetic routine could not be built');
    routines.push(created.routine);
    assignments.push({
      id: mechanicalId('as', `synthetic|${profileId}|${routineId}`),
      playerId: profileId,
      routineId,
      startDate: assignmentStart,
      endDate: null,
      active: true,
      createdAt: nowIso,
    });
    const version = created.routine.versions[0] as RoutineVersion;

    const addAttemptsForDay = (
      date: string,
      completedCount: number,
      dayIndex: number,
      withPractice: number,
      scoreFactor: number,
    ): void => {
      const dayStart = startOfDayUtcMs(date, timezone);
      let attemptIndex = 0;
      for (let index = 0; index < completedCount; index += 1) {
        const exercise = version.exercises[index];
        if (!exercise) continue;
        const scenario = scenarios.find((row) => row.id === exercise.scenarioId);
        if (!scenario) continue;
        const baseScore = Math.round((spec.baseScore + index * 17 + dayIndex * 9) * scoreFactor * 100) / 100;
        const baseStart = dayStart + (9 * 60 + attemptIndex * 5) * 60_000 + index * 9_000;
        const attempt = (
          offsetMinutes: number,
          score: number,
          label: string,
        ): TrainingAttempt => {
          attemptIndex += 1;
          const startMs = baseStart + offsetMinutes * 60_000;
          return {
            id: mechanicalId('att', `synthetic|${profileId}|${scenario.scenarioKey}|${startMs}|${score}|${label}`),
            playerId: profileId,
            scenarioName: scenario.name,
            scenarioHash: scenario.scenarioHash ?? '',
            scenarioKey: scenario.scenarioKey,
            challengeStartUtcMs: startMs,
            challengeEndUtcMs: startMs + 60_000,
            durationSeconds: 60,
            score,
            accuracy: Math.round((0.68 + ((index * 7 + dayIndex * 3) % 25) / 100) * 1000) / 1000,
            kills: Math.round(40 + (index % 10) * 3),
            deaths: 0,
            shotsFired: Math.round(90 + (index % 12) * 4),
            shotsHit: Math.round(70 + (index % 12) * 3),
            shotsMissed: Math.round(20 + (index % 12)),
            damageDone: Math.round(score * 4.2 * 100) / 100,
            damagePossible: Math.round(score * 5.5 * 100) / 100,
            avgTtk: Math.round((0.42 + (index % 8) * 0.03) * 1000) / 1000,
            overshots: index % 4,
            pauses: 0,
            gameVersion: 'synthetic-dataset',
            source: 'synthetic',
            confidence: 'confirmed',
            eligible: true,
            incomplete: false,
            warnings: [],
            sourceFiles: [`synthetic-${spec.key}-${date}.json`],
            sourceKey: `synthetic:${spec.key}:${scenario.scenarioKey}:${startMs}:${score}`,
            receivedAtMs: nowMs,
            batchId: mechanicalId('bat', `synthetic|${profileId}|${date}`),
            origin: 'synthetic',
            abandonedEvidence: false,
          };
        };
        // The official first attempt is intentionally the LOWEST of the day:
        // later practice repetitions never replace it.
        attempts.push(attempt(0, baseScore, 'first'));
        if (index < withPractice) {
          attempts.push(attempt(4, Math.round((baseScore * 1.08) * 100) / 100, 'practice-1'));
          attempts.push(attempt(9, Math.round((baseScore * 1.15) * 100) / 100, 'practice-2'));
        }
      }
    };

    if (spec.withCoverage) {
      // Earlier days give history and analytics without changing the case.
      const earlierCompleted = Math.min(15, Math.max(4, spec.completedOnSimulateDate - 3));
      addAttemptsForDay(earlierDate, earlierCompleted, 0, 0, 0.94);
      if (spec.completedOnSimulateDate > 0) {
        addAttemptsForDay(previousDate, Math.min(15, spec.completedOnSimulateDate), 1, 0, 0.97);
      }
      addAttemptsForDay(simulateDate, spec.completedOnSimulateDate, 2, spec.practiceFirstExercises, 1.0);

      const playerAttempts = attempts.filter((attempt) => attempt.playerId === profileId);
      const coverageStart = earlierDate ? startOfDayUtcMs(earlierDate, timezone) : startOfDayUtcMs(simulateDate, timezone);
      const coverageEnd = endOfDayUtcMs(simulateDate, timezone);
      const batch: MechanicalImportBatch = {
        id: mechanicalId('bat', `synthetic|${profileId}|${simulateDate}`),
        playerId: profileId,
        source: 'synthetic',
        importedAt: nowIso,
        importedAtMs: nowMs,
        filesScanned: 0,
        attemptsReceived: playerAttempts.length,
        attemptsAdded: playerAttempts.length,
        duplicatesIgnored: 0,
        rejectedCount: 0,
        rejectedDetails: [],
        coverageStartUtcMs: coverageStart,
        coverageEndUtcMs: coverageEnd,
        fullScan: true,
        warnings: [],
      };
      batches.push(batch);
      devices.push({
        id: mechanicalId('dev', `synthetic|${profileId}`),
        playerId: profileId,
        name: `Demo PC · ${player}`,
        platform: 'synthetic',
        status: 'active',
        createdAt: nowIso,
        pairedAt: nowIso,
        lastSeenAt: nowIso,
        lastSyncAt: nowIso,
        coverageStartUtcMs: coverageStart,
        coverageEndUtcMs: coverageEnd,
        sharedSteamProfiles: 0,
        note: en ? 'Demo device.' : 'Dispositivo sintético de demostración.',
      });
      audit.push({
        id: mechanicalId('aud', `synthetic|import|${profileId}`),
        at: nowIso,
        atMs: nowMs,
        actor: 'import',
        type: 'import-batch',
        playerId: profileId,
        entityType: 'import-batch',
        entityId: batch.id,
        summary: en ? `Synthetic batch with ${playerAttempts.length} attempts` : `Lote sintético con ${playerAttempts.length} intentos`,
      });
    }
    audit.push({
      id: mechanicalId('aud', `synthetic|routine|${profileId}`),
      at: nowIso,
      atMs: nowMs,
      actor: 'coach',
      type: 'routine-created',
      playerId: profileId,
      entityType: 'routine',
      entityId: routineId,
      summary: en ? `Demo routine created for ${player}` : `Rutina sintética creada para ${player}`,
    });
  }

  return {
    simulateDate,
    previousDate,
    earlierDate,
    profiles,
    scenarios,
    routines,
    assignments,
    attempts,
    batches,
    devices,
    excuses: [],
    audit,
    settings: [
      {
        id: 'default',
        teamTimezone: timezone,
        defaultExerciseCount: 15,
        syncGraceMinutes: 0,
        updatedAt: nowIso,
      },
    ],
  };
}

/** Fixed date used by synthetic tests: 2026-12-14 with today 2026-12-15. */
export const SYNTHETIC_TEST_TODAY = '2026-12-15';
export const SYNTHETIC_TEST_NOW_MS = Date.parse('2026-12-15T18:00:00-06:00');
