/**
 * Coaching analytics for mechanical training.
 *
 * All metrics are derived from the resolved official daily results of
 * `mechanicalTraining.ts`: the first completed eligible attempt per scheduled
 * exercise and training day. Repetitions never enter the official series.
 *
 * Method decisions:
 * - Moving averages are trailing calendar-day windows anchored at the last
 *   official session (7/14/30 days), averaging the official first-attempt
 *   scores available in that window; the sample size is always reported.
 * - Dispersion uses the sample standard deviation (n-1) and coefficient of
 *   variation (std / mean * 100), only when at least 5 official sessions exist.
 * - Recent trend compares the last 7 calendar days against the previous 7 and
 *   needs at least 2 official sessions in each window.
 * - Own-baseline progression compares the mean of the last up to 5 official
 *   sessions with the first up to 5, only when at least 6 sessions exist.
 *   Raw scores of different scenarios are never summed or ranked together.
 * - Compliance uses distinct scheduled exercises. `observedRate` divides by
 *   effective scheduled exercises (excluding REST/NO_ROUTINE/EXCUSED days);
 *   `evaluableRate` divides only by decidable exercises (completed, missed,
 *   abandoned), excluding pending, sync-pending and unverified ones.
 */
import {
  addDaysIso,
  diffDaysIso,
  isoWeekStart,
  monthKey,
  scenarioRevisionKey,
  weekdayOfIso,
  type AdditionalPracticeSummary,
  type MechanicalEngine,
  type MechanicalState,
  type ResolvedTrainingDay,
  type TrainingAttempt,
} from './mechanicalTraining.ts';

export interface ScenarioOfficialPoint {
  date: string;
  score: number;
  accuracy: number | null;
  attemptId: string;
  challengeStartUtcMs: number;
  practice: AdditionalPracticeSummary | null;
}

export interface ScenarioConsistency {
  sessions: number;
  mean: number;
  stdDev: number;
  cvPct: number;
  minSessions: 5;
  sufficient: boolean;
}

export interface ScenarioTrend {
  currentAvg: number;
  previousAvg: number;
  deltaAbs: number;
  deltaPct: number | null;
  currentN: number;
  previousN: number;
  currentWindowDays: number;
}

export interface ScenarioAnalytics {
  scenarioKey: string;
  scenarioName: string;
  category: string;
  sessions: number;
  points: ScenarioOfficialPoint[];
  movingAverage7: number | null;
  movingAverage14: number | null;
  movingAverage30: number | null;
  movingAverageSamples: { days7: number; days14: number; days30: number };
  median: number | null;
  standardDeviation: number | null;
  consistency: ScenarioConsistency;
  bestOfficialFirst: number | null;
  personalRecordObserved: number | null;
  meanAccuracy: number | null;
  accuracySamples: number;
  recentTrend: ScenarioTrend | null;
  baselineChangePct: number | null;
  baselineSessions: { baseline: number; recent: number };
  practiceComparison: {
    daysWithPractice: number;
    totalAdditionalAttempts: number;
    avgFirst: number;
    avgBest: number;
    avgAdditionalAverage: number;
    avgDiffAbs: number;
    avgDiffPct: number | null;
  } | null;
}

const mean = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((total, value) => total + value, 0) / values.length;

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const sampleStdDev = (values: number[]): number | null => {
  if (values.length < 2) return null;
  const average = mean(values);
  if (average === null) return null;
  const variance = values.reduce((total, value) => total + (value - average) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
};

const pctChange = (from: number, to: number): number | null =>
  from === 0 ? null : ((to - from) / Math.abs(from)) * 100;

export interface ScenarioAnalyticsResult {
  scenarios: ScenarioAnalytics[];
  allOfficialPoints: ScenarioOfficialPoint[];
}

/** Collect official first-attempt points from resolved days. */
export function collectOfficialPoints(days: ResolvedTrainingDay[]): ScenarioOfficialPoint[] {
  const points: ScenarioOfficialPoint[] = [];
  for (const day of days) {
    for (const result of day.results) {
      if (result.state !== 'COMPLETED' || !result.official) continue;
      const attempt = result.official.attempt;
      points.push({
        date: day.date,
        score: attempt.score,
        accuracy: typeof attempt.accuracy === 'number' ? attempt.accuracy : null,
        attemptId: attempt.id,
        challengeStartUtcMs: attempt.challengeStartUtcMs,
        practice: result.practice,
      });
    }
  }
  return points;
}

function pointsByScenario(days: ResolvedTrainingDay[]): Map<string, { name: string; category: string; points: ScenarioOfficialPoint[] }> {
  const map = new Map<string, { name: string; category: string; points: ScenarioOfficialPoint[] }>();
  for (const day of days) {
    for (const result of day.results) {
      if (result.state !== 'COMPLETED' || !result.official) continue;
      const key = scenarioRevisionKey(result.official.attempt.scenarioName, result.official.attempt.scenarioHash);
      const entry = map.get(key) ?? { name: result.scenarioName, category: result.category, points: [] };
      const attempt = result.official.attempt;
      entry.points.push({
        date: day.date,
        score: attempt.score,
        accuracy: typeof attempt.accuracy === 'number' ? attempt.accuracy : null,
        attemptId: attempt.id,
        challengeStartUtcMs: attempt.challengeStartUtcMs,
        practice: result.practice,
      });
      map.set(key, entry);
    }
  }
  for (const entry of map.values()) {
    entry.points.sort((left, right) => left.date.localeCompare(right.date) || left.challengeStartUtcMs - right.challengeStartUtcMs);
  }
  return map;
}

function personalRecordFor(
  attempts: TrainingAttempt[],
  key: string,
): number | null {
  let best: number | null = null;
  for (const attempt of attempts) {
    if (attempt.incomplete || attempt.confidence === 'unverified' || !Number.isFinite(attempt.score)) continue;
    const matches = attempt.eligible && scenarioRevisionKey(attempt.scenarioName, attempt.scenarioHash) === key;
    if (!matches) continue;
    if (best === null || attempt.score > best) best = attempt.score;
  }
  return best;
}

function baselineFor(points: ScenarioOfficialPoint[]): { pct: number | null; baseline: number; recent: number } {
  if (points.length < 6) return { pct: null, baseline: 0, recent: 0 };
  const first = points.slice(0, Math.min(5, points.length));
  const last = points.slice(Math.max(0, points.length - Math.min(5, points.length)));
  const baselineAvg = mean(first.map((point) => point.score));
  const recentAvg = mean(last.map((point) => point.score));
  if (baselineAvg === null || recentAvg === null) return { pct: null, baseline: 0, recent: 0 };
  return { pct: pctChange(baselineAvg, recentAvg), baseline: first.length, recent: last.length };
}

/** Analytics per scenario for one player over a resolved date window. */
export function computeScenarioAnalytics(
  engine: MechanicalEngine,
  playerId: string,
  fromDate: string,
  toDate: string,
): ScenarioAnalyticsResult {
  const days = engine.resolveRange(playerId, fromDate, toDate);
  const grouped = pointsByScenario(days);
  const attempts = engine.attemptsForPlayer(playerId);
  const endReference = toDate < engine.options.today ? toDate : engine.options.today;
  const currentStart = addDaysIso(endReference, -6);
  const previousEnd = addDaysIso(currentStart, -1);
  const previousStart = addDaysIso(previousEnd, -6);
  const scenarios: ScenarioAnalytics[] = [];

  for (const [scenarioKey, entry] of grouped.entries()) {
    const points = entry.points;
    const scores = points.map((point) => point.score);
    const lastDate = points[points.length - 1]?.date ?? endReference;
    const windowAverage = (daysCount: number): { average: number | null; sample: number } => {
      const start = addDaysIso(lastDate, -(daysCount - 1));
      const inWindow = points.filter((point) => point.date >= start && point.date <= lastDate).map((point) => point.score);
      return { average: mean(inWindow), sample: inWindow.length };
    };
    const m7 = windowAverage(7);
    const m14 = windowAverage(14);
    const m30 = windowAverage(30);
    const standardDeviation = sampleStdDev(scores);
    const averageScore = mean(scores);
    const consistency: ScenarioConsistency = {
      sessions: scores.length,
      mean: averageScore ?? 0,
      stdDev: standardDeviation ?? 0,
      cvPct: averageScore && standardDeviation !== null ? (standardDeviation / Math.abs(averageScore)) * 100 : 0,
      minSessions: 5,
      sufficient: scores.length >= 5 && standardDeviation !== null,
    };
    const accuracies = points.map((point) => point.accuracy).filter((value): value is number => value !== null);
    const currentPoints = points.filter((point) => point.date >= currentStart && point.date <= endReference);
    const previousPoints = points.filter((point) => point.date >= previousStart && point.date <= previousEnd);
    const currentAvg = mean(currentPoints.map((point) => point.score));
    const previousAvg = mean(previousPoints.map((point) => point.score));
    const recentTrend: ScenarioTrend | null =
      currentAvg !== null && previousAvg !== null && currentPoints.length >= 2 && previousPoints.length >= 2
        ? {
            currentAvg,
            previousAvg,
            deltaAbs: currentAvg - previousAvg,
            deltaPct: pctChange(previousAvg, currentAvg),
            currentN: currentPoints.length,
            previousN: previousPoints.length,
            currentWindowDays: 7,
          }
        : null;
    const practicePoints = points.filter((point) => point.practice && point.practice.count > 0);
    const practiceDiffs = practicePoints.map((point) => point.practice!.diffAbs);
    const practicePcts = practicePoints.map((point) => point.practice!.diffPct).filter((value): value is number => value !== null);
    const practiceComparison =
      practicePoints.length > 0
        ? {
            daysWithPractice: practicePoints.length,
            totalAdditionalAttempts: practicePoints.reduce((total, point) => total + (point.practice?.count ?? 0), 0),
            avgFirst: mean(practicePoints.map((point) => point.score)) ?? 0,
            avgBest: mean(practicePoints.map((point) => point.practice!.bestScore)) ?? 0,
            avgAdditionalAverage: mean(practicePoints.map((point) => point.practice!.averageScore)) ?? 0,
            avgDiffAbs: mean(practiceDiffs) ?? 0,
            avgDiffPct: practicePcts.length > 0 ? mean(practicePcts) : null,
          }
        : null;
    const baseline = baselineFor(points);
    scenarios.push({
      scenarioKey,
      scenarioName: entry.name,
      category: entry.category,
      sessions: points.length,
      points,
      movingAverage7: m7.average,
      movingAverage14: m14.average,
      movingAverage30: m30.average,
      movingAverageSamples: { days7: m7.sample, days14: m14.sample, days30: m30.sample },
      median: median(scores),
      standardDeviation,
      consistency,
      bestOfficialFirst: scores.length > 0 ? Math.max(...scores) : null,
      personalRecordObserved: personalRecordFor(attempts, scenarioKey),
      meanAccuracy: accuracies.length > 0 ? mean(accuracies) : null,
      accuracySamples: accuracies.length,
      recentTrend,
      baselineChangePct: baseline.pct,
      baselineSessions: { baseline: baseline.baseline, recent: baseline.recent },
      practiceComparison,
    });
  }
  scenarios.sort((left, right) => left.scenarioName.localeCompare(right.scenarioName));
  return { scenarios, allOfficialPoints: collectOfficialPoints(days) };
}

// ---------------------------------------------------------------------------
// Compliance, calendar and streaks
// ---------------------------------------------------------------------------

export interface ComplianceBucket {
  key: string;
  fromDate: string;
  toDate: string;
  days: number;
  scheduled: number;
  effectiveScheduled: number;
  completed: number;
  missed: number;
  abandoned: number;
  pending: number;
  syncPending: number;
  unverified: number;
  excused: number;
  observedRate: number | null;
  evaluableRate: number | null;
  trainingDays: number;
  fullDays: number;
  partialDays: number;
  restDays: number;
  noRoutineDays: number;
  excusedDays: number;
  missingInfoDays: number;
}

export interface ComplianceSummary {
  playerId: string;
  fromDate: string;
  toDate: string;
  totals: ComplianceBucket;
  daily: ComplianceBucket[];
  weekly: ComplianceBucket[];
  monthly: ComplianceBucket[];
  streaks: { current: number; longest: number };
}

function emptyBucket(key: string, fromDate: string, toDate: string): ComplianceBucket {
  return {
    key,
    fromDate,
    toDate,
    days: 0,
    scheduled: 0,
    effectiveScheduled: 0,
    completed: 0,
    missed: 0,
    abandoned: 0,
    pending: 0,
    syncPending: 0,
    unverified: 0,
    excused: 0,
    observedRate: null,
    evaluableRate: null,
    trainingDays: 0,
    fullDays: 0,
    partialDays: 0,
    restDays: 0,
    noRoutineDays: 0,
    excusedDays: 0,
    missingInfoDays: 0,
  };
}

function addDayToBucket(bucket: ComplianceBucket, day: ResolvedTrainingDay): void {
  bucket.days += 1;
  bucket.scheduled += day.scheduled;
  bucket.effectiveScheduled += day.effectiveScheduled;
  bucket.completed += day.completed;
  bucket.missed += day.missed;
  bucket.abandoned += day.abandoned;
  bucket.pending += day.pending;
  bucket.syncPending += day.syncPending;
  bucket.unverified += day.unverified;
  bucket.excused += day.excused;
  if (day.state === 'REST_DAY') bucket.restDays += 1;
  else if (day.state === 'NO_ROUTINE') bucket.noRoutineDays += 1;
  else if (day.state === 'EXCUSED') {
    bucket.excusedDays += 1;
    bucket.trainingDays += 1;
  } else {
    bucket.trainingDays += 1;
    if (day.state === 'COMPLETED') bucket.fullDays += 1;
    else if (day.state === 'PARTIAL') bucket.partialDays += 1;
    if (day.scheduled > 0 && (day.unverified > 0 || day.syncPending > 0)) bucket.missingInfoDays += 1;
  }
}

function finalizeBucket(bucket: ComplianceBucket): ComplianceBucket {
  bucket.observedRate = bucket.effectiveScheduled > 0 ? bucket.completed / bucket.effectiveScheduled : null;
  const evaluable = bucket.completed + bucket.missed + bucket.abandoned;
  bucket.evaluableRate = evaluable > 0 ? bucket.completed / evaluable : null;
  return bucket;
}

function bucketDays(
  key: string,
  days: ResolvedTrainingDay[],
  fromDate: string,
  toDate: string,
): ComplianceBucket {
  const bucket = emptyBucket(key, fromDate, toDate);
  for (const day of days) addDayToBucket(bucket, day);
  return finalizeBucket(bucket);
}

export function computeStreaks(days: ResolvedTrainingDay[]): { current: number; longest: number } {
  const ordered = [...days].sort((left, right) => left.date.localeCompare(right.date));
  let longest = 0;
  let run = 0;
  let current = 0;
  for (const day of ordered) {
    if (day.state === 'REST_DAY' || day.state === 'NO_ROUTINE' || day.state === 'EXCUSED' || day.state === 'PENDING') continue;
    if (day.state === 'COMPLETED') {
      run += 1;
      longest = Math.max(longest, run);
    } else {
      run = 0;
    }
  }
  // Current streak: walk backwards from the latest day, ignoring neutral days.
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const state = ordered[index].state;
    if (state === 'REST_DAY' || state === 'NO_ROUTINE' || state === 'EXCUSED' || state === 'PENDING') continue;
    if (state === 'COMPLETED') current += 1;
    else break;
  }
  return { current, longest };
}

export function computeComplianceSummary(
  engine: MechanicalEngine,
  playerId: string,
  fromDate: string,
  toDate: string,
): ComplianceSummary {
  const days = engine.resolveRange(playerId, fromDate, toDate);
  const weeklyMap = new Map<string, ResolvedTrainingDay[]>();
  const monthlyMap = new Map<string, ResolvedTrainingDay[]>();
  for (const day of days) {
    const weekKey = isoWeekStart(day.date);
    const month = monthKey(day.date);
    weeklyMap.set(weekKey, [...(weeklyMap.get(weekKey) ?? []), day]);
    monthlyMap.set(month, [...(monthlyMap.get(month) ?? []), day]);
  }
  const daily = days.map((day) => bucketDays(day.date, [day], day.date, day.date));
  const weekly = [...weeklyMap.entries()]
    .map(([weekStart, entries]) => {
      const sorted = [...entries].sort((left, right) => left.date.localeCompare(right.date));
      return bucketDays(weekStart, sorted, weekStart, addDaysIso(weekStart, 6));
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  const monthly = [...monthlyMap.entries()]
    .map(([month, entries]) => {
      const sorted = [...entries].sort((left, right) => left.date.localeCompare(right.date));
      return bucketDays(month, sorted, sorted[0]?.date ?? month, sorted[sorted.length - 1]?.date ?? month);
    })
    .sort((left, right) => left.key.localeCompare(right.key));
  return {
    playerId,
    fromDate,
    toDate,
    totals: bucketDays('total', days, fromDate, toDate),
    daily,
    weekly,
    monthly,
    streaks: computeStreaks(days),
  };
}

// ---------------------------------------------------------------------------
// Team day summary and alerts
// ---------------------------------------------------------------------------

export interface TeamAlert {
  code: 'player_unverified' | 'player_sync_pending' | 'player_unlinked' | 'device_revoked' | 'device_stale' | 'shared_steam_profiles';
  severity: 'info' | 'warning' | 'critical';
  playerId?: string;
  params?: Record<string, string | number>;
}

export interface TeamDaySummary {
  date: string;
  players: Array<{
    playerId: string;
    playerName: string;
    active: boolean;
    day: ResolvedTrainingDay;
    lastAttemptAtMs: number | null;
  }>;
  activePlayers: number;
  playersWithRoutine: number;
  playersWithoutRoutine: number;
  scheduled: number;
  effectiveScheduled: number;
  completed: number;
  missed: number;
  abandoned: number;
  pending: number;
  syncPending: number;
  unverified: number;
  excused: number;
  observedRate: number | null;
  evaluableRate: number | null;
  lastSessionAtMs: number | null;
  alerts: TeamAlert[];
}

export function computeTeamDaySummary(engine: MechanicalEngine, dateIso: string): TeamDaySummary {
  const workspace = engine.workspace;
  const players: TeamDaySummary['players'] = [];
  let playersWithRoutine = 0;
  let playersWithoutRoutine = 0;
  const totals = {
    scheduled: 0,
    effectiveScheduled: 0,
    completed: 0,
    missed: 0,
    abandoned: 0,
    pending: 0,
    syncPending: 0,
    unverified: 0,
    excused: 0,
  };
  let lastSessionAtMs: number | null = null;
  const alerts: TeamAlert[] = [];
  for (const profile of workspace.profiles) {
    const day = engine.resolveDay(profile.id, dateIso);
    let lastAttempt: number | null = null;
    for (const result of day.results) {
      if (result.official) {
        const at = result.official.attempt.challengeStartUtcMs;
        if (lastAttempt === null || at > lastAttempt) lastAttempt = at;
      }
    }
    if (lastAttempt !== null && (lastSessionAtMs === null || lastAttempt > lastSessionAtMs)) lastSessionAtMs = lastAttempt;
    if (profile.active) {
      if (day.mode === 'no_routine') playersWithoutRoutine += 1;
      else playersWithRoutine += 1;
      if (day.mode === 'train' || day.mode === 'excused') {
        totals.scheduled += day.scheduled;
        totals.effectiveScheduled += day.effectiveScheduled;
        totals.completed += day.completed;
        totals.missed += day.missed;
        totals.abandoned += day.abandoned;
        totals.pending += day.pending;
        totals.syncPending += day.syncPending;
        totals.unverified += day.unverified;
        totals.excused += day.excused;
      }
      if (day.unverified > 0 && dateIso < engine.options.today) {
        alerts.push({ code: 'player_unverified', severity: 'warning', playerId: profile.id, params: { count: day.unverified } });
      }
      if (day.syncPending > 0) {
        alerts.push({ code: 'player_sync_pending', severity: 'warning', playerId: profile.id, params: { count: day.syncPending } });
      }
    }
    players.push({ playerId: profile.id, playerName: profile.player, active: profile.active, day, lastAttemptAtMs: lastAttempt });
  }
  for (const device of workspace.devices) {
    if (device.status === 'revoked') {
      const profile = workspace.profiles.find((row) => row.id === device.playerId);
      alerts.push({
        code: 'device_revoked',
        severity: 'warning',
        playerId: device.playerId,
        params: { device: device.name, player: profile?.player ?? device.playerId },
      });
    }
    if ((device.sharedSteamProfiles ?? 0) > 1) {
      alerts.push({
        code: 'shared_steam_profiles',
        severity: 'warning',
        playerId: device.playerId,
        params: { device: device.name, profiles: device.sharedSteamProfiles ?? 0 },
      });
    }
    const last = device.lastSyncAt ?? device.lastSeenAt;
    if (device.status === 'active' && last) {
      const lastMs = Date.parse(last);
      if (Number.isFinite(lastMs) && engine.options.nowMs - lastMs > 48 * 3600 * 1000) {
        alerts.push({
          code: 'device_stale',
          severity: 'info',
          playerId: device.playerId,
          params: { device: device.name, hours: Math.floor((engine.options.nowMs - lastMs) / 3_600_000) },
        });
      }
    }
  }
  const evaluable = totals.completed + totals.missed + totals.abandoned;
  return {
    date: dateIso,
    players,
    activePlayers: players.filter((player) => player.active).length,
    playersWithRoutine,
    playersWithoutRoutine,
    ...totals,
    observedRate: totals.effectiveScheduled > 0 ? totals.completed / totals.effectiveScheduled : null,
    evaluableRate: evaluable > 0 ? totals.completed / evaluable : null,
    lastSessionAtMs,
    alerts,
  };
}

export interface CalendarCell {
  date: string;
  weekday: string;
  state: MechanicalState | 'COMPLETED' | 'PARTIAL' | 'MIXED';
  scheduled: number;
  completed: number;
  missed: number;
  pending: number;
  syncPending: number;
  unverified: number;
  excused: number;
  observedRate: number | null;
  evaluableRate: number | null;
  routineName: string | null;
  routineVersionNumber: number | null;
}

export function buildPlayerCalendar(
  engine: MechanicalEngine,
  playerId: string,
  fromDate: string,
  toDate: string,
): CalendarCell[] {
  return engine.resolveRange(playerId, fromDate, toDate).map((day) => ({
    date: day.date,
    weekday: weekdayOfIso(day.date),
    state: day.state,
    scheduled: day.scheduled,
    completed: day.completed,
    missed: day.missed,
    pending: day.pending,
    syncPending: day.syncPending,
    unverified: day.unverified,
    excused: day.excused,
    observedRate: day.observedRate,
    evaluableRate: day.evaluableRate,
    routineName: day.routineName,
    routineVersionNumber: day.routineVersionNumber,
  }));
}

export function buildTeamCalendar(
  engine: MechanicalEngine,
  fromDate: string,
  toDate: string,
): CalendarCell[] {
  const dates = new Set<string>();
  const start = fromDate;
  let current = toDate;
  if (start > current) return [];
  const days: string[] = [];
  for (let offset = 0; offset <= diffDaysIso(start, current); offset += 1) days.push(addDaysIso(start, offset));
  for (const date of days) dates.add(date);
  return [...dates]
    .sort()
    .map((date) => {
      const summary = computeTeamDaySummary(engine, date);
      const counted = summary.players.filter((player) => player.active && (player.day.mode === 'train' || player.day.mode === 'excused'));
      const anyRest = summary.players.some((player) => player.active && player.day.mode === 'rest');
      const state: CalendarCell['state'] =
        counted.length === 0
          ? anyRest
            ? 'REST_DAY'
            : 'NO_ROUTINE'
          : summary.excused > 0 && summary.scheduled === summary.excused
            ? 'EXCUSED'
            : summary.scheduled > 0 && summary.completed === summary.scheduled && summary.unverified === 0
              ? 'COMPLETED'
              : summary.completed > 0
                ? 'PARTIAL'
                : summary.pending > 0
                  ? 'PENDING'
                  : summary.syncPending > 0
                    ? 'SYNC_PENDING'
                    : summary.unverified > 0
                      ? 'UNVERIFIED'
                      : summary.scheduled > 0 && summary.missed > 0
                        ? 'MISSED'
                        : 'REST_DAY';
      return {
        date,
        weekday: weekdayOfIso(date),
        state,
        scheduled: summary.scheduled,
        completed: summary.completed,
        missed: summary.missed,
        pending: summary.pending,
        syncPending: summary.syncPending,
        unverified: summary.unverified,
        excused: summary.excused,
        observedRate: summary.observedRate,
        evaluableRate: summary.evaluableRate,
        routineName: null,
        routineVersionNumber: null,
      };
    });
}

// ---------------------------------------------------------------------------
// Collective comparison (no raw cross-scenario ranking)
// ---------------------------------------------------------------------------

export interface CollectivePlayerSummary {
  playerId: string;
  playerName: string;
  active: boolean;
  compliance: ComplianceSummary;
  scenariosWithData: number;
  baselineChangeAvgPct: number | null;
  consistencyMedianCv: number | null;
  consistencyScenarios: number;
  totalOfficialSessions: number;
}

export interface SharedScenarioRow {
  scenarioKey: string;
  scenarioName: string;
  category: string;
  players: Array<{
    playerId: string;
    playerName: string;
    sessions: number;
    median: number | null;
    meanAccuracy: number | null;
  }>;
}

export interface CollectiveComparison {
  players: CollectivePlayerSummary[];
  sharedScenarios: SharedScenarioRow[];
}

export function computeCollectiveComparison(
  engine: MechanicalEngine,
  fromDate: string,
  toDate: string,
): CollectiveComparison {
  const players: CollectivePlayerSummary[] = [];
  const scenarioPlayers = new Map<string, SharedScenarioRow>();
  for (const profile of engine.workspace.profiles) {
    const compliance = computeComplianceSummary(engine, profile.id, fromDate, toDate);
    const analytics = computeScenarioAnalytics(engine, profile.id, fromDate, toDate);
    const baselineValues = analytics.scenarios
      .map((scenario) => scenario.baselineChangePct)
      .filter((value): value is number => value !== null);
    const cvValues = analytics.scenarios
      .filter((scenario) => scenario.consistency.sufficient)
      .map((scenario) => scenario.consistency.cvPct);
    players.push({
      playerId: profile.id,
      playerName: profile.player,
      active: profile.active,
      compliance,
      scenariosWithData: analytics.scenarios.length,
      baselineChangeAvgPct: mean(baselineValues),
      consistencyMedianCv: median(cvValues),
      consistencyScenarios: cvValues.length,
      totalOfficialSessions: analytics.allOfficialPoints.length,
    });
    for (const scenario of analytics.scenarios) {
      if (scenario.sessions === 0) continue;
      const row = scenarioPlayers.get(scenario.scenarioKey) ?? {
        scenarioKey: scenario.scenarioKey,
        scenarioName: scenario.scenarioName,
        category: scenario.category,
        players: [],
      };
      row.players.push({
        playerId: profile.id,
        playerName: profile.player,
        sessions: scenario.sessions,
        median: scenario.median,
        meanAccuracy: scenario.meanAccuracy,
      });
      scenarioPlayers.set(scenario.scenarioKey, row);
    }
  }
  const sharedScenarios = [...scenarioPlayers.values()]
    .filter((row) => row.players.length >= 2)
    .sort((left, right) => left.scenarioName.localeCompare(right.scenarioName));
  players.sort((left, right) => left.playerName.localeCompare(right.playerName));
  return { players, sharedScenarios };
}
