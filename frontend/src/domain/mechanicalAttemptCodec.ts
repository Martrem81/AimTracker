/**
 * Compact persisted representation for TrainingAttempt collections.
 *
 * Why chunks: a year for 5 players is 27,375 first attempts (plus practice).
 * One JSON object per attempt with readable keys would exceed browser
 * localStorage after a few months. Grouping attempts by player and UTC month
 * with tuple rows and per-chunk scenarios removes repeated keys/names without
 * losing the statistics the engine and coach screens use.
 *
 * The domain engine works with rich `TrainingAttempt` objects; this codec is
 * applied only at the storage boundary (before writing/backup and after read).
 * Fields not needed by compliance/analytics (warnings, source files, game
 * version, batch id) are intentionally not persisted in the compact form.
 */
import {
  scenarioKeyFor,
  type MechanicalAttemptOrigin,
  type MechanicalAttemptSource,
  type MechanicalConfidence,
  type TrainingAttempt,
} from './mechanicalTraining.ts';
import { stableHash } from './mechanicalTraining.ts';

export const ATTEMPT_ROW_LENGTH = 24;

export interface MechanicalAttemptChunk {
  id: string;
  playerId: string;
  month: string;
  scenarios: Array<{ name: string; hash: string }>;
  rows: Array<Array<string | number | null>>;
}

const SOURCE_TO_CODE: Record<MechanicalAttemptSource, string> = {
  csv: 'c',
  perf: 'p',
  'csv+perf': 'cp',
  manual: 'm',
  synthetic: 's',
};
const CODE_TO_SOURCE: Record<string, MechanicalAttemptSource> = {
  c: 'csv',
  p: 'perf',
  cp: 'csv+perf',
  m: 'manual',
  s: 'synthetic',
};
const CONFIDENCE_TO_CODE: Record<MechanicalConfidence, string> = { confirmed: 'c', probable: 'p', unverified: 'u' };
const CODE_TO_CONFIDENCE: Record<string, MechanicalConfidence> = { c: 'confirmed', p: 'probable', u: 'unverified' };
const ORIGIN_TO_CODE: Record<MechanicalAttemptOrigin, string> = {
  'local-folder': 'l',
  'sync-client': 's',
  manual: 'm',
  synthetic: 'y',
};
const CODE_TO_ORIGIN: Record<string, MechanicalAttemptOrigin> = {
  l: 'local-folder',
  s: 'sync-client',
  m: 'manual',
  y: 'synthetic',
};

export function attemptChunkId(playerId: string, startUtcMs: number): string {
  const month = new Date(startUtcMs).toISOString().slice(0, 7);
  return `chunk_${stableHash(`${playerId}|${month}`)}`;
}

const numOrNull = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function encodeAttemptChunks(attempts: TrainingAttempt[]): MechanicalAttemptChunk[] {
  const groups = new Map<string, TrainingAttempt[]>();
  for (const attempt of attempts) {
    const month = new Date(attempt.challengeStartUtcMs).toISOString().slice(0, 7);
    const key = `${attempt.playerId}|${month}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(attempt);
    else groups.set(key, [attempt]);
  }
  const chunks: MechanicalAttemptChunk[] = [];
  for (const [key, bucket] of groups.entries()) {
    const [playerId, month] = key.split('|');
    const scenarios: Array<{ name: string; hash: string }> = [];
    const scenarioIndex = new Map<string, number>();
    const rows: Array<Array<string | number | null>> = [];
    for (const attempt of [...bucket].sort((left, right) => left.challengeStartUtcMs - right.challengeStartUtcMs || left.id.localeCompare(right.id))) {
      const scenarioCode = `${attempt.scenarioName}\u0000${attempt.scenarioHash ?? ''}`;
      let index = scenarioIndex.get(scenarioCode);
      if (index === undefined) {
        index = scenarios.length;
        scenarios.push({ name: attempt.scenarioName, hash: attempt.scenarioHash ?? '' });
        scenarioIndex.set(scenarioCode, index);
      }
      rows.push([
        attempt.id,
        index,
        attempt.challengeStartUtcMs,
        numOrNull(attempt.challengeEndUtcMs),
        numOrNull(attempt.durationSeconds),
        attempt.score,
        numOrNull(attempt.accuracy),
        numOrNull(attempt.kills),
        numOrNull(attempt.deaths),
        numOrNull(attempt.shotsFired),
        numOrNull(attempt.shotsHit),
        numOrNull(attempt.shotsMissed),
        numOrNull(attempt.damageDone),
        numOrNull(attempt.damagePossible),
        numOrNull(attempt.avgTtk),
        numOrNull(attempt.overshots),
        numOrNull(attempt.pauses),
        SOURCE_TO_CODE[attempt.source] ?? 'cp',
        CONFIDENCE_TO_CODE[attempt.confidence] ?? 'u',
        attempt.eligible ? 1 : 0,
        attempt.incomplete ? 1 : 0,
        attempt.receivedAtMs,
        ORIGIN_TO_CODE[attempt.origin] ?? 'l',
        attempt.abandonedEvidence ? 1 : 0,
      ]);
    }
    chunks.push({
      id: `chunk_${stableHash(`${playerId}|${month}`)}`,
      playerId,
      month,
      scenarios,
      rows,
    });
  }
  chunks.sort((left, right) => left.id.localeCompare(right.id));
  return chunks;
}

const asNumberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function decodeAttemptChunks(chunks: MechanicalAttemptChunk[]): TrainingAttempt[] {
  const attempts: TrainingAttempt[] = [];
  if (!Array.isArray(chunks)) return attempts;
  for (const chunk of chunks) {
    if (!chunk || !Array.isArray(chunk.scenarios) || !Array.isArray(chunk.rows)) continue;
    for (const row of chunk.rows) {
      if (!Array.isArray(row) || row.length < ATTEMPT_ROW_LENGTH) continue;
      const id = typeof row[0] === 'string' ? row[0] : '';
      const scenarioIdx = typeof row[1] === 'number' ? row[1] : -1;
      const scenario = chunk.scenarios[scenarioIdx];
      const startMs = asNumberOrNull(row[2]);
      const score = asNumberOrNull(row[5]);
      if (!id || !scenario || startMs === null || score === null) continue;
      const source = CODE_TO_SOURCE[String(row[17])] ?? 'csv+perf';
      const confidence = CODE_TO_CONFIDENCE[String(row[18])] ?? 'unverified';
      const eligible = row[19] === 1;
      const incomplete = row[20] === 1;
      const origin = CODE_TO_ORIGIN[String(row[22])] ?? 'local-folder';
      const attempt: TrainingAttempt = {
        id,
        playerId: chunk.playerId,
        scenarioName: scenario.name,
        scenarioHash: scenario.hash,
        scenarioKey: scenarioKeyFor(scenario.name, scenario.hash || null),
        challengeStartUtcMs: startMs,
        ...(asNumberOrNull(row[3]) !== null ? { challengeEndUtcMs: asNumberOrNull(row[3]) } : {}),
        ...(asNumberOrNull(row[4]) !== null ? { durationSeconds: asNumberOrNull(row[4]) } : {}),
        score,
        ...(asNumberOrNull(row[6]) !== null ? { accuracy: asNumberOrNull(row[6]) } : {}),
        ...(asNumberOrNull(row[7]) !== null ? { kills: asNumberOrNull(row[7]) } : {}),
        ...(asNumberOrNull(row[8]) !== null ? { deaths: asNumberOrNull(row[8]) } : {}),
        ...(asNumberOrNull(row[9]) !== null ? { shotsFired: asNumberOrNull(row[9]) } : {}),
        ...(asNumberOrNull(row[10]) !== null ? { shotsHit: asNumberOrNull(row[10]) } : {}),
        ...(asNumberOrNull(row[11]) !== null ? { shotsMissed: asNumberOrNull(row[11]) } : {}),
        ...(asNumberOrNull(row[12]) !== null ? { damageDone: asNumberOrNull(row[12]) } : {}),
        ...(asNumberOrNull(row[13]) !== null ? { damagePossible: asNumberOrNull(row[13]) } : {}),
        ...(asNumberOrNull(row[14]) !== null ? { avgTtk: asNumberOrNull(row[14]) } : {}),
        ...(asNumberOrNull(row[15]) !== null ? { overshots: asNumberOrNull(row[15]) } : {}),
        ...(asNumberOrNull(row[16]) !== null ? { pauses: asNumberOrNull(row[16]) } : {}),
        source,
        confidence,
        eligible,
        incomplete,
        warnings: [],
        sourceFiles: [],
        sourceKey: `stored:${id}`,
        receivedAtMs: asNumberOrNull(row[21]) ?? startMs,
        origin,
        ...(row[23] === 1 ? { abandonedEvidence: true } : {}),
      };
      attempts.push(attempt);
    }
  }
  attempts.sort((left, right) => left.challengeStartUtcMs - right.challengeStartUtcMs || left.id.localeCompare(right.id));
  return attempts;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isNullableNumber = (value: unknown): boolean => value === null || isFiniteNumber(value);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function validateMechanicalAttemptChunkCollection(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (const chunk of value) {
    if (!isRecord(chunk)) return false;
    if (typeof chunk.id !== 'string' || !chunk.id) return false;
    if (typeof chunk.playerId !== 'string' || !chunk.playerId) return false;
    if (typeof chunk.month !== 'string' || !MONTH_RE.test(chunk.month)) return false;
    if (!Array.isArray(chunk.scenarios) || chunk.scenarios.length === 0) return false;
    if (!chunk.scenarios.every((scenario) => isRecord(scenario) && typeof scenario.name === 'string' && typeof scenario.hash === 'string')) {
      return false;
    }
    if (!Array.isArray(chunk.rows)) return false;
    for (const row of chunk.rows) {
      if (!Array.isArray(row) || row.length !== ATTEMPT_ROW_LENGTH) return false;
      if (typeof row[0] !== 'string' || !row[0]) return false;
      if (typeof row[1] !== 'number' || !Number.isInteger(row[1]) || row[1] < 0 || row[1] >= chunk.scenarios.length) return false;
      if (!isFiniteNumber(row[2]) || (row[2] as number) <= 0) return false;
      if (!isNullableNumber(row[3]) || !isNullableNumber(row[4])) return false;
      if (!isFiniteNumber(row[5])) return false;
      for (let index = 6; index <= 16; index += 1) {
        if (!isNullableNumber(row[index])) return false;
      }
      if (row[6] !== null && ((row[6] as number) < 0 || (row[6] as number) > 1)) return false;
      if (!['c', 'p', 'cp', 'm', 's'].includes(String(row[17]))) return false;
      if (!['c', 'p', 'u'].includes(String(row[18]))) return false;
      if (row[19] !== 0 && row[19] !== 1) return false;
      if (row[20] !== 0 && row[20] !== 1) return false;
      if (!isFiniteNumber(row[21])) return false;
      if (!['l', 's', 'm', 'y'].includes(String(row[22]))) return false;
      if (row[23] !== 0 && row[23] !== 1) return false;
    }
  }
  return true;
}
