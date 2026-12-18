import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MECHANICAL_WEEKDAYS,
  createRoutineWithVersion,
  routineExerciseFromScenario,
  scenarioKeyFor,
  type TrainingScenario,
} from './mechanicalTraining.ts';
import {
  buildPlaylistFromRoutine,
  parsePlaylistText,
  playlistCopyList,
  playlistFilename,
  resolvePlaylistScenarios,
  routineExercisesFromPlaylist,
  serializePlaylist,
} from './mechanicalPlaylists.ts';

const scenario = (name: string, hash = ''): TrainingScenario => ({
  id: `sc-${scenarioKeyFor(name, hash || null)}`,
  name,
  category: 'Precision',
  scenarioKey: scenarioKeyFor(name, hash || null),
  ...(hash ? { scenarioHash: hash } : {}),
  source: 'manual',
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
});

function makeRoutine() {
  const scenarios = [scenario('Alpha'), scenario('Beta'), scenario('Gamma')];
  const exercises = scenarios.map((item) => routineExerciseFromScenario(item, {}));
  const days = Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, exercises.map((exercise) => exercise.id)]));
  const created = createRoutineWithVersion({
    routineId: 'rt-list',
    name: 'Rutina de lista',
    ownerPlayerId: 'p-a',
    isTemplate: false,
    timezone: 'America/Mexico_City',
    exercises,
    days,
    targets: { [exercises[1].id]: { repetitions: 3 } },
    effectiveFrom: '2026-07-01',
    notes: 'Notas de rutina',
    nowIso: '2026-07-01T00:00:00.000Z',
  });
  assert.equal(created.ok, true);
  return created.routine!;
}

test('export routine to playlist keeps day order, repetitions and version metadata', () => {
  const routine = makeRoutine();
  const version = routine.versions[0];
  const built = buildPlaylistFromRoutine(routine, version, 'mon', {
    playerName: 'Ana / Test',
    defaultPlayCount: 1,
    nowMs: Date.parse('2026-07-02T12:00:00Z'),
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const playlist = built.playlist;
  assert.equal(playlist.format, 'aimtracker-playlist');
  assert.equal(playlist.version, 1);
  assert.deepEqual(playlist.scenarios.map((entry) => entry.scenarioName), ['Alpha', 'Beta', 'Gamma']);
  assert.deepEqual(playlist.scenarios.map((entry) => entry.playCount), [1, 3, 1]);
  assert.equal(playlist.routineVersion, 1);
  assert.equal(playlist.weekday, 'mon');
  assert.ok(playlist.playlistVersion.startsWith('rt-list_v1-'));
  assert.equal(playlistFilename(playlist), 'AimTracker-Ana-Test-Rutina-de-lista-v1-mon.json');
  assert.equal(playlistCopyList(playlist), 'Alpha\nBeta ×3\nGamma');
  // A rest day or empty day has nothing to export.
  const rest = buildPlaylistFromRoutine(routine, version, 'mon', { nowMs: 1 });
  assert.equal(rest.ok, true);
});

test('rest day returns no-exercises instead of an empty playlist', () => {
  const exercises = [routineExerciseFromScenario(scenario('Only'), {})];
  const created = createRoutineWithVersion({
    routineId: 'rt-rest',
    name: 'Descanso',
    ownerPlayerId: 'p-a',
    isTemplate: false,
    timezone: 'America/Mexico_City',
    exercises,
    days: { mon: [exercises[0].id] },
    effectiveFrom: '2026-07-01',
    nowIso: '2026-07-01T00:00:00.000Z',
  });
  assert.equal(created.ok, true);
  const built = buildPlaylistFromRoutine(created.routine!, created.routine!.versions[0], 'sun', { nowMs: 1 });
  assert.deepEqual(built, { ok: false, error: 'no-exercises' });
});

test('native playlist serializes and parses back with the same scenarios', () => {
  const routine = makeRoutine();
  const built = buildPlaylistFromRoutine(routine, routine.versions[0], 'tue', { playerName: 'Ana', nowMs: 123 });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const parsed = parsePlaylistText(serializePlaylist(built.playlist));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.sourceFormat, 'aimtracker');
  assert.equal(parsed.playlist.name, built.playlist.name);
  assert.deepEqual(parsed.playlist.scenarios.map((entry) => [entry.scenarioName, entry.playCount]), [['Alpha', 1], ['Beta', 3], ['Gamma', 1]]);
});

test('observed KovaaK\'s playlist JSON (PlaylistInProgress shape) parses with order and play counts', () => {
  const raw = {
    playlistName: 'Rutina observada',
    playlistId: 496003,
    authorSteamId: '0000',
    authorName: 'Coach',
    scenarioList: [
      { scenario_name: 'Scenario B', play_Count: 2 },
      { scenario_name: 'Scenario A', play_Count: 1 },
    ],
    description: 'Descripción',
    hasOfflineScenarios: false,
    hasEdited: false,
    shareCode: 'KovaaKsTest',
    version: 31,
    updated: 1790865106,
    isPrivate: false,
  };
  const parsed = parsePlaylistText(JSON.stringify(raw));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.sourceFormat, 'kovaaks-observed');
  assert.equal(parsed.playlist.name, 'Rutina observada');
  assert.deepEqual(parsed.playlist.scenarios.map((entry) => entry.scenarioName), ['Scenario B', 'Scenario A']);
  assert.deepEqual(parsed.playlist.scenarios.map((entry) => entry.playCount), [2, 1]);
  // Plain array variants are accepted too.
  const plain = parsePlaylistText(JSON.stringify(['One', 'Two']));
  assert.equal(plain.ok, true);
  // Invalid payloads are rejected with a stable code.
  assert.deepEqual(parsePlaylistText('{bad'), { ok: false, error: 'invalid-json' });
  assert.equal(parsePlaylistText('{}').ok, false);
  assert.equal(parsePlaylistText(JSON.stringify({ format: 'aimtracker-playlist', version: 1, scenarios: [] })).ok, false);
  assert.equal(parsePlaylistText(JSON.stringify({ format: 'aimtracker-playlist', version: 2, scenarios: [] })).ok, false);
});

test('import resolver matches exact normalized names only, detects duplicates, missing, ambiguous and creates missing when allowed', () => {
  const parsed = parsePlaylistText(JSON.stringify({
    playlistName: 'Import test',
    scenarioList: [
      { scenario_name: 'Scenario 1', play_Count: 1 },
      { scenario_name: 'scenario 1', play_Count: 2 },
      { scenario_name: 'Scenario 10', play_Count: 4 },
      { scenario_name: 'Scenario 2', play_Count: 1 },
      { scenario_name: 'Duplicated name', play_Count: 1 },
      { scenario_name: 'Unknown', play_Count: 3 },
    ],
  }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const catalog: TrainingScenario[] = [
    scenario('Scenario 1', 'h1'),
    scenario('Scenario 2'),
    scenario('Duplicated name', 'ha'),
    scenario('Duplicated name', 'hb'),
  ];
  const withoutMissing = resolvePlaylistScenarios(parsed.playlist, catalog, { createMissing: false, nowIso: '2026-07-01T00:00:00.000Z' });
  assert.deepEqual(withoutMissing.resolved.map((item) => item.scenarioName), ['Scenario 1', 'Scenario 2']);
  assert.equal(withoutMissing.duplicateCount, 1);
  assert.equal(withoutMissing.missingCount, 2); // Scenario 10 and Unknown
  assert.equal(withoutMissing.ambiguousCount, 1);
  assert.deepEqual(
    withoutMissing.issues.map((issue) => issue.code).sort(),
    ['ambiguous', 'duplicate', 'missing', 'missing'],
  );
  // "Scenario 10" is NOT matched to "Scenario 1" just because the string starts with it.
  assert.ok(withoutMissing.issues.some((issue) => issue.scenarioName === 'Scenario 10' && issue.code === 'missing'));
  const withMissing = resolvePlaylistScenarios(parsed.playlist, catalog, { createMissing: true, nowIso: '2026-07-01T00:00:00.000Z' });
  assert.deepEqual(withMissing.resolved.map((item) => [item.scenarioName, item.playCount]), [
    ['Scenario 1', 1], ['Scenario 10', 4], ['Scenario 2', 1], ['Unknown', 3],
  ]);
  assert.equal(withMissing.createdScenarios.length, 2);
  assert.equal(withMissing.createdScenarios[0].source, 'playlist');
  assert.equal(withMissing.createdScenarios[0].category, 'Other');
  // Hash disambiguates two scenarios with the same name when the playlist carries it.
  const hashed = parsePlaylistText(JSON.stringify({
    format: 'aimtracker-playlist', version: 1, name: 'Hash', generatedAtMs: 1,
    scenarios: [{ order: 1, scenarioName: 'Duplicated name', scenarioHash: 'hb', playCount: 1 }],
  }));
  assert.equal(hashed.ok, true);
  if (hashed.ok) {
    const resolvedHash = resolvePlaylistScenarios(hashed.playlist, catalog, { createMissing: false });
    assert.equal(resolvedHash.ambiguousCount, 0);
    assert.equal(resolvedHash.resolved[0].scenarioId, 'sc-duplicated-name');
    assert.equal(resolvedHash.resolved[0].scenarioHash, 'hb');
  }
});

test('imported playlist builds a routine with repetitions and can be exported back preserving order', () => {
  const parsed = parsePlaylistText(JSON.stringify({
    playlistName: 'Sesión importada',
    scenarioList: [
      { scenario_name: 'Alpha', play_Count: 2 },
      { scenario_name: 'Beta', play_Count: 1 },
    ],
  }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const catalog = [scenario('Alpha'), scenario('Beta')];
  const resolution = resolvePlaylistScenarios(parsed.playlist, catalog, { createMissing: false });
  const { exercises, targets } = routineExercisesFromPlaylist(resolution, 'rt-import', '2026-07-02');
  assert.equal(exercises.length, 2);
  assert.equal(targets[exercises[0].id].repetitions, 2);
  const days = Object.fromEntries(MECHANICAL_WEEKDAYS.map((day) => [day, exercises.map((exercise) => exercise.id)]));
  const created = createRoutineWithVersion({
    routineId: 'rt-import',
    name: 'Sesión importada',
    ownerPlayerId: 'p-a',
    isTemplate: false,
    timezone: 'America/Mexico_City',
    exercises,
    days,
    targets,
    effectiveFrom: '2026-07-02',
    nowIso: '2026-07-02T00:00:00.000Z',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const exported = buildPlaylistFromRoutine(created.routine!, created.routine!.versions[0], 'mon', { nowMs: 10 });
  assert.equal(exported.ok, true);
  if (exported.ok) {
    assert.deepEqual(exported.playlist.scenarios.map((entry) => [entry.scenarioName, entry.playCount]), [['Alpha', 2], ['Beta', 1]]);
  }
});
