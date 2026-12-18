import { useMemo, useState, type ChangeEvent } from 'react';
import { mechanicalTrainingCopy } from './mechanicalTrainingCopy';
import {
  MECHANICAL_WEEKDAYS,
  MECHANICAL_WEEKDAY_LABELS,
  addRoutineVersion,
  assignRoutineToPlayer,
  createRoutineWithVersion,
  latestRoutineVersion,
  mechanicalId,
  timezoneForPlayer,
  weekdayOfIso,
  type MechanicalAuditEvent,
  type MechanicalWeekday,
  type MechanicalWorkspace,
} from '../domain/mechanicalTraining.ts';
import {
  buildPlaylistFromRoutine,
  parsePlaylistText,
  playlistCopyList,
  playlistFilename,
  resolvePlaylistScenarios,
  routineExercisesFromPlaylist,
  serializePlaylist,
  type PlaylistParseResult,
} from '../domain/mechanicalPlaylists.ts';
import { downloadArtifact } from './artifactDownload.ts';

type Widen<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T extends object ? { [K in keyof T]: Widen<T[K]> } : T;
type Copy = Widen<(typeof mechanicalTrainingCopy)['es']>;
type NoticeKind = 'ok' | 'error' | 'info';

export interface MechanicalPlaylistPanelProps {
  language: 'es' | 'en';
  workspace: MechanicalWorkspace;
  today: string;
  nowMs: number;
  onChange: (patch: Partial<MechanicalWorkspace>) => void;
  onNotice: (kind: NoticeKind, text: string) => void;
}

const restDays = (): Partial<Record<MechanicalWeekday, string[]>> => ({});

export default function MechanicalPlaylistPanel({ language, workspace, today, nowMs, onChange, onNotice }: MechanicalPlaylistPanelProps) {
  const c = mechanicalTrainingCopy[language] as Copy;
  const activeRoutines = workspace.routines.filter((routine) => routine.status === 'active');
  const defaultRoutine = activeRoutines.find((routine) => !routine.isTemplate) ?? activeRoutines[0] ?? null;
  const [exportRoutineId, setExportRoutineId] = useState(defaultRoutine?.id ?? '');
  const effectiveExportRoutine = workspace.routines.find((routine) => routine.id === exportRoutineId && routine.status === 'active') ?? defaultRoutine;
  const [exportDay, setExportDay] = useState<MechanicalWeekday>(() => {
    const todayDay = weekdayOfIso(today);
    const version = defaultRoutine ? latestRoutineVersion(defaultRoutine) : null;
    if (version?.days[todayDay]?.mode === 'train') return todayDay;
    return MECHANICAL_WEEKDAYS.find((day) => version?.days[day]?.mode === 'train') ?? todayDay;
  });
  const [exportPlayCount, setExportPlayCount] = useState('1');
  const [importFileName, setImportFileName] = useState('');
  const [parsedImport, setParsedImport] = useState<PlaylistParseResult | null>(null);
  const [targetMode, setTargetMode] = useState<'new' | 'version'>('new');
  const [importPlayerId, setImportPlayerId] = useState(workspace.profiles.find((profile) => profile.active)?.id ?? workspace.profiles[0]?.id ?? '');
  const [importRoutineId, setImportRoutineId] = useState('');
  const [importName, setImportName] = useState('');
  const [importFromDate, setImportFromDate] = useState(today);
  const [importCreateMissing, setImportCreateMissing] = useState(true);
  const [importError, setImportError] = useState('');

  const addAudit = (type: MechanicalAuditEvent['type'], summary: string, details: MechanicalAuditEvent['details'], playerId?: string | null): MechanicalAuditEvent[] => [
    ...workspace.audit,
    {
      id: mechanicalId('aud', `${type}|${nowMs}|${workspace.audit.length}|${summary}`),
      at: new Date(nowMs).toISOString(),
      atMs: nowMs,
      actor: 'coach',
      type,
      ...(playerId !== undefined ? { playerId } : {}),
      entityType: 'playlist',
      entityId: mechanicalId('pl', `${summary}|${nowMs}`),
      summary,
      ...(details ? { details } : {}),
    },
  ];

  const buildExport = () => {
    if (!effectiveExportRoutine) return null;
    const version = latestRoutineVersion(effectiveExportRoutine);
    if (!version) return null;
    const owner = workspace.profiles.find((profile) => profile.id === effectiveExportRoutine.ownerPlayerId);
    return buildPlaylistFromRoutine(effectiveExportRoutine, version, exportDay, {
      playerName: owner?.player,
      defaultPlayCount: Number(exportPlayCount) || 1,
      nowMs,
      description: effectiveExportRoutine.description,
    });
  };

  const handleDownload = () => {
    const built = buildExport();
    if (!built || !built.ok) {
      onNotice('error', c.playlistNoExercises);
      return;
    }
    const playlist = built.playlist;
    downloadArtifact({ name: playlistFilename(playlist), mime: 'application/json', content: serializePlaylist(playlist) });
    const audit = addAudit(
      'playlist-exported',
      language === 'es' ? `Playlist exportada: ${playlist.name} (${playlist.scenarios.length} escenarios)` : `Playlist exported: ${playlist.name} (${playlist.scenarios.length} scenarios)`,
      {
        routineId: playlist.routineId ?? null,
        routineVersion: playlist.routineVersion ?? null,
        weekday: playlist.weekday ?? null,
        playlistVersion: playlist.playlistVersion,
        scenarioCount: playlist.scenarios.length,
      },
      effectiveExportRoutine?.ownerPlayerId ?? null,
    );
    onChange({ audit });
    onNotice('ok', c.playlistExported);
  };

  const handleCopy = async () => {
    const built = buildExport();
    if (!built || !built.ok) {
      onNotice('error', c.playlistNoExercises);
      return;
    }
    const text = playlistCopyList(built.playlist);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('clipboard unavailable');
      }
      onNotice('ok', c.playlistCopied);
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        onNotice('ok', c.playlistCopied);
      } catch {
        onNotice('error', c.playlistCopyUnavailable);
      }
    }
  };

  const importPlaylist = parsedImport && parsedImport.ok ? parsedImport.playlist : null;
  const resolution = useMemo(() => {
    if (!importPlaylist) return null;
    return resolvePlaylistScenarios(importPlaylist, workspace.scenarios, {
      createMissing: importCreateMissing,
      nowIso: new Date(nowMs).toISOString(),
      categoryForNew: 'Other',
    });
  }, [importPlaylist, workspace.scenarios, importCreateMissing, nowMs]);

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    setImportError('');
    if (!file) {
      setParsedImport(null);
      setImportFileName('');
      return;
    }
    setImportFileName(file.name);
    try {
      const text = await file.text();
      const parsed = parsePlaylistText(text);
      setParsedImport(parsed);
      if (parsed.ok) {
        setImportName(parsed.playlist.name);
        if (targetMode === 'version') {
          const match = workspace.routines.find((routine) => routine.status === 'active' && routine.name.toLowerCase().includes(parsed.playlist.name.toLowerCase()));
          if (match) setImportRoutineId(match.id);
        }
      } else {
        setImportError(c.playlistParseError);
      }
    } catch {
      setParsedImport(null);
      setImportError(c.playlistParseError);
    }
  };

  const handleImport = () => {
    setImportError('');
    if (!parsedImport || !parsedImport.ok || !resolution || resolution.resolved.length === 0) {
      setImportError(c.playlistImportEmpty);
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(importFromDate) || importFromDate < today) {
      setImportError(c.playlistImportErrorDate);
      return;
    }
    const nowIso = new Date(nowMs).toISOString();
    const scenarioCatalog = resolution.scenarios;
    const perDay = (exercises: Array<{ id: string }>): Partial<Record<MechanicalWeekday, string[]>> => {
      const days = restDays();
      for (const day of MECHANICAL_WEEKDAYS) days[day] = exercises.map((exercise) => exercise.id);
      return days;
    };
    if (targetMode === 'version') {
      const routine = workspace.routines.find((row) => row.id === importRoutineId && row.status === 'active');
      if (!routine) {
        setImportError(c.playlistImportErrorOwner);
        return;
      }
      const owner = workspace.profiles.find((profile) => profile.id === routine.ownerPlayerId);
      const timezone = timezoneForPlayer(workspace, owner);
      const { exercises, targets } = routineExercisesFromPlaylist(resolution, routine.id, importFromDate);
      const versioned = addRoutineVersion(
        routine,
        {
          name: importName.trim() || routine.name,
          timezone,
          exercises,
          days: perDay(exercises),
          targets,
          effectiveFrom: importFromDate,
          notes: parsedImport.playlist.description || routine.description,
          nowIso,
        },
        today,
      );
      if (!versioned.ok || !versioned.routine) {
        setImportError(versioned.error === 'effective_from_before_today' ? c.playlistImportErrorDate : c.playlistParseError);
        return;
      }
      let audit = addAudit(
        'playlist-imported',
        language === 'es' ? `Playlist importada: ${parsedImport.playlist.name} (${resolution.resolved.length} escenarios)` : `Playlist imported: ${parsedImport.playlist.name} (${resolution.resolved.length} scenarios)`,
        {
          routineId: routine.id,
          sourceFormat: parsedImport.sourceFormat,
          scenarioCount: resolution.resolved.length,
          duplicateCount: resolution.duplicateCount,
          missingCount: resolution.missingCount,
          ambiguousCount: resolution.ambiguousCount,
          createdScenarios: resolution.createdScenarios.length,
          file: importFileName,
        },
        routine.ownerPlayerId,
      );
      audit = [
        ...audit,
        {
          id: mechanicalId('aud', `replaylist-version|${routine.id}|${nowMs}`),
          at: nowIso,
          atMs: nowMs,
          actor: 'coach',
          type: 'routine-versioned',
          playerId: routine.ownerPlayerId,
          entityType: 'routine',
          entityId: routine.id,
          summary: language === 'es' ? `Nueva versión desde playlist: ${versioned.routine.name}` : `New version from playlist: ${versioned.routine.name}`,
          details: { effectiveFrom: importFromDate, previousVersions: routine.versions.length },
        },
      ];
      onChange({
        routines: workspace.routines.map((row) => (row.id === routine.id ? versioned.routine! : row)),
        scenarios: scenarioCatalog,
        audit,
      });
      onNotice('ok', c.playlistImported);
      setParsedImport(null);
      setImportFileName('');
      return;
    }
    const player = workspace.profiles.find((profile) => profile.id === importPlayerId);
    if (!player) {
      setImportError(c.playlistImportErrorOwner);
      return;
    }
    const timezone = timezoneForPlayer(workspace, player);
    const name = importName.trim() || parsedImport.playlist.name;
    const routineId = mechanicalId('rt', `${name}|${player.id}|${parsedImport.playlist.playlistVersion}|${nowMs}`);
    const { exercises, targets } = routineExercisesFromPlaylist(resolution, routineId, importFromDate);
    const created = createRoutineWithVersion({
      routineId,
      name,
      ownerPlayerId: player.id,
      isTemplate: false,
      timezone,
      exercises,
      days: perDay(exercises),
      targets,
      effectiveFrom: importFromDate,
      notes: parsedImport.playlist.description || undefined,
      nowIso,
    });
    if (!created.ok || !created.routine) {
      setImportError(created.error === 'invalid_effective_to' ? c.playlistImportErrorDate : c.playlistParseError);
      return;
    }
    let assignments = workspace.assignments;
    let assignmentFailed = false;
    let audit = addAudit(
      'playlist-imported',
      language === 'es' ? `Playlist importada: ${parsedImport.playlist.name} (${resolution.resolved.length} escenarios)` : `Playlist imported: ${parsedImport.playlist.name} (${resolution.resolved.length} scenarios)`,
      {
        routineId: created.routine.id,
        sourceFormat: parsedImport.sourceFormat,
        scenarioCount: resolution.resolved.length,
        duplicateCount: resolution.duplicateCount,
        missingCount: resolution.missingCount,
        ambiguousCount: resolution.ambiguousCount,
        createdScenarios: resolution.createdScenarios.length,
        file: importFileName,
      },
      player.id,
    );
    audit = [
      ...audit,
      {
        id: mechanicalId('aud', `playlist-routine|${created.routine.id}|${nowMs}`),
        at: nowIso,
        atMs: nowMs,
        actor: 'coach',
        type: 'routine-created',
        playerId: player.id,
        entityType: 'routine',
        entityId: created.routine.id,
        summary: language === 'es' ? `Rutina creada desde playlist: ${created.routine.name}` : `Routine created from playlist: ${created.routine.name}`,
        details: { exercises: created.routine.versions[0]?.exercises.length ?? 0, effectiveFrom: importFromDate },
      },
    ];
    const assigned = assignRoutineToPlayer(workspace.assignments, {
      id: mechanicalId('as', `${player.id}|${created.routine.id}`),
      playerId: player.id,
      routineId: created.routine.id,
      startDate: importFromDate,
      routineExists: true,
      createdAt: nowIso,
    });
    if (assigned.ok && assigned.assignments) {
      assignments = assigned.assignments;
      audit = [
        ...audit,
        {
          id: mechanicalId('aud', `playlist-assign|${created.routine.id}|${nowMs}`),
          at: nowIso,
          atMs: nowMs,
          actor: 'coach',
          type: 'assignment-changed',
          playerId: player.id,
          entityType: 'routine',
          entityId: created.routine.id,
          summary: language === 'es' ? `Rutina de playlist asignada a ${player.player}` : `Playlist routine assigned to ${player.player}`,
          details: { startDate: importFromDate },
        },
      ];
    } else {
      assignmentFailed = true;
    }
    onChange({
      routines: [...workspace.routines, created.routine],
      scenarios: scenarioCatalog,
      assignments,
      audit,
    });
    onNotice('ok', assignmentFailed ? `${c.playlistImported} ${c.playlistImportErrorOverlap}` : c.playlistImported);
    setParsedImport(null);
    setImportFileName('');
  };

  const issueLabel = (code: string): string => {
    if (code === 'duplicate') return c.playlistIssueDuplicate;
    if (code === 'missing') return c.playlistIssueMissing;
    if (code === 'ambiguous') return c.playlistIssueAmbiguous;
    return c.playlistIssueInvalid;
  };

  return (
    <section className="mech-card" data-testid="mech-playlist-panel">
      <header className="mech-card-head">
        <div>
          <h3>{c.playlistTitle}</h3>
          <p>{c.playlistSubtitle}</p>
        </div>
      </header>
      <div className="mech-two-columns">
        <div className="mech-playlist-column">
          <h4>{c.playlistExportTitle}</h4>
          <div className="mech-form-grid">
            <label className="mech-field">
              <span>{c.playlistExportRoutine}</span>
              <select value={effectiveExportRoutine?.id ?? ''} onChange={(event) => setExportRoutineId(event.target.value)} data-testid="mech-playlist-export-routine">
                <option value="">{c.playlistRoutineSelectPlaceholder}</option>
                {activeRoutines.map((routine) => (
                  <option key={routine.id} value={routine.id}>{routine.name}{routine.isTemplate ? ` (${c.templateBadge})` : ''}</option>
                ))}
              </select>
            </label>
            <label className="mech-field">
              <span>{c.playlistExportDay}</span>
              <select value={exportDay} onChange={(event) => setExportDay(event.target.value as MechanicalWeekday)} data-testid="mech-playlist-export-day">
                {MECHANICAL_WEEKDAYS.map((day) => (
                  <option key={day} value={day}>{MECHANICAL_WEEKDAY_LABELS[day][language]}</option>
                ))}
              </select>
            </label>
            <label className="mech-field">
              <span>{c.playlistExportRepetitions}</span>
              <input type="number" min={1} max={99} value={exportPlayCount} onChange={(event) => setExportPlayCount(event.target.value)} data-testid="mech-playlist-export-count" />
            </label>
          </div>
          <div className="mech-inline-actions">
            <button type="button" className="btn btn-primary mech-btn-sm" onClick={handleDownload} data-testid="mech-playlist-download">{c.playlistDownload}</button>
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => void handleCopy()} data-testid="mech-playlist-copy">{c.playlistCopy}</button>
          </div>
          <p className="mech-small mech-muted">{c.playlistFileHelp}</p>
        </div>
        <div className="mech-playlist-column">
          <h4>{c.playlistImportTitle}</h4>
          <label className="mech-field">
            <span>{c.playlistChooseFile}</span>
            <input type="file" accept=".json,application/json" onChange={(event) => void handleFile(event)} data-testid="mech-playlist-file" />
          </label>
          {parsedImport && !parsedImport.ok ? (
            <p className="mech-inline-error" role="alert">{c.playlistParseError}</p>
          ) : null}
          {parsedImport && parsedImport.ok && resolution ? (
            <div className="mech-playlist-preview" data-testid="mech-playlist-preview">
              <p className="mech-small">
                <strong>{c.playlistPreview}:</strong> {parsedImport.playlist.name}
                {' · '}{parsedImport.sourceFormat === 'aimtracker' ? c.playlistSourceNative : c.playlistSourceKovaaks}
                {' · '}{resolution.resolved.length}/{parsedImport.playlist.scenarios.length} {c.playlistScenarioCount}
              </p>
              {resolution.issues.length > 0 ? (
                <ul className="mech-compact-list">
                  {resolution.issues.slice(0, 8).map((issue, index) => (
                    <li key={`${issue.code}-${issue.index}-${index}`}>
                      <span className="mech-tag">{issueLabel(issue.code)}</span>
                      <span>{issue.scenarioName}</span>
                      <span className="mech-muted mech-small">{c.playlistProblems[issue.code]}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {resolution.createdScenarios.length > 0 ? (
                <p className="mech-small mech-muted">{c.playlistCreatedMissing}: {resolution.createdScenarios.map((scenario) => scenario.name).join(', ')}</p>
              ) : null}
              {resolution.resolved.length > 0 && parsedImport.sourceFormat === 'aimtracker' ? (
                <p className="mech-small mech-muted">{resolution.resolved.map((item, index) => `${index + 1}. ${item.scenarioName}${item.playCount > 1 ? ` ×${item.playCount}` : ''}`).join(' · ')}</p>
              ) : null}
            </div>
          ) : null}
          {parsedImport && parsedImport.ok ? (
            <>
              <div className="mech-form-grid">
                <label className="mech-field">
                  <span>{c.playlistImportTarget}</span>
                  <select value={targetMode} onChange={(event) => setTargetMode(event.target.value as 'new' | 'version')} data-testid="mech-playlist-target-mode">
                    <option value="new">{c.playlistImportTargetNew}</option>
                    <option value="version">{c.playlistImportTargetVersion}</option>
                  </select>
                </label>
                {targetMode === 'new' ? (
                  <label className="mech-field">
                    <span>{c.playlistImportPlayer}</span>
                    <select value={importPlayerId} onChange={(event) => setImportPlayerId(event.target.value)} data-testid="mech-playlist-player">
                      <option value="">{c.selectRoster}</option>
                      {workspace.profiles.map((profile) => (
                        <option key={profile.id} value={profile.id}>{profile.player}</option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label className="mech-field">
                    <span>{c.playlistImportTargetVersion}</span>
                    <select value={importRoutineId} onChange={(event) => setImportRoutineId(event.target.value)} data-testid="mech-playlist-existing-routine">
                      <option value="">{c.playlistRoutineSelectPlaceholder}</option>
                      {activeRoutines.map((routine) => (
                        <option key={routine.id} value={routine.id}>{routine.name}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="mech-field">
                  <span>{c.playlistImportName}</span>
                  <input value={importName} onChange={(event) => setImportName(event.target.value)} data-testid="mech-playlist-name" />
                </label>
                <label className="mech-field">
                  <span>{c.playlistImportFromDate}</span>
                  <input type="date" value={importFromDate} onChange={(event) => setImportFromDate(event.target.value)} data-testid="mech-playlist-from" />
                </label>
                <label className="mech-check mech-field-wide">
                  <input type="checkbox" checked={importCreateMissing} onChange={(event) => setImportCreateMissing(event.target.checked)} data-testid="mech-playlist-create-missing" />
                  <span>{c.playlistImportCreateMissing}</span>
                </label>
              </div>
              {importError ? <p className="mech-inline-error" role="alert" data-testid="mech-playlist-error">{importError}</p> : null}
              <div className="mech-inline-actions">
                <button type="button" className="btn btn-primary mech-btn-sm" onClick={handleImport} data-testid="mech-playlist-import">{c.playlistImportButton}</button>
              </div>
            </>
          ) : null}
          {importFileName && !parsedImport ? <p className="mech-small mech-muted">{importFileName}</p> : null}
        </div>
      </div>
    </section>
  );
}
