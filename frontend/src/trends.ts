import {
  dateInTimezone, diffDaysIso, eligibleAttempt, normalizeScenarioName,
  type MechanicalCoverage, type TrainingAttempt,
} from './domain/mechanicalTraining.ts';

export const metrics = ['first', 'best', 'last', 'mean', 'median'] as const;
export type Metric = typeof metrics[number];

// A slug can collapse punctuation, non-Latin characters or different scenario revisions.
export const versionKey = (a: TrainingAttempt) => JSON.stringify([normalizeScenarioName(a.scenarioName), a.scenarioHash || null]);

export function byScenario(attempts: TrainingAttempt[], player: string) {
  const groups = new Map<string, TrainingAttempt[]>();
  const seen = new Set<string>();
  for (const a of attempts) {
    if (a.playerId !== player || !eligibleAttempt(a) || seen.has(a.id)) continue;
    seen.add(a.id);
    const key = versionKey(a);
    const bucket = groups.get(key) ?? [];
    bucket.push(a);
    groups.set(key, bucket);
  }
  return groups;
}

const average = (xs: number[]) => xs.reduce((total, x) => total + x, 0) / xs.length;

export function daily(attempts: TrainingAttempt[], timezone: string, coverage: MechanicalCoverage) {
  const days = new Map<string, TrainingAttempt[]>();
  for (const attempt of attempts) {
    const date = dateInTimezone(attempt.challengeStartUtcMs, timezone);
    const rows = days.get(date) ?? [];
    rows.push(attempt);
    days.set(date, rows);
  }
  let record = -Infinity;
  return [...days.keys()].sort().map(date => {
    const rows = days.get(date)!.sort((a, b) => a.challengeStartUtcMs - b.challengeStartUtcMs || a.id.localeCompare(b.id));
    const scores = rows.map(a => a.score).sort((a, b) => a - b);
    const n = scores.length;
    const best = scores[n - 1];
    record = Math.max(best, record);
    const durations = rows.flatMap(a => a.durationSeconds != null && Number.isFinite(a.durationSeconds) && a.durationSeconds > 0 ? [a.durationSeconds] : []);
    const covered = coverage.complete && coverage.coveredFromDate !== null && coverage.coveredFromDate <= date
      && (rows[0].origin !== 'manual' || rows[0].challengeStartUtcMs <= (coverage.coveredThroughMs ?? 0));
    return {
      date, first: rows[0].score, last: rows[n - 1].score, best, record,
      mean: average(scores), median: (scores[Math.floor((n - 1) / 2)] + scores[Math.floor(n / 2)]) / 2,
      count: n, seconds: durations.reduce((sum, v) => sum + v, 0), timed: durations.length,
      status: covered ? rows[0].confidence : 'unverified',
    };
  });
}

export type Day = ReturnType<typeof daily>[number];

export function summarize(days: Day[], end: string, span: number, metric: Metric) {
  const rows = days.filter(d => d.date <= end && diffDaysIso(d.date, end) < span);
  // First attempts without sufficient coverage stay visible but do not drive the baseline.
  const eligible = rows.filter(d => metric !== 'first' || d.status !== 'unverified');
  const values = eligible.map(d => d[metric]);
  const mean = values.length ? average(values) : null;
  const sd = mean !== null && values.length >= 2
    ? Math.sqrt(average(values.map(v => (v - mean) ** 2))) : null;
  const recent = values.slice(-14);
  const prior = recent.slice(0, 7);
  const previous = prior.length ? average(prior) : 0;
  const plateau = recent.length === 14 && previous > 0
    && Math.abs(average(recent.slice(7)) / previous - 1) < 0.01;
  return { rows, mean, sd, plateau, n: values.length };
}
