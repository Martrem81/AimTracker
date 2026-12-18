import { useMemo, useState, type FormEvent } from 'react';
import { mechanicalTrainingCopy } from './mechanicalTrainingCopy';
import {
  MECHANICAL_CATEGORIES,
  dateInTimezone,
  mechanicalId,
  normalizeScenarioName,
  scenarioRevisionKey,
  scenarioKeyFor,
  teamTimezoneOf,
  type MechanicalCategory,
  type MechanicalWorkspace,
  type TrainingScenario,
} from '../domain/mechanicalTraining.ts';

type Widen<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T extends object ? { [K in keyof T]: Widen<T[K]> } : T;
type Copy = Widen<(typeof mechanicalTrainingCopy)['es']>;
type NoticeKind = 'ok' | 'error' | 'info';

export interface MechanicalCatalogPanelProps {
  language: 'es' | 'en';
  workspace: MechanicalWorkspace;
  onChange: (patch: Partial<MechanicalWorkspace>) => void;
  onNotice: (kind: NoticeKind, text: string) => void;
  nowMs: number;
}

export default function MechanicalCatalogPanel({ language, workspace, onChange, onNotice, nowMs }: MechanicalCatalogPanelProps) {
  const c = mechanicalTrainingCopy[language] as Copy;
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | MechanicalCategory>('all');
  const [usageFilter, setUsageFilter] = useState<'all' | 'favorites' | 'used' | 'inRoutine' | 'unused'>('all');
  const [limit, setLimit] = useState(50);
  const [selectedId, setSelectedId] = useState<string>('');
  const [draftCategory, setDraftCategory] = useState<MechanicalCategory>('Other');
  const [draftFavorite, setDraftFavorite] = useState(false);
  const [draftNotes, setDraftNotes] = useState('');
  const [newName, setNewName] = useState('');
  const [newHash, setNewHash] = useState('');
  const [newCategory, setNewCategory] = useState<MechanicalCategory>('Other');
  const [newNotes, setNewNotes] = useState('');

  const teamTimezone = teamTimezoneOf(workspace);
  const selected = workspace.scenarios.find((scenario) => scenario.id === selectedId) ?? null;

  const usage = useMemo(() => {
    const attemptByKey = new Map<string, { count: number; best: number; firstDate: string; lastDate: string }>();
    for (const attempt of workspace.attempts) {
      const key = scenarioRevisionKey(attempt.scenarioName, attempt.scenarioHash);
      const date = dateInTimezone(attempt.challengeStartUtcMs, teamTimezone);
      const bucket = attemptByKey.get(key);
      if (!bucket) {
        attemptByKey.set(key, { count: 1, best: attempt.score, firstDate: date, lastDate: date });
      } else {
        bucket.count += 1;
        if (attempt.score > bucket.best) bucket.best = attempt.score;
        if (date < bucket.firstDate) bucket.firstDate = date;
        if (date > bucket.lastDate) bucket.lastDate = date;
      }
    }
    const routinesByScenario = new Map<string, number>();
    const scenarioById = new Map(workspace.scenarios.map((scenario) => [scenario.id, scenario]));
    for (const routine of workspace.routines) {
      if (routine.status !== 'active') continue;
      const version = routine.versions[routine.versions.length - 1];
      if (!version) continue;
      const seen = new Set<string>();
      for (const exercise of version.exercises) {
        const scenario = scenarioById.get(exercise.scenarioId);
        const key = scenario ? scenario.id : exercise.scenarioId;
        if (seen.has(key)) continue;
        seen.add(key);
        routinesByScenario.set(key, (routinesByScenario.get(key) ?? 0) + 1);
      }
    }
    const normalizedCount = new Map<string, number>();
    for (const scenario of workspace.scenarios) {
      const norm = normalizeScenarioName(scenario.name);
      normalizedCount.set(norm, (normalizedCount.get(norm) ?? 0) + 1);
    }
    return { attemptByKey, routinesByScenario, normalizedCount };
  }, [workspace.attempts, workspace.routines, workspace.scenarios, teamTimezone]);

  const filtered = useMemo(() => {
    const tokens = normalizeScenarioName(search);
    const rows = workspace.scenarios
      .map((scenario) => {
        const key = scenarioRevisionKey(scenario.name, scenario.scenarioHash);
        const attempt = usage.attemptByKey.get(key);
        const routineCount = usage.routinesByScenario.get(scenario.id) ?? 0;
        return { scenario, attempt, routineCount };
      })
      .filter(({ scenario, attempt, routineCount }) => {
        if (tokens && !normalizeScenarioName(scenario.name).includes(tokens) && !(scenario.notes ?? '').toLowerCase().includes(tokens)) return false;
        if (categoryFilter !== 'all' && scenario.category !== categoryFilter) return false;
        if (usageFilter === 'favorites' && !scenario.favorite) return false;
        if (usageFilter === 'used' && !attempt) return false;
        if (usageFilter === 'inRoutine' && routineCount === 0) return false;
        if (usageFilter === 'unused' && (attempt || routineCount > 0)) return false;
        return true;
      })
      .sort((left, right) => {
        if (Boolean(left.scenario.favorite) !== Boolean(right.scenario.favorite)) return left.scenario.favorite ? -1 : 1;
        return left.scenario.name.localeCompare(right.scenario.name);
      });
    return rows;
  }, [workspace.scenarios, search, categoryFilter, usageFilter, usage]);

  const selectScenario = (scenario: TrainingScenario) => {
    setSelectedId(scenario.id);
    setDraftCategory(scenario.category);
    setDraftFavorite(Boolean(scenario.favorite));
    setDraftNotes(scenario.notes ?? '');
  };

  const saveSelected = () => {
    if (!selected) return;
    const updated: TrainingScenario = {
      ...selected,
      category: draftCategory,
      favorite: draftFavorite,
      notes: draftNotes.trim() || undefined,
      updatedAt: new Date(nowMs).toISOString(),
    };
    onChange({ scenarios: workspace.scenarios.map((scenario) => (scenario.id === selected.id ? updated : scenario)) });
    onNotice('ok', c.catalogSaved);
  };

  const toggleFavorite = (scenario: TrainingScenario) => {
    onChange({
      scenarios: workspace.scenarios.map((row) =>
        row.id === scenario.id ? { ...row, favorite: !row.favorite, updatedAt: new Date(nowMs).toISOString() } : row,
      ),
    });
  };

  const createScenario = (event: FormEvent) => {
    event.preventDefault();
    const name = newName.trim();
    if (!name) {
      onNotice('error', c.catalogNameRequired);
      return;
    }
    const normalized = normalizeScenarioName(name);
    if (workspace.scenarios.some((scenario) => normalizeScenarioName(scenario.name) === normalized)) {
      onNotice('error', c.catalogExists);
      return;
    }
    const hash = newHash.trim();
    const scenarioKey = scenarioKeyFor(name, hash || null);
    const nowIso = new Date(nowMs).toISOString();
    const created: TrainingScenario = {
      id: mechanicalId('sc', `${scenarioKey}|manual|${nowMs}`),
      name,
      category: newCategory,
      scenarioKey,
      ...(hash ? { scenarioHash: hash } : {}),
      ...(newNotes.trim() ? { notes: newNotes.trim() } : {}),
      source: 'manual',
      favorite: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    onChange({ scenarios: [...workspace.scenarios, created] });
    setNewName('');
    setNewHash('');
    setNewNotes('');
    onNotice('ok', c.catalogCreated);
    selectScenario(created);
  };

  const selectedAttempt = selected
    ? usage.attemptByKey.get(scenarioRevisionKey(selected.name, selected.scenarioHash))
    : undefined;

  return (
    <section className="mech-card" data-testid="mech-catalog-panel">
      <header className="mech-card-head">
        <div>
          <h3>{c.catalogTitle}</h3>
          <p>{c.catalogSubtitle}</p>
        </div>
        <div className="mech-card-actions">
          <span className="mech-muted mech-small">{filtered.length} {c.catalogResultCount}</span>
        </div>
      </header>
      <div className="mech-toolbar">
        <label className="mech-field mech-field-inline">
          <span>{c.catalogSearch}</span>
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder={c.scenarioSearchPlaceholder} data-testid="mech-catalog-search" />
        </label>
        <label className="mech-field mech-field-inline">
          <span>{c.catalogFilterCategory}</span>
          <select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value as 'all' | MechanicalCategory)} data-testid="mech-catalog-category">
            <option value="all">{c.catalogFilterAll}</option>
            {MECHANICAL_CATEGORIES.map((category) => (
              <option key={category} value={category}>{category}</option>
            ))}
          </select>
        </label>
        <label className="mech-field mech-field-inline">
          <span>{c.catalogFilterUsage}</span>
          <select value={usageFilter} onChange={(event) => setUsageFilter(event.target.value as typeof usageFilter)} data-testid="mech-catalog-usage">
            <option value="all">{c.catalogUsageAll}</option>
            <option value="favorites">{c.catalogUsageFavorites}</option>
            <option value="used">{c.catalogUsageUsed}</option>
            <option value="inRoutine">{c.catalogUsageInRoutine}</option>
            <option value="unused">{c.catalogUsageUnused}</option>
          </select>
        </label>
      </div>

      <div className="mech-table-wrap">
        <table className="mech-table mech-table-compact">
          <thead>
            <tr>
              <th>{c.catalogFavorite}</th>
              <th>{c.scenario}</th>
              <th>{c.category}</th>
              <th>{c.catalogUsageAttempts}</th>
              <th>{c.catalogUsageRoutines}</th>
              <th>{c.catalogHash}</th>
              <th>{c.actions}</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr><td colSpan={7} className="mech-muted">{c.catalogEmpty}</td></tr>
            ) : null}
            {filtered.slice(0, limit).map(({ scenario, attempt, routineCount }) => {
              const ambiguous = (usage.normalizedCount.get(normalizeScenarioName(scenario.name)) ?? 0) > 1;
              return (
                <tr key={scenario.id} data-testid={`mech-catalog-row-${scenario.id}`} className={selectedId === scenario.id ? 'mech-row-selected' : ''}>
                  <td>
                    <button
                      type="button"
                      className="mech-icon-btn"
                      onClick={() => toggleFavorite(scenario)}
                      aria-label={scenario.favorite ? c.catalogFavoriteOff : c.catalogFavoriteOn}
                      title={scenario.favorite ? c.catalogFavoriteOff : c.catalogFavoriteOn}
                    >
                      {scenario.favorite ? '★' : '☆'}
                    </button>
                  </td>
                  <td>
                    <strong>{scenario.name}</strong>
                    {ambiguous ? <span className="mech-inline-warning" title={c.catalogAmbiguous}>⚠ {c.catalogAmbiguous}</span> : null}
                    {scenario.notes ? <span className="mech-muted mech-small mech-block">{scenario.notes.slice(0, 90)}</span> : null}
                  </td>
                  <td><span className="mech-tag">{scenario.category}</span></td>
                  <td>{attempt ? `${attempt.count} ${c.catalogUsageAttempts}` : <span className="mech-muted">{c.catalogNoHistory}</span>}</td>
                  <td>{routineCount}</td>
                  <td className="mech-small mech-muted" title={scenario.scenarioHash ?? ''}>{scenario.scenarioHash ? `${scenario.scenarioHash.slice(0, 10)}…` : '—'}</td>
                  <td>
                    <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => selectScenario(scenario)} data-testid={`mech-catalog-select-${scenario.id}`}>
                      {c.catalogSelect}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {filtered.length > limit ? (
        <div className="mech-inline-actions">
          <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => setLimit(limit + 100)}>
            {c.catalogShowMore} ({filtered.length - limit})
          </button>
        </div>
      ) : null}

      {selected ? (
        <div className="mech-catalog-detail" data-testid="mech-catalog-detail">
          <h4>{c.catalogDetailTitle} · {selected.name}</h4>
          <div className="mech-form-grid">
            <label className="mech-field">
              <span>{c.catalogFilterCategory}</span>
              <select value={draftCategory} onChange={(event) => setDraftCategory(event.target.value as MechanicalCategory)}>
                {MECHANICAL_CATEGORIES.map((category) => (
                  <option key={category} value={category}>{category}</option>
                ))}
              </select>
            </label>
            <label className="mech-check">
              <input type="checkbox" checked={draftFavorite} onChange={(event) => setDraftFavorite(event.target.checked)} />
              <span>{c.catalogFavorite}</span>
            </label>
            <div className="mech-field">
              <span>{c.catalogHash}</span>
              <span className="mech-small">{selected.scenarioHash || '—'}</span>
            </div>
            <div className="mech-field">
              <span>{c.catalogSource}</span>
              <span className="mech-small">{selected.source || '—'}</span>
            </div>
            <label className="mech-field mech-field-wide">
              <span>{c.catalogNotes}</span>
              <textarea rows={2} value={draftNotes} onChange={(event) => setDraftNotes(event.target.value)} />
            </label>
          </div>
          <p className="mech-small mech-muted">
            {c.catalogUsageAttempts}: {selectedAttempt ? selectedAttempt.count : 0}
            {selectedAttempt ? ` (${selectedAttempt.firstDate} → ${selectedAttempt.lastDate}; best ${selectedAttempt.best})` : ''}
            {' · '}{c.catalogUsageRoutines}: {usage.routinesByScenario.get(selected.id) ?? 0}
          </p>
          <div className="mech-inline-actions">
            <button type="button" className="btn btn-primary mech-btn-sm" onClick={saveSelected} data-testid="mech-catalog-save">{c.catalogSave}</button>
            <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => setSelectedId('')}>{c.close}</button>
          </div>
        </div>
      ) : null}

      <form className="mech-new-scenario" onSubmit={createScenario} data-testid="mech-catalog-create-form">
        <h4>{c.catalogNewTitle}</h4>
        <div className="mech-form-grid">
          <label className="mech-field">
            <span>{c.catalogNewName}</span>
            <input value={newName} onChange={(event) => setNewName(event.target.value)} data-testid="mech-catalog-new-name" />
          </label>
          <label className="mech-field">
            <span>{c.catalogNewHash}</span>
            <input value={newHash} onChange={(event) => setNewHash(event.target.value)} />
          </label>
          <label className="mech-field">
            <span>{c.catalogNewCategory}</span>
            <select value={newCategory} onChange={(event) => setNewCategory(event.target.value as MechanicalCategory)} data-testid="mech-catalog-new-category">
              {MECHANICAL_CATEGORIES.map((category) => (
                <option key={category} value={category}>{category}</option>
              ))}
            </select>
          </label>
          <label className="mech-field mech-field-wide">
            <span>{c.catalogNewNotes}</span>
            <input value={newNotes} onChange={(event) => setNewNotes(event.target.value)} />
          </label>
        </div>
        <div className="mech-inline-actions">
          <button type="submit" className="btn btn-secondary mech-btn-sm" data-testid="mech-catalog-create-submit">{c.catalogCreate}</button>
        </div>
      </form>
    </section>
  );
}
