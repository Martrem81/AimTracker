/**
 * Mapping from the Python KovaaK's reader / receiver API to browser workspace
 * collections, with idempotent merges and audit events.
 *
 * Pure functions: all timestamps and batch identifiers enter by parameter.
 * Deduplication is by stable attempt id derived from (playerId, sourceKey) and
 * by sourceKey; replaying the same local scan or remote batch never duplicates.
 */
import {
  mechanicalId,
  scenarioRevisionKey,
  scenarioKeyFor,
  type MechanicalAttemptOrigin,
  type MechanicalAttemptSource,
  type MechanicalAuditEvent,
  type MechanicalConfidence,
  type MechanicalImportBatch,
  type MechanicalSyncDevice,
  type MechanicalWorkspace,
  type TrainingAttempt,
  type TrainingScenario,
} from './mechanicalTraining.ts';

/** Raw attempt shape returned by POST /api/mechanical/scan-local (snake_case). */
export interface KovaaksScanAttempt {
  source_key: string;
  scenario_name: string;
  scenario_hash?: string;
  scenario_key?: string;
  challenge_start_utc_ms: number;
  challenge_end_utc_ms?: number | null;
  duration_seconds?: number | null;
  score: number | null;
  accuracy?: number | null;
  kills?: number | null;
  deaths?: number | null;
  shots_fired?: number | null;
  shots_hit?: number | null;
  shots_missed?: number | null;
  damage_done?: number | null;
  damage_possible?: number | null;
  avg_ttk?: number | null;
  overshots?: number | null;
  pauses?: number | null;
  game_version?: string;
  source?: string;
  confidence?: string;
  eligible?: boolean;
  incomplete?: boolean;
  warnings?: string[];
  source_files?: string[];
}

export interface KovaaksScanRejected {
  file?: string;
  kind?: string;
  reason: string;
}

export interface KovaaksScanResponse {
  attempts: KovaaksScanAttempt[];
  rejected?: KovaaksScanRejected[];
  coverage_start_utc_ms?: number | null;
  coverage_end_utc_ms?: number | null;
  files_scanned?: number;
  full_scan?: boolean;
  duplicates_ignored?: number;
  warnings?: string[];
  scanned_at_ms?: number;
}

const asFiniteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');
const normalizeConfidence = (value: unknown): MechanicalConfidence =>
  value === 'confirmed' || value === 'probable' || value === 'unverified' ? value : 'unverified';
const normalizeSource = (value: unknown): MechanicalAttemptSource =>
  value === 'csv' || value === 'perf' || value === 'csv+perf' || value === 'manual' || value === 'synthetic'
    ? value
    : 'csv';

export function stableAttemptId(playerId: string, sourceKey: string): string {
  return mechanicalId('att', `${playerId}|${sourceKey}`);
}

/** Convert one raw scan attempt into the persisted TrainingAttempt shape. */
export function attemptFromKovaaks(
  playerId: string,
  raw: KovaaksScanAttempt,
  meta: { receivedAtMs: number; batchId?: string; origin: MechanicalAttemptOrigin },
): TrainingAttempt | null {
  const scenarioName = asString(raw.scenario_name).trim();
  const startMs = asFiniteOrNull(raw.challenge_start_utc_ms);
  const score = asFiniteOrNull(raw.score);
  const sourceKey = asString(raw.source_key).trim();
  if (!scenarioName || startMs === null || startMs <= 0 || !sourceKey || score === null) return null;
  const scenarioHash = asString(raw.scenario_hash).trim();
  const scenarioKey = scenarioKeyFor(scenarioName, scenarioHash || null);
  const accuracy = asFiniteOrNull(raw.accuracy);
  const attempt: TrainingAttempt = {
    id: stableAttemptId(playerId, sourceKey),
    playerId,
    scenarioName,
    scenarioHash,
    scenarioKey,
    challengeStartUtcMs: startMs,
    ...(asFiniteOrNull(raw.challenge_end_utc_ms) !== null ? { challengeEndUtcMs: asFiniteOrNull(raw.challenge_end_utc_ms) } : {}),
    ...(asFiniteOrNull(raw.duration_seconds) !== null ? { durationSeconds: asFiniteOrNull(raw.duration_seconds) } : {}),
    score,
    ...(accuracy !== null ? { accuracy: Math.max(0, Math.min(1, accuracy)) } : {}),
    ...(asFiniteOrNull(raw.kills) !== null ? { kills: asFiniteOrNull(raw.kills) } : {}),
    ...(asFiniteOrNull(raw.deaths) !== null ? { deaths: asFiniteOrNull(raw.deaths) } : {}),
    ...(asFiniteOrNull(raw.shots_fired) !== null ? { shotsFired: asFiniteOrNull(raw.shots_fired) } : {}),
    ...(asFiniteOrNull(raw.shots_hit) !== null ? { shotsHit: asFiniteOrNull(raw.shots_hit) } : {}),
    ...(asFiniteOrNull(raw.shots_missed) !== null ? { shotsMissed: asFiniteOrNull(raw.shots_missed) } : {}),
    ...(asFiniteOrNull(raw.damage_done) !== null ? { damageDone: asFiniteOrNull(raw.damage_done) } : {}),
    ...(asFiniteOrNull(raw.damage_possible) !== null ? { damagePossible: asFiniteOrNull(raw.damage_possible) } : {}),
    ...(asFiniteOrNull(raw.avg_ttk) !== null ? { avgTtk: asFiniteOrNull(raw.avg_ttk) } : {}),
    ...(asFiniteOrNull(raw.overshots) !== null ? { overshots: asFiniteOrNull(raw.overshots) } : {}),
    ...(asFiniteOrNull(raw.pauses) !== null ? { pauses: asFiniteOrNull(raw.pauses) } : {}),
    ...(asString(raw.game_version) ? { gameVersion: asString(raw.game_version) } : {}),
    source: normalizeSource(raw.source),
    confidence: normalizeConfidence(raw.confidence),
    eligible: raw.eligible !== false,
    incomplete: raw.incomplete === true,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.map((item) => String(item)).slice(0, 20) : [],
    sourceFiles: Array.isArray(raw.source_files) ? raw.source_files.map((item) => String(item)).slice(0, 8) : [],
    sourceKey,
    receivedAtMs: meta.receivedAtMs,
    ...(meta.batchId ? { batchId: meta.batchId } : {}),
    origin: meta.origin,
  };
  return attempt;
}

export function mergeAttempts(
  existing: TrainingAttempt[],
  incoming: TrainingAttempt[],
): { attempts: TrainingAttempt[]; added: number; duplicatesIgnored: number; updated: number } {
  const byId = new Map<string, TrainingAttempt>();
  const bySourceKey = new Map<string, string>();
  for (const attempt of existing) {
    byId.set(attempt.id, attempt);
    bySourceKey.set(`${attempt.playerId}|${attempt.sourceKey}`, attempt.id);
  }
  let added = 0;
  let duplicatesIgnored = 0;
  let updated = 0;
  for (const attempt of incoming) {
    const current = byId.get(attempt.id);
    const existingIdForKey = bySourceKey.get(`${attempt.playerId}|${attempt.sourceKey}`);
    if (!current && existingIdForKey && existingIdForKey !== attempt.id) {
      // Different id, same source: keep the first, count duplicate.
      duplicatesIgnored += 1;
      continue;
    }
    if (current) {
      const rank = (confidence: string) => (confidence === 'confirmed' ? 2 : confidence === 'probable' ? 1 : 0);
      if (rank(attempt.confidence) > rank(current.confidence)) {
        byId.set(attempt.id, attempt);
        updated += 1;
      } else {
        duplicatesIgnored += 1;
      }
      continue;
    }
    byId.set(attempt.id, attempt);
    bySourceKey.set(`${attempt.playerId}|${attempt.sourceKey}`, attempt.id);
    added += 1;
  }
  return {
    attempts: [...byId.values()].sort(
      (left, right) => left.challengeStartUtcMs - right.challengeStartUtcMs || left.id.localeCompare(right.id),
    ),
    added,
    duplicatesIgnored,
    updated,
  };
}

export function ensureScenarioFromAttempt(
  scenarios: TrainingScenario[],
  attempt: TrainingAttempt,
  nowIso: string,
): { scenarios: TrainingScenario[]; created: boolean; scenarioId: string } {
  const key = scenarioKeyFor(attempt.scenarioName, attempt.scenarioHash || null);
  const revision = scenarioRevisionKey(attempt.scenarioName, attempt.scenarioHash);
  const existing = scenarios.find(scenario => scenarioRevisionKey(scenario.name, scenario.scenarioHash) === revision);
  if (existing) return { scenarios, created: false, scenarioId: existing.id };
  const scenario: TrainingScenario = {
    id: mechanicalId('sc', revision),
    name: attempt.scenarioName,
    category: 'Other',
    scenarioKey: key,
    ...(attempt.scenarioHash ? { scenarioHash: attempt.scenarioHash } : {}),
    source: 'kovaaks',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  return { scenarios: [...scenarios, scenario], created: true, scenarioId: scenario.id };
}

export interface ImportScanInput {
  workspace: MechanicalWorkspace;
  playerId: string;
  scan: KovaaksScanResponse;
  source: MechanicalImportBatch['source'];
  deviceId?: string;
  importedAtMs: number;
  importedAtIso: string;
  batchId: string;
  auditId: string;
  maxAttempts?: number;
}

export interface ImportScanOutcome {
  ok: boolean;
  error?: 'unknown_player' | 'too_many_attempts';
  attempts: TrainingAttempt[];
  scenarios: TrainingScenario[];
  batches: MechanicalImportBatch[];
  audit: MechanicalAuditEvent[];
  batch: MechanicalImportBatch | null;
  added: number;
  updated: number;
  duplicatesIgnored: number;
  eligibleSkipped: number;
  rejectedCount: number;
}

export function importKovaaksScan(input: ImportScanInput): ImportScanOutcome {
  const { workspace, playerId, scan, source, importedAtMs, importedAtIso, batchId, auditId } = input;
  if (!workspace.profiles.some((profile) => profile.id === playerId)) {
    return {
      ok: false,
      error: 'unknown_player',
      attempts: workspace.attempts,
      scenarios: workspace.scenarios,
      batches: workspace.batches,
      audit: workspace.audit,
      batch: null,
      added: 0,
      updated: 0,
      duplicatesIgnored: 0,
      eligibleSkipped: 0,
      rejectedCount: 0,
    };
  }
  const rawAttempts = Array.isArray(scan.attempts) ? scan.attempts : [];
  if (input.maxAttempts !== undefined && rawAttempts.length > input.maxAttempts) {
    return {
      ok: false,
      error: 'too_many_attempts',
      attempts: workspace.attempts,
      scenarios: workspace.scenarios,
      batches: workspace.batches,
      audit: workspace.audit,
      batch: null,
      added: 0,
      updated: 0,
      duplicatesIgnored: 0,
      eligibleSkipped: 0,
      rejectedCount: 0,
    };
  }
  const mapped: TrainingAttempt[] = [];
  let eligibleSkipped = 0;
  for (const raw of rawAttempts) {
    const attempt = attemptFromKovaaks(playerId, raw, {
      receivedAtMs: importedAtMs,
      batchId,
      origin: source === 'local-folder' ? 'local-folder' : source === 'synthetic' ? 'synthetic' : source === 'manual' ? 'manual' : 'sync-client',
    });
    if (!attempt) {
      eligibleSkipped += 1;
      continue;
    }
    if (attempt.incomplete || !attempt.eligible || attempt.confidence === 'unverified') {
      eligibleSkipped += 1;
      continue;
    }
    mapped.push(attempt);
  }
  let scenarios = workspace.scenarios;
  const createdIds: string[] = [];
  for (const attempt of mapped) {
    const ensured = ensureScenarioFromAttempt(scenarios, attempt, importedAtIso);
    scenarios = ensured.scenarios;
    if (ensured.created && !createdIds.includes(ensured.scenarioId)) createdIds.push(ensured.scenarioId);
  }
  const merged = mergeAttempts(workspace.attempts, mapped);
  const rejectedDetails = (scan.rejected ?? []).map((item) => ({
    ...(item.file ? { file: String(item.file) } : {}),
    reason: String(item.reason ?? 'unknown'),
  }));
  const rejectedCount = rejectedDetails.length;
  const batch: MechanicalImportBatch = {
    id: batchId,
    playerId,
    source,
    ...(input.deviceId ? { deviceId: input.deviceId } : {}),
    importedAt: importedAtIso,
    importedAtMs,
    filesScanned: Number.isFinite(scan.files_scanned) ? Number(scan.files_scanned) : 0,
    attemptsReceived: rawAttempts.length,
    attemptsAdded: merged.added,
    duplicatesIgnored: merged.duplicatesIgnored + eligibleSkipped,
    rejectedCount,
    rejectedDetails: rejectedDetails.slice(0, 50),
    coverageStartUtcMs: asFiniteOrNull(scan.coverage_start_utc_ms),
    coverageEndUtcMs: asFiniteOrNull(scan.coverage_end_utc_ms),
    fullScan: scan.full_scan !== false,
    warnings: Array.isArray(scan.warnings) ? scan.warnings.map((item) => String(item)).slice(0, 20) : [],
  };
  const audit: MechanicalAuditEvent = {
    id: auditId,
    at: importedAtIso,
    atMs: importedAtMs,
    actor: source === 'manual' ? 'coach' : 'import',
    type: 'import-batch',
    playerId,
    entityType: 'import-batch',
    entityId: batchId,
    summary:
      source === 'local-folder'
        ? `Lectura local: ${merged.added} intentos nuevos, ${merged.duplicatesIgnored} duplicados, ${rejectedCount} archivos rechazados`
        : `Sincronización recibida: ${merged.added} intentos nuevos, ${merged.duplicatesIgnored} duplicados`,
    details: {
      source,
      attemptsReceived: rawAttempts.length,
      attemptsAdded: merged.added,
      updated: merged.updated,
      duplicatesIgnored: merged.duplicatesIgnored + eligibleSkipped,
      rejectedCount,
      scenariosCreated: createdIds.length,
    },
  };
  return {
    ok: true,
    attempts: merged.attempts,
    scenarios,
    batches: [...workspace.batches, batch],
    audit: [...workspace.audit, audit],
    batch,
    added: merged.added,
    updated: merged.updated,
    duplicatesIgnored: merged.duplicatesIgnored + eligibleSkipped,
    eligibleSkipped,
    rejectedCount,
  };
}

/** Map a receiver API attempt (camelCase) to a raw Kovaaks scan attempt. */
export function scanAttemptFromReceiver(raw: Record<string, unknown>): KovaaksScanAttempt | null {
  const sourceKey = asString(raw.sourceKey);
  const scenarioName = asString(raw.scenarioName);
  const start = asFiniteOrNull(raw.challengeStartUtcMs);
  const score = asFiniteOrNull(raw.score);
  if (!sourceKey || !scenarioName || start === null || score === null) return null;
  return {
    source_key: sourceKey,
    scenario_name: scenarioName,
    scenario_hash: asString(raw.scenarioHash),
    scenario_key: asString(raw.scenarioKey),
    challenge_start_utc_ms: start,
    challenge_end_utc_ms: asFiniteOrNull(raw.challengeEndUtcMs),
    duration_seconds: asFiniteOrNull(raw.durationSeconds),
    score,
    accuracy: asFiniteOrNull(raw.accuracy),
    kills: asFiniteOrNull(raw.kills),
    deaths: asFiniteOrNull(raw.deaths),
    shots_fired: asFiniteOrNull(raw.shotsFired),
    shots_hit: asFiniteOrNull(raw.shotsHit),
    shots_missed: asFiniteOrNull(raw.shotsMissed),
    damage_done: asFiniteOrNull(raw.damageDone),
    damage_possible: asFiniteOrNull(raw.damagePossible),
    avg_ttk: asFiniteOrNull(raw.avgTtk),
    overshots: asFiniteOrNull(raw.overshots),
    pauses: asFiniteOrNull(raw.pauses),
    game_version: asString(raw.gameVersion),
    source: asString(raw.source),
    confidence: asString(raw.confidence),
    eligible: raw.eligible !== false,
    incomplete: raw.incomplete === true,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.map((item) => String(item)) : [],
    source_files: Array.isArray(raw.sourceFiles) ? raw.sourceFiles.map((item) => String(item)) : [],
  };
}

/** Synchronize the local device mirror with the receiver API device list. */
export function mergeDevicesFromReceiver(
  existing: MechanicalSyncDevice[],
  remoteDevices: Array<Record<string, unknown>>,
  nowIso: string,
): MechanicalSyncDevice[] {
  const byId = new Map(existing.map((device) => [device.id, device]));
  for (const raw of remoteDevices) {
    const id = asString(raw.id);
    const playerId = asString(raw.playerId);
    if (!id || !playerId) continue;
    const status = raw.status === 'revoked' ? 'revoked' : raw.status === 'active' ? 'active' : 'pending';
    const toIso = (value: unknown): string | null => {
      const ms = asFiniteOrNull(value);
      return ms === null ? null : new Date(ms).toISOString();
    };
    const device: MechanicalSyncDevice = {
      id,
      playerId,
      name: asString(raw.name) || 'PC de jugadora',
      platform: asString(raw.platform),
      status,
      createdAt: toIso(raw.createdAtMs) ?? nowIso,
      pairedAt: toIso(raw.pairedAtMs),
      lastSeenAt: toIso(raw.lastSeenAtMs),
      lastSyncAt: toIso(raw.lastSyncAtMs),
      coverageStartUtcMs: asFiniteOrNull(raw.coverageStartUtcMs),
      coverageEndUtcMs: asFiniteOrNull(raw.coverageEndUtcMs),
      sharedSteamProfiles: asFiniteOrNull(raw.sharedSteamProfiles) ?? 0,
      kovaaksRoot: asString(raw.kovaaksRoot),
      note: asString(raw.note),
    };
    byId.set(id, { ...byId.get(id), ...device });
  }
  return [...byId.values()];
}
