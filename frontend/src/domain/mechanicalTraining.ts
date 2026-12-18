/**
 * native mechanical training domain.
 *
 * Collective rules:
 * 1. Only the chronologically earliest COMPLETED and ELIGIBLE attempt of each
 *    scheduled exercise, in the player's IANA timezone and for the training day
 *    derived from the challenge START clock, is the official result.
 * 2. Every later attempt is additional practice; it can never raise compliance.
 * 3. Compliance counts distinct scheduled exercises, never raw attempts.
 * 4. A player without a routine, on a rest day, or excused is not counted as a
 *    failure. A past exercise without data is only MISSED when sync coverage is
 *    complete and reaches beyond the end of that training day; otherwise it is
 *    UNVERIFIED (no coverage) or SYNC_PENDING (coverage exists but sync is late).
 * 5. Routine edits create immutable versions with effective dates. Past days
 *    resolve the version that was in force then, so history never moves.
 * 6. Persisted collections are arrays validated structurally before write; the
 *    functions here are pure and never read the clock or storage.
 */

export const MECHANICAL_DEFAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
export const MECHANICAL_DEFAULT_ROUTINE_SIZE = 15;
export const MECHANICAL_EVIDENCE_MATRIX_VERSION = 1;

export const MECHANICAL_CATEGORIES = [
  'Static Clicking',
  'Dynamic Clicking',
  'Linear Clicking',
  'Reactive Tracking',
  'Smooth Tracking',
  'Precise Tracking',
  'Target Switching',
  'Microadjustments',
  'Speed',
  'Precision',
  'Other',
] as const;
export type MechanicalCategory = (typeof MECHANICAL_CATEGORIES)[number];

export const MECHANICAL_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type MechanicalWeekday = (typeof MECHANICAL_WEEKDAYS)[number];

export const MECHANICAL_WEEKDAY_LABELS: Record<MechanicalWeekday, { es: string; en: string }> = {
  mon: { es: 'Lunes', en: 'Monday' },
  tue: { es: 'Martes', en: 'Tuesday' },
  wed: { es: 'Miércoles', en: 'Wednesday' },
  thu: { es: 'Jueves', en: 'Thursday' },
  fri: { es: 'Viernes', en: 'Friday' },
  sat: { es: 'Sábado', en: 'Saturday' },
  sun: { es: 'Domingo', en: 'Sunday' },
};

export const MECHANICAL_STATES = [
  'COMPLETED',
  'PENDING',
  'MISSED',
  'SYNC_PENDING',
  'UNVERIFIED',
  'ABANDONED',
  'REST_DAY',
  'EXCUSED',
  'NO_ROUTINE',
] as const;
export type MechanicalState = (typeof MECHANICAL_STATES)[number];

export type MechanicalConfidence = 'confirmed' | 'probable' | 'unverified';
export type MechanicalAttemptSource = 'csv' | 'perf' | 'csv+perf' | 'manual' | 'synthetic';
export type MechanicalAttemptOrigin = 'local-folder' | 'sync-client' | 'manual' | 'synthetic';

/** Stable linked player profile (one per AimTracker roster alias). */
export interface MechanicalTrainingProfile {
  id: string;
  /** Existing AimTracker player alias (stable display identity). */
  player: string;
  kovaaksId?: string;
  steamId?: string;
  timezone: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  notes?: string;
}

/** Scenario catalog entry; category is coach-editable, never auto-guessed. */
export interface TrainingScenario {
  id: string;
  name: string;
  category: MechanicalCategory;
  scenarioKey: string;
  scenarioHash?: string;
  aliases?: string[];
  notes?: string;
  favorite?: boolean;
  source?: 'manual' | 'kovaaks' | 'playlist' | 'synthetic';
  createdAt: string;
  updatedAt: string;
}

/** Snapshot of an exercise inside an immutable routine version. */
export interface RoutineExercise {
  id: string;
  scenarioId: string;
  scenarioName: string;
  scenarioHash?: string;
  category: MechanicalCategory;
  minutes?: number;
  notes?: string;
}

export interface RoutineSlot {
  exerciseId: string;
  order: number;
  /** How many times the scenario is played in the KovaaK's playlist (default 1). */
  repetitions?: number;
  targetScore?: number;
  targetAccuracy?: number;
  notes?: string;
}

export type RoutineDayPlan =
  | { mode: 'train'; slots: RoutineSlot[] }
  | { mode: 'rest' };

export type RoutineWeek = Record<MechanicalWeekday, RoutineDayPlan>;

export interface RoutineVersion {
  id: string;
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  timezone: string;
  exercises: RoutineExercise[];
  days: RoutineWeek;
  notes?: string;
  createdAt: string;
}

export interface TrainingRoutine {
  id: string;
  name: string;
  ownerPlayerId: string | null;
  isTemplate: boolean;
  status: 'active' | 'archived';
  description?: string;
  versions: RoutineVersion[];
  createdAt: string;
  updatedAt: string;
}

export interface RoutineAssignment {
  id: string;
  playerId: string;
  routineId: string;
  startDate: string;
  endDate: string | null;
  active: boolean;
  createdAt: string;
  notes?: string;
}

export interface TrainingAttempt {
  id: string;
  playerId: string;
  scenarioName: string;
  scenarioHash: string;
  scenarioKey: string;
  challengeStartUtcMs: number;
  challengeEndUtcMs?: number | null;
  durationSeconds?: number | null;
  score: number;
  accuracy?: number | null;
  kills?: number | null;
  deaths?: number | null;
  shotsFired?: number | null;
  shotsHit?: number | null;
  shotsMissed?: number | null;
  damageDone?: number | null;
  damagePossible?: number | null;
  avgTtk?: number | null;
  overshots?: number | null;
  pauses?: number | null;
  gameVersion?: string;
  source: MechanicalAttemptSource;
  confidence: MechanicalConfidence;
  eligible: boolean;
  incomplete: boolean;
  warnings?: string[];
  sourceFiles?: string[];
  sourceKey: string;
  receivedAtMs: number;
  batchId?: string;
  origin: MechanicalAttemptOrigin;
  /** Only set when explicit evidence exists; CSV/PERF files do not provide it. */
  abandonedEvidence?: boolean;
}

export interface MechanicalSyncDevice {
  id: string;
  playerId: string;
  name: string;
  platform?: string;
  status: 'pending' | 'active' | 'revoked';
  createdAt: string;
  pairedAt?: string | null;
  lastSeenAt?: string | null;
  lastSyncAt?: string | null;
  coverageStartUtcMs?: number | null;
  coverageEndUtcMs?: number | null;
  sharedSteamProfiles?: number;
  kovaaksRoot?: string;
  note?: string;
}

export interface MechanicalImportBatch {
  id: string;
  playerId: string;
  source: 'local-folder' | 'sync-client' | 'manual' | 'synthetic';
  deviceId?: string;
  importedAt: string;
  importedAtMs: number;
  filesScanned: number;
  attemptsReceived: number;
  attemptsAdded: number;
  duplicatesIgnored: number;
  rejectedCount: number;
  rejectedDetails?: Array<{ file?: string; reason: string }>;
  coverageStartUtcMs?: number | null;
  coverageEndUtcMs?: number | null;
  fullScan: boolean;
  warnings?: string[];
}

export interface MechanicalAuditEvent {
  id: string;
  at: string;
  atMs: number;
  actor: 'coach' | 'system' | 'import';
  type:
    | 'profile-linked'
    | 'routine-created'
    | 'routine-versioned'
    | 'routine-cloned'
    | 'routine-archived'
    | 'assignment-changed'
    | 'import-batch'
    | 'official-recalculated'
    | 'device-paired'
    | 'device-revoked'
    | 'excuse-recorded'
    | 'settings-updated'
    | 'playlist-exported'
    | 'playlist-imported';
  playerId?: string | null;
  entityType?: string;
  entityId?: string;
  summary: string;
  details?: Record<string, string | number | boolean | null>;
}

export interface MechanicalExcuse {
  id: string;
  playerId: string;
  date: string;
  reason: string;
  createdAt: string;
}

export interface MechanicalSettings {
  id: 'default';
  teamTimezone: string;
  defaultExerciseCount: number;
  /** A past day with no data becomes MISSED only after sync passed its end. */
  syncGraceMinutes: number;
  updatedAt: string;
}

export interface MechanicalWorkspace {
  profiles: MechanicalTrainingProfile[];
  scenarios: TrainingScenario[];
  routines: TrainingRoutine[];
  assignments: RoutineAssignment[];
  attempts: TrainingAttempt[];
  batches: MechanicalImportBatch[];
  devices: MechanicalSyncDevice[];
  excuses: MechanicalExcuse[];
  audit: MechanicalAuditEvent[];
  settings: MechanicalSettings[];
}

export const emptyMechanicalWorkspace = (): MechanicalWorkspace => ({
  profiles: [],
  scenarios: [],
  routines: [],
  assignments: [],
  attempts: [],
  batches: [],
  devices: [],
  excuses: [],
  audit: [],
  settings: [],
});

export const defaultMechanicalSettings = (updatedAt: string): MechanicalSettings => ({
  id: 'default',
  teamTimezone: MECHANICAL_DEFAULT_TIMEZONE,
  defaultExerciseCount: MECHANICAL_DEFAULT_ROUTINE_SIZE,
  syncGraceMinutes: 0,
  updatedAt,
});

// ---------------------------------------------------------------------------
// Small pure helpers: validation, ids, dates, timezone
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isNonEmptyString = (value: unknown): value is string => isString(value) && value.trim().length > 0;
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isOptional = (value: unknown, check: (candidate: unknown) => boolean): boolean =>
  value === undefined || check(value);
const isOptionalNullable = (value: unknown, check: (candidate: unknown) => boolean): boolean =>
  value === undefined || value === null || check(value);
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value: unknown): value is string {
  if (!isString(value) || !ISO_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function isValidIanaTimeZone(value: unknown): value is string {
  if (!isNonEmptyString(value) || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function isMechanicalCategory(value: unknown): value is MechanicalCategory {
  return typeof value === 'string' && (MECHANICAL_CATEGORIES as readonly string[]).includes(value);
}

/** FNV-1a 32-bit pair → stable 16-hex identifier for pure domain derivations. */
export function stableHash(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + index;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export const mechanicalId = (prefix: string, basis: string): string => `${prefix}_${stableHash(basis)}`;

export function normalizeScenarioName(name: string): string {
  return String(name ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('en-US');
}

// Slugs are an indexing aid only. Names can collide, and a revised drill
// can use a different scoring scale. Never pool those scores.
export const scenarioRevisionKey = (name: string, hash?: string | null): string =>
  JSON.stringify([normalizeScenarioName(name), hash || '']);

/** Same slug rule as the Python local reader (src/aimtracker/kovaaks.py). */
export function scenarioKeyFor(name: string, hash?: string | null): string {
  const normalized = normalizeScenarioName(name);
  let slug = '';
  for (const char of normalized) {
    const code = char.codePointAt(0) ?? 0;
    if ((code >= 48 && code <= 57) || (code >= 97 && code <= 122)) slug += char;
    else slug += '-';
  }
  slug = slug.replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
  if (slug) return slug;
  if (hash) return `hash-${String(hash).slice(0, 24)}`;
  return 'unknown-scenario';
}

const _formatterCache = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = _formatterCache.get(timezone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  _formatterCache.set(timezone, formatter);
  return formatter;
}

function zonedParts(ms: number, timezone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = formatterFor(timezone).formatToParts(new Date(ms));
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? '0');
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second'),
  };
}

/**
 * Offset cache keyed by timezone + UTC hour. IANA offsets only change on hour
 * boundaries (or half-hour boundaries, which still align to a UTC hour in
 * modern tzdata); caching per hour avoids calling Intl.formatToParts per
 * attempt when indexing 100k+ rows.
 */
const _offsetHourCache = new Map<string, number>();
const _zoneNameCache = new Map<string, string>();

function cachedSafeZone(timezone: string): string {
  const cached = _zoneNameCache.get(timezone);
  if (cached !== undefined) return cached;
  const safe = isValidIanaTimeZone(timezone) ? timezone : MECHANICAL_DEFAULT_TIMEZONE;
  if (_zoneNameCache.size > 1000) _zoneNameCache.clear();
  _zoneNameCache.set(timezone, safe);
  return safe;
}

function cachedHourOffsetMs(ms: number, timezone: string): number {
  const hourBucket = Math.floor(ms / 3_600_000);
  const key = `${timezone}|${hourBucket}`;
  const cached = _offsetHourCache.get(key);
  if (cached !== undefined) return cached;
  const offset = timezoneOffsetMs(ms, timezone);
  if (_offsetHourCache.size > 100_000) _offsetHourCache.clear();
  _offsetHourCache.set(key, offset);
  return offset;
}

function shiftedDate(ms: number, timezone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const safeZone = cachedSafeZone(timezone);
  const shifted = new Date(ms + cachedHourOffsetMs(ms, safeZone));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

/** `YYYY-MM-DD` of an instant in an IANA timezone (never host local time). */
export function dateInTimezone(ms: number, timezone: string): string {
  const parts = shiftedDate(ms, timezone);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** Clock `HH:MM:SS` of an instant in an IANA timezone. */
export function timeInTimezone(ms: number, timezone: string): string {
  const parts = shiftedDate(ms, timezone);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

function timezoneOffsetMs(ms: number, timezone: string): number {
  const parts = zonedParts(ms, timezone);
  const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return represented - Math.floor(ms / 1000) * 1000;
}

/** Convert a wall-clock date/time in an IANA timezone to an epoch millisecond. */
export function zonedDateTimeToUtcMs(dateIso: string, time: string, timezone: string): number {
  const safeZone = isValidIanaTimeZone(timezone) ? timezone : MECHANICAL_DEFAULT_TIMEZONE;
  const [year, month, day] = dateIso.split('-').map(Number);
  const [hour = 0, minute = 0, second = 0] = time.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = target - timezoneOffsetMs(target, safeZone);
  // Second pass handles DST boundaries where the offset changes at the guess.
  guess = target - timezoneOffsetMs(guess, safeZone);
  return guess;
}

export const startOfDayUtcMs = (dateIso: string, timezone: string): number =>
  zonedDateTimeToUtcMs(dateIso, '00:00:00', timezone);
export const endOfDayUtcMs = (dateIso: string, timezone: string): number =>
  startOfDayUtcMs(addDaysIso(dateIso, 1), timezone) - 1;

const isoParts = (dateIso: string): [number, number, number] =>
  dateIso.split('-').map(Number) as [number, number, number];

export function addDaysIso(dateIso: string, days: number): string {
  const [year, month, day] = isoParts(dateIso);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function diffDaysIso(from: string, to: string): number {
  const [y1, m1, d1] = isoParts(from);
  const [y2, m2, d2] = isoParts(to);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

export function weekdayOfIso(dateIso: string): MechanicalWeekday {
  const [year, month, day] = isoParts(dateIso);
  const index = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return MECHANICAL_WEEKDAYS[(index + 6) % 7];
}

/** ISO week starting Monday for a date string. */
export function isoWeekStart(dateIso: string): string {
  const weekday = weekdayOfIso(dateIso);
  return addDaysIso(dateIso, -MECHANICAL_WEEKDAYS.indexOf(weekday));
}

export function monthKey(dateIso: string): string {
  return dateIso.slice(0, 7);
}

export function dateRange(from: string, to: string, maxDays = 800): string[] {
  if (!isValidIsoDate(from) || !isValidIsoDate(to)) return [];
  const total = diffDaysIso(from, to);
  if (total < 0) return [];
  const capped = Math.min(total, maxDays - 1);
  return Array.from({ length: capped + 1 }, (_, index) => addDaysIso(from, index));
}

export function formatClockFromMs(ms: number, timezone: string): string {
  return timeInTimezone(ms, timezone).slice(0, 5);
}

// ---------------------------------------------------------------------------
// Collection validators (structural; unknown extra fields are preserved)
// ---------------------------------------------------------------------------

const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every(isString);

function isRoutineExercise(value: UnknownRecord): boolean {
  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.scenarioId) &&
    isNonEmptyString(value.scenarioName) &&
    isOptionalNullable(value.scenarioHash, isString) &&
    isMechanicalCategory(value.category) &&
    isOptionalNullable(value.minutes, (candidate) => isFiniteNumber(candidate) && (candidate as number) >= 0) &&
    isOptionalNullable(value.notes, isString)
  );
}

function isRoutineSlot(value: UnknownRecord): boolean {
  return (
    isNonEmptyString(value.exerciseId) &&
    isFiniteNumber(value.order) &&
    isOptionalNullable(value.targetScore, isFiniteNumber) &&
    isOptionalNullable(value.repetitions, (candidate) => isFiniteNumber(candidate) && Number.isInteger(candidate) && (candidate as number) >= 1 && (candidate as number) <= 999) &&
    isOptionalNullable(value.targetAccuracy, (candidate) => isFiniteNumber(candidate) && (candidate as number) >= 0 && (candidate as number) <= 1) &&
    isOptionalNullable(value.notes, isString)
  );
}

function isDayPlan(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.mode === 'rest') return true;
  if (value.mode !== 'train' || !Array.isArray(value.slots)) return false;
  return value.slots.every((slot) => isRecord(slot) && isRoutineSlot(slot));
}

function isRoutineVersion(value: UnknownRecord): boolean {
  if (
    !isNonEmptyString(value.id) ||
    !isFiniteNumber(value.version) ||
    !isValidIsoDate(value.effectiveFrom) ||
    !isOptionalNullable(value.effectiveTo, isValidIsoDate) ||
    !isValidIanaTimeZone(value.timezone) ||
    !Array.isArray(value.exercises) ||
    !value.exercises.every((item) => isRecord(item) && isRoutineExercise(item)) ||
    !isRecord(value.days) ||
    !MECHANICAL_WEEKDAYS.every((day) => isDayPlan((value.days as UnknownRecord)[day])) ||
    !isOptionalNullable(value.notes, isString) ||
    !isNonEmptyString(value.createdAt)
  ) {
    return false;
  }
  const exerciseIds = new Set((value.exercises as UnknownRecord[]).map((item) => String(item.id)));
  for (const day of MECHANICAL_WEEKDAYS) {
    const plan = (value.days as UnknownRecord)[day] as UnknownRecord;
    if (plan.mode === 'train') {
      const slots = plan.slots as UnknownRecord[];
      if (!slots.every((slot) => exerciseIds.has(String(slot.exerciseId)))) return false;
    }
  }
  return true;
}

function isRoutine(value: UnknownRecord): boolean {
  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.name) &&
    isOptionalNullable(value.ownerPlayerId, isString) &&
    isBoolean(value.isTemplate) &&
    (value.status === 'active' || value.status === 'archived') &&
    isOptionalNullable(value.description, isString) &&
    Array.isArray(value.versions) &&
    value.versions.length > 0 &&
    value.versions.every((version) => isRecord(version) && isRoutineVersion(version)) &&
    isNonEmptyString(value.createdAt) &&
    isNonEmptyString(value.updatedAt)
  );
}

function isAttempt(value: UnknownRecord): boolean {
  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.playerId) &&
    isNonEmptyString(value.scenarioName) &&
    isString(value.scenarioHash) &&
    isNonEmptyString(value.scenarioKey) &&
    isFiniteNumber(value.challengeStartUtcMs) &&
    isOptionalNullable(value.challengeEndUtcMs, isFiniteNumber) &&
    isOptionalNullable(value.durationSeconds, (candidate) => isFiniteNumber(candidate) && (candidate as number) >= 0) &&
    isFiniteNumber(value.score) &&
    isOptionalNullable(value.accuracy, (candidate) => isFiniteNumber(candidate) && (candidate as number) >= 0 && (candidate as number) <= 1) &&
    isOptionalNullable(value.kills, isFiniteNumber) &&
    isOptionalNullable(value.deaths, isFiniteNumber) &&
    isOptionalNullable(value.shotsFired, isFiniteNumber) &&
    isOptionalNullable(value.shotsHit, isFiniteNumber) &&
    isOptionalNullable(value.shotsMissed, isFiniteNumber) &&
    isOptionalNullable(value.damageDone, isFiniteNumber) &&
    isOptionalNullable(value.damagePossible, isFiniteNumber) &&
    isOptionalNullable(value.avgTtk, isFiniteNumber) &&
    isOptionalNullable(value.overshots, isFiniteNumber) &&
    isOptionalNullable(value.pauses, isFiniteNumber) &&
    isOptionalNullable(value.gameVersion, isString) &&
    ['csv', 'perf', 'csv+perf', 'manual', 'synthetic'].includes(String(value.source)) &&
    ['confirmed', 'probable', 'unverified'].includes(String(value.confidence)) &&
    isBoolean(value.eligible) &&
    isBoolean(value.incomplete) &&
    isOptional(value.warnings, isStringArray) &&
    isOptional(value.sourceFiles, isStringArray) &&
    isNonEmptyString(value.sourceKey) &&
    isFiniteNumber(value.receivedAtMs) &&
    isOptionalNullable(value.batchId, isString) &&
    ['local-folder', 'sync-client', 'manual', 'synthetic'].includes(String(value.origin)) &&
    isOptional(value.abandonedEvidence, isBoolean)
  );
}

const isCollectionOf = (check: (row: UnknownRecord) => boolean) => (value: unknown): boolean =>
  Array.isArray(value) && value.every((row) => isRecord(row) && check(row));

export const validateMechanicalProfileCollection = isCollectionOf(
  (row) =>
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.player) &&
    isOptionalNullable(row.kovaaksId, isString) &&
    isOptionalNullable(row.steamId, isString) &&
    isValidIanaTimeZone(row.timezone) &&
    isBoolean(row.active) &&
    isNonEmptyString(row.createdAt) &&
    isNonEmptyString(row.updatedAt) &&
    isOptionalNullable(row.notes, isString),
);

export const validateTrainingScenarioCollection = isCollectionOf(
  (row) =>
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.name) &&
    isMechanicalCategory(row.category) &&
    isNonEmptyString(row.scenarioKey) &&
    isOptionalNullable(row.scenarioHash, isString) &&
    isOptional(row.aliases, isStringArray) &&
    isOptionalNullable(row.notes, isString) &&
    isOptional(row.favorite, isBoolean) &&
    isOptionalNullable(row.source, (candidate) => ['manual', 'kovaaks', 'playlist', 'synthetic'].includes(String(candidate))) &&
    isNonEmptyString(row.createdAt) &&
    isNonEmptyString(row.updatedAt),
);

export const validateTrainingRoutineCollection = isCollectionOf(isRoutine);

export const validateRoutineAssignmentCollection = isCollectionOf(
  (row) =>
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.playerId) &&
    isNonEmptyString(row.routineId) &&
    isValidIsoDate(row.startDate) &&
    isOptionalNullable(row.endDate, isValidIsoDate) &&
    isBoolean(row.active) &&
    isNonEmptyString(row.createdAt) &&
    isOptionalNullable(row.notes, isString),
);

export const validateTrainingAttemptCollection = isCollectionOf(isAttempt);

export const validateMechanicalSyncDeviceCollection = isCollectionOf(
  (row) =>
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.playerId) &&
    isNonEmptyString(row.name) &&
    isOptionalNullable(row.platform, isString) &&
    ['pending', 'active', 'revoked'].includes(String(row.status)) &&
    isNonEmptyString(row.createdAt) &&
    isOptionalNullable(row.pairedAt, isString) &&
    isOptionalNullable(row.lastSeenAt, isString) &&
    isOptionalNullable(row.lastSyncAt, isString) &&
    isOptionalNullable(row.coverageStartUtcMs, isFiniteNumber) &&
    isOptionalNullable(row.coverageEndUtcMs, isFiniteNumber) &&
    isOptionalNullable(row.sharedSteamProfiles, isFiniteNumber) &&
    isOptionalNullable(row.kovaaksRoot, isString) &&
    isOptionalNullable(row.note, isString),
);

export const validateMechanicalImportBatchCollection = isCollectionOf(
  (row) =>
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.playerId) &&
    ['local-folder', 'sync-client', 'manual', 'synthetic'].includes(String(row.source)) &&
    isOptionalNullable(row.deviceId, isString) &&
    isNonEmptyString(row.importedAt) &&
    isFiniteNumber(row.importedAtMs) &&
    isFiniteNumber(row.filesScanned) &&
    isFiniteNumber(row.attemptsReceived) &&
    isFiniteNumber(row.attemptsAdded) &&
    isFiniteNumber(row.duplicatesIgnored) &&
    isFiniteNumber(row.rejectedCount) &&
    isOptional(
      row.rejectedDetails,
      (candidate) => Array.isArray(candidate) && candidate.every((item) => isRecord(item) && isString(item.reason) && isOptionalNullable(item.file, isString)),
    ) &&
    isOptionalNullable(row.coverageStartUtcMs, isFiniteNumber) &&
    isOptionalNullable(row.coverageEndUtcMs, isFiniteNumber) &&
    isBoolean(row.fullScan) &&
    isOptional(row.warnings, isStringArray),
);

export const validateMechanicalAuditEventCollection = isCollectionOf(
  (row) =>
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.at) &&
    isFiniteNumber(row.atMs) &&
    ['coach', 'system', 'import'].includes(String(row.actor)) &&
    isNonEmptyString(row.type) &&
    isOptionalNullable(row.playerId, isString) &&
    isOptionalNullable(row.entityType, isString) &&
    isOptionalNullable(row.entityId, isString) &&
    isNonEmptyString(row.summary) &&
    isOptionalNullable(row.details, isRecord),
);

export const validateMechanicalExcuseCollection = isCollectionOf(
  (row) =>
    isNonEmptyString(row.id) &&
    isNonEmptyString(row.playerId) &&
    isValidIsoDate(row.date) &&
    isNonEmptyString(row.reason) &&
    isNonEmptyString(row.createdAt),
);

export const validateMechanicalSettingsCollection = isCollectionOf(
  (row) =>
    row.id === 'default' &&
    isValidIanaTimeZone(row.teamTimezone) &&
    isFiniteNumber(row.defaultExerciseCount) &&
    (row.defaultExerciseCount as number) >= 1 &&
    (row.defaultExerciseCount as number) <= 60 &&
    isFiniteNumber(row.syncGraceMinutes) &&
    (row.syncGraceMinutes as number) >= 0 &&
    isNonEmptyString(row.updatedAt),
);

// ---------------------------------------------------------------------------
// Profiles, scenarios, routine lifecycle
// ---------------------------------------------------------------------------

export const teamTimezoneOf = (workspace: MechanicalWorkspace): string => {
  const settings = workspace.settings.find((row) => row.id === 'default');
  if (settings && isValidIanaTimeZone(settings.teamTimezone)) return settings.teamTimezone;
  return MECHANICAL_DEFAULT_TIMEZONE;
};

export const timezoneForPlayer = (workspace: MechanicalWorkspace, profile: MechanicalTrainingProfile | undefined): string => {
  if (profile && isValidIanaTimeZone(profile.timezone)) return profile.timezone;
  return teamTimezoneOf(workspace);
};

export const defaultWeek = (trainingDays: MechanicalWeekday[], exercises: RoutineExercise[]): RoutineWeek => {
  const trainSet = new Set(trainingDays);
  const week = {} as RoutineWeek;
  for (const day of MECHANICAL_WEEKDAYS) {
    if (trainSet.has(day)) {
      week[day] = {
        mode: 'train',
        slots: exercises.map((exercise, index) => ({ exerciseId: exercise.id, order: index + 1 })),
      };
    } else {
      week[day] = { mode: 'rest' };
    }
  }
  return week;
};

export function routineExerciseFromScenario(
  scenario: TrainingScenario,
  options: { id?: string; minutes?: number; notes?: string } = {},
): RoutineExercise {
  return {
    id: options.id ?? mechanicalId('rex', `${scenario.id}|${scenario.scenarioKey}`),
    scenarioId: scenario.id,
    scenarioName: scenario.name,
    scenarioHash: scenario.scenarioHash || undefined,
    category: scenario.category,
    ...(options.minutes !== undefined ? { minutes: options.minutes } : {}),
    ...(options.notes ? { notes: options.notes } : {}),
  };
}

export function latestRoutineVersion(routine: TrainingRoutine): RoutineVersion | null {
  if (!Array.isArray(routine.versions) || routine.versions.length === 0) return null;
  return [...routine.versions].sort((left, right) => {
    if (left.version !== right.version) return right.version - left.version;
    if (left.effectiveFrom !== right.effectiveFrom) return left.effectiveFrom < right.effectiveFrom ? 1 : -1;
    return left.id.localeCompare(right.id);
  })[0] ?? null;
}

/** Version in force for a date: latest version number whose effective range covers it. */
export function routineVersionForDate(routine: TrainingRoutine, dateIso: string): RoutineVersion | null {
  const candidates = routine.versions.filter(
    (version) =>
      version.effectiveFrom <= dateIso &&
      (version.effectiveTo === null || version.effectiveTo === undefined || dateIso <= version.effectiveTo),
  );
  if (candidates.length === 0) return null;
  return [...candidates].sort((left, right) => {
    if (left.version !== right.version) return right.version - left.version;
    if (left.effectiveFrom !== right.effectiveFrom) return left.effectiveFrom < right.effectiveFrom ? 1 : -1;
    return left.id.localeCompare(right.id);
  })[0] ?? null;
}

export interface RoutineDraftInput {
  routineId: string;
  name: string;
  ownerPlayerId: string | null;
  isTemplate: boolean;
  timezone: string;
  exercises: RoutineExercise[];
  /** Ordered exercises per weekday; rest days are days absent from this map. */
  days: Partial<Record<MechanicalWeekday, string[]>>;
  effectiveFrom: string;
  effectiveTo?: string | null;
  targets?: Record<string, { targetScore?: number; targetAccuracy?: number; repetitions?: number }>;
  notes?: string;
  nowIso: string;
}

export interface RoutineMutationResult {
  ok: boolean;
  routine?: TrainingRoutine;
  error?: 'invalid_effective_date' | 'invalid_effective_to' | 'effective_from_before_today' | 'duplicate_exercise_in_day' | 'unknown_exercise' | 'duplicate_slot_order' | 'routine_not_found';
}

export function buildRoutineWeek(
  exercises: RoutineExercise[],
  perDayExerciseIds: Partial<Record<MechanicalWeekday, string[]>>,
  targets?: Record<string, { targetScore?: number; targetAccuracy?: number; repetitions?: number }>,
): { ok: true; week: RoutineWeek } | { ok: false; error: RoutineMutationResult['error'] } {
  const exerciseById = new Map(exercises.map((exercise) => [exercise.id, exercise]));
  const week = {} as RoutineWeek;
  for (const day of MECHANICAL_WEEKDAYS) {
    const ids = perDayExerciseIds[day];
    if (!ids || ids.length === 0) {
      week[day] = { mode: 'rest' };
      continue;
    }
    if (new Set(ids).size !== ids.length) return { ok: false, error: 'duplicate_exercise_in_day' };
    if (!ids.every((id) => exerciseById.has(id))) return { ok: false, error: 'unknown_exercise' };
    const seenScenarios = new Set<string>();
    for (const id of ids) {
      const exercise = exerciseById.get(id)!;
      const scenarioIdentity = normalizeScenarioName(exercise.scenarioName) || exercise.scenarioId;
      if (seenScenarios.has(scenarioIdentity)) return { ok: false, error: 'duplicate_exercise_in_day' };
      seenScenarios.add(scenarioIdentity);
    }
    week[day] = {
      mode: 'train',
      slots: ids.map((exerciseId, index) => {
        const target = targets?.[exerciseId];
        return {
          exerciseId,
          order: index + 1,
          ...(target?.repetitions !== undefined ? { repetitions: target.repetitions } : {}),
          ...(target?.targetScore !== undefined ? { targetScore: target.targetScore } : {}),
          ...(target?.targetAccuracy !== undefined ? { targetAccuracy: target.targetAccuracy } : {}),
        };
      }),
    };
  }
  return { ok: true, week };
}

/** Create a new independent routine with version 1. Never shares references. */
export function createRoutineWithVersion(input: RoutineDraftInput): RoutineMutationResult {
  if (!isValidIsoDate(input.effectiveFrom)) return { ok: false, error: 'invalid_effective_date' };
  if (input.effectiveTo !== undefined && input.effectiveTo !== null) {
    if (!isValidIsoDate(input.effectiveTo) || input.effectiveTo < input.effectiveFrom) {
      return { ok: false, error: 'invalid_effective_to' };
    }
  }
  const weekResult = buildRoutineWeek(input.exercises, input.days, input.targets);
  if (!weekResult.ok) return weekResult;
  const exerciseCopies = JSON.parse(JSON.stringify(input.exercises)) as RoutineExercise[];
  const routine: TrainingRoutine = {
    id: input.routineId,
    name: input.name.trim() || 'Rutina sin nombre',
    ownerPlayerId: input.isTemplate ? null : input.ownerPlayerId,
    isTemplate: input.isTemplate,
    status: 'active',
    ...(input.notes ? { description: input.notes } : {}),
    versions: [
      {
        id: `${input.routineId}_v1`,
        version: 1,
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo ?? null,
        timezone: input.timezone,
        exercises: exerciseCopies,
        days: weekResult.week,
        ...(input.notes ? { notes: input.notes } : {}),
        createdAt: input.nowIso,
      },
    ],
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  };
  return { ok: true, routine };
}

/**
 * Append an immutable version to an existing routine.
 * Refuses an effective date before `today` when a previous version exists:
 * earlier days keep resolving the old version and no evaluation moves.
 */
export function addRoutineVersion(
  routine: TrainingRoutine,
  input: Omit<RoutineDraftInput, 'routineId' | 'ownerPlayerId' | 'isTemplate'> & { effectiveFrom: string },
  today: string,
): RoutineMutationResult {
  if (!isValidIsoDate(input.effectiveFrom)) return { ok: false, error: 'invalid_effective_date' };
  if (input.effectiveTo !== undefined && input.effectiveTo !== null) {
    if (!isValidIsoDate(input.effectiveTo) || input.effectiveTo < input.effectiveFrom) {
      return { ok: false, error: 'invalid_effective_to' };
    }
  }
  if (routine.versions.length > 0 && input.effectiveFrom < today) {
    return { ok: false, error: 'effective_from_before_today' };
  }
  const weekResult = buildRoutineWeek(input.exercises, input.days, input.targets);
  if (!weekResult.ok) return weekResult;
  const latest = latestRoutineVersion(routine);
  const nextNumber = (latest?.version ?? 0) + 1;
  const previousVersions = routine.versions.map((version) => {
    if (version.effectiveTo === null && version.effectiveFrom < input.effectiveFrom) {
      return { ...version, effectiveTo: addDaysIso(input.effectiveFrom, -1) };
    }
    return version;
  });
  const newVersion: RoutineVersion = {
    id: `${routine.id}_v${nextNumber}`,
    version: nextNumber,
    effectiveFrom: input.effectiveFrom,
    effectiveTo: input.effectiveTo ?? null,
    timezone: input.timezone,
    exercises: JSON.parse(JSON.stringify(input.exercises)) as RoutineExercise[],
    days: weekResult.week,
    ...(input.notes ? { notes: input.notes } : {}),
    createdAt: input.nowIso,
  };
  return {
    ok: true,
    routine: {
      ...routine,
      name: input.name.trim() || routine.name,
      ...(input.notes ? { description: input.notes } : { description: routine.description }),
      versions: [...previousVersions, newVersion],
      updatedAt: input.nowIso,
    },
  };
}

/** Deep, id-fresh copy: editing the copy can never touch the source routine. */
export function cloneRoutine(
  routine: TrainingRoutine,
  options: {
    newId: string;
    ownerPlayerId: string | null;
    isTemplate?: boolean;
    name: string;
    nowIso: string;
  },
): TrainingRoutine {
  const id = options.newId;
  const source = JSON.parse(JSON.stringify(routine)) as TrainingRoutine;
  const versions = source.versions.map((version, index) => {
    const versionId = `${id}_v${version.version}_${index + 1}`;
    const exerciseIdMap = new Map<string, string>();
    const exercises = version.exercises.map((exercise, exerciseIndex) => {
      const newExerciseId = mechanicalId('rex', `${versionId}|${exercise.id}|${exerciseIndex}`);
      exerciseIdMap.set(exercise.id, newExerciseId);
      return { ...exercise, id: newExerciseId };
    });
    const days = {} as RoutineWeek;
    for (const day of MECHANICAL_WEEKDAYS) {
      const plan = version.days[day];
      days[day] =
        plan.mode === 'rest'
          ? { mode: 'rest' }
          : {
              mode: 'train',
              slots: plan.slots.map((slot) => ({
                ...slot,
                exerciseId: exerciseIdMap.get(slot.exerciseId) ?? slot.exerciseId,
              })),
            };
    }
    return { ...version, id: versionId, timezone: source.versions[index]?.timezone ?? version.timezone, exercises, days };
  });
  return {
    ...source,
    id,
    name: options.name.trim() || source.name,
    ownerPlayerId: options.isTemplate ? null : options.ownerPlayerId,
    isTemplate: Boolean(options.isTemplate),
    status: 'active',
    versions,
    createdAt: options.nowIso,
    updatedAt: options.nowIso,
  };
}

export function archiveRoutine(routine: TrainingRoutine, nowIso: string): TrainingRoutine {
  return { ...routine, status: 'archived', updatedAt: nowIso };
}

export function routineHasDuplicateScenarioInDay(version: RoutineVersion, day: MechanicalWeekday): boolean {
  const plan = version.days[day];
  if (plan.mode !== 'train') return false;
  const byId = new Map(version.exercises.map((exercise) => [exercise.id, exercise]));
  const seen = new Set<string>();
  for (const slot of plan.slots) {
    const exercise = byId.get(slot.exerciseId);
    if (!exercise) continue;
    const key = normalizeScenarioName(exercise.scenarioName);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Assignment and schedule resolution
// ---------------------------------------------------------------------------

export const assignmentForDate = (
  assignments: RoutineAssignment[],
  playerId: string,
  dateIso: string,
): RoutineAssignment | null => {
  const candidates = assignments.filter(
    (assignment) =>
      assignment.playerId === playerId &&
      assignment.startDate <= dateIso &&
      (assignment.endDate === null || assignment.endDate === undefined || dateIso <= assignment.endDate),
  );
  if (candidates.length === 0) return null;
  return [...candidates].sort((left, right) => {
    if (left.startDate !== right.startDate) return left.startDate < right.startDate ? 1 : -1;
    if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1;
    return left.id.localeCompare(right.id);
  })[0] ?? null;
};

export interface AssignRoutineResult {
  ok: boolean;
  assignments?: RoutineAssignment[];
  error?: 'invalid_start_date' | 'routine_not_found' | 'overlapping_start';
}

export function assignRoutineToPlayer(
  assignments: RoutineAssignment[],
  input: {
    id: string;
    playerId: string;
    routineId: string;
    startDate: string;
    routineExists: boolean;
    createdAt: string;
    notes?: string;
  },
): AssignRoutineResult {
  if (!isValidIsoDate(input.startDate)) return { ok: false, error: 'invalid_start_date' };
  if (!input.routineExists) return { ok: false, error: 'routine_not_found' };
  const playerAssignments = assignments.filter((assignment) => assignment.playerId === input.playerId);
  const laterOrSameStart = playerAssignments.find((assignment) => assignment.startDate >= input.startDate);
  if (laterOrSameStart) {
    // Changing today's routine when an assignment already starts today is done
    // by editing the routine (new version), not by stacking assignments. If a
    // previous assignment starts earlier, it is closed the day before.
    return { ok: false, error: 'overlapping_start' };
  }
  const previousEnd = addDaysIso(input.startDate, -1);
  const next = [
    ...assignments.map((assignment) => {
      if (
        assignment.playerId === input.playerId &&
        (assignment.endDate === null || assignment.endDate === undefined || assignment.endDate > previousEnd)
      ) {
        return { ...assignment, endDate: previousEnd, active: false };
      }
      return assignment;
    }),
    {
      id: input.id,
      playerId: input.playerId,
      routineId: input.routineId,
      startDate: input.startDate,
      endDate: null,
      active: true,
      createdAt: input.createdAt,
      ...(input.notes ? { notes: input.notes } : {}),
    },
  ];
  return { ok: true, assignments: next };
}

export interface ResolvedScheduleItem {
  order: number;
  slot: RoutineSlot;
  exercise: RoutineExercise;
}

export type ResolvedSchedule =
  | { mode: 'no_routine'; timezone: string }
  | { mode: 'rest'; timezone: string; assignment: RoutineAssignment; routine: TrainingRoutine; version: RoutineVersion }
  | {
      mode: 'train';
      timezone: string;
      assignment: RoutineAssignment;
      routine: TrainingRoutine;
      version: RoutineVersion;
      items: ResolvedScheduleItem[];
    };

export function resolveSchedule(
  workspace: MechanicalWorkspace,
  playerId: string,
  dateIso: string,
): ResolvedSchedule {
  const profile = workspace.profiles.find((row) => row.id === playerId);
  const timezone = timezoneForPlayer(workspace, profile);
  const assignment = assignmentForDate(workspace.assignments, playerId, dateIso);
  if (!assignment) return { mode: 'no_routine', timezone };
  const routine = workspace.routines.find((row) => row.id === assignment.routineId);
  if (!routine) return { mode: 'no_routine', timezone };
  const version = routineVersionForDate(routine, dateIso);
  if (!version) return { mode: 'no_routine', timezone };
  const dayPlan = version.days[weekdayOfIso(dateIso)];
  // An excuse turns every scheduled exercise into EXCUSED, but the routine is
  // still shown so the coach sees what was planned.
  if (!dayPlan || dayPlan.mode === 'rest' || dayPlan.slots.length === 0) {
    return { mode: 'rest', timezone, assignment, routine, version };
  }
  const exerciseMap = new Map(version.exercises.map((exercise) => [exercise.id, exercise]));
  const items: ResolvedScheduleItem[] = [...dayPlan.slots]
    .sort((left, right) => left.order - right.order)
    .map((slot) => ({ slot, exercise: exerciseMap.get(slot.exerciseId) }))
    .filter((item): item is { slot: RoutineSlot; exercise: RoutineExercise } => Boolean(item.exercise))
    .map((item) => ({ ...item, order: item.slot.order }));
  if (items.length === 0) return { mode: 'rest', timezone, assignment, routine, version };
  return { mode: 'train', timezone, assignment, routine, version, items };
}

// ---------------------------------------------------------------------------
// Coverage and first-attempt resolution
// ---------------------------------------------------------------------------

export interface MechanicalCoverage {
  hasSource: boolean;
  complete: boolean;
  coveredFromDate: string | null;
  coveredThroughMs: number | null;
  lastSyncAtMs: number | null;
  rejectedFiles: number;
  sources: Array<'local-folder' | 'sync-client' | 'manual' | 'synthetic'>;
  reason: 'no_source' | 'no_full_scan' | 'incomplete_scan' | 'ok' | 'date_before_coverage' | 'sync_behind_day';
}

export function computeCoverage(
  workspace: MechanicalWorkspace,
  playerId: string,
  timezone: string,
): MechanicalCoverage {
  const batches = workspace.batches.filter((batch) => batch.playerId === playerId);
  const devices = workspace.devices.filter((device) => device.playerId === playerId);
  const sources = Array.from(new Set(batches.map((batch) => batch.source)));
  if (batches.length === 0) {
    return {
      hasSource: devices.length > 0,
      complete: false,
      coveredFromDate: null,
      coveredThroughMs: null,
      lastSyncAtMs: null,
      rejectedFiles: 0,
      sources,
      reason: devices.length > 0 ? 'no_full_scan' : 'no_source',
    };
  }
  const sorted = [...batches].sort((left, right) => left.importedAtMs - right.importedAtMs);
  const latestFullScan = [...sorted].reverse().find((batch) => batch.fullScan) ?? null;
  const cleanFullScans = sorted.filter((batch) => batch.fullScan && batch.rejectedCount === 0);
  // A hand-picked subset never extends full-folder coverage.
  const coveredThroughMs = latestFullScan?.importedAtMs ?? null;
  if (!latestFullScan || cleanFullScans.length === 0) {
    return {
      hasSource: true,
      complete: false,
      coveredFromDate: null,
      coveredThroughMs,
      lastSyncAtMs: coveredThroughMs,
      rejectedFiles: latestFullScan?.rejectedCount ?? 0,
      sources,
      reason: 'no_full_scan',
    };
  }
  // Use the latest clean full scan for the coverage start; a later scan with a
  // rejected (still-writing) file makes coverage incomplete for new dates.
  const coverageStartCandidates = cleanFullScans.map(
    (batch) => batch.coverageStartUtcMs ?? batch.importedAtMs,
  );
  const coverageStartMs = Math.min(...coverageStartCandidates);
  const coveredFromDate = dateInTimezone(coverageStartMs, timezone);
  const complete = latestFullScan.rejectedCount === 0;
  return {
    hasSource: true,
    complete,
    coveredFromDate,
    coveredThroughMs,
    lastSyncAtMs: coveredThroughMs,
    rejectedFiles: latestFullScan.rejectedCount,
    sources,
    reason: complete ? 'ok' : 'incomplete_scan',
  };
}

export interface AdditionalPracticeSummary {
  attempts: TrainingAttempt[];
  count: number;
  bestScore: number;
  averageScore: number;
  bestAccuracy: number | null;
  averageAccuracy: number | null;
  diffAbs: number;
  diffPct: number | null;
}

export interface OfficialAttemptView {
  attempt: TrainingAttempt;
  /** False when coverage cannot confirm this was truly the first attempt. */
  firstAttemptConfirmed: boolean;
  firstAttemptStatus: 'confirmed' | 'probable' | 'unconfirmed_coverage';
}

export type ResolutionReasonCode =
  | 'completed_first_attempt'
  | 'completed_unconfirmed_coverage'
  | 'pending_future'
  | 'pending_today'
  | 'missed_after_complete_coverage'
  | 'sync_pending_device_late'
  | 'unverified_no_coverage'
  | 'unverified_incomplete_scan'
  | 'unverified_before_coverage'
  | 'unverified_ineligible_attempt'
  | 'unverified_coverage_before_result'
  | 'excused_by_coach'
  | 'abandoned_explicit_evidence';

export interface ResolvedExerciseResult {
  order: number;
  exerciseId: string;
  scenarioId: string;
  scenarioName: string;
  scenarioHash: string;
  category: MechanicalCategory;
  targetScore?: number;
  targetAccuracy?: number;
  notes?: string;
  state: MechanicalState;
  explanation: { code: ResolutionReasonCode; params?: Record<string, string | number> };
  official: OfficialAttemptView | null;
  practice: AdditionalPracticeSummary | null;
  /** All attempts matching this exercise on this training date (for audit). */
  matchingAttemptCount: number;
}

export interface ResolvedTrainingDay {
  playerId: string;
  date: string;
  weekday: MechanicalWeekday;
  timezone: string;
  mode: 'no_routine' | 'rest' | 'excused' | 'train';
  state: MechanicalState | 'COMPLETED' | 'PARTIAL';
  routineId: string | null;
  routineName: string | null;
  routineVersionId: string | null;
  routineVersionNumber: number | null;
  results: ResolvedExerciseResult[];
  scheduled: number;
  effectiveScheduled: number;
  completed: number;
  missed: number;
  pending: number;
  syncPending: number;
  unverified: number;
  abandoned: number;
  excused: number;
  observedRate: number | null;
  evaluableRate: number | null;
  dayStartUtcMs: number;
  dayEndUtcMs: number;
  coverage: MechanicalCoverage;
  firstScheduledDate?: string | null;
}

export const eligibleAttempt = (attempt: TrainingAttempt): boolean =>
  attempt.eligible &&
  !attempt.incomplete &&
  attempt.confidence !== 'unverified' &&
  Number.isFinite(attempt.score);

export function summarizeAdditionalPractice(
  officialScore: number,
  extraAttempts: TrainingAttempt[],
): AdditionalPracticeSummary | null {
  if (extraAttempts.length === 0) return null;
  const sorted = [...extraAttempts].sort((left, right) => left.score - right.score);
  const bestScore = sorted[sorted.length - 1]?.score ?? officialScore;
  const sum = extraAttempts.reduce((total, attempt) => total + attempt.score, 0);
  const accuracies = extraAttempts.map((attempt) => attempt.accuracy).filter((value): value is number => typeof value === 'number');
  const avgAccuracy = accuracies.length > 0 ? accuracies.reduce((total, value) => total + value, 0) / accuracies.length : null;
  return {
    attempts: [...extraAttempts].sort((left, right) => left.challengeStartUtcMs - right.challengeStartUtcMs || left.id.localeCompare(right.id)),
    count: extraAttempts.length,
    bestScore,
    averageScore: sum / extraAttempts.length,
    bestAccuracy: accuracies.length > 0 ? Math.max(...accuracies) : null,
    averageAccuracy: avgAccuracy,
    diffAbs: bestScore - officialScore,
    diffPct: officialScore === 0 ? null : ((bestScore - officialScore) / Math.abs(officialScore)) * 100,
  };
}

export function summarizeDayCounts(results: ResolvedExerciseResult[]) {
  const counts = {
    scheduled: results.length,
    completed: 0,
    missed: 0,
    pending: 0,
    syncPending: 0,
    unverified: 0,
    abandoned: 0,
    excused: 0,
  };
  for (const result of results) {
    if (result.state === 'COMPLETED') counts.completed += 1;
    else if (result.state === 'MISSED') counts.missed += 1;
    else if (result.state === 'PENDING') counts.pending += 1;
    else if (result.state === 'SYNC_PENDING') counts.syncPending += 1;
    else if (result.state === 'UNVERIFIED') counts.unverified += 1;
    else if (result.state === 'ABANDONED') counts.abandoned += 1;
    else if (result.state === 'EXCUSED') counts.excused += 1;
  }
  const effectiveScheduled = Math.max(0, counts.scheduled - counts.excused);
  const observedRate = effectiveScheduled > 0 ? counts.completed / effectiveScheduled : null;
  const evaluableDenominator = counts.completed + counts.missed + counts.abandoned;
  const evaluableRate = evaluableDenominator > 0 ? counts.completed / evaluableDenominator : null;
  return { ...counts, effectiveScheduled, observedRate, evaluableRate };
}

export function daySummaryState(counts: ReturnType<typeof summarizeDayCounts>): MechanicalState {
  if (counts.scheduled === 0) return 'REST_DAY';
  if (counts.completed === counts.scheduled) return 'COMPLETED';
  if (counts.pending > 0) return 'PENDING';
  if (counts.syncPending > 0) return 'SYNC_PENDING';
  if (counts.unverified > 0) return 'UNVERIFIED';
  if (counts.missed + counts.abandoned === counts.scheduled) return 'MISSED';
  return 'UNVERIFIED';
}

export interface EngineOptions {
  /** Local calendar date (in the team/player timezone) used as "today". */
  today: string;
  /** Epoch ms used for clock comparisons and coverage staleness. */
  nowMs: number;
}

export interface MechanicalEngine {
  workspace: MechanicalWorkspace;
  options: EngineOptions;
  resolveDay(playerId: string, dateIso: string): ResolvedTrainingDay;
  resolveRange(playerId: string, fromDate: string, toDate: string): ResolvedTrainingDay[];
  attemptsForPlayer(playerId: string): TrainingAttempt[];
  coverageForPlayer(playerId: string): MechanicalCoverage;
}

interface PlayerAttemptIndex {
  byDateKey: Map<string, Map<string, TrainingAttempt[]>>;
  byDateHash: Map<string, Map<string, TrainingAttempt[]>>;
  all: TrainingAttempt[];
}

const addToIndex = (map: Map<string, TrainingAttempt[]>, key: string, attempt: TrainingAttempt): void => {
  const bucket = map.get(key);
  if (bucket) bucket.push(attempt);
  else map.set(key, [attempt]);
};

export function createMechanicalEngine(workspace: MechanicalWorkspace, options: EngineOptions): MechanicalEngine {
  const profileMap = new Map(workspace.profiles.map((profile) => [profile.id, profile]));
  const excuseSet = new Set(workspace.excuses.map((excuse) => `${excuse.playerId}|${excuse.date}`));
  const coverageCache = new Map<string, MechanicalCoverage>();
  const attemptIndex = new Map<string, PlayerAttemptIndex>();
  const dayCache = new Map<string, ResolvedTrainingDay>();

  const coverageFor = (playerId: string, timezone: string): MechanicalCoverage => {
    const cached = coverageCache.get(playerId);
    if (cached) return cached;
    const computed = computeCoverage(workspace, playerId, timezone);
    coverageCache.set(playerId, computed);
    return computed;
  };

  const indexFor = (playerId: string): PlayerAttemptIndex => {
    const cached = attemptIndex.get(playerId);
    if (cached) return cached;
    const byDateKey = new Map<string, Map<string, TrainingAttempt[]>>();
    const byDateHash = new Map<string, Map<string, TrainingAttempt[]>>();
    const profile = profileMap.get(playerId);
    const timezone = timezoneForPlayer(workspace, profile);
    const all = workspace.attempts
      .filter((attempt) => attempt.playerId === playerId)
      .sort((left, right) => left.challengeStartUtcMs - right.challengeStartUtcMs || left.id.localeCompare(right.id));
    const keyCache = new Map<string, string>();
    for (const attempt of all) {
      const date = dateInTimezone(attempt.challengeStartUtcMs, timezone);
      let dateMap = byDateKey.get(date);
      if (!dateMap) {
        dateMap = new Map();
        byDateKey.set(date, dateMap);
      }
      const cacheKey = `${attempt.scenarioName}\u0000${attempt.scenarioHash ?? ''}`;
      let nameKey = keyCache.get(cacheKey);
      if (nameKey === undefined) {
        nameKey = scenarioKeyFor(attempt.scenarioName, attempt.scenarioHash);
        keyCache.set(cacheKey, nameKey);
      }
      addToIndex(dateMap, nameKey, attempt);
      if (attempt.scenarioKey && attempt.scenarioKey !== nameKey) addToIndex(dateMap, attempt.scenarioKey, attempt);
      if (attempt.scenarioHash) {
        let hashMap = byDateHash.get(date);
        if (!hashMap) {
          hashMap = new Map();
          byDateHash.set(date, hashMap);
        }
        addToIndex(hashMap, attempt.scenarioHash, attempt);
      }
    }
    const index = { byDateKey, byDateHash, all };
    attemptIndex.set(playerId, index);
    return index;
  };

  const resolveDay = (playerId: string, dateIso: string): ResolvedTrainingDay => {
    const cacheKey = `${playerId}|${dateIso}`;
    const cached = dayCache.get(cacheKey);
    if (cached) return cached;
    const profile = profileMap.get(playerId);
    const timezone = timezoneForPlayer(workspace, profile);
    const coverage = coverageFor(playerId, timezone);
    const schedule = resolveSchedule(workspace, playerId, dateIso);
    const dayStartUtcMs = startOfDayUtcMs(dateIso, timezone);
    const dayEndUtcMs = endOfDayUtcMs(dateIso, timezone);
    const base = {
      playerId,
      date: dateIso,
      weekday: weekdayOfIso(dateIso),
      timezone,
      dayStartUtcMs,
      dayEndUtcMs,
      coverage,
    };
    const emptySummary = summarizeDayCounts([]);
    if (schedule.mode === 'no_routine') {
      const result: ResolvedTrainingDay = {
        ...base,
        mode: 'no_routine',
        state: 'NO_ROUTINE',
        routineId: null,
        routineName: null,
        routineVersionId: null,
        routineVersionNumber: null,
        results: [],
        ...emptySummary,
      };
      dayCache.set(cacheKey, result);
      return result;
    }
    const routineName = schedule.routine.name;
    const meta = {
      routineId: schedule.routine.id,
      routineName,
      routineVersionId: schedule.version.id,
      routineVersionNumber: schedule.version.version,
    };
    if (schedule.mode === 'rest') {
      const result: ResolvedTrainingDay = {
        ...base,
        ...meta,
        mode: 'rest',
        state: 'REST_DAY',
        results: [],
        ...emptySummary,
      };
      dayCache.set(cacheKey, result);
      return result;
    }
    const excusedDay = excuseSet.has(`${playerId}|${dateIso}`);
    const index = indexFor(playerId);
    const dateKeyMap = index.byDateKey.get(dateIso) ?? new Map<string, TrainingAttempt[]>();
    const dateHashMap = index.byDateHash.get(dateIso) ?? new Map<string, TrainingAttempt[]>();
    const isToday = dateIso === options.today;
    const isFuture = dateIso > options.today;
    const dayCoveredFrom = coverage.coveredFromDate !== null && dateIso >= coverage.coveredFromDate;
    const coverageBeforeResult = coverage.complete && dayCoveredFrom;

    const results: ResolvedExerciseResult[] = schedule.items.map((item): ResolvedExerciseResult => {
      const baseResult = {
        order: item.order,
        exerciseId: item.exercise.id,
        scenarioId: item.exercise.scenarioId,
        scenarioName: item.exercise.scenarioName,
        scenarioHash: item.exercise.scenarioHash ?? '',
        category: item.exercise.category,
        ...(item.slot.targetScore !== undefined ? { targetScore: item.slot.targetScore } : {}),
        ...(item.slot.targetAccuracy !== undefined ? { targetAccuracy: item.slot.targetAccuracy } : {}),
        ...(item.slot.notes || item.exercise.notes ? { notes: item.slot.notes ?? item.exercise.notes } : {}),
      };
      if (excusedDay) {
        return {
          ...baseResult,
          state: 'EXCUSED',
          explanation: { code: 'excused_by_coach' },
          official: null,
          practice: null,
          matchingAttemptCount: 0,
        };
      }
      const keyName = scenarioKeyFor(item.exercise.scenarioName, item.exercise.scenarioHash);
      const seen = new Set<string>();
      const matching: TrainingAttempt[] = [];
      const pushAll = (attempts: TrainingAttempt[] | undefined) => {
        for (const attempt of attempts ?? []) {
          if (seen.has(attempt.id)) continue;
          if (normalizeScenarioName(attempt.scenarioName) !== normalizeScenarioName(item.exercise.scenarioName)) continue;
          if (item.exercise.scenarioHash && attempt.scenarioHash !== item.exercise.scenarioHash) continue;
          seen.add(attempt.id);
          matching.push(attempt);
        }
      };
      pushAll(dateKeyMap.get(keyName));
      pushAll(dateKeyMap.get(item.exercise.scenarioId)); // defensive alias
      if (item.exercise.scenarioHash) pushAll(dateHashMap.get(item.exercise.scenarioHash));
      matching.sort((left, right) => left.challengeStartUtcMs - right.challengeStartUtcMs || left.id.localeCompare(right.id));
      const eligibleList = matching.filter(eligibleAttempt);
      const first = eligibleList[0] ?? null;
      const practice = first ? summarizeAdditionalPractice(first.score,
        eligibleList.slice(1).filter(attempt => attempt.scenarioHash === first.scenarioHash)) : null;
      if (first) {
        const confirmedFirst = coverageBeforeResult && first.confidence !== 'unverified'
          && (first.origin !== 'manual' || first.challengeStartUtcMs <= (coverage.coveredThroughMs ?? 0));
        const official: OfficialAttemptView = {
          attempt: first,
          firstAttemptConfirmed: confirmedFirst,
          firstAttemptStatus: !confirmedFirst
            ? 'unconfirmed_coverage'
            : first.confidence === 'confirmed'
              ? 'confirmed'
              : 'probable',
        };
        if (confirmedFirst) {
          return {
            ...baseResult,
            state: 'COMPLETED',
            explanation: { code: 'completed_first_attempt' },
            official,
            practice,
            matchingAttemptCount: matching.length,
          };
        }
        return {
          ...baseResult,
          state: 'UNVERIFIED',
          explanation: { code: 'unverified_coverage_before_result' },
          official,
          practice,
          matchingAttemptCount: matching.length,
        };
      }
      if (matching.some((attempt) => attempt.abandonedEvidence === true)) {
        return {
          ...baseResult,
          state: 'ABANDONED',
          explanation: { code: 'abandoned_explicit_evidence' },
          official: null,
          practice: null,
          matchingAttemptCount: matching.length,
        };
      }
      if (matching.length > 0) {
        return {
          ...baseResult,
          state: 'UNVERIFIED',
          explanation: { code: 'unverified_ineligible_attempt' },
          official: null,
          practice: null,
          matchingAttemptCount: matching.length,
        };
      }
      if (isFuture) {
        return {
          ...baseResult,
          state: 'PENDING',
          explanation: { code: 'pending_future' },
          official: null,
          practice: null,
          matchingAttemptCount: 0,
        };
      }
      if (isToday) {
        return {
          ...baseResult,
          state: 'PENDING',
          explanation: { code: 'pending_today' },
          official: null,
          practice: null,
          matchingAttemptCount: 0,
        };
      }
      if (!coverage.hasSource) {
        return {
          ...baseResult,
          state: 'UNVERIFIED',
          explanation: { code: 'unverified_no_coverage' },
          official: null,
          practice: null,
          matchingAttemptCount: 0,
        };
      }
      if (!coverage.complete) {
        return {
          ...baseResult,
          state: 'UNVERIFIED',
          explanation: { code: 'unverified_incomplete_scan', params: { rejected: coverage.rejectedFiles } },
          official: null,
          practice: null,
          matchingAttemptCount: 0,
        };
      }
      if (!dayCoveredFrom) {
        return {
          ...baseResult,
          state: 'UNVERIFIED',
          explanation: {
            code: 'unverified_before_coverage',
            params: { coverageFrom: coverage.coveredFromDate ?? '' },
          },
          official: null,
          practice: null,
          matchingAttemptCount: 0,
        };
      }
      if (coverage.coveredThroughMs === null || coverage.coveredThroughMs <= dayEndUtcMs) {
        return {
          ...baseResult,
          state: 'SYNC_PENDING',
          explanation: { code: 'sync_pending_device_late' },
          official: null,
          practice: null,
          matchingAttemptCount: 0,
        };
      }
      return {
        ...baseResult,
        state: 'MISSED',
        explanation: { code: 'missed_after_complete_coverage' },
        official: null,
        practice: null,
        matchingAttemptCount: 0,
      };
    });

    const counts = summarizeDayCounts(results);
    let state: ResolvedTrainingDay['state'];
    let mode: ResolvedTrainingDay['mode'] = 'train';
    if (excusedDay) {
      mode = 'excused';
      state = 'EXCUSED';
    } else if (counts.completed === counts.scheduled && counts.scheduled > 0) {
      state = 'COMPLETED';
    } else if (counts.completed > 0) {
      state = 'PARTIAL';
    } else {
      state = daySummaryState(counts);
    }
    if (!excusedDay) {
      // (coverage calculation already folded into results)
    }
    const resolved: ResolvedTrainingDay = {
      ...base,
      ...meta,
      mode,
      state,
      results,
      ...counts,
    };
    dayCache.set(cacheKey, resolved);
    return resolved;
  };

  const resolveRange = (playerId: string, fromDate: string, toDate: string): ResolvedTrainingDay[] =>
    dateRange(fromDate, toDate).map((date) => resolveDay(playerId, date));

  return {
    workspace,
    options,
    resolveDay,
    resolveRange,
    attemptsForPlayer: (playerId) => indexFor(playerId).all,
    coverageForPlayer: (playerId) => {
      const profile = profileMap.get(playerId);
      return coverageFor(playerId, timezoneForPlayer(workspace, profile));
    },
  };
}

/** Earliest date that matters for a player's history (assignment start, attempt, today). */
export function historyStartDate(workspace: MechanicalWorkspace, playerId: string, timezone: string): string | null {
  const candidates: string[] = [];
  for (const assignment of workspace.assignments) {
    if (assignment.playerId === playerId) candidates.push(assignment.startDate);
  }
  for (const attempt of workspace.attempts) {
    if (attempt.playerId === playerId) candidates.push(dateInTimezone(attempt.challengeStartUtcMs, timezone));
  }
  if (candidates.length === 0) return null;
  return candidates.sort()[0] ?? null;
}

/** Latest date with data or assignment start for default calendar windows. */
export function latestActivityDate(workspace: MechanicalWorkspace, playerId: string, timezone: string): string | null {
  const candidates: string[] = [];
  for (const attempt of workspace.attempts) {
    if (attempt.playerId === playerId) candidates.push(dateInTimezone(attempt.challengeStartUtcMs, timezone));
  }
  for (const assignment of workspace.assignments) {
    if (assignment.playerId === playerId && assignment.endDate) candidates.push(assignment.endDate);
  }
  if (candidates.length === 0) return null;
  return candidates.sort()[candidates.length - 1] ?? null;
}
