/**
 * Playlist export/import.
 *
 * Compatibility notes inherited with the parser:
 * - KovaaK's writes PlaylistInProgress.json with this observed shape:
 *   { playlistName, playlistId, authorSteamId, authorName,
 *     scenarioList:[{scenario_name, play_Count}], description,
 *     hasOfflineScenarios, hasEdited, shareCode, version, updated, isPrivate }
 *   The tests here use synthetic examples only.
 * - The vendor FAQ documents Share Codes and manual Local Playlists, but no
 *   documented file-import menu was found. Therefore the file AimTracker
 *   generates uses its own explicit format `aimtracker-playlist`; it does not
 *   pretend to be a KovaaK's file. Importing accepts both our own format and
 *   the observed KovaaK's playlist JSON (for example PlaylistInProgress.json).
 *   Whether KovaaK's itself accepts a generated file remains UNVERIFIED and is
 *   not claimed by the UI.
 */
import {
  MECHANICAL_WEEKDAYS,
  mechanicalId,
  normalizeScenarioName,
  scenarioKeyFor,
  stableHash,
  type MechanicalCategory,
  type MechanicalWeekday,
  type RoutineExercise,
  type RoutineVersion,
  type TrainingRoutine,
  type TrainingScenario,
} from './mechanicalTraining.ts';

export const AIMTRACKER_PLAYLIST_FORMAT = 'aimtracker-playlist';
export const AIMTRACKER_PLAYLIST_VERSION = 1;

export interface PlaylistScenarioEntry {
  order: number;
  scenarioName: string;
  scenarioHash?: string;
  category?: string;
  playCount: number;
  notes?: string;
}

export interface AimTrackerPlaylist {
  format: typeof AIMTRACKER_PLAYLIST_FORMAT;
  version: typeof AIMTRACKER_PLAYLIST_VERSION;
  name: string;
  description?: string;
  playerName?: string;
  routineId?: string;
  routineName?: string;
  routineVersion?: number;
  routineVersionId?: string;
  effectiveFrom?: string;
  effectiveTo?: string | null;
  weekday?: MechanicalWeekday;
  timezone?: string;
  generatedAtMs: number;
  playlistVersion: string;
  scenarios: PlaylistScenarioEntry[];
}

export type PlaylistParseFormat = 'aimtracker' | 'kovaaks-observed';

export type PlaylistParseResult =
  | { ok: true; playlist: AimTrackerPlaylist; sourceFormat: PlaylistParseFormat }
  | { ok: false; error: 'invalid-json' | 'unsupported-format' | 'empty-playlist' | 'invalid-scenario' | 'too-many-scenarios' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cleanName = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function sanitizePlaylistFilename(name: string): string {
  const clean = name
    .normalize('NFKD')
    .replace(/[^\w.\- ]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 90);
  return clean || 'playlist';
}

export function buildPlaylistFromRoutine(
  routine: TrainingRoutine,
  version: RoutineVersion,
  day: MechanicalWeekday,
  options: { playerName?: string; defaultPlayCount?: number; nowMs: number; playlistName?: string; description?: string } = { nowMs: Date.now() },
): { ok: true; playlist: AimTrackerPlaylist } | { ok: false; error: 'no-exercises' } {
  const plan = version.days[day];
  if (!plan || plan.mode !== 'train' || plan.slots.length === 0) return { ok: false, error: 'no-exercises' };
  const exerciseMap = new Map(version.exercises.map((exercise) => [exercise.id, exercise]));
  const defaultPlayCount = Math.max(1, Math.min(99, Math.round(options.defaultPlayCount ?? 1)));
  const scenarios: PlaylistScenarioEntry[] = [];
  for (const slot of [...plan.slots].sort((left, right) => left.order - right.order)) {
    const exercise = exerciseMap.get(slot.exerciseId);
    if (!exercise) continue;
    scenarios.push({
      order: scenarios.length + 1,
      scenarioName: exercise.scenarioName,
      ...(exercise.scenarioHash ? { scenarioHash: exercise.scenarioHash } : {}),
      category: exercise.category,
      playCount: Math.max(1, Math.min(99, Math.round(slot.repetitions ?? defaultPlayCount))),
      ...(slot.notes || exercise.notes ? { notes: slot.notes ?? exercise.notes } : {}),
    });
  }
  if (scenarios.length === 0) return { ok: false, error: 'no-exercises' };
  const playlistVersion = `${version.id}-${stableHash(JSON.stringify(scenarios.map((entry) => [entry.scenarioName, entry.scenarioHash ?? '', entry.playCount]))).slice(0, 10)}`;
  const baseName = options.playlistName?.trim() || routine.name;
  return {
    ok: true,
    playlist: {
      format: AIMTRACKER_PLAYLIST_FORMAT,
      version: AIMTRACKER_PLAYLIST_VERSION,
      name: baseName,
      ...(options.description || routine.description || version.notes
        ? { description: options.description || routine.description || version.notes }
        : {}),
      ...(options.playerName ? { playerName: options.playerName } : {}),
      routineId: routine.id,
      routineName: routine.name,
      routineVersion: version.version,
      routineVersionId: version.id,
      effectiveFrom: version.effectiveFrom,
      effectiveTo: version.effectiveTo,
      weekday: day,
      timezone: version.timezone,
      generatedAtMs: options.nowMs,
      playlistVersion,
      scenarios,
    },
  };
}

export function playlistFilename(playlist: AimTrackerPlaylist): string {
  const who = playlist.playerName ? `${playlist.playerName}-` : '';
  const version = playlist.routineVersion ? `-v${playlist.routineVersion}` : '';
  const day = playlist.weekday ? `-${playlist.weekday}` : '';
  return `${sanitizePlaylistFilename(`AimTracker-${who}${playlist.name}${version}${day}`)}.json`;
}

export function serializePlaylist(playlist: AimTrackerPlaylist): string {
  return `${JSON.stringify(playlist, null, 2)}\n`;
}

export function playlistCopyList(playlist: AimTrackerPlaylist): string {
  return playlist.scenarios
    .slice()
    .sort((left, right) => left.order - right.order)
    .map((entry) => (entry.playCount > 1 ? `${entry.scenarioName} ×${entry.playCount}` : entry.scenarioName))
    .join('\n');
}

export function parsePlaylistText(text: string): PlaylistParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'invalid-json' };
  }
  if (Array.isArray(parsed)) {
    const scenarios = parseScenarioArray(parsed);
    if (!scenarios.ok) return scenarios;
    const list = scenarios.scenarios;
    return {
      ok: true,
      sourceFormat: 'kovaaks-observed',
      playlist: {
        format: AIMTRACKER_PLAYLIST_FORMAT,
        version: AIMTRACKER_PLAYLIST_VERSION,
        name: 'Playlist importada',
        generatedAtMs: Date.now(),
        playlistVersion: `import-${stableHash(JSON.stringify(list.map((item) => item.scenarioName))).slice(0, 10)}`,
        scenarios: list,
      },
    };
  }
  if (!isRecord(parsed)) return { ok: false, error: 'unsupported-format' };

  // Native AimTracker format.
  if (parsed.format === AIMTRACKER_PLAYLIST_FORMAT) {
    if (parsed.version !== AIMTRACKER_PLAYLIST_VERSION) return { ok: false, error: 'unsupported-format' };
    if (!Array.isArray(parsed.scenarios)) return { ok: false, error: 'unsupported-format' };
    const scenarios: PlaylistScenarioEntry[] = [];
    for (const [index, raw] of parsed.scenarios.slice(0, 501).entries()) {
      if (!isRecord(raw)) return { ok: false, error: 'invalid-scenario' };
      const scenarioName = cleanName(raw.scenarioName);
      if (!scenarioName) return { ok: false, error: 'invalid-scenario' };
      const playCountRaw = typeof raw.playCount === 'number' ? raw.playCount : 1;
      const playCount = Number.isFinite(playCountRaw) ? Math.min(99, Math.max(1, Math.round(playCountRaw))) : 1;
      const orderRaw = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : index + 1;
      scenarios.push({
        order: orderRaw,
        scenarioName,
        ...(typeof raw.scenarioHash === 'string' && raw.scenarioHash.trim() ? { scenarioHash: raw.scenarioHash.trim() } : {}),
        ...(typeof raw.category === 'string' && raw.category.trim() ? { category: raw.category.trim() } : {}),
        playCount,
        ...(typeof raw.notes === 'string' && raw.notes.trim() ? { notes: raw.notes.trim() } : {}),
      });
    }
    if (scenarios.length === 0) return { ok: false, error: 'empty-playlist' };
    if (scenarios.length > 500) return { ok: false, error: 'too-many-scenarios' };
    scenarios.sort((left, right) => left.order - right.order);
    return {
      ok: true,
      sourceFormat: 'aimtracker',
      playlist: {
        format: AIMTRACKER_PLAYLIST_FORMAT,
        version: AIMTRACKER_PLAYLIST_VERSION,
        name: cleanName(parsed.name) || 'Playlist importada',
        ...(typeof parsed.description === 'string' && parsed.description ? { description: parsed.description } : {}),
        ...(typeof parsed.playerName === 'string' && parsed.playerName ? { playerName: parsed.playerName } : {}),
        ...(typeof parsed.routineId === 'string' ? { routineId: parsed.routineId } : {}),
        ...(typeof parsed.routineName === 'string' ? { routineName: parsed.routineName } : {}),
        ...(typeof parsed.routineVersion === 'number' ? { routineVersion: parsed.routineVersion } : {}),
        ...(typeof parsed.routineVersionId === 'string' ? { routineVersionId: parsed.routineVersionId } : {}),
        ...(typeof parsed.effectiveFrom === 'string' ? { effectiveFrom: parsed.effectiveFrom } : {}),
        ...(typeof parsed.effectiveTo === 'string' || parsed.effectiveTo === null ? { effectiveTo: parsed.effectiveTo as string | null } : {}),
        ...(typeof parsed.weekday === 'string' && (MECHANICAL_WEEKDAYS as readonly string[]).includes(parsed.weekday)
          ? { weekday: parsed.weekday as MechanicalWeekday }
          : {}),
        ...(typeof parsed.timezone === 'string' ? { timezone: parsed.timezone } : {}),
        generatedAtMs: typeof parsed.generatedAtMs === 'number' ? parsed.generatedAtMs : Date.now(),
        playlistVersion: typeof parsed.playlistVersion === 'string' ? parsed.playlistVersion : `import-${stableHash(JSON.stringify(scenarios)).slice(0, 10)}`,
        scenarios,
      },
    };
  }

  // Observed KovaaK's playlist data shape (PlaylistInProgress.json).
  if (Array.isArray(parsed.scenarioList) || typeof parsed.playlistName === 'string') {
    const listRaw = Array.isArray(parsed.scenarioList) ? parsed.scenarioList : [];
    const scenarios = listRaw.map((raw, index): PlaylistScenarioEntry | null => {
      if (!isRecord(raw)) return null;
      const scenarioName = cleanName(raw.scenario_name ?? raw.scenarioName);
      if (!scenarioName) return null;
      const countRaw = raw.play_Count ?? raw.playCount ?? 1;
      const playCount = typeof countRaw === 'number' && Number.isFinite(countRaw) ? Math.min(99, Math.max(1, Math.round(countRaw))) : 1;
      return { order: index + 1, scenarioName, playCount };
    });
    if (scenarios.some((entry) => entry === null)) return { ok: false, error: 'invalid-scenario' };
    if (scenarios.length === 0) return { ok: false, error: 'empty-playlist' };
    if (scenarios.length > 500) return { ok: false, error: 'too-many-scenarios' };
    const entries = scenarios as PlaylistScenarioEntry[];
    return {
      ok: true,
      sourceFormat: 'kovaaks-observed',
      playlist: {
        format: AIMTRACKER_PLAYLIST_FORMAT,
        version: AIMTRACKER_PLAYLIST_VERSION,
        name: cleanName(parsed.playlistName) || 'Playlist de KovaaK\'s',
        ...(typeof parsed.description === 'string' && parsed.description.trim() ? { description: parsed.description.trim() } : {}),
        generatedAtMs: Date.now(),
        playlistVersion: `kovaaks-${stableHash(JSON.stringify(entries.map((entry) => entry.scenarioName))).slice(0, 10)}`,
        scenarios: entries,
      },
    };
  }
  return { ok: false, error: 'unsupported-format' };
}

function parseScenarioArray(raw: unknown[]): { ok: true; scenarios: PlaylistScenarioEntry[] } | { ok: false; error: 'invalid-scenario' | 'empty-playlist' | 'too-many-scenarios' } {
  if (raw.length === 0) return { ok: false, error: 'empty-playlist' };
  if (raw.length > 500) return { ok: false, error: 'too-many-scenarios' };
  const scenarios: PlaylistScenarioEntry[] = [];
  for (const [index, item] of raw.entries()) {
    if (typeof item === 'string' && item.trim()) {
      scenarios.push({ order: index + 1, scenarioName: item.trim(), playCount: 1 });
    } else if (isRecord(item)) {
      const name = cleanName(item.scenarioName ?? item.scenario_name ?? item.name);
      if (!name) return { ok: false, error: 'invalid-scenario' };
      const countRaw = item.playCount ?? item.play_Count ?? 1;
      const playCount = typeof countRaw === 'number' && Number.isFinite(countRaw) ? Math.min(99, Math.max(1, Math.round(countRaw))) : 1;
      scenarios.push({ order: index + 1, scenarioName: name, playCount });
    } else {
      return { ok: false, error: 'invalid-scenario' };
    }
  }
  return { ok: true, scenarios };
}

export interface PlaylistImportIssue {
  code: 'duplicate' | 'missing' | 'ambiguous' | 'invalid';
  scenarioName: string;
  index: number;
  message: string;
}

export interface ResolvedPlaylistScenario {
  order: number;
  scenarioId: string;
  scenarioName: string;
  scenarioHash: string;
  category: MechanicalCategory;
  playCount: number;
  notes?: string;
}

export interface PlaylistResolution {
  resolved: ResolvedPlaylistScenario[];
  scenarios: TrainingScenario[];
  createdScenarios: TrainingScenario[];
  issues: PlaylistImportIssue[];
  duplicateCount: number;
  missingCount: number;
  ambiguousCount: number;
}

/**
 * Resolve playlist entries against the local catalog using exact normalized
 * names (never fuzzy/partial names). Missing entries can be created as manual
 * scenarios; ambiguous entries are reported and skipped.
 */
export function resolvePlaylistScenarios(
  playlist: AimTrackerPlaylist,
  catalog: TrainingScenario[],
  options: { createMissing?: boolean; nowIso?: string; categoryForNew?: MechanicalCategory } = {},
): PlaylistResolution {
  const nowIso = options.nowIso ?? new Date().toISOString();
  let nextCatalog = [...catalog];
  const createdScenarios: TrainingScenario[] = [];
  const resolved: ResolvedPlaylistScenario[] = [];
  const issues: PlaylistImportIssue[] = [];
  const seen = new Set<string>();
  let duplicateCount = 0;
  let missingCount = 0;
  let ambiguousCount = 0;
  const ordered = [...playlist.scenarios].sort((left, right) => left.order - right.order);
  for (const [index, entry] of ordered.entries()) {
    const normalized = normalizeScenarioName(entry.scenarioName);
    if (!normalized) {
      issues.push({ code: 'invalid', scenarioName: entry.scenarioName, index, message: 'Nombre de escenario vacío.' });
      continue;
    }
    if (seen.has(normalized)) {
      duplicateCount += 1;
      issues.push({
        code: 'duplicate',
        scenarioName: entry.scenarioName,
        index,
        message: 'Escenario repetido en la playlist; se conserva la primera aparición.',
      });
      continue;
    }
    const nameCandidates = nextCatalog.filter((scenario) => normalizeScenarioName(scenario.name) === normalized);
    let candidates = nameCandidates;
    if (entry.scenarioHash) {
      const hashMatches = nameCandidates.filter((scenario) => scenario.scenarioHash === entry.scenarioHash);
      candidates = hashMatches;
    }
    if (candidates.length > 1) {
      ambiguousCount += 1;
      issues.push({
        code: 'ambiguous',
        scenarioName: entry.scenarioName,
        index,
        message: 'Hay varios escenarios del catálogo con el mismo nombre; usa el hash o renómbralos antes de importar.',
      });
      continue;
    }
    let scenario = candidates[0];
    if (!scenario) {
      missingCount += 1;
      if (!options.createMissing) {
        issues.push({
          code: 'missing',
          scenarioName: entry.scenarioName,
          index,
          message: 'El escenario no existe en el catálogo local.',
        });
        continue;
      }
      const scenarioKey = scenarioKeyFor(entry.scenarioName, entry.scenarioHash ?? null);
      const category = options.categoryForNew ?? 'Other';
      const created: TrainingScenario = {
        id: mechanicalId('sc', JSON.stringify([normalized, entry.scenarioHash ?? '', 'playlist'])),
        name: entry.scenarioName,
        category,
        scenarioKey,
        ...(entry.scenarioHash ? { scenarioHash: entry.scenarioHash } : {}),
        source: 'playlist',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      nextCatalog = [...nextCatalog, created];
      createdScenarios.push(created);
      scenario = created;
    }
    seen.add(normalized);
    resolved.push({
      order: resolved.length + 1,
      scenarioId: scenario.id,
      scenarioName: entry.scenarioName,
      scenarioHash: scenario.scenarioHash ?? entry.scenarioHash ?? '',
      category: scenario.category,
      playCount: Math.max(1, Math.min(99, Math.round(entry.playCount || 1))),
      ...(entry.notes ? { notes: entry.notes } : {}),
    });
  }
  return {
    resolved,
    scenarios: nextCatalog,
    createdScenarios,
    issues,
    duplicateCount,
    missingCount,
    ambiguousCount,
  };
}

export function routineExercisesFromPlaylist(
  resolution: PlaylistResolution,
  targetRoutineId: string,
  effectiveFrom: string,
): { exercises: RoutineExercise[]; targets: Record<string, { repetitions: number }> } {
  void effectiveFrom;
  const exercises: RoutineExercise[] = [];
  const targets: Record<string, { repetitions: number }> = {};
  for (const item of resolution.resolved) {
    const exerciseId = mechanicalId('rex', `${targetRoutineId}|${item.order}|${item.scenarioId}`);
    exercises.push({
      id: exerciseId,
      scenarioId: item.scenarioId,
      scenarioName: item.scenarioName,
      ...(item.scenarioHash ? { scenarioHash: item.scenarioHash } : {}),
      category: item.category,
      ...(item.notes ? { notes: item.notes } : {}),
    });
    targets[exerciseId] = { repetitions: item.playCount };
  }
  return { exercises, targets };
}
