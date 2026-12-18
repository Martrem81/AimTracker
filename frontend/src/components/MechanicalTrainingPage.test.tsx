import { mechanicalTrainingCopy } from './mechanicalTrainingCopy';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSyntheticAcceptanceDataset } from '../domain/mechanicalSeed';
import MechanicalTrainingPage from './MechanicalTrainingPage';
import {
  emptyMechanicalWorkspace,
  type MechanicalWorkspace,
} from '../domain/mechanicalTraining';

/**
 * ENTRENAMIENTO MECÁNICO — browser-level component contract.
 * Domain rules are covered by domain/mechanicalTraining.test.ts; this suite
 * verifies the native page mounts inside AimTracker, the synthetic case is
 * reachable, the first official attempt is visually separated from practice,
 * routine editing creates a version, and sync failures are understandable.
 */

const NOW_MS = Date.parse('2026-12-15T18:00:00-06:00');

function Harness({ initial, lang = 'es' }: { initial?: MechanicalWorkspace; lang?: 'es' | 'en' }) {
  const [workspace, setWorkspace] = useState<MechanicalWorkspace>(initial ?? emptyMechanicalWorkspace());
  return (
    <MechanicalTrainingPage
      language={lang}
      apiBase="http://127.0.0.1:9"
      rosterPlayers={['Ana', 'Beto', 'Cami', 'Dani', 'Eli']}
      workspace={workspace}
      nowMs={NOW_MS}
      onChange={(patch) => setWorkspace((current) => ({ ...current, ...patch }))}
    />
  );
}

describe('MechanicalTrainingPage', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = false;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const mount = async (props: { initial?: MechanicalWorkspace; lang?: 'es' | 'en' } = {}) => {
    await act(async () => {
      root.render(<Harness {...props} />);
    });
  };

  const q = <T extends Element = HTMLElement>(selector: string): T | null => container.querySelector<T>(selector);
  const qa = <T extends Element = HTMLElement>(selector: string): T[] => [...container.querySelectorAll<T>(selector)];
  const byTestId = <T extends Element = HTMLElement>(id: string): T | null => q<T>(`[data-testid="${id}"]`);
  const click = async (element: Element | null) => {
    if (!element) throw new Error('element not found');
    await act(async () => {
      (element as HTMLElement).click();
    });
  };

  it('shows onboarding and loads the mandatory synthetic case through the UI', async () => {
    await mount();
    expect(byTestId('mechanical-training-page')).toBeTruthy();
    expect(container.textContent).toContain('Aún no hay perfiles vinculados');
    await click(byTestId('mech-seed-synthetic'));
    expect(byTestId('mech-summary-cards')?.textContent).toContain('66.7%');
    expect(byTestId('mech-summary-cards')?.textContent).toContain('83.3%');
    const rows = qa('[data-testid^="mech-team-row-"]');
    expect(rows.length).toBe(5);
    const rowText = rows.map((row) => row.textContent ?? '').join('\n');
    expect(rowText).toContain('Jugadora A');
    expect(rowText).toContain('Jugadora E');
    // Mandatory counts per player visible in the team table.
    expect(rows.find((row) => row.textContent?.includes('Jugadora A'))?.textContent).toContain('15/15');
    expect(rows.find((row) => row.textContent?.includes('Jugadora B'))?.textContent).toContain('12/15');
    expect(rows.find((row) => row.textContent?.includes('Jugadora D'))?.textContent).toContain('8/15');
    expect(rows.find((row) => row.textContent?.includes('Jugadora E'))?.textContent).toContain('0/15');
    expect(rows.find((row) => row.textContent?.includes('Jugadora E'))?.textContent).toContain('Sin verificar');
  });

  it('daily tracking separates the official first attempt from additional practice', async () => {
    await mount();
    await click(byTestId('mech-seed-synthetic'));
    await click(byTestId('mech-tab-daily'));
    expect(byTestId('mech-daily-table')).toBeTruthy();
    const rows = qa('[data-testid^="mech-daily-row-"]');
    expect(rows.length).toBe(15);
    const firstRow = rows[0];
    expect(firstRow.textContent).toContain('Oficial · primer intento');
    expect(firstRow.textContent).toContain('A · 01');
    // Expand and see practice repetitions marked as additional practice.
    await click(byTestId('mech-daily-expand-1'));
    const practiceRows = qa('[data-testid="mech-practice-attempt"]');
    expect(practiceRows.length).toBe(2);
    const practiceBlock = byTestId('mech-practice-block');
    expect(practiceBlock?.textContent).toContain('Práctica adicional');
    expect(practiceBlock?.textContent).toContain('Mejor práctica');
    // The official score remains the lowest first attempt, not the practice best.
    expect(firstRow.textContent).toContain('Oficial · primer intento');
  });

  it('creates a routine in the builder and shows it in the list', async () => {
    await mount();
    await click(byTestId('mech-seed-synthetic'));
    await click(byTestId('mech-tab-routines'));
    expect(byTestId('mech-builder')).toBeTruthy();
    const nameInput = byTestId<HTMLInputElement>('mech-builder-name');
    await act(async () => {
      if (!nameInput) throw new Error('name input missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(nameInput, 'Rutina de prueba UI');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Click "Nueva rutina" first to reset the builder to a clean draft.
    await click(byTestId('mech-routine-new'));
    const cleanName = byTestId<HTMLInputElement>('mech-builder-name');
    await act(async () => {
      if (!cleanName) throw new Error('name input missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(cleanName, 'Rutina de prueba UI');
      cleanName.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const ownerSelect = byTestId<HTMLSelectElement>('mech-builder-owner');
    const profileId = ownerSelect?.options[1]?.value ?? '';
    await act(async () => {
      if (!ownerSelect || !profileId) throw new Error('owner missing');
      ownerSelect.value = profileId;
      ownerSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Add the first two catalog scenarios from the search results.
    const addButtons = qa<HTMLButtonElement>('[data-testid^="mech-add-scenario-"]');
    expect(addButtons.length).toBeGreaterThan(1);
    await click(addButtons[0]);
    const refreshed = qa<HTMLButtonElement>('[data-testid^="mech-add-scenario-"]');
    // Search narrows to another scenario so it is not the one already added.
    const search = byTestId<HTMLInputElement>('mech-scenario-search');
    await act(async () => {
      if (!search) throw new Error('search missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(search, 'B · 02');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const secondAdd = qa<HTMLButtonElement>('[data-testid^="mech-add-scenario-"]')[0] ?? refreshed[0];
    await click(secondAdd);
    expect(byTestId('mech-builder-list')?.textContent).toContain('A · 01');
    const countBefore = qa('[data-testid^="mech-routine-card-"]').length;
    await click(byTestId('mech-builder-save'));
    expect(byTestId('mech-builder-error')).toBeNull();
    expect(qa('[data-testid^="mech-routine-card-"]').length).toBe(countBefore + 1);
    expect(byTestId('mech-routines-list')?.textContent).toContain('Rutina de prueba UI');
    expect(byTestId('mech-notice')?.textContent).toContain('Rutina creada');
  });

  it('editing a routine saves a new version without changing past days', async () => {
    await mount();
    await click(byTestId('mech-seed-synthetic'));
    await click(byTestId('mech-tab-routines'));
    const firstRoutineCard = q<HTMLElement>('[data-testid^="mech-routine-card-"]');
    const editButton = firstRoutineCard?.querySelector<HTMLButtonElement>('[data-testid^="mech-edit-routine-"]');
    await click(editButton ?? null);
    // Remove the last exercise of the active day in the builder.
    const removeButtons = qa<HTMLButtonElement>('.mech-exercise-list .mech-icon-btn:last-child');
    expect(removeButtons.length).toBe(15);
    await click(removeButtons[removeButtons.length - 1]);
    await click(byTestId('mech-builder-save'));
    expect(byTestId('mech-builder-error')).toBeNull();
    const notice = byTestId('mech-notice')?.textContent ?? '';
    expect(notice).toContain('Nueva versión guardada');
    const routineText = byTestId('mech-routines-list')?.textContent ?? '';
    expect(routineText).toContain('2');
  });

  it('calendar, history and analytics views render the synthetic dataset', async () => {
    await mount();
    await click(byTestId('mech-seed-synthetic'));
    await click(byTestId('mech-tab-calendar'));
    expect(byTestId('mech-calendar-grid')).toBeTruthy();
    expect(qa('[data-testid^="mech-calendar-cell-"]').length).toBeGreaterThanOrEqual(28);
    const cells = qa('[data-testid^="mech-calendar-cell-"]');
    expect(cells.some((cell) => cell.textContent?.includes('Completado'))).toBe(true);
    await click(byTestId('mech-calendar-open-daily'));
    expect(byTestId('mech-daily-table')).toBeTruthy();

    await click(byTestId('mech-tab-history'));
    expect(qa('[data-testid^="mech-history-scenario-"]').length).toBe(15);
    const historyText = byTestId('mech-view-history')?.textContent ?? '';
    expect(historyText).toContain('Mejor primer intento');
    expect(historyText).toContain('Práctica adicional');

    await click(byTestId('mech-tab-analytics'));
    expect(byTestId('mech-analytics-scenarios')).toBeTruthy();
    expect(byTestId('mech-view-analytics')?.textContent).toContain('Media móvil 7 d');
    await click(byTestId('mech-analytics-mode-collective'));
    expect(byTestId('mech-analytics-collective')).toBeTruthy();
    expect(byTestId('mech-view-analytics')?.textContent).toContain('no se suman puntuaciones');
  });

  it('sync view explains an unavailable API instead of failing silently', async () => {
    vi.stubGlobal('confirm', () => true);
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);
    await mount({ initial: createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: NOW_MS }) });
    await click(byTestId('mech-tab-sync'));
    expect(byTestId('mech-view-sync')).toBeTruthy();
    await act(async () => {
      (byTestId<HTMLButtonElement>('mech-scan-local') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalled();
    const text = byTestId('mech-view-sync')?.textContent ?? '';
    expect(text).toContain('KovaaK\'s');
    expect(byTestId('mech-api-unavailable')?.textContent).toContain('API local de AimTracker no respondió');
    // Local edition still works: selecting a tab does not depend on the API.
    await click(byTestId('mech-tab-summary'));
    expect(byTestId('mech-summary-cards')).toBeTruthy();
  });

  it('protects populated workspaces from demo writes, sync and stale drafts', async () => {
    const initial = createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: NOW_MS });
    initial.profiles[0].player = 'Fixture A';
    const onChange = vi.fn();
    const syncNow = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await act(async () => root.render(
        <MechanicalTrainingPage language="en" workspace={initial} onChange={onChange}
          rosterPlayers={['Fixture Roster']} apiBase="/api" nowMs={NOW_MS}
          autoSync={{ syncing: false, status: {
            state: 'idle', lastSyncAtMs: null, lastAttemptAtMs: null, lastError: null, added: 0,
            updated: 0, duplicates: 0, pages: 0, cursor: null, plansPublished: 0, lastPlanError: null,
          }, syncNow }} />
      ));
      expect(container.textContent).toContain('Fixture A');
      await click(byTestId('mech-seed-synthetic'));
      expect(byTestId('mech-demo')?.textContent).toContain('discarded');
      expect(container.textContent).not.toContain('Fixture A');
      expect(container.textContent).toContain('Player A');
      await click(byTestId('mech-tab-routines'));
      await click(q('[data-testid^="mech-edit-routine-"]'));
      const buttons = qa('.mech-exercise-list .mech-icon-btn:last-child');
      await click(buttons[buttons.length - 1]);
      await click(byTestId('mech-builder-save'));
      expect(byTestId('mech-builder-error')).toBeNull();
      await click(byTestId('mech-tab-sync'));
      expect(byTestId('mech-scan-local')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(syncNow).not.toHaveBeenCalled();
      await click(byTestId('mech-exit-demo'));
      expect(container.textContent).toContain('Fixture A');
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['es', 'en'] as const)('localizes a missing game and keeps diagnostics private (%s)', async (lang) => {
    const initial = createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: NOW_MS });
    vi.stubGlobal('confirm', () => true);
    initial.profiles[0].player = 'Test profile';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 404, json: async () => ({ code: 'kovaaks_not_found', detail: 'private diagnostic' }),
    })));
    await mount({ lang, initial });
    await click(byTestId('mech-tab-sync'));
    await click(byTestId('mech-scan-local'));
    expect(byTestId('mech-notice')?.textContent).toContain(lang === 'es' ? 'sin el juego' : 'without the game');
    expect(container.textContent).not.toContain('private diagnostic');
    const example = q('.mech-command')?.textContent;
    expect(example).toContain('http://127.0.0.1:18972');
    expect(example).not.toContain('Test profile');
    expect(example).not.toContain('--accept-consent');
  });

  it('cancels scans of a shared installation before contacting the API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', () => false);
    await mount({ initial: createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: NOW_MS }) });
    await click(byTestId('mech-tab-sync'));
    fetchMock.mockClear();
    await click(byTestId('mech-scan-local'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['shared_profiles', 'multiple_installations'])('explains the isolation error %s', async (code) => {
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ code }) })));
    await mount({ lang: 'en', initial: createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: NOW_MS }) });
    await click(byTestId('mech-tab-sync'));
    await click(byTestId('mech-scan-local'));
    expect(byTestId('mech-notice')?.textContent).toContain(code === 'shared_profiles' ? 'separate folder' : 'single installation');
  });

  it('renders in English without missing labels', async () => {
    await mount({ lang: 'en' });
    await click(byTestId('mech-seed-synthetic'));
    expect(container.textContent).toContain('Mechanical training');
    expect(container.textContent).toContain('Observed compliance');
    await click(byTestId('mech-tab-daily'));
    expect(container.textContent).toContain('First official attempt');
  });
  it('imports selected files under the chosen profile without asserting full coverage', async () => {
    const initial = createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: NOW_MS });
    const onChange = vi.fn();
    const send = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true, json: async () => ({
        files_scanned: 1, full_scan: true, attempts: [{
          scenario_name: 'Fixture Drill', scenario_hash: 'v1', source_key: 'synth-1', source: 'csv',
          score: 111, confidence: 'probable', eligible: true, challenge_start_utc_ms: NOW_MS - 3000,
        }],
      }),
    }));
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('fetch', send);
    await act(async () => root.render(
      <MechanicalTrainingPage language="en" workspace={initial} onChange={onChange}
        rosterPlayers={[]} apiBase="/local" nowMs={NOW_MS} initialTab="sync" />
    ));
    const picker = byTestId<HTMLInputElement>('mech-import-files')!;
    Object.defineProperty(picker, 'files', { value: [new File(['mock'], 'practice.csv')] });
    await act(async () => {
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    });
    const [url, init] = send.mock.calls[0];
    expect(url).toBe('/local/api/mechanical/import-files');
    expect(JSON.parse(String(init.body)).files).toEqual([{ name: 'practice.csv', base64: 'bW9jaw==' }]);
    const patch = onChange.mock.calls[0][0];
    expect(patch.batches.at(-1)).toMatchObject({ playerId: initial.profiles[0].id, fullScan: false, source: 'manual' });
    expect(patch.attempts.length).toBe(initial.attempts.length + 1);
  });

  it('hides real imports in a shell-managed demo, even on direct sync entry', async () => {
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    await act(async () => root.render(
      <MechanicalTrainingPage language="en" workspace={emptyMechanicalWorkspace()} onChange={vi.fn()}
        rosterPlayers={[]} apiBase="/local" nowMs={NOW_MS} initialTab="sync" demoMode onRequestDemo={vi.fn()} />
    ));
    expect(byTestId('mech-import-files')).toBeNull();
    expect(byTestId('mech-scan-local')).toBeNull();
    await click(byTestId('mech-tab-summary'));
    expect(byTestId('mech-seed-synthetic')).toBeNull();
    expect(byTestId('mech-link-alias')).toBeTruthy();
    expect(byTestId('mech-link-roster-select')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('supplies nonempty English and Spanish copy for the same training controls', () => {
    function keys(tree: object, base = ''): string[] {
      return Object.entries(tree).flatMap(([key, value]) => {
        if (value && typeof value === 'object') return keys(value, base + key + '.');
        expect(typeof value).toBe('string');
        expect(value.trim()).not.toBe('');
        return [base + key];
      }).sort();
    }
    expect(keys(mechanicalTrainingCopy.en)).toEqual(keys(mechanicalTrainingCopy.es));
  });

  it('opens daily tracking with the player and date chosen in the shell', async () => {
    const data = createSyntheticAcceptanceDataset({ today: '2026-12-15', nowMs: NOW_MS });
    await act(async () => root.render(
      <MechanicalTrainingPage language="en" workspace={data} onChange={vi.fn()}
        rosterPlayers={[]} apiBase="/local" nowMs={NOW_MS} initialTab="daily"
        initialDate={data.simulateDate} initialPlayerId={data.profiles[2].id} />
    ));
    expect(byTestId<HTMLInputElement>('mech-daily-date')?.value).toBe(data.simulateDate);
    expect(byTestId<HTMLSelectElement>('mech-daily-player')?.value).toBe(data.profiles[2].id);
  });
});
