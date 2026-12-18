import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy as CopyIcon,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';

import './MechanicalTrainingPage.css';
import { regionalLocale } from '../locale';
import { mechanicalTrainingCopy } from './mechanicalTrainingCopy';
import {
  MECHANICAL_DEFAULT_TIMEZONE,
  MECHANICAL_CATEGORIES,
  MECHANICAL_WEEKDAYS,
  MECHANICAL_WEEKDAY_LABELS,
  addDaysIso,
  addRoutineVersion,
  archiveRoutine,
  assignRoutineToPlayer,
  cloneRoutine,
  createMechanicalEngine,
  createRoutineWithVersion,
  defaultMechanicalSettings,
  dateInTimezone,
  diffDaysIso,
  historyStartDate,
  isValidIanaTimeZone,
  isValidIsoDate,
  latestRoutineVersion,
  mechanicalId,
  normalizeScenarioName,
  routineExerciseFromScenario,
  scenarioRevisionKey,
  scenarioKeyFor,
  timeInTimezone,
  timezoneForPlayer,
  weekdayOfIso,
  type MechanicalAuditEvent,
  type MechanicalCategory,
  type MechanicalExcuse,
  type MechanicalImportBatch,
  type MechanicalTrainingProfile,
  type MechanicalWeekday,
  type MechanicalWorkspace,
  type ResolvedExerciseResult,
  type ResolvedTrainingDay,
  type RoutineExercise,
  type TrainingRoutine,
  type TrainingScenario,
} from '../domain/mechanicalTraining.ts';
import {
  importKovaaksScan,
  mergeDevicesFromReceiver,
  scanAttemptFromReceiver,
  type KovaaksScanResponse,
} from '../domain/mechanicalIngestion.ts';
import {
  buildPlayerCalendar,
  buildTeamCalendar,
  computeCollectiveComparison,
  computeComplianceSummary,
  computeScenarioAnalytics,
  computeTeamDaySummary,
  type CalendarCell,
  type CollectiveComparison,
  type ComplianceBucket,
  type ScenarioAnalytics,
} from '../domain/mechanicalAnalytics.ts';
import { createSyntheticAcceptanceDataset } from '../domain/mechanicalSeed.ts';
import type { MechanicalAutoSyncStatus } from '../storage/mechanicalAutoSync.ts';
import MechanicalCatalogPanel from './MechanicalCatalogPanel';
import MechanicalPlaylistPanel from './MechanicalPlaylistPanel';

const SEP = ' · ';
const DASH = '—';
const NO_DATA = '—';
const SECONDS_SUFFIX = 's';


const fmtNumber = (value: number | null | undefined, lang: 'es' | 'en', digits = 1): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  return new Intl.NumberFormat(regionalLocale(lang), { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(value);
};

const fmtPercentRate = (value: number | null | undefined, lang: 'es' | 'en', digits = 1): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  return `${fmtNumber(value * 100, lang, digits)}%`;
};

const fmtSignedPercent = (value: number | null | undefined, lang: 'es' | 'en'): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  const formatted = fmtNumber(Math.abs(value), lang, 1);
  if (value > 0) return `+${formatted}%`;
  if (value < 0) return `-${formatted}%`;
  return `${formatted}%`;
};

const fmtSignedDelta = (value: number | null | undefined, lang: 'es' | 'en', digits = 1): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  const formatted = fmtNumber(Math.abs(value), lang, digits);
  if (value > 0) return `+${formatted}`;
  if (value < 0) return `-${formatted}`;
  return formatted;
};

const fmtDateTime = (ms: number | null | undefined, timezone: string, lang: 'es' | 'en'): string => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return DASH;
  try {
    return new Intl.DateTimeFormat(regionalLocale(lang), {
      timeZone: timezone,
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return DASH;
  }
};

const fmtDate = (dateIso: string, lang: 'es' | 'en'): string => {
  if (!isValidIsoDate(dateIso)) return DASH;
  try {
    return new Intl.DateTimeFormat(regionalLocale(lang), {
      timeZone: 'UTC',
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date(`${dateIso}T12:00:00Z`));
  } catch {
    return dateIso;
  }
};

type Widen<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T extends object ? { [K in keyof T]: Widen<T[K]> } : T;
type Copy = Widen<(typeof mechanicalTrainingCopy)['es']>;
type View = 'summary' | 'daily' | 'routines' | 'calendar' | 'history' | 'analytics' | 'sync';
type AnalyticsMode = 'individual' | 'collective';
type NoticeKind = 'ok' | 'error' | 'info';

const VIEWS: View[] = ['summary', 'daily', 'routines', 'calendar', 'history', 'analytics', 'sync'];

const stateLabel = (state: string, c: Copy): string => {
  const labels = c.stateLabels as Record<string, string>;
  return labels[state] ?? state;
};

const stateTone = (state: string): string => {
  if (state === 'COMPLETED') return 'good';
  if (state === 'PARTIAL') return 'warn';
  if (state === 'PENDING' || state === 'SYNC_PENDING') return 'info';
  if (state === 'MISSED' || state === 'ABANDONED') return 'bad';
  if (state === 'UNVERIFIED') return 'unknown';
  return 'neutral';
};

function StateBadge({ state, c }: { state: string; c: Copy }) {
  return (
    <span className={`mech-badge mech-badge-${stateTone(state)}`} data-state={state}>
      {stateLabel(state, c)}
    </span>
  );
}

function Sparkline({ values, label }: { values: number[]; label: string }) {
  if (values.length < 2) {
    return <span className="mech-muted">{NO_DATA}</span>;
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const width = 120;
  const height = 30;
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * (width - 4) + 2;
      const y = height - 3 - ((value - min) / span) * (height - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg className="mech-sparkline" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} preserveAspectRatio="none">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SectionCard({
  title,
  subtitle,
  actions,
  children,
  testId,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="mech-card" data-testid={testId}>
      <header className="mech-card-head">
        <div>
          <h3>{title}</h3>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        {actions ? <div className="mech-card-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  );
}

function MetricCard({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: string }) {
  return (
    <div className={`mech-metric ${tone ? `mech-metric-${tone}` : ''}`}>
      <span className="mech-metric-label">{label}</span>
      <strong className="mech-metric-value">{value}</strong>
      {note ? <span className="mech-metric-note">{note}</span> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Profile editing and linking
// ---------------------------------------------------------------------------

function ProfileEditor({
  profile,
  c,
  onSave,
}: {
  profile: MechanicalTrainingProfile;
  c: Copy;
  onSave: (next: MechanicalTrainingProfile) => void;
}) {
  const [draft, setDraft] = useState(profile);
  useEffect(() => setDraft(profile), [profile]);
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    onSave({
      ...draft,
      player: draft.player.trim() || profile.player,
      kovaaksId: draft.kovaaksId?.trim() || undefined,
      steamId: draft.steamId?.trim() || undefined,
      notes: draft.notes?.trim() || undefined,
      timezone: draft.timezone.trim(),
    });
  };
  return (
    <form className="mech-profile-editor" onSubmit={handleSubmit}>
      <label className="mech-field">
        <span>{c.player}</span>
        <input value={draft.player} onChange={(event) => setDraft({ ...draft, player: event.target.value })} required />
      </label>
      <label className="mech-field">
        <span>{c.timezone}</span>
        <input
          value={draft.timezone}
          onChange={(event) => setDraft({ ...draft, timezone: event.target.value })}
          list="mech-timezone-options"
          required
        />
      </label>
      <label className="mech-field">
        <span>{c.kovaaksId}</span>
        <input value={draft.kovaaksId ?? ''} onChange={(event) => setDraft({ ...draft, kovaaksId: event.target.value })} />
      </label>
      <label className="mech-field">
        <span>{c.steamId}</span>
        <input value={draft.steamId ?? ''} onChange={(event) => setDraft({ ...draft, steamId: event.target.value })} />
      </label>
      <label className="mech-field mech-field-wide">
        <span>{c.notes}</span>
        <textarea rows={2} value={draft.notes ?? ''} onChange={(event) => setDraft({ ...draft, notes: event.target.value })} />
      </label>
      <div className="mech-inline-actions">
        <button type="submit" className="btn btn-primary mech-btn-sm">
          {c.saveProfile}
        </button>
        <button
          type="button"
          className="btn btn-secondary mech-btn-sm"
          onClick={() => onSave({ ...profile, active: !profile.active })}
        >
          {profile.active ? c.deactivate : c.reactivate}
        </button>
      </div>
    </form>
  );
}

function LinkPlayerForm({
  rosterPlayers,
  existingPlayers,
  defaultTimezone,
  c,
  onLink,
}: {
  rosterPlayers: string[];
  existingPlayers: string[];
  defaultTimezone: string;
  c: Copy;
  onLink: (input: { player: string; timezone: string; kovaaksId?: string; steamId?: string; notes?: string }) => boolean;
}) {
  const [selectedRoster, setSelectedRoster] = useState('');
  const [alias, setAlias] = useState('');
  const [timezone, setTimezone] = useState(defaultTimezone);
  const [kovaaksId, setKovaaksId] = useState('');
  const [steamId, setSteamId] = useState('');
  const [notes, setNotes] = useState('');
  const selectable = rosterPlayers.filter((name) => !existingPlayers.includes(name));
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const player = (selectedRoster || alias).trim();
    const ok = onLink({
      player,
      timezone: timezone.trim(),
      kovaaksId: kovaaksId.trim() || undefined,
      steamId: steamId.trim() || undefined,
      notes: notes.trim() || undefined,
    });
    if (ok) {
      setSelectedRoster('');
      setAlias('');
      setKovaaksId('');
      setSteamId('');
      setNotes('');
    }
  };
  return (
    <form className="mech-link-form" onSubmit={handleSubmit} data-testid="mech-link-form">
      {selectable.length > 0 && <label className="mech-field">
        <span>{c.rosterPlayer}</span>
        <select
          value={selectedRoster}
          onChange={(event) => setSelectedRoster(event.target.value)}
          data-testid="mech-link-roster-select"
        >
          <option value="">{c.selectRoster}</option>
          {selectable.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>}
      <label className="mech-field">
        <span>{c.newAlias}</span>
        <input value={alias} onChange={(event) => setAlias(event.target.value)} data-testid="mech-link-alias" />
      </label>
      <label className="mech-field">
        <span>{c.timezone}</span>
        <input value={timezone} onChange={(event) => setTimezone(event.target.value)} list="mech-timezone-options" />
      </label>
      <label className="mech-field">
        <span>{c.kovaaksId}</span>
        <input value={kovaaksId} onChange={(event) => setKovaaksId(event.target.value)} />
      </label>
      <label className="mech-field">
        <span>{c.steamId}</span>
        <input value={steamId} onChange={(event) => setSteamId(event.target.value)} />
      </label>
      <label className="mech-field mech-field-wide">
        <span>{c.notes}</span>
        <input value={notes} onChange={(event) => setNotes(event.target.value)} />
      </label>
      <div className="mech-inline-actions">
        <button type="submit" className="btn btn-primary mech-btn-sm" data-testid="mech-link-submit">
          {c.linkPlayer}
        </button>
        <datalist id="mech-timezone-options">
          <option value="America/Mexico_City" />
          <option value="America/Bogota" />
          <option value="America/Los_Angeles" />
          <option value="America/New_York" />
          <option value="Europe/Madrid" />
          <option value="UTC" />
        </datalist>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Routine builder helpers
// ---------------------------------------------------------------------------

type DraftDay = { mode: 'train' | 'rest'; scenarioIds: string[] };

interface BuilderDraft {
  routineId: string | null;
  name: string;
  ownerPlayerId: string;
  isTemplate: boolean;
  description: string;
  effectiveFrom: string;
  effectiveTo: string;
  days: Record<MechanicalWeekday, DraftDay>;
  activeDay: MechanicalWeekday;
  applyAllDays: boolean;
  categories: Record<string, MechanicalCategory>;
  targets: Record<string, { targetScore: string; targetAccuracy: string; repetitions: string }>;
}

const emptyDays = (): Record<MechanicalWeekday, DraftDay> => ({
  mon: { mode: 'train', scenarioIds: [] },
  tue: { mode: 'train', scenarioIds: [] },
  wed: { mode: 'train', scenarioIds: [] },
  thu: { mode: 'train', scenarioIds: [] },
  fri: { mode: 'train', scenarioIds: [] },
  sat: { mode: 'train', scenarioIds: [] },
  sun: { mode: 'rest', scenarioIds: [] },
});

const newBuilderDraft = (today: string, ownerPlayerId: string): BuilderDraft => ({
  routineId: null,
  name: '',
  ownerPlayerId,
  isTemplate: false,
  description: '',
  effectiveFrom: today,
  effectiveTo: '',
  days: emptyDays(),
  activeDay: 'mon',
  applyAllDays: true,
  categories: {},
  targets: {},
});

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

class ApiCallFailure extends Error {
  readonly network: boolean;
  constructor(message: string, network: boolean) {
    super(message);
    this.network = network;
  }
}

interface RemoteInfo {
  pairingCodes: Array<Record<string, unknown>>;
  stats: Record<string, unknown> | null;
}

interface PairingInfo {
  code: string;
  playerName: string;
  expiresAtMs: number;
}
// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export interface MechanicalTrainingPageProps {
  language: 'es' | 'en';
  apiBase: string;
  rosterPlayers: string[];
  workspace: MechanicalWorkspace;
  nowMs?: number;
  storageWarning?: boolean;
  storageNotice?: string | null;
  autoSync?: {
    status: MechanicalAutoSyncStatus;
    syncing: boolean;
    syncNow: () => Promise<MechanicalAutoSyncStatus & { ok?: boolean }>;
  };
  scanRoot?: string;
  initialTab?: View;
  initialDate?: string;
  initialPlayerId?: string;
  onRequestDemo?: () => void;
  demoMode?: boolean;
  onDemoChange?: (active: boolean) => void;
  onChange: (patch: Partial<MechanicalWorkspace>) => void;
}

export default function MechanicalTrainingPage(props: MechanicalTrainingPageProps) {
  // Keyed instances discard drafts, pairing codes and outstanding UI state on either transition.
  const [demo, setDemo] = useState<ReturnType<typeof createSyntheticAcceptanceDataset> | null>(null);
  const demoActive = demo !== null;
  const { onDemoChange } = props;
  useEffect(() => {
    if (!demoActive || !onDemoChange) return;
    onDemoChange(true);
    return () => onDemoChange(false);
  }, [demoActive, onDemoChange]);
  if (demo) {
    return (
      <TrainingWorkspace
        key="demo"
        language={props.language}
        workspace={demo}
        apiBase=""
        rosterPlayers={[]}
        nowMs={props.nowMs}
        initialDate={demo.simulateDate}
        onExitDemo={() => setDemo(null)}
        onChange={(patch) => setDemo((current) => current && { ...current, ...patch })}
      />
    );
  }
  return <TrainingWorkspace key="local" {...props} onStartDemo={setDemo} />;
}

function TrainingWorkspace(props: MechanicalTrainingPageProps & {
  onStartDemo?: (data: ReturnType<typeof createSyntheticAcceptanceDataset>) => void;
  onExitDemo?: () => void;
}) {
  const { language: lang, workspace } = props;
  const c = mechanicalTrainingCopy[lang];
  const [view, setView] = useState<View>(props.initialTab ?? 'summary');
  const clockRef = useRef(props.nowMs ?? Date.now());
  const [clockMs, setClockMs] = useState(clockRef.current);
  useEffect(() => {
    if (props.nowMs !== undefined) return;
    const timer = window.setInterval(() => setClockMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [props.nowMs]);

  const settingsRow = workspace.settings[0] ?? defaultMechanicalSettings(new Date(clockMs).toISOString());
  const teamTimezone = isValidIanaTimeZone(settingsRow.teamTimezone) ? settingsRow.teamTimezone : MECHANICAL_DEFAULT_TIMEZONE;
  const today = dateInTimezone(clockMs, teamTimezone);
  const nowIso = new Date(clockMs).toISOString();
  const engine = useMemo(() => createMechanicalEngine(workspace, { today, nowMs: clockMs }), [workspace, today, clockMs]);
  const activeProfiles = useMemo(() => workspace.profiles.filter((profile) => profile.active), [workspace.profiles]);
  const firstProfileId = activeProfiles[0]?.id ?? workspace.profiles[0]?.id ?? '';

  const [selectedDate, setSelectedDate] = useState(props.initialDate ?? today);
  const [selectedPlayerId, setSelectedPlayerId] = useState(props.initialPlayerId ?? firstProfileId);
  const [notice, setNotice] = useState<{ kind: NoticeKind; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [apiDown, setApiDown] = useState(false);
  const [expandedOrders, setExpandedOrders] = useState<Record<string, boolean>>({});
  const [excuseOpen, setExcuseOpen] = useState(false);
  const [excuseReason, setExcuseReason] = useState('');
  const [calendarMode, setCalendarMode] = useState<'player' | 'team'>('player');
  const [calendarMonth, setCalendarMonth] = useState(() => selectedDate.slice(0, 7));
  const [analyticsMode, setAnalyticsMode] = useState<AnalyticsMode>('individual');
  const [analyticsFrom, setAnalyticsFrom] = useState(() => addDaysIso(today, -29));
  const [analyticsTo, setAnalyticsTo] = useState(today);
  const [builder, setBuilder] = useState<BuilderDraft>(() => newBuilderDraft(today, props.initialPlayerId ?? firstProfileId));
  const [scenarioSearch, setScenarioSearch] = useState('');
  const [newScenarioName, setNewScenarioName] = useState('');
  const [newScenarioCategory, setNewScenarioCategory] = useState<MechanicalCategory>('Other');
  const [builderError, setBuilderError] = useState('');
  const [assignPlayerId, setAssignPlayerId] = useState(props.initialPlayerId ?? firstProfileId);
  const [assignRoutineId, setAssignRoutineId] = useState('');
  const [assignStartDate, setAssignStartDate] = useState(today);
  const [pendingArchiveId, setPendingArchiveId] = useState<string | null>(null);
  const [pendingRevokeId, setPendingRevokeId] = useState<string | null>(null);
  const [remoteInfo, setRemoteInfo] = useState<RemoteInfo>({ pairingCodes: [], stats: null });
  const [pairingInfo, setPairingInfo] = useState<PairingInfo | null>(null);

  useEffect(() => {
    if (workspace.profiles.length === 0) {
      if (selectedPlayerId) setSelectedPlayerId('');
      return;
    }
    if (!workspace.profiles.some((profile) => profile.id === selectedPlayerId)) {
      setSelectedPlayerId(firstProfileId);
    }
  }, [workspace.profiles, selectedPlayerId, firstProfileId]);

  useEffect(() => {
    if (!calendarMonth) setCalendarMonth(today.slice(0, 7));
  }, [today, calendarMonth]);

  const selectedProfile = workspace.profiles.find((profile) => profile.id === selectedPlayerId);
  const selectedTimezone = timezoneForPlayer(workspace, selectedProfile);
  const effectiveAssignPlayerId = workspace.profiles.some((profile) => profile.id === assignPlayerId)
    ? assignPlayerId
    : selectedPlayerId || firstProfileId;
  const nonTemplateActiveRoutines = useMemo(
    () => workspace.routines.filter((routine) => routine.status === 'active' && !routine.isTemplate),
    [workspace.routines],
  );
  const assignableTemplates = useMemo(
    () => workspace.routines.filter((routine) => routine.status === 'active' && routine.isTemplate),
    [workspace.routines],
  );
  useEffect(() => {
    if (assignRoutineId && workspace.routines.some((routine) => routine.id === assignRoutineId && routine.status === 'active')) return;
    setAssignRoutineId(nonTemplateActiveRoutines[0]?.id ?? '');
  }, [workspace.routines, assignRoutineId, nonTemplateActiveRoutines]);
  useEffect(() => {
    if (builder.routineId || builder.isTemplate || builder.ownerPlayerId || !selectedPlayerId) return;
    setBuilder((current) => (
      current.routineId || current.isTemplate || current.ownerPlayerId ? current : { ...current, ownerPlayerId: selectedPlayerId }
    ));
  }, [selectedPlayerId, builder.routineId, builder.isTemplate, builder.ownerPlayerId]);

  const pushNotice = (kind: NoticeKind, text: string) => setNotice({ kind, text });

  // ---- Derived data ------------------------------------------------------
  const teamSummary = useMemo(() => computeTeamDaySummary(engine, selectedDate), [engine, selectedDate]);
  const selectedDay = useMemo(
    () => (selectedPlayerId ? engine.resolveDay(selectedPlayerId, selectedDate) : null),
    [engine, selectedPlayerId, selectedDate],
  );
  const previousMeans = useMemo(() => {
    if (!selectedPlayerId) return new Map<string, { sum: number; count: number }>();
    const from = addDaysIso(selectedDate, -30);
    const to = addDaysIso(selectedDate, -1);
    if (from > to) return new Map<string, { sum: number; count: number }>();
    const days = engine.resolveRange(selectedPlayerId, from, to);
    const map = new Map<string, { sum: number; count: number }>();
    for (const day of days) {
      for (const result of day.results) {
        if (result.state !== 'COMPLETED' || !result.official) continue;
        const key = scenarioRevisionKey(result.official.attempt.scenarioName, result.official.attempt.scenarioHash);
        const current = map.get(key) ?? { sum: 0, count: 0 };
        current.sum += result.official.attempt.score;
        current.count += 1;
        map.set(key, current);
      }
    }
    return map;
  }, [engine, selectedPlayerId, selectedDate]);

  const variationByPlayer = useMemo(() => {
    const result = new Map<string, number | null>();
    const previousFrom = addDaysIso(selectedDate, -14);
    const previousTo = addDaysIso(selectedDate, -1);
    const previousDays = previousFrom <= previousTo && selectedDate !== '' ? true : false;
    for (const profile of workspace.profiles) {
      if (!profile.active) continue;
      const day = engine.resolveDay(profile.id, selectedDate);
      const currentScores = day.results.filter((item) => item.state === 'COMPLETED' && item.official);
      if (currentScores.length === 0 || !previousDays) {
        result.set(profile.id, null);
        continue;
      }
      const prevDays = engine.resolveRange(profile.id, previousFrom, previousTo);
      const prevMap = new Map<string, { sum: number; count: number }>();
      for (const prevDay of prevDays) {
        for (const item of prevDay.results) {
          if (item.state !== 'COMPLETED' || !item.official) continue;
          const key = scenarioRevisionKey(item.official.attempt.scenarioName, item.official.attempt.scenarioHash);
          const bucket = prevMap.get(key) ?? { sum: 0, count: 0 };
          bucket.sum += item.official.attempt.score;
          bucket.count += 1;
          prevMap.set(key, bucket);
        }
      }
      const percents: number[] = [];
      for (const item of currentScores) {
        if (!item.official) continue;
        const bucket = prevMap.get(scenarioRevisionKey(item.official.attempt.scenarioName, item.official.attempt.scenarioHash));
        if (!bucket || bucket.count === 0) continue;
        const mean = bucket.sum / bucket.count;
        if (mean === 0) continue;
        percents.push(((item.official.attempt.score - mean) / mean) * 100);
      }
      result.set(profile.id, percents.length > 0 ? percents.reduce((a, b) => a + b, 0) / percents.length : null);
    }
    return result;
  }, [engine, selectedDate, workspace]);

  const calendarMonthStart = `${calendarMonth}-01`;
  const monthDays = (() => {
    const [year, month] = calendarMonth.split('-').map(Number);
    if (!year || !month) return 30;
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  })();
  const calendarMonthEnd = `${calendarMonth}-${String(monthDays).padStart(2, '0')}`;
  const calendarCells = useMemo(() => {
    if (view !== 'calendar') return [] as CalendarCell[];
    if (calendarMode === 'team') return buildTeamCalendar(engine, calendarMonthStart, calendarMonthEnd);
    if (!selectedPlayerId) return [] as CalendarCell[];
    return buildPlayerCalendar(engine, selectedPlayerId, calendarMonthStart, calendarMonthEnd);
  }, [engine, view, calendarMode, selectedPlayerId, calendarMonthStart, calendarMonthEnd]);

  const selectedCompliance = useMemo(() => {
    if (view !== 'calendar' || calendarMode !== 'player' || !selectedPlayerId) return null;
    return computeComplianceSummary(engine, selectedPlayerId, calendarMonthStart, calendarMonthEnd);
  }, [engine, view, calendarMode, selectedPlayerId, calendarMonthStart, calendarMonthEnd]);

  const analyticsDays = useMemo(() => {
    if (view !== 'analytics' || analyticsMode !== 'individual' || !selectedPlayerId) return [] as ResolvedTrainingDay[];
    if (!isValidIsoDate(analyticsFrom) || !isValidIsoDate(analyticsTo) || analyticsFrom > analyticsTo) return [];
    const safeFrom = diffDaysIso(analyticsFrom, analyticsTo) > 365 ? addDaysIso(analyticsTo, -365) : analyticsFrom;
    return engine.resolveRange(selectedPlayerId, safeFrom, analyticsTo);
  }, [engine, view, analyticsMode, selectedPlayerId, analyticsFrom, analyticsTo]);

  const analyticsResult = useMemo(() => {
    if (view !== 'analytics' || analyticsMode !== 'individual' || !selectedPlayerId) return null;
    if (analyticsDays.length === 0) return null;
    const safeFrom = diffDaysIso(analyticsFrom, analyticsTo) > 365 ? addDaysIso(analyticsTo, -365) : analyticsFrom;
    const scenarios = computeScenarioAnalytics(engine, selectedPlayerId, safeFrom, analyticsTo).scenarios;
    const compliance = computeComplianceSummary(engine, selectedPlayerId, safeFrom, analyticsTo);
    const categories = new Map<string, { scheduled: number; completed: number; missed: number; abandoned: number; pending: number; syncPending: number; unverified: number; excused: number }>();
    for (const day of analyticsDays) {
      for (const result of day.results) {
        const bucket = categories.get(result.category) ?? { scheduled: 0, completed: 0, missed: 0, abandoned: 0, pending: 0, syncPending: 0, unverified: 0, excused: 0 };
        bucket.scheduled += 1;
        if (result.state === 'COMPLETED') bucket.completed += 1;
        else if (result.state === 'MISSED') bucket.missed += 1;
        else if (result.state === 'ABANDONED') bucket.abandoned += 1;
        else if (result.state === 'PENDING') bucket.pending += 1;
        else if (result.state === 'SYNC_PENDING') bucket.syncPending += 1;
        else if (result.state === 'UNVERIFIED') bucket.unverified += 1;
        else if (result.state === 'EXCUSED') bucket.excused += 1;
        categories.set(result.category, bucket);
      }
    }
    return { scenarios, compliance, categories: [...categories.entries()] };
  }, [engine, view, analyticsMode, selectedPlayerId, analyticsDays, analyticsFrom, analyticsTo]);

  const historyData = useMemo(() => {
    if (view !== 'history' || !selectedPlayerId) return null;
    const start = historyStartDate(workspace, selectedPlayerId, selectedTimezone) ?? addDaysIso(today, -30);
    const cappedStart = diffDaysIso(start, today) > 365 ? addDaysIso(today, -365) : start;
    const scenarios = computeScenarioAnalytics(engine, selectedPlayerId, cappedStart, today).scenarios;
    const compliance = computeComplianceSummary(engine, selectedPlayerId, cappedStart, today);
    const assignments = workspace.assignments.filter((assignment) => assignment.playerId === selectedPlayerId);
    const auditEvents = workspace.audit.filter((event) => event.playerId === selectedPlayerId);
    return { scenarios, compliance, assignments, auditEvents, from: cappedStart, to: today };
  }, [engine, view, selectedPlayerId, selectedTimezone, workspace, today]);

  const collectiveData = useMemo<CollectiveComparison | null>(() => {
    if (view !== 'analytics' || analyticsMode !== 'collective') return null;
    if (!isValidIsoDate(analyticsFrom) || !isValidIsoDate(analyticsTo) || analyticsFrom > analyticsTo) return null;
    const safeFrom = diffDaysIso(analyticsFrom, analyticsTo) > 365 ? addDaysIso(analyticsTo, -365) : analyticsFrom;
    return computeCollectiveComparison(engine, safeFrom, analyticsTo);
  }, [engine, view, analyticsMode, analyticsFrom, analyticsTo]);


  const pendingPairingCodes = Array.isArray(remoteInfo.pairingCodes)
    ? remoteInfo.pairingCodes.filter((row) => row && !row.usedAtMs && !row.expired)
    : [];

  // ---- Generic workspace update helpers --------------------------------
  const applyPatch = (patch: Partial<MechanicalWorkspace>) => props.onChange(patch);

  const addAudit = (
    events: MechanicalAuditEvent[],
    type: MechanicalAuditEvent['type'],
    summary: string,
    options: { playerId?: string | null; entityType?: string; entityId?: string; details?: Record<string, string | number | boolean | null> } = {},
  ): MechanicalAuditEvent[] => {
    const event: MechanicalAuditEvent = {
      id: mechanicalId('aud', `${clockMs}|${type}|${workspace.audit.length + events.length}|${summary}|${Math.random()}`),
      at: nowIso,
      atMs: clockMs,
      actor: type === 'import-batch' ? 'import' : 'coach',
      type,
      ...(options.playerId !== undefined ? { playerId: options.playerId } : {}),
      ...(options.entityType ? { entityType: options.entityType } : {}),
      ...(options.entityId ? { entityId: options.entityId } : {}),
      summary,
      ...(options.details ? { details: options.details } : {}),
    };
    return [...events, event];
  };

  const handleSeedSynthetic = () => {
    props.onStartDemo?.(createSyntheticAcceptanceDataset({
      today: dateInTimezone(clockMs, MECHANICAL_DEFAULT_TIMEZONE),
      nowMs: clockMs,
      nowIso,
      language: lang,
    }));
  };

  const handleLinkPlayer = (input: { player: string; timezone: string; kovaaksId?: string; steamId?: string; notes?: string }): boolean => {
    const player = input.player.trim();
    if (!player) {
      pushNotice('error', c.invalidPlayer);
      return false;
    }
    if (!isValidIanaTimeZone(input.timezone)) {
      pushNotice('error', c.invalidTimezone);
      return false;
    }
    const existing = workspace.profiles.find(
      (profile) => normalizeScenarioName(profile.player) === normalizeScenarioName(player),
    );
    if (existing) {
      setSelectedPlayerId(existing.id);
      setAssignPlayerId(existing.id);
      pushNotice('info', c.playerAlreadyLinked);
      return true;
    }
    const id = mechanicalId('mp', normalizeScenarioName(player));
    const profile: MechanicalTrainingProfile = {
      id: workspace.profiles.some((profileRow) => profileRow.id === id) ? mechanicalId('mp', `${player}|${clockMs}`) : id,
      player,
      timezone: input.timezone.trim(),
      active: true,
      ...(input.kovaaksId ? { kovaaksId: input.kovaaksId } : {}),
      ...(input.steamId ? { steamId: input.steamId } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const audit = addAudit(workspace.audit, 'profile-linked', lang === 'es' ? `Perfil mecánico vinculado a ${player}` : `Profile linked to ${player}`, {
      playerId: profile.id,
      entityType: 'profile',
      entityId: profile.id,
    });
    applyPatch({ profiles: [...workspace.profiles, profile], audit });
    setSelectedPlayerId(profile.id);
    setAssignPlayerId(profile.id);
    pushNotice('ok', c.playerLinked);
    return true;
  };

  const handleSaveProfile = (next: MechanicalTrainingProfile) => {
    if (!isValidIanaTimeZone(next.timezone)) {
      pushNotice('error', c.invalidTimezone);
      return;
    }
    applyPatch({
      profiles: workspace.profiles.map((profile) =>
        profile.id === next.id ? { ...next, updatedAt: nowIso } : profile,
      ),
    });
    pushNotice('ok', c.profileSaved);
  };

  const handleSaveTeamTimezone = (timezone: string): boolean => {
    if (!isValidIanaTimeZone(timezone)) {
      pushNotice('error', c.invalidTimezone);
      return false;
    }
    const nextSettings = [
      {
        ...settingsRow,
        id: 'default' as const,
        teamTimezone: timezone,
        updatedAt: nowIso,
      },
    ];
    const audit = addAudit(workspace.audit, 'settings-updated', lang === 'es' ? `Zona horaria del equipo: ${timezone}` : `Team time zone: ${timezone}`, {
      entityType: 'settings',
      entityId: 'default',
    });
    applyPatch({ settings: nextSettings, audit });
    pushNotice('ok', c.settingsSaved);
    return true;
  };

  const handleExcuseSave = () => {
    if (!selectedPlayerId) return;
    const reason = excuseReason.trim();
    if (!reason) {
      pushNotice('error', c.excuseRequired);
      return;
    }
    if (workspace.excuses.some((excuse) => excuse.playerId === selectedPlayerId && excuse.date === selectedDate)) {
      setExcuseOpen(false);
      return;
    }
    const excuse: MechanicalExcuse = {
      id: mechanicalId('exc', `${selectedPlayerId}|${selectedDate}`),
      playerId: selectedPlayerId,
      date: selectedDate,
      reason,
      createdAt: nowIso,
    };
    const audit = addAudit(workspace.audit, 'excuse-recorded', lang === 'es' ? `Ausencia justificada el ${selectedDate}: ${reason}` : `Absence excused on ${selectedDate}: ${reason}`, {
      playerId: selectedPlayerId,
      entityType: 'excuse',
      entityId: excuse.id,
      details: { date: selectedDate },
    });
    applyPatch({ excuses: [...workspace.excuses, excuse], audit });
    setExcuseReason('');
    setExcuseOpen(false);
    pushNotice('ok', c.excuseSaved);
  };

  const handleExcuseRemove = (excuseId: string) => {
    const target = workspace.excuses.find((excuse) => excuse.id === excuseId);
    if (!target) return;
    const audit = addAudit(workspace.audit, 'excuse-recorded', lang === 'es' ? `Justificación eliminada el ${target.date}` : `Excuse removed on ${target.date}`, {
      playerId: target.playerId,
      entityType: 'excuse',
      entityId: target.id,
    });
    applyPatch({ excuses: workspace.excuses.filter((excuse) => excuse.id !== excuseId), audit });
    pushNotice('ok', c.excuseRemoved);
  };

  // ---- Routine builder ---------------------------------------------------
  const resetBuilderNew = () => {
    setBuilder(newBuilderDraft(today, selectedPlayerId || firstProfileId));
    setBuilderError('');
  };

  const loadRoutineIntoBuilder = (routine: TrainingRoutine) => {
    const version = latestRoutineVersion(routine);
    if (!version) return;
    let scenarioList = workspace.scenarios;
    const created: TrainingScenario[] = [];
    const ensureScenario = (exercise: RoutineExercise): TrainingScenario => {
      const existing = scenarioList.find(
        (scenario) =>
          scenario.id === exercise.scenarioId ||
          scenarioRevisionKey(scenario.name, scenario.scenarioHash) === scenarioRevisionKey(exercise.scenarioName, exercise.scenarioHash),
      );
      if (existing) return existing;
      const createdScenario: TrainingScenario = {
        id: exercise.scenarioId || mechanicalId('sc', scenarioKeyFor(exercise.scenarioName, exercise.scenarioHash)),
        name: exercise.scenarioName,
        category: exercise.category,
        scenarioKey: scenarioKeyFor(exercise.scenarioName, exercise.scenarioHash),
        ...(exercise.scenarioHash ? { scenarioHash: exercise.scenarioHash } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      created.push(createdScenario);
      scenarioList = [...scenarioList, createdScenario];
      return createdScenario;
    };
    const exerciseById = new Map(version.exercises.map((exercise) => [exercise.id, exercise]));
    const scenarioByExerciseId = new Map<string, TrainingScenario>();
    for (const exercise of version.exercises) scenarioByExerciseId.set(exercise.id, ensureScenario(exercise));
    if (created.length > 0) applyPatch({ scenarios: scenarioList });
    const defaults: Record<MechanicalWeekday, DraftDay> = emptyDays();
    const days = { ...defaults };
    const categories: Record<string, MechanicalCategory> = {};
    const targets: Record<string, { targetScore: string; targetAccuracy: string; repetitions: string }> = {};
    let firstTrainDay: MechanicalWeekday | null = null;
    for (const day of MECHANICAL_WEEKDAYS) {
      const plan = version.days[day];
      if (plan.mode === 'rest') {
        days[day] = { mode: 'rest', scenarioIds: [] };
        continue;
      }
      const scenarioIds: string[] = [];
      for (const slot of [...plan.slots].sort((left, right) => left.order - right.order)) {
        const exercise = exerciseById.get(slot.exerciseId);
        if (!exercise) continue;
        const scenario = scenarioByExerciseId.get(exercise.id);
        if (!scenario) continue;
        if (!scenarioIds.includes(scenario.id)) scenarioIds.push(scenario.id);
        if (!categories[scenario.id]) categories[scenario.id] = exercise.category;
        const previousTarget = targets[scenario.id] ?? { targetScore: '', targetAccuracy: '', repetitions: '' };
        targets[scenario.id] = {
          targetScore: previousTarget.targetScore || (slot.targetScore !== undefined ? String(slot.targetScore) : ''),
          targetAccuracy:
            previousTarget.targetAccuracy || (slot.targetAccuracy !== undefined ? String(Math.round(slot.targetAccuracy * 1000) / 10) : ''),
          repetitions: previousTarget.repetitions || (slot.repetitions !== undefined ? String(slot.repetitions) : ''),
        };
      }
      days[day] = { mode: 'train', scenarioIds };
      if (!firstTrainDay && scenarioIds.length >= 0) firstTrainDay = day;
    }
    const effectiveFrom = version.effectiveFrom > today ? version.effectiveFrom : today;
    const activeDay: MechanicalWeekday = days[weekdayOfIso(today)].mode === 'train' ? weekdayOfIso(today) : firstTrainDay ?? 'mon';
    setBuilder({
      routineId: routine.id,
      name: routine.name,
      ownerPlayerId: routine.ownerPlayerId ?? '',
      isTemplate: routine.isTemplate,
      description: routine.description ?? version.notes ?? '',
      effectiveFrom,
      effectiveTo: '',
      days,
      activeDay,
      applyAllDays: true,
      categories,
      targets,
    });
    setBuilderError('');
    setScenarioSearch('');
  };

  const createCatalogScenario = (): TrainingScenario | null => {
    const name = newScenarioName.trim();
    if (!name) {
      pushNotice('error', c.scenarioNameRequired);
      return null;
    }
    const key = scenarioKeyFor(name);
    const existing = workspace.scenarios.find(
      (scenario) => scenario.scenarioKey === key || normalizeScenarioName(scenario.name) === normalizeScenarioName(name),
    );
    if (existing) return existing;
    const scenario: TrainingScenario = {
      id: mechanicalId('sc', key || `${name}|${clockMs}`),
      name,
      category: newScenarioCategory,
      scenarioKey: key,
      source: 'manual',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    applyPatch({ scenarios: [...workspace.scenarios, scenario] });
    setNewScenarioName('');
    pushNotice('ok', c.scenarioCreated);
    return scenario;
  };

  const addScenarioToDraft = (scenarioId: string) => {
    const activeDay = builder.activeDay;
    const activePlan = builder.days[activeDay];
    if (activePlan.mode !== 'train') {
      // Adding an exercise turns the day into a training day.
    }
    if (activePlan.scenarioIds.includes(scenarioId)) {
      pushNotice('error', c.scenarioDuplicate);
      return;
    }
    const days: Record<MechanicalWeekday, DraftDay> = { ...builder.days };
    days[activeDay] = { mode: 'train', scenarioIds: [...activePlan.scenarioIds, scenarioId] };
    if (builder.applyAllDays) {
      for (const day of MECHANICAL_WEEKDAYS) {
        if (day === activeDay) continue;
        const plan = days[day];
        if (plan.mode === 'train' && !plan.scenarioIds.includes(scenarioId)) {
          days[day] = { ...plan, scenarioIds: [...plan.scenarioIds, scenarioId] };
        }
      }
    }
    setBuilder({ ...builder, days });
    setScenarioSearch('');
  };

  const handleCreateScenarioAndAdd = () => {
    const scenario = createCatalogScenario();
    if (scenario) addScenarioToDraft(scenario.id);
  };

  const moveScenarioAt = (index: number, direction: -1 | 1) => {
    const plan = builder.days[builder.activeDay];
    const target = index + direction;
    if (target < 0 || target >= plan.scenarioIds.length) return;
    const ids = [...plan.scenarioIds];
    [ids[index], ids[target]] = [ids[target], ids[index]];
    const days = { ...builder.days, [builder.activeDay]: { ...plan, scenarioIds: ids } };
    setBuilder({ ...builder, days });
  };

  const removeScenarioAt = (index: number) => {
    const plan = builder.days[builder.activeDay];
    const ids = plan.scenarioIds.filter((_id, position) => position !== index);
    const days = { ...builder.days, [builder.activeDay]: { ...plan, scenarioIds: ids } };
    setBuilder({ ...builder, days });
  };

  const updateDraftCategory = (scenarioId: string, category: MechanicalCategory) => {
    setBuilder({ ...builder, categories: { ...builder.categories, [scenarioId]: category } });
  };

  const updateDraftTarget = (scenarioId: string, field: 'targetScore' | 'targetAccuracy' | 'repetitions', value: string) => {
    const current = builder.targets[scenarioId] ?? { targetScore: '', targetAccuracy: '', repetitions: '' };
    setBuilder({ ...builder, targets: { ...builder.targets, [scenarioId]: { ...current, [field]: value } } });
  };

  const toggleDayMode = (day: MechanicalWeekday) => {
    const plan = builder.days[day];
    const days = { ...builder.days, [day]: { ...plan, mode: plan.mode === 'train' ? 'rest' : 'train' } };
    setBuilder({ ...builder, days });
  };

  const handleSaveRoutine = () => {
    setBuilderError('');
    const name = builder.name.trim();
    if (!name) {
      setBuilderError(c.builderErrors.nameRequired);
      return;
    }
    if (!isValidIsoDate(builder.effectiveFrom)) {
      setBuilderError(c.builderErrors.effectiveFromInvalid);
      return;
    }
    if (builder.effectiveTo && (!isValidIsoDate(builder.effectiveTo) || builder.effectiveTo < builder.effectiveFrom)) {
      setBuilderError(c.builderErrors.effectiveToInvalid);
      return;
    }
    if (!builder.isTemplate && !builder.ownerPlayerId) {
      setBuilderError(c.builderErrors.invalidOwner);
      return;
    }
    const uniqueScenarioIds: string[] = [];
    for (const day of MECHANICAL_WEEKDAYS) {
      const plan = builder.days[day];
      if (plan.mode !== 'train') continue;
      for (const scenarioId of plan.scenarioIds) {
        if (!uniqueScenarioIds.includes(scenarioId)) uniqueScenarioIds.push(scenarioId);
      }
    }
    if (uniqueScenarioIds.length === 0) {
      setBuilderError(c.builderErrors.exercisesRequired);
      return;
    }
    const targetRoutineId = builder.routineId ?? mechanicalId('rt', `${name}|${builder.ownerPlayerId}|${clockMs}`);
    const exerciseIdForScenario = new Map<string, string>();
    const exercises: RoutineExercise[] = [];
    for (const scenarioId of uniqueScenarioIds) {
      const scenario = workspace.scenarios.find((row) => row.id === scenarioId);
      if (!scenario) {
        setBuilderError(c.builderErrors.unknownExercise);
        return;
      }
      const category = builder.categories[scenarioId] ?? scenario.category;
      const exerciseId = mechanicalId('rex', `${targetRoutineId}|${builder.effectiveFrom}|${scenarioId}`);
      exerciseIdForScenario.set(scenarioId, exerciseId);
      const snapshotScenario: TrainingScenario = { ...scenario, category };
      exercises.push(routineExerciseFromScenario(snapshotScenario, { id: exerciseId }));
    }
    const perDay: Partial<Record<MechanicalWeekday, string[]>> = {};
    for (const day of MECHANICAL_WEEKDAYS) {
      const plan = builder.days[day];
      if (plan.mode !== 'train' || plan.scenarioIds.length === 0) {
        perDay[day] = [];
        continue;
      }
      if (new Set(plan.scenarioIds).size !== plan.scenarioIds.length) {
        setBuilderError(c.builderErrors.duplicateExerciseInDay);
        return;
      }
      perDay[day] = plan.scenarioIds.map((scenarioId) => exerciseIdForScenario.get(scenarioId) ?? '');
    }
    const targets: Record<string, { targetScore?: number; targetAccuracy?: number; repetitions?: number }> = {};
    for (const scenarioId of uniqueScenarioIds) {
      const raw = builder.targets[scenarioId];
      if (!raw) continue;
      const exerciseId = exerciseIdForScenario.get(scenarioId);
      if (!exerciseId) continue;
      const score = raw.targetScore.trim() ? Number(raw.targetScore) : undefined;
      const accuracyPct = raw.targetAccuracy.trim() ? Number(raw.targetAccuracy) : undefined;
      const repetitions = raw.repetitions.trim() ? Number(raw.repetitions) : undefined;
      if (
        (score !== undefined && !Number.isFinite(score))
        || (accuracyPct !== undefined && (!Number.isFinite(accuracyPct) || accuracyPct < 0 || accuracyPct > 100))
        || (repetitions !== undefined && (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 999))
      ) {
        setBuilderError(c.builderErrors.exercisesRequired);
        return;
      }
      if (score !== undefined || accuracyPct !== undefined || repetitions !== undefined) {
        targets[exerciseId] = {
          ...(score !== undefined ? { targetScore: score } : {}),
          ...(accuracyPct !== undefined ? { targetAccuracy: accuracyPct / 100 } : {}),
          ...(repetitions !== undefined ? { repetitions } : {}),
        };
      }
    }
    const ownerTimezone = timezoneForPlayer(
      workspace,
      workspace.profiles.find((profile) => profile.id === builder.ownerPlayerId),
    );
    const updatedScenarios = workspace.scenarios.map((scenario) => {
      const category = builder.categories[scenario.id];
      if (category && category !== scenario.category) {
        return { ...scenario, category, updatedAt: nowIso };
      }
      return scenario;
    });

    if (builder.routineId) {
      const existing = workspace.routines.find((routine) => routine.id === builder.routineId);
      if (!existing) {
        setBuilderError(c.builderErrors.unknownExercise);
        return;
      }
      const result = addRoutineVersion(
        existing,
        {
          name,
          timezone: builder.isTemplate ? teamTimezone : ownerTimezone,
          exercises,
          days: perDay,
          targets,
          effectiveFrom: builder.effectiveFrom,
          effectiveTo: builder.effectiveTo || null,
          notes: builder.description.trim() || undefined,
          nowIso,
        },
        today,
      );
      if (!result.ok || !result.routine) {
        if (result.error === 'effective_from_before_today') setBuilderError(c.builderErrors.effectiveFromBeforeToday);
        else if (result.error === 'duplicate_exercise_in_day') setBuilderError(c.builderErrors.duplicateExerciseInDay);
        else if (result.error === 'unknown_exercise') setBuilderError(c.builderErrors.unknownExercise);
        else if (result.error === 'invalid_effective_to') setBuilderError(c.builderErrors.effectiveToInvalid);
        else setBuilderError(c.builderErrors.effectiveFromInvalid);
        return;
      }
      const audit = addAudit(
        workspace.audit,
        'routine-versioned',
        lang === 'es' ? `Nueva versión de rutina: ${name} (v${result.routine.versions[result.routine.versions.length - 1]?.version ?? '?'})` : `New routine version: ${name} (v${result.routine.versions[result.routine.versions.length - 1]?.version ?? '?'})`,
        {
          playerId: result.routine.ownerPlayerId,
          entityType: 'routine',
          entityId: result.routine.id,
          details: { effectiveFrom: builder.effectiveFrom, previousVersions: existing.versions.length },
        },
      );
      applyPatch({
        routines: workspace.routines.map((routine) => (routine.id === result.routine!.id ? result.routine! : routine)),
        scenarios: updatedScenarios,
        audit,
      });
      setBuilder({
        ...builder,
        routineId: result.routine.id,
        isTemplate: result.routine.isTemplate,
        ownerPlayerId: result.routine.ownerPlayerId ?? '',
        effectiveFrom: today,
        effectiveTo: '',
      });
      pushNotice('ok', c.builderSavedVersion);
      return;
    }

    const created = createRoutineWithVersion({
      routineId: targetRoutineId,
      name,
      ownerPlayerId: builder.isTemplate ? null : builder.ownerPlayerId,
      isTemplate: builder.isTemplate,
      timezone: builder.isTemplate ? teamTimezone : ownerTimezone,
      exercises,
      days: perDay,
      targets,
      effectiveFrom: builder.effectiveFrom,
      effectiveTo: builder.effectiveTo || null,
      notes: builder.description.trim() || undefined,
      nowIso,
    });
    if (!created.ok || !created.routine) {
      if (created.error === 'duplicate_exercise_in_day') setBuilderError(c.builderErrors.duplicateExerciseInDay);
      else if (created.error === 'unknown_exercise') setBuilderError(c.builderErrors.unknownExercise);
      else if (created.error === 'invalid_effective_to') setBuilderError(c.builderErrors.effectiveToInvalid);
      else setBuilderError(c.builderErrors.exercisesRequired);
      return;
    }
    let assignments = workspace.assignments;
    let assignError: string | null = null;
    let audit = addAudit(workspace.audit, 'routine-created', lang === 'es' ? `Rutina creada: ${created.routine.name}` : `Routine created: ${created.routine.name}`, {
      playerId: created.routine.ownerPlayerId,
      entityType: 'routine',
      entityId: created.routine.id,
      details: { exercises: created.routine.versions[0]?.exercises.length ?? 0, effectiveFrom: builder.effectiveFrom },
    });
    if (!created.routine.isTemplate && created.routine.ownerPlayerId) {
      const assigned = assignRoutineToPlayer(workspace.assignments, {
        id: mechanicalId('as', `${created.routine.ownerPlayerId}|${created.routine.id}`),
        playerId: created.routine.ownerPlayerId,
        routineId: created.routine.id,
        startDate: builder.effectiveFrom,
        routineExists: true,
        createdAt: nowIso,
      });
      if (assigned.ok && assigned.assignments) {
        assignments = assigned.assignments;
        audit = addAudit(audit, 'assignment-changed', lang === 'es' ? `Rutina asignada a ${workspace.profiles.find((profile) => profile.id === created.routine!.ownerPlayerId)?.player ?? created.routine.ownerPlayerId}` : `Routine assigned to ${workspace.profiles.find((profile) => profile.id === created.routine!.ownerPlayerId)?.player ?? created.routine.ownerPlayerId}`, {
          playerId: created.routine.ownerPlayerId,
          entityType: 'routine',
          entityId: created.routine.id,
          details: { startDate: builder.effectiveFrom },
        });
      } else {
        assignError = c.assignErrorOverlap;
      }
    }
    applyPatch({
      routines: [...workspace.routines, created.routine],
      assignments,
      scenarios: updatedScenarios,
      audit,
    });
    setBuilder({
      ...builder,
      routineId: created.routine.id,
      isTemplate: created.routine.isTemplate,
      ownerPlayerId: created.routine.ownerPlayerId ?? '',
      effectiveFrom: today,
      effectiveTo: '',
    });
    pushNotice('ok', assignError ? `${c.builderSavedNew} ${assignError}` : c.builderSavedNew);
  };

  const handleDuplicateRoutine = (routine: TrainingRoutine) => {
    const copyId = mechanicalId('rt', `${routine.id}|${c.duplicateNameSuffix}|${clockMs}|${workspace.routines.length}`);
    const copy = cloneRoutine(routine, {
      newId: copyId,
      ownerPlayerId: routine.ownerPlayerId,
      isTemplate: routine.isTemplate,
      name: `${routine.name} (${c.duplicateNameSuffix})`,
      nowIso,
    });
    const audit = addAudit(workspace.audit, 'routine-cloned', lang === 'es' ? `Rutina duplicada como copia independiente: ${copy.name}` : `Routine duplicated: ${copy.name}`, {
      playerId: copy.ownerPlayerId,
      entityType: 'routine',
      entityId: copy.id,
      details: { sourceRoutineId: routine.id },
    });
    applyPatch({ routines: [...workspace.routines, copy], audit });
    loadRoutineIntoBuilder(copy);
    setView('routines');
    pushNotice('ok', c.duplicated);
  };

  const handleSaveAsTemplate = (routine: TrainingRoutine) => {
    const copyId = mechanicalId('rt', `${routine.id}|${c.templateNameSuffix}|${clockMs}|${workspace.routines.length}`);
    const template = cloneRoutine(routine, {
      newId: copyId,
      ownerPlayerId: null,
      isTemplate: true,
      name: `${routine.name} (${c.templateNameSuffix})`,
      nowIso,
    });
    const audit = addAudit(workspace.audit, 'routine-cloned', lang === 'es' ? `Plantilla independiente creada desde ${routine.name}` : `Template created from ${routine.name}`, {
      playerId: null,
      entityType: 'routine',
      entityId: template.id,
      details: { sourceRoutineId: routine.id },
    });
    applyPatch({ routines: [...workspace.routines, template], audit });
    pushNotice('ok', c.savedAsTemplate);
  };

  const handleArchiveRoutine = (routine: TrainingRoutine) => {
    if (pendingArchiveId !== routine.id) {
      setPendingArchiveId(routine.id);
      return;
    }
    setPendingArchiveId(null);
    const archived = archiveRoutine(routine, nowIso);
    const closedDate = addDaysIso(today, -1);
    const assignments = workspace.assignments.map((assignment) =>
      assignment.routineId === routine.id && assignment.playerId && assignment.active
        ? { ...assignment, endDate: closedDate, active: false }
        : assignment,
    );
    const audit = addAudit(workspace.audit, 'routine-archived', lang === 'es' ? `Rutina archivada: ${routine.name}` : `Routine archived: ${routine.name}`, {
      playerId: routine.ownerPlayerId,
      entityType: 'routine',
      entityId: routine.id,
      details: { closedAssignmentsThrough: closedDate },
    });
    applyPatch({
      routines: workspace.routines.map((row) => (row.id === routine.id ? archived : row)),
      assignments,
      audit,
    });
    if (builder.routineId === routine.id) resetBuilderNew();
    pushNotice('ok', c.archivedNotice);
  };

  const canStartAssignment = (playerId: string, startDate: string): boolean => {
    if (!isValidIsoDate(startDate)) return false;
    return !workspace.assignments.some(
      (assignment) => assignment.playerId === playerId && assignment.startDate >= startDate,
    );
  };

  const handleAssignRoutine = () => {
    if (!effectiveAssignPlayerId) {
      pushNotice('error', c.assignErrorPlayer);
      return;
    }
    const routine = workspace.routines.find((row) => row.id === assignRoutineId && row.status === 'active');
    if (!routine) {
      pushNotice('error', c.assignErrorRoutine);
      return;
    }
    if (!isValidIsoDate(assignStartDate)) {
      pushNotice('error', c.assignErrorDate);
      return;
    }
    if (routine.isTemplate) {
      handleUseTemplate(routine);
      return;
    }
    const assigned = assignRoutineToPlayer(workspace.assignments, {
      id: mechanicalId('as', `${effectiveAssignPlayerId}|${routine.id}|${assignStartDate}`),
      playerId: effectiveAssignPlayerId,
      routineId: routine.id,
      startDate: assignStartDate,
      routineExists: true,
      createdAt: nowIso,
    });
    if (!assigned.ok || !assigned.assignments) {
      pushNotice('error', assigned.error === 'overlapping_start' ? c.assignErrorOverlap : c.assignErrorDate);
      return;
    }
    const audit = addAudit(workspace.audit, 'assignment-changed', lang === 'es' ? `Rutina ${routine.name} asignada` : `Routine ${routine.name} assigned`, {
      playerId: effectiveAssignPlayerId,
      entityType: 'routine',
      entityId: routine.id,
      details: { startDate: assignStartDate },
    });
    applyPatch({ assignments: assigned.assignments, audit });
    pushNotice('ok', c.assignedOk);
  };

  const handleUseTemplate = (template: TrainingRoutine) => {
    if (!effectiveAssignPlayerId) {
      pushNotice('error', c.assignErrorPlayer);
      return;
    }
    if (!isValidIsoDate(assignStartDate)) {
      pushNotice('error', c.assignErrorDate);
      return;
    }
    if (!canStartAssignment(effectiveAssignPlayerId, assignStartDate)) {
      pushNotice('error', c.assignErrorOverlap);
      return;
    }
    const playerName = workspace.profiles.find((profile) => profile.id === effectiveAssignPlayerId)?.player ?? effectiveAssignPlayerId;
    const newRoutineId = mechanicalId('rt', `${template.id}|${effectiveAssignPlayerId}|${clockMs}|${workspace.routines.length}`);
    const copy = cloneRoutine(template, {
      newId: newRoutineId,
      ownerPlayerId: effectiveAssignPlayerId,
      isTemplate: false,
      name: `${template.name}${SEP}${playerName}`,
      nowIso,
    });
    const assigned = assignRoutineToPlayer(workspace.assignments, {
      id: mechanicalId('as', `${effectiveAssignPlayerId}|${copy.id}|${assignStartDate}`),
      playerId: effectiveAssignPlayerId,
      routineId: copy.id,
      startDate: assignStartDate,
      routineExists: true,
      createdAt: nowIso,
    });
    if (!assigned.ok || !assigned.assignments) {
      pushNotice('error', c.assignErrorOverlap);
      return;
    }
    const audit = addAudit(workspace.audit, 'routine-cloned', lang === 'es' ? `Plantilla ${template.name} copiada a rutina propia de ${playerName}` : `Template ${template.name} copied to a routine for ${playerName}`, {
      playerId: effectiveAssignPlayerId,
      entityType: 'routine',
      entityId: copy.id,
      details: { templateId: template.id, startDate: assignStartDate },
    });
    applyPatch({ routines: [...workspace.routines, copy], assignments: assigned.assignments, audit });
    pushNotice('ok', c.templateCopied);
  };

  // ---- API integration ---------------------------------------------------
  const apiCall = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (props.demoMode || props.onExitDemo) throw new ApiCallFailure(c.seedDone, true);
    let response: Response;
    try {
      response = await fetch(`${props.apiBase.replace(/\/$/, '')}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      });
    } catch {
      throw new ApiCallFailure(c.apiUnavailable, true);
    }
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const code = payload && typeof payload === 'object' && 'code' in payload ? payload.code : null;
      // The API can include local paths and diagnostics in its detail field.
      // Translate stable error codes without exposing that detail in a shared view.
      switch (code) {
        case 'invalid_file':
        case 'duplicate_file': throw new ApiCallFailure(c.invalidResults, false);
        case 'payload_too_large': throw new ApiCallFailure(c.resultsTooLarge, false);
        case 'multiple_installations': throw new ApiCallFailure(lang === 'es'
          ? 'Elige una sola instalación con AIMTRACKER_KOVAAKS_ROOTS y reinicia la aplicación.'
          : 'Select a single installation using AIMTRACKER_KOVAAKS_ROOTS and restart the app.', false);
        case 'shared_profiles': throw new ApiCallFailure(lang === 'es'
          ? 'Importación detenida. Usa una carpeta separada que solo contenga resultados de este perfil.'
          : 'Import stopped. Use a separate folder containing only results for this profile.', false);
        case 'kovaaks_not_found': throw new ApiCallFailure(c.gameMissing, false);
        case 'kovaaks_scan_failed': throw new ApiCallFailure(c.scanFailed, false);
        case 'receiver_not_configured':
        case 'invalid_receiver_url':
        case 'receiver_unavailable': throw new ApiCallFailure(c.receiverUnavailable, false);
        default: throw new ApiCallFailure(`${c.apiError} (HTTP ${response.status})`, false);
      }
    }
    return payload as T;
  };

  const importIntoWorkspace = (scan: KovaaksScanResponse, source: MechanicalImportBatch['source']):
    | { patch: Partial<MechanicalWorkspace>; outcome: ReturnType<typeof importKovaaksScan>; corrections: number }
    | null => {
    if (!selectedPlayerId) {
      pushNotice('error', c.missingProfileForAction);
      return null;
    }
    const batchId = mechanicalId('bat', `${selectedPlayerId}|${source}|${clockMs}|${workspace.batches.length}`);
    const outcome = importKovaaksScan({
      workspace,
      playerId: selectedPlayerId,
      scan,
      source,
      importedAtMs: clockMs,
      importedAtIso: nowIso,
      batchId,
      auditId: mechanicalId('aud', `${selectedPlayerId}|import|${batchId}`),
      // Limit the size of a single response, never truncate an existing history.
      maxAttempts: 150_000,
    });
    if (!outcome.ok) {
      pushNotice('error', c.apiError);
      return null;
    }
    const oldIds = new Set(workspace.attempts.map((attempt) => attempt.id));
    const addedAttempts = outcome.attempts.filter((attempt) => !oldIds.has(attempt.id));
    const afterWorkspace: MechanicalWorkspace = {
      ...workspace,
      attempts: outcome.attempts,
      scenarios: outcome.scenarios,
      batches: outcome.batches,
      audit: outcome.audit,
    };
    const affectedDates = Array.from(
      new Set(addedAttempts.filter((attempt) => attempt.playerId === selectedPlayerId).map((attempt) => dateInTimezone(attempt.challengeStartUtcMs, selectedTimezone))),
    ).sort();
    const corrections: MechanicalAuditEvent[] = [];
    if (affectedDates.length > 0 && affectedDates.length <= 400) {
      const beforeEngine = createMechanicalEngine(workspace, { today, nowMs: clockMs });
      const afterEngine = createMechanicalEngine(afterWorkspace, { today, nowMs: clockMs });
      for (const date of affectedDates) {
        const beforeDay = beforeEngine.resolveDay(selectedPlayerId, date);
        const afterDay = afterEngine.resolveDay(selectedPlayerId, date);
        if (afterDay.state !== 'COMPLETED' && afterDay.state !== 'PARTIAL') continue;
        for (const afterResult of afterDay.results) {
          if (afterResult.state !== 'COMPLETED' || !afterResult.official) continue;
          const beforeResult = beforeDay.results.find(
            (result) => result.exerciseId === afterResult.exerciseId || result.order === afterResult.order,
          );
          const beforeId = beforeResult?.official?.attempt.id ?? null;
          const afterId = afterResult.official.attempt.id;
          if (beforeId === afterId) continue;
          const shouldAudit = beforeId !== null || beforeDay.state === 'MISSED' || beforeDay.state === 'PARTIAL';
          if (!shouldAudit) continue;
          corrections.push({
            id: mechanicalId('aud', `${selectedPlayerId}|correct|${date}|${afterResult.exerciseId}|${afterId}`),
            at: nowIso,
            atMs: clockMs,
            actor: 'system',
            type: 'official-recalculated',
            playerId: selectedPlayerId,
            entityType: 'official-result',
            entityId: `${selectedPlayerId}|${date}|${afterResult.exerciseId}`,
            summary: lang === 'es' ? `Resultado oficial recalculado para ${afterResult.scenarioName} el ${date}` : `Official score recalculated for ${afterResult.scenarioName} on ${date}`,
            details: {
              date,
              scenarioName: afterResult.scenarioName,
              previousAttemptId: beforeId,
              newAttemptId: afterId,
              previousScore: beforeResult?.official?.attempt.score ?? null,
              newScore: afterResult.official.attempt.score,
            },
          });
        }
      }
    }
    const audit = [...outcome.audit, ...corrections];
    const imported = audit[workspace.audit.length];
    if (imported?.type === 'import-batch') {
      imported.summary = lang === 'es'
        ? `Importación: ${outcome.added} nuevos, ${outcome.duplicatesIgnored} omitidos, ${outcome.rejectedCount} rechazados`
        : `Import: ${outcome.added} new, ${outcome.duplicatesIgnored} skipped, ${outcome.rejectedCount} rejected`;
    }
    return {
      patch: {
        attempts: outcome.attempts,
        scenarios: outcome.scenarios,
        batches: outcome.batches,
        audit,
      },
      outcome,
      corrections: corrections.length,
    };
  };

  const latestWorkspace = useRef<MechanicalWorkspace | null>(workspace);
  useEffect(() => {
    latestWorkspace.current = workspace;
    return () => { latestWorkspace.current = null; };
  }, [workspace]);

  const readResult = async (file: File) => new Promise<{name: string; base64: string}>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new ApiCallFailure(c.invalidResults, false));
    reader.onload = () => resolve({ name: file.name, base64: String(reader.result).split(',')[1] });
    reader.readAsDataURL(file);
  });

  const handleScanLocal = async (files?: File[]) => {
    if (props.demoMode || props.onExitDemo || busy) return;
    if (files && (!files.length || files.some(file => !/\.(csv|perf)$/i.test(file.name) || file.size === 0))) {
      pushNotice('error', c.invalidResults);
      return;
    }
    // Leave room for base64 expansion, file names and JSON overhead.
    if (files && (files.length > 1000 || files.reduce((n, f) => n + f.size, 0) > 22 * 1024 * 1024)) {
      pushNotice('error', c.resultsTooLarge);
      return;
    }
    if (!selectedPlayerId) {
      pushNotice('error', c.missingProfileForAction);
      return;
    }
    if (!selectedProfile || !window.confirm(lang === 'es'
      ? `¿Todos los resultados seleccionados pertenecen a ${selectedProfile.player}? Cancela si compartes la instalación o tienes dudas.`
      : `Do all results selected belong to ${selectedProfile.player}? Cancel if the installation is shared or you are unsure.`
    )) return;
    setBusy('scan');
    try {
      const request = files
        ? { timezone_name: selectedTimezone, files: await Promise.all(files.map(readResult)) }
        : { timezone_name: selectedTimezone, guard_ms: 1500, root: props.scanRoot?.trim() || undefined };
      const scan = await apiCall<KovaaksScanResponse>(
        files ? '/api/mechanical/import-files' : '/api/mechanical/scan-local',
        { method: 'POST', body: JSON.stringify(request) },
      );
      if (latestWorkspace.current !== workspace) {
        pushNotice('error', c.scanStale);
        return;
      }
      // A hand-picked subset can never certify that a missing attempt was skipped.
      const result = files
        ? importIntoWorkspace({ ...scan, full_scan: false }, 'manual')
        : importIntoWorkspace(scan, 'local-folder');
      if (result) {
        applyPatch(result.patch);
        const { outcome } = result;
        const summary = `${c.scanOk}: ${scan.files_scanned ?? 0} ${c.scanSummary.split(',')[0]}, ${outcome.added} +, ${outcome.duplicatesIgnored} =, ${outcome.rejectedCount} !`;
        pushNotice(outcome.rejectedCount ? 'info' : 'ok',
          outcome.added || outcome.rejectedCount || outcome.duplicatesIgnored ? summary : c.scanNoNew);
        setApiDown(false);
      }
    } catch (error) {
      const failure = error as ApiCallFailure;
      if (failure.network) setApiDown(true);
      pushNotice('error', failure.message || c.apiError);
    } finally {
      setBusy(null);
    }
  };

  const handleRefreshDevices = async () => {
    setBusy('devices');
    try {
      const payload = await apiCall<Record<string, unknown>>('/api/mechanical/devices');
      const devicesRaw = Array.isArray(payload.devices) ? (payload.devices as Array<Record<string, unknown>>) : [];
      const devices = mergeDevicesFromReceiver(workspace.devices, devicesRaw, nowIso);
      const pairingCodes = Array.isArray(payload.pairingCodes) ? (payload.pairingCodes as Array<Record<string, unknown>>) : [];
      const stats = (payload.stats as Record<string, unknown> | undefined) ?? null;
      setRemoteInfo({ pairingCodes, stats });
      applyPatch({ devices });
      pushNotice('ok', c.devicesRefreshed);
      setApiDown(false);
    } catch (error) {
      const failure = error as ApiCallFailure;
      if (failure.network) setApiDown(true);
      pushNotice('error', failure.message || c.apiError);
    } finally {
      setBusy(null);
    }
  };

  const handleGeneratePairing = async () => {
    if (!selectedPlayerId || !selectedProfile) {
      pushNotice('error', c.pairingPlayerRequired);
      return;
    }
    setBusy('pairing');
    try {
      const payload = await apiCall<Record<string, unknown>>('/api/mechanical/devices/pairing', {
        method: 'POST',
        body: JSON.stringify({ playerId: selectedPlayerId, playerName: selectedProfile.player }),
      });
      const code = typeof payload.code === 'string' ? payload.code : '';
      const expiresAtMs = typeof payload.expiresAtMs === 'number' ? payload.expiresAtMs : clockMs + 15 * 60_000;
      setPairingInfo({ code, playerName: typeof payload.playerName === 'string' ? payload.playerName : selectedProfile.player, expiresAtMs });
      pushNotice('ok', c.pairingCodeReady);
      setApiDown(false);
    } catch (error) {
      const failure = error as ApiCallFailure;
      if (failure.network) setApiDown(true);
      pushNotice('error', failure.message || c.apiError);
    } finally {
      setBusy(null);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    if (pendingRevokeId !== deviceId) {
      setPendingRevokeId(deviceId);
      return;
    }
    setPendingRevokeId(null);
    setBusy(`revoke:${deviceId}`);
    try {
      await apiCall('/api/mechanical/devices/' + encodeURIComponent(deviceId) + '/revoke', {
        method: 'POST',
        body: JSON.stringify({ reason: 'revocado por el coach' }),
      });
      const devices = workspace.devices.map((device) =>
        device.id === deviceId ? { ...device, status: 'revoked' as const, note: nowIso } : device,
      );
      const audit = addAudit(workspace.audit, 'device-revoked', lang === 'es' ? `Dispositivo revocado: ${workspace.devices.find((device) => device.id === deviceId)?.name ?? deviceId}` : `Device revoked: ${workspace.devices.find((device) => device.id === deviceId)?.name ?? deviceId}`, {
        entityType: 'device',
        entityId: deviceId,
      });
      applyPatch({ devices, audit });
      pushNotice('ok', c.revokedNotice);
      setApiDown(false);
    } catch (error) {
      const failure = error as ApiCallFailure;
      if (failure.network) setApiDown(true);
      pushNotice('error', failure.message || c.apiError);
    } finally {
      setBusy(null);
    }
  };

  const handlePullReceived = async () => {
    if (!selectedPlayerId) {
      pushNotice('error', c.missingProfileForAction);
      return;
    }
    setBusy('pull');
    try {
      const queryPlayer = `playerId=${encodeURIComponent(selectedPlayerId)}`;
      const [receivedPayload, batchesPayload, devicesPayload] = await Promise.all([
        apiCall<Record<string, unknown>>(`/api/mechanical/received?${queryPlayer}&afterRowId=0&limit=5000`),
        apiCall<Record<string, unknown>>(`/api/mechanical/batches?${queryPlayer}&limit=50`),
        apiCall<Record<string, unknown>>('/api/mechanical/devices'),
      ]);
      const devicesRaw = Array.isArray(devicesPayload.devices) ? (devicesPayload.devices as Array<Record<string, unknown>>) : [];
      const devices = mergeDevicesFromReceiver(workspace.devices, devicesRaw, nowIso);
      const pairingCodes = Array.isArray(devicesPayload.pairingCodes) ? (devicesPayload.pairingCodes as Array<Record<string, unknown>>) : [];
      const stats = (devicesPayload.stats as Record<string, unknown> | undefined) ?? null;
      setRemoteInfo({ pairingCodes, stats });
      const receivedAttempts = Array.isArray(receivedPayload.attempts) ? (receivedPayload.attempts as Array<Record<string, unknown>>) : [];
      let page = receivedPayload;
      let cursor = 0;
      while (page.hasMore === true) {
        const next = page.nextAfterRowId;
        if (typeof next !== 'number' || next <= cursor || receivedAttempts.length >= 150_000) {
          throw new Error(c.apiError);
        }
        cursor = next;
        page = await apiCall<Record<string, unknown>>(`/api/mechanical/received?${queryPlayer}&afterRowId=${cursor}&limit=5000`);
        if (!Array.isArray(page.attempts)) throw new Error(c.apiError);
        receivedAttempts.push(...page.attempts);
      }
      if (latestWorkspace.current !== workspace) {
        pushNotice('error', c.scanStale);
        return;
      }
      const batchesRaw = Array.isArray(batchesPayload.batches) ? (batchesPayload.batches as Array<Record<string, unknown>>) : [];
      if (receivedAttempts.length > 0) {
        const scanAttempts = receivedAttempts
          .map((raw) => scanAttemptFromReceiver(raw))
          .filter((attempt): attempt is NonNullable<typeof attempt> => attempt !== null);
        const latestBatch = batchesRaw[0];
        const starts = scanAttempts.map((attempt) => attempt.challenge_start_utc_ms).filter((value): value is number => typeof value === 'number');
        const ends = scanAttempts.map((attempt) => attempt.challenge_end_utc_ms).filter((value): value is number => typeof value === 'number');
        const scan: KovaaksScanResponse = {
          attempts: scanAttempts,
          rejected: [],
          scanned_at_ms: clockMs,
          files_scanned: typeof latestBatch?.filesScanned === 'number' ? latestBatch.filesScanned : 0,
          full_scan: latestBatch?.fullScan === true && !latestBatch.rejected && scanAttempts.length === receivedAttempts.length,
          coverage_start_utc_ms:
            typeof latestBatch?.coverageStartUtcMs === 'number'
              ? latestBatch.coverageStartUtcMs
              : starts.length > 0
                ? starts.reduce((a, b) => Math.min(a, b))
                : null,
          coverage_end_utc_ms:
            typeof latestBatch?.coverageEndUtcMs === 'number'
              ? latestBatch.coverageEndUtcMs
              : ends.length > 0
                ? ends.reduce((a, b) => Math.max(a, b))
                : null,
        };
        const result = importIntoWorkspace(scan, 'sync-client');
        if (result) {
          applyPatch({ ...result.patch, devices });
          pushNotice('ok', c.pullOk);
        }
      } else {
        let batches = workspace.batches;
        let audit = workspace.audit;
        const latestBatch = batchesRaw[0];
        if (latestBatch && typeof latestBatch.id === 'string') {
          const localBatchId = `recv_${latestBatch.id}`;
          if (!workspace.batches.some((batch) => batch.id === localBatchId)) {
            const receivedCount = typeof latestBatch.received === 'number' ? latestBatch.received : 0;
            const rejectedCount = typeof latestBatch.rejected === 'number' ? latestBatch.rejected : 0;
            const importedBatch: MechanicalImportBatch = {
              id: localBatchId,
              playerId: selectedPlayerId,
              source: 'sync-client',
              importedAt: nowIso,
              importedAtMs: clockMs,
              filesScanned: typeof latestBatch.filesScanned === 'number' ? latestBatch.filesScanned : 0,
              attemptsReceived: receivedCount,
              attemptsAdded: 0,
              duplicatesIgnored: receivedCount,
              rejectedCount,
              rejectedDetails: [],
              coverageStartUtcMs: typeof latestBatch.coverageStartUtcMs === 'number' ? latestBatch.coverageStartUtcMs : null,
              coverageEndUtcMs: typeof latestBatch.coverageEndUtcMs === 'number' ? latestBatch.coverageEndUtcMs : null,
              fullScan: latestBatch.fullScan !== false,
              warnings: [],
            };
            batches = [...workspace.batches, importedBatch];
            audit = addAudit(workspace.audit, 'import-batch', lang === 'es' ? 'Lote recibido sin intentos nuevos' : 'Batch received with no new attempts', {
              playerId: selectedPlayerId,
              entityType: 'import-batch',
              entityId: importedBatch.id,
              details: { source: 'sync-client', received: receivedCount },
            });
          }
        }
        applyPatch({ devices, batches, audit });
        pushNotice('info', c.pullNone);
      }
      setApiDown(false);
    } catch (error) {
      const failure = error as ApiCallFailure;
      if (failure.network) setApiDown(true);
      pushNotice('error', failure.message || c.apiError);
    } finally {
      setBusy(null);
    }
  };

  const handleAutoSyncNow = async () => {
    if (!props.autoSync) {
      await handlePullReceived();
      return;
    }
    setBusy('autosync');
    try {
      const result = await props.autoSync.syncNow();
      if (result.ok) {
        pushNotice('ok', `${c.autoSyncDone} +${result.added} / ~${result.updated}`);
      } else {
        pushNotice('error', result.lastError ?? c.apiError);
        if (result.state === 'offline') setApiDown(true);
      }
    } finally {
      setBusy(null);
    }
  };

  // ---- Rendering helpers -------------------------------------------------
  const renderSummary = () => {
    const summary = teamSummary;
    const seedVisible = workspace.profiles.length === 0;
    return (
      <div className="mech-stack" data-testid="mech-view-summary">
        {seedVisible ? (
          <div className="mech-empty mech-empty-large">
            <h3>{c.noProfilesTitle}</h3>
            <p>{c.noProfilesBody}</p>
            {!props.onRequestDemo && !props.demoMode && <>
            <p className="mech-muted">{c.seedSyntheticNote}</p>
            <div className="mech-inline-actions">
              <button type="button" className="btn btn-primary" onClick={handleSeedSynthetic} data-testid="mech-seed-synthetic">
                {c.seedSynthetic}
              </button>
            </div>
            </>}
            <div className="mech-divider" />
            <h4>{c.linkPlayer}</h4>
            <LinkPlayerForm
              rosterPlayers={props.rosterPlayers}
              existingPlayers={workspace.profiles.map((profile) => profile.player)}
              defaultTimezone={teamTimezone}
              c={c}
              onLink={handleLinkPlayer}
            />
          </div>
        ) : null}

        <div className="mech-toolbar">
          <div className="mech-date-controls">
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => setSelectedDate(addDaysIso(selectedDate, -1))} aria-label={c.dayBefore}>
              ←
            </button>
            <label className="mech-field mech-field-inline">
              <span>{c.date}</span>
              <input type="date" value={selectedDate} onChange={(event) => setSelectedDate(event.target.value || today)} data-testid="mech-summary-date" />
            </label>
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => setSelectedDate(addDaysIso(selectedDate, 1))} aria-label={c.nextDay}>
              →
            </button>
            <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => setSelectedDate(today)}>
              {c.today}
            </button>
          </div>
          <div className="mech-inline-actions">
            {!seedVisible && !props.onExitDemo && !props.onRequestDemo && !props.demoMode ? (
              <button type="button" className="btn btn-secondary mech-btn-sm" onClick={handleSeedSynthetic} data-testid="mech-seed-synthetic">
                {c.seedSynthetic}
              </button>
            ) : null}
          </div>
        </div>

        {workspace.profiles.length > 0 ? (
          <>
            <div className="mech-metric-grid" data-testid="mech-summary-cards">
              <MetricCard label={c.activePlayers} value={String(summary.activePlayers)} note={`${summary.playersWithRoutine} ${c.withRoutine} · ${summary.playersWithoutRoutine} ${c.withoutRoutine}`} />
              <MetricCard label={c.completed} value={`${summary.completed}/${summary.scheduled}`} note={c.summaryCards} tone="good" />
              <MetricCard label={c.observed} value={fmtPercentRate(summary.observedRate, lang)} note={c.observedHint} />
              <MetricCard label={c.evaluable} value={fmtPercentRate(summary.evaluableRate, lang)} note={c.evaluableHint} />
              <MetricCard label={c.lastSession} value={summary.lastSessionAtMs ? fmtDateTime(summary.lastSessionAtMs, teamTimezone, lang) : DASH} />
              <MetricCard label={c.alerts} value={String(summary.alerts.length)} note={summary.alerts.length === 0 ? c.noAlerts : undefined} tone={summary.alerts.length > 0 ? 'warn' : undefined} />
            </div>

            <SectionCard title={c.tabs.summary} subtitle={`${fmtDate(selectedDate, lang)}${SEP}${c.syncStatus}`} testId="mech-team-summary">
              <div className="mech-table-wrap">
                <table className="mech-table mech-table-summary" data-testid="mech-team-table">
                  <thead>
                    <tr>
                      <th>{c.player}</th>
                      <th>{c.routine}</th>
                      <th>{c.completed}</th>
                      <th>{c.observed}</th>
                      <th>{c.state}</th>
                      <th>{c.lastSession}</th>
                      <th>{c.syncStatus}</th>
                      <th>{c.variation}</th>
                      <th>{c.actions}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.players.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="mech-muted">{c.teamTableEmpty}</td>
                      </tr>
                    ) : null}
                    {summary.players.map((player) => {
                      const day = player.day;
                      const coverage = day.coverage;
                      const coverageText = !coverage.hasSource
                        ? c.coverageNone
                        : coverage.complete
                          ? `${c.coverageComplete}${coverage.coveredFromDate ? ` · ${coverage.coveredFromDate}` : ''}`
                          : `${c.coveragePartial}${coverage.rejectedFiles > 0 ? ` · ${coverage.rejectedFiles}` : ''}`;
                      return (
                        <tr key={player.playerId} data-testid={`mech-team-row-${player.playerId}`} className={player.active ? '' : 'mech-row-inactive'}>
                          <td>
                            <strong>{player.playerName}</strong>
                            {!player.active ? <span className="mech-tag">{c.inactivePlayer}</span> : null}
                          </td>
                          <td className="mech-routine-cell">
                            {day.routineName ? (
                              <>
                                <span>{day.routineName}</span>
                                {day.routineVersionNumber ? <span className="mech-muted mech-small">{c.versionShort} {day.routineVersionNumber}</span> : null}
                              </>
                            ) : (
                              <span className="mech-muted">{day.state === 'NO_ROUTINE' ? stateLabel('NO_ROUTINE', c) : DASH}</span>
                            )}
                          </td>
                          <td>{day.scheduled > 0 ? `${day.completed}/${day.effectiveScheduled}` : DASH}</td>
                          <td>{fmtPercentRate(day.observedRate, lang)}</td>
                          <td><StateBadge state={day.state} c={c} /></td>
                          <td>{player.lastAttemptAtMs ? fmtDateTime(player.lastAttemptAtMs, selectedTimezone, lang) : DASH}</td>
                          <td className="mech-sync-cell">
                            <span className="mech-small">{coverageText}</span>
                            {coverage.lastSyncAtMs ? <span className="mech-muted mech-small">{fmtDateTime(coverage.lastSyncAtMs, teamTimezone, lang)}</span> : null}
                          </td>
                          <td>{fmtSignedPercent(variationByPlayer.get(player.playerId), lang)}</td>
                          <td>
                            <button
                              type="button"
                              className="btn btn-ghost mech-btn-sm"
                              onClick={() => {
                                setSelectedPlayerId(player.playerId);
                                setView('daily');
                              }}
                            >
                              {c.details}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </SectionCard>

            <SectionCard title={c.alerts} testId="mech-alerts">
              {summary.alerts.length === 0 ? (
                <p className="mech-muted">{c.noAlerts}</p>
              ) : (
                <ul className="mech-alert-list">
                  {summary.alerts.map((alert, index) => (
                    <li key={`${alert.code}-${index}`} className={`mech-alert mech-alert-${alert.severity}`}>
                      <AlertTriangle size={16} aria-hidden="true" />
                      <span>
                        {alert.code === 'player_unverified' && `${workspace.profiles.find((profile) => profile.id === alert.playerId)?.player ?? alert.playerId}: ${String(alert.params?.count ?? '')} × ${stateLabel('UNVERIFIED', c)}`}
                        {alert.code === 'player_sync_pending' && `${workspace.profiles.find((profile) => profile.id === alert.playerId)?.player ?? alert.playerId}: ${c.syncPending}`}
                        {alert.code === 'device_revoked' && `${c.revokeDevice}: ${String(alert.params?.device ?? '')}`}
                        {alert.code === 'device_stale' && `${c.lastSeen}: ${String(alert.params?.device ?? '')} (${String(alert.params?.hours ?? '')} h)`}
                        {alert.code === 'shared_steam_profiles' && `${String(alert.params?.device ?? '')}: ${c.sharedProfilesWarning}`}
                        {alert.code === 'player_unlinked' && c.missingProfileForAction}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>

            <SectionCard title={c.profilesTitle} subtitle={c.linkPlayer} testId="mech-profiles">
              <div className="mech-profile-grid">
                {workspace.profiles.map((profile) => (
                  <details key={profile.id} className="mech-profile-card" data-testid={`mech-profile-${profile.id}`}>
                    <summary>
                      <strong>{profile.player}</strong>
                      <span className={`mech-tag ${profile.active ? 'mech-tag-good' : ''}`}>{profile.active ? c.activePlayer : c.inactivePlayer}</span>
                      <span className="mech-muted mech-small">{profile.timezone}</span>
                    </summary>
                    <ProfileEditor profile={profile} c={c} onSave={handleSaveProfile} />
                  </details>
                ))}
              </div>
              <div className="mech-divider" />
              <h4>{c.linkPlayer}</h4>
              <LinkPlayerForm
                rosterPlayers={props.rosterPlayers}
                existingPlayers={workspace.profiles.map((profile) => profile.player)}
                defaultTimezone={teamTimezone}
                c={c}
                onLink={handleLinkPlayer}
              />
            </SectionCard>
          </>
        ) : null}
      </div>
    );
  };

  const renderDailyResultRow = (day: ResolvedTrainingDay, result: ResolvedExerciseResult) => {
    const key = `${day.date}|${result.exerciseId}`;
    const open = Boolean(expandedOrders[key]);
    const official = result.official;
    const prevMean = official && previousMeans.get(scenarioRevisionKey(official.attempt.scenarioName, official.attempt.scenarioHash));
    const prevAverage = prevMean && prevMean.count > 0 ? prevMean.sum / prevMean.count : null;
    const vsHistory =
      official && prevAverage !== null && prevAverage !== 0
        ? ((official.attempt.score - prevAverage) / Math.abs(prevAverage)) * 100
        : null;
    const practice = result.practice;
    const attempt = official?.attempt;
    const explanationText = c.reasons[result.explanation.code as keyof typeof c.reasons] ?? result.explanation.code;
    return (
      <tbody key={result.exerciseId} className={result.state === 'COMPLETED' ? 'mech-official-group' : ''}>
        <tr data-testid={`mech-daily-row-${result.order}`} className={`mech-row-official ${official ? 'has-official' : ''}`}>
          <td>{result.order}</td>
          <td>
            <strong>{result.scenarioName}</strong>
            {result.notes ? <span className="mech-muted mech-small">{result.notes}</span> : null}
          </td>
          <td><span className="mech-tag">{result.category}</span></td>
          <td title={explanationText}>
            <StateBadge state={result.state} c={c} />
            {official ? (
              <span className={`mech-validation mech-block mech-validation-${official.firstAttemptStatus}`}>
                {official.firstAttemptStatus === 'confirmed'
                  ? c.validationConfirmed
                  : official.firstAttemptStatus === 'probable'
                    ? c.validationProbable
                    : c.validationUnconfirmed}
              </span>
            ) : null}
            {result.state !== 'COMPLETED' ? (
              <span className="mech-muted mech-small mech-explanation">{explanationText}</span>
            ) : null}
          </td>
          <td>
            {attempt ? (
              <span className="mech-official-cell">
                <span className="mech-official-flag">{c.officialBadge}</span>
                <strong>{fmtNumber(attempt.score, lang, 2)}</strong>
              </span>
            ) : (
              <span className="mech-muted">{c.noOfficialResult}</span>
            )}
          </td>
          <td>{attempt && typeof attempt.accuracy === 'number' ? fmtPercentRate(attempt.accuracy, lang) : DASH}</td>
          <td>
            {attempt ? (
              <>
                <span>{fmtDateTime(attempt.challengeStartUtcMs, day.timezone, lang)}</span>
                {typeof attempt.durationSeconds === 'number' ? (
                  <span className="mech-muted mech-small mech-block">{fmtNumber(attempt.durationSeconds, lang, 1)} {SECONDS_SUFFIX}</span>
                ) : null}
              </>
            ) : DASH}
          </td>
          <td>
            {practice ? (
              <span>
                <strong>{practice.count}</strong>
                <span className="mech-muted mech-small">{SEP}{c.practiceBest}: {fmtNumber(practice.bestScore, lang, 2)}</span>
              </span>
            ) : (
              <span className="mech-muted">{DASH}</span>
            )}
          </td>
          <td>{vsHistory === null ? <span className="mech-muted">{c.noHistory}</span> : fmtSignedPercent(vsHistory, lang)}</td>
          <td>
            <button
              type="button"
              className="btn btn-ghost mech-btn-sm mech-expand-btn"
              aria-expanded={open}
              onClick={() => setExpandedOrders({ ...expandedOrders, [key]: !open })}
              data-testid={`mech-daily-expand-${result.order}`}
            >
              {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              {open ? c.hideShort : c.attemptsShort}
            </button>
          </td>
        </tr>
        {open ? (
          <tr className="mech-expanded-row">
            <td colSpan={9}>
              <div className="mech-expanded-body">
                {attempt && official ? (
                  <div className="mech-official-detail">
                    <h4>{c.metricsLine}</h4>
                    <dl className="mech-metrics-list">
                      <div><dt>{c.shots}</dt><dd>{fmtNumber(attempt.shotsFired, lang, 0)} ({fmtNumber(attempt.shotsHit, lang, 0)} / {fmtNumber(attempt.shotsMissed, lang, 0)})</dd></div>
                      <div><dt>{c.kills}</dt><dd>{fmtNumber(attempt.kills, lang, 0)}</dd></div>
                      <div><dt>{c.damage}</dt><dd>{fmtNumber(attempt.damageDone, lang, 1)}</dd></div>
                      <div><dt>{c.avgTtk}</dt><dd>{fmtNumber(attempt.avgTtk, lang, 3)}</dd></div>
                      <div><dt>{c.overshots}</dt><dd>{fmtNumber(attempt.overshots, lang, 0)}</dd></div>
                      <div><dt>{c.pauses}</dt><dd>{fmtNumber(attempt.pauses, lang, 0)}</dd></div>
                      <div><dt>{c.sourceLabel}</dt><dd>{attempt.source}{SEP}{attempt.origin}</dd></div>
                      <div><dt>{c.confidenceLabel}</dt><dd>{attempt.confidence}</dd></div>
                    </dl>
                    {attempt.warnings && attempt.warnings.length > 0 ? (
                      <p className="mech-small mech-muted">{c.warningLabel}: {attempt.warnings.join(', ')}</p>
                    ) : null}
                  </div>
                ) : null}
                {practice ? (
                  <div className="mech-practice-block" data-testid="mech-practice-block">
                    <h4>{c.practiceTitle}</h4>
                    <div className="mech-table-wrap">
                      <table className="mech-table mech-table-compact">
                        <thead>
                          <tr>
                            <th>{c.practiceBadge}</th>
                            <th>{c.startTime}</th>
                            <th>{c.practiceScore}</th>
                            <th>{c.accuracy}</th>
                            <th>{c.duration}</th>
                            <th>{c.practiceDiff}</th>
                            <th>{c.sourceLabel}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {practice.attempts.map((extra, index) => (
                            <tr key={extra.id} data-testid="mech-practice-attempt">
                              <td>{c.practiceBadge} #{index + 1}</td>
                              <td>{fmtDateTime(extra.challengeStartUtcMs, day.timezone, lang)}</td>
                              <td>{fmtNumber(extra.score, lang, 2)}</td>
                              <td>{typeof extra.accuracy === 'number' ? fmtPercentRate(extra.accuracy, lang) : DASH}</td>
                              <td>{typeof extra.durationSeconds === 'number' ? `${fmtNumber(extra.durationSeconds, lang, 1)} ${SECONDS_SUFFIX}` : DASH}</td>
                              <td>{fmtSignedDelta(extra.score - (official?.attempt.score ?? 0), lang, 2)}</td>
                              <td>{extra.source}{SEP}{extra.confidence}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <p className="mech-small mech-muted">
                      {c.practiceBest}: {fmtNumber(practice.bestScore, lang, 2)}{SEP}
                      {c.practiceAverage}: {fmtNumber(practice.averageScore, lang, 2)}{SEP}
                      {c.practiceDiff}: {fmtSignedDelta(practice.diffAbs, lang, 2)} ({fmtSignedPercent(practice.diffPct, lang)})
                    </p>
                  </div>
                ) : (
                  <p className="mech-muted">{c.noExtraAttempts}</p>
                )}
              </div>
            </td>
          </tr>
        ) : null}
      </tbody>
    );
  };

  const renderDaily = () => {
    const day = selectedDay;
    if (!day) {
      return <div className="mech-empty">{c.missingProfileForAction}</div>;
    }
    const existingExcuse = workspace.excuses.find((excuse) => excuse.playerId === day.playerId && excuse.date === day.date);
    return (
      <div className="mech-stack" data-testid="mech-view-daily">
        <div className="mech-toolbar">
          <label className="mech-field mech-field-inline">
            <span>{c.dailyPlayer}</span>
            <select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)} data-testid="mech-daily-player">
              {workspace.profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.player}{profile.active ? '' : ` (${c.inactivePlayer})`}
                </option>
              ))}
            </select>
          </label>
          <div className="mech-date-controls">
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => setSelectedDate(addDaysIso(selectedDate, -1))} aria-label={c.dayBefore}>←</button>
            <label className="mech-field mech-field-inline">
              <span>{c.dailyDate}</span>
              <input type="date" value={selectedDate} onChange={(event) => setSelectedDate(event.target.value || today)} data-testid="mech-daily-date" />
            </label>
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => setSelectedDate(addDaysIso(selectedDate, 1))} aria-label={c.nextDay}>→</button>
            <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => setSelectedDate(today)}>{c.today}</button>
          </div>
          {existingExcuse ? (
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => handleExcuseRemove(existingExcuse.id)}>
              {c.excuseRemove}
            </button>
          ) : (
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => setExcuseOpen(!excuseOpen)} data-testid="mech-excuse-open">
              {c.excuseAction}
            </button>
          )}
        </div>

        {excuseOpen && !existingExcuse ? (
          <div className="mech-inline-form">
            <label className="mech-field mech-field-wide">
              <span>{c.excuseReason}</span>
              <input value={excuseReason} onChange={(event) => setExcuseReason(event.target.value)} data-testid="mech-excuse-reason" />
            </label>
            <div className="mech-inline-actions">
              <button type="button" className="btn btn-primary mech-btn-sm" onClick={handleExcuseSave} data-testid="mech-excuse-save">
                {c.excuseSave}
              </button>
              <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => { setExcuseOpen(false); setExcuseReason(''); }}>
                {c.cancel}
              </button>
            </div>
          </div>
        ) : null}

        <SectionCard
          title={`${selectedProfile?.player ?? ''}${SEP}${fmtDate(selectedDate, lang)}`}
          subtitle={day.routineName ? `${day.routineName}${SEP}${c.versionShort} ${day.routineVersionNumber ?? 1}${SEP}${day.timezone}` : day.timezone}
          actions={<StateBadge state={day.state} c={c} />}
          testId="mech-daily-day"
        >
          {day.state === 'NO_ROUTINE' ? (
            <div className="mech-empty">
              <h4>{c.dailyEmptyTitle}</h4>
              <p>{c.dailyEmptyBody}</p>
            </div>
          ) : day.state === 'REST_DAY' ? (
            <div className="mech-empty">
              <h4>{c.dailyRestTitle}</h4>
              <p>{c.dailyRestBody}</p>
            </div>
          ) : day.state === 'EXCUSED' ? (
            <div className="mech-empty">
              <h4>{c.dailyExcusedTitle}</h4>
              <p>{c.dailyExcusedBody}{existingExcuse ? ` (${existingExcuse.reason})` : ''}</p>
            </div>
          ) : (
            <>
              <div className="mech-metric-grid mech-metric-grid-sm">
                <MetricCard label={c.completed} value={`${day.completed}/${day.scheduled}`} />
                <MetricCard label={c.observed} value={fmtPercentRate(day.observedRate, lang)} note={c.observedHint} />
                <MetricCard label={c.evaluable} value={fmtPercentRate(day.evaluableRate, lang)} note={c.evaluableHint} />
                <MetricCard label={c.syncPending} value={String(day.syncPending)} />
                <MetricCard label={c.unverified} value={String(day.unverified)} />
              </div>
              <p className="mech-small mech-muted">
                {c.syncCoverage}: {day.coverage.hasSource ? (day.coverage.complete ? c.coverageComplete : c.coveragePartial) : c.coverageNone}
                {day.coverage.coveredFromDate ? `${SEP}${c.coverageFrom}: ${day.coverage.coveredFromDate}` : ''}
                {day.coverage.coveredThroughMs ? `${SEP}${c.coverageSyncedThrough}: ${fmtDateTime(day.coverage.coveredThroughMs, teamTimezone, lang)}` : ''}
                {day.coverage.rejectedFiles > 0 ? `${SEP}${c.coverageRejected}: ${day.coverage.rejectedFiles}` : ''}
              </p>
              <div className="mech-table-wrap">
                <table className="mech-table mech-table-daily" data-testid="mech-daily-table">
                  <thead>
                    <tr>
                      <th>{c.order}</th>
                      <th>{c.scenario}</th>
                      <th>{c.category}</th>
                      <th>{c.state}</th>
                      <th>{c.firstOfficial}</th>
                      <th>{c.accuracy}</th>
                      <th>{c.startTime} / {c.duration}</th>
                      <th>{c.extraAttempts}</th>
                      <th>{c.historicalComparison}</th>
                      <th>{c.actions}</th>
                    </tr>
                  </thead>
                  {day.results.map((result) => renderDailyResultRow(day, result))}
                </table>
              </div>
            </>
          )}
        </SectionCard>
      </div>
    );
  };

  const renderRoutineCard = (routine: TrainingRoutine) => {
    const latest = latestRoutineVersion(routine);
    const owner = routine.ownerPlayerId ? workspace.profiles.find((profile) => profile.id === routine.ownerPlayerId)?.player : null;
    const activeAssignments = workspace.assignments.filter(
      (assignment) => assignment.routineId === routine.id && (assignment.endDate === null || assignment.endDate >= today),
    );
    const statusLabel = routine.status === 'archived' ? c.archivedBadge : latest && latest.effectiveFrom > today ? c.scheduledBadge : c.activeBadge;
    const exerciseCount = latest?.exercises.length ?? 0;
    return (
      <article key={routine.id} className="mech-routine-card" data-testid={`mech-routine-card-${routine.id}`}>
        <header>
          <div>
            <h4>{routine.name}</h4>
            <p className="mech-small mech-muted">
              <span className={`mech-tag ${routine.status === 'archived' ? '' : 'mech-tag-good'}`}>{statusLabel}</span>
              {routine.isTemplate ? <span className="mech-tag">{c.templateBadge}</span> : null}
              {owner ? <span>{SEP}{owner}</span> : null}
              {latest ? <span>{SEP}{c.versionShort} {latest.version}{SEP}{latest.effectiveFrom} → {latest.effectiveTo ?? c.openEnded}</span> : null}
              <span>{SEP}{exerciseCount} {c.exerciseCount}</span>
              {activeAssignments.length > 0 ? <span>{SEP}{activeAssignments.length} × {c.player}</span> : null}
            </p>
          </div>
          <div className="mech-inline-actions">
            {routine.status === 'active' ? (
              <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => loadRoutineIntoBuilder(routine)} data-testid={`mech-edit-routine-${routine.id}`}>
                {c.edit}
              </button>
            ) : null}
            <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => handleDuplicateRoutine(routine)}>
              <CopyIcon size={14} aria-hidden="true" /> {c.duplicate}
            </button>
            {routine.status === 'active' ? (
              <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => handleSaveAsTemplate(routine)}>
                {c.makeTemplate}
              </button>
            ) : null}
            {routine.status === 'active' ? (
              <button
                type="button"
                className={`btn mech-btn-sm ${pendingArchiveId === routine.id ? 'btn-danger-solid' : 'btn-ghost'}`}
                onClick={() => handleArchiveRoutine(routine)}
                data-testid={`mech-archive-routine-${routine.id}`}
              >
                {pendingArchiveId === routine.id ? c.confirmArchive : c.archive}
              </button>
            ) : null}
            {pendingArchiveId === routine.id ? (
              <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => setPendingArchiveId(null)}>
                {c.cancel}
              </button>
            ) : null}
            {routine.status === 'active' && routine.isTemplate ? (
              <button type="button" className="btn btn-primary mech-btn-sm" onClick={() => handleUseTemplate(routine)}>
                {c.useTemplate}
              </button>
            ) : null}
          </div>
        </header>
        <details className="mech-routine-details">
          <summary>{c.versionHistory}</summary>
          <ul className="mech-version-list">
            {routine.versions.map((version) => (
              <li key={version.id}>
                <strong>{c.versionNumber} {version.version}</strong>
                <span>{SEP}{c.effectiveFrom} {version.effectiveFrom}{SEP}{c.effectiveTo} {version.effectiveTo ?? c.openEnded}</span>
                <span>{SEP}{version.exercises.length} {c.exerciseCount}</span>
                {version.notes ? <span className="mech-muted">{SEP}{version.notes}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      </article>
    );
  };

  const renderRoutines = () => {
    const activeDay = builder.activeDay;
    const activePlan = builder.days[activeDay];
    const searchTokens = normalizeScenarioName(scenarioSearch);
    const filteredScenarios = workspace.scenarios
      .filter((scenario) => (searchTokens ? normalizeScenarioName(scenario.name).includes(searchTokens) : true))
      .slice(0, 12);
    const activeDayScenarios = activePlan.scenarioIds
      .map((scenarioId) => workspace.scenarios.find((scenario) => scenario.id === scenarioId))
      .filter((scenario): scenario is TrainingScenario => Boolean(scenario));
    return (
      <div className="mech-stack" data-testid="mech-view-routines">
        <SectionCard
          title={builder.routineId ? c.editRoutine : c.newRoutine}
          subtitle={c.builderSubtitle}
          actions={
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={resetBuilderNew} data-testid="mech-routine-new">
              <Plus size={14} aria-hidden="true" /> {c.newRoutine}
            </button>
          }
          testId="mech-builder"
        >
          {builderError ? (
            <p className="mech-inline-error" role="alert" data-testid="mech-builder-error">{builderError}</p>
          ) : null}
          <div className="mech-form-grid">
            <label className="mech-field mech-field-wide">
              <span>{c.builderName}</span>
              <input value={builder.name} onChange={(event) => setBuilder({ ...builder, name: event.target.value })} data-testid="mech-builder-name" />
            </label>
            <label className="mech-field">
              <span>{c.builderOwner}</span>
              <select
                value={builder.ownerPlayerId}
                onChange={(event) => setBuilder({ ...builder, ownerPlayerId: event.target.value })}
                disabled={builder.isTemplate}
                data-testid="mech-builder-owner"
              >
                <option value="">{c.builderNoOwner}</option>
                {workspace.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.player}</option>
                ))}
              </select>
            </label>
            <label className="mech-check">
              <input
                type="checkbox"
                checked={builder.isTemplate}
                onChange={(event) => setBuilder({ ...builder, isTemplate: event.target.checked, ownerPlayerId: event.target.checked ? '' : builder.ownerPlayerId })}
                data-testid="mech-builder-template"
              />
              <span>{c.builderTemplate}</span>
            </label>
            <label className="mech-field">
              <span>{c.builderEffectiveFrom}</span>
              <input type="date" value={builder.effectiveFrom} onChange={(event) => setBuilder({ ...builder, effectiveFrom: event.target.value })} data-testid="mech-builder-from" />
            </label>
            <label className="mech-field">
              <span>{c.builderEffectiveTo}</span>
              <input type="date" value={builder.effectiveTo} onChange={(event) => setBuilder({ ...builder, effectiveTo: event.target.value })} data-testid="mech-builder-to" />
            </label>
            <label className="mech-field mech-field-wide">
              <span>{c.builderDescription}</span>
              <input value={builder.description} onChange={(event) => setBuilder({ ...builder, description: event.target.value })} />
            </label>
          </div>
          <p className="mech-small mech-muted">{builder.routineId ? c.builderErrors.effectiveFromBeforeToday : c.newVersionDefaultNote}</p>

          <fieldset className="mech-fieldset">
            <legend>{c.builderDays}</legend>
            <div className="mech-day-toggles">
              {MECHANICAL_WEEKDAYS.map((day) => (
                <button
                  key={day}
                  type="button"
                  className={`mech-day-toggle ${builder.days[day].mode === 'train' ? 'is-train' : 'is-rest'} ${activeDay === day ? 'is-active' : ''}`}
                  onClick={() => {
                    if (activeDay === day) toggleDayMode(day);
                    else setBuilder({ ...builder, activeDay: day });
                  }}
                  aria-pressed={builder.days[day].mode === 'train'}
                  title={`${MECHANICAL_WEEKDAY_LABELS[day][lang]} · ${builder.days[day].mode === 'train' ? c.builderTrainDay : c.builderRestDay}`}
                  data-testid={`mech-day-toggle-${day}`}
                >
                  <strong>{c.weekdayLabels[day]}</strong>
                  <span>{builder.days[day].mode === 'train' ? `${builder.days[day].scenarioIds.length}` : c.builderRestDay}</span>
                </button>
              ))}
            </div>
            <div className="mech-day-tabs" role="tablist" aria-label={c.builderDayTab}>
              {MECHANICAL_WEEKDAYS.map((day) => (
                <button
                  key={day}
                  type="button"
                  role="tab"
                  aria-selected={activeDay === day}
                  className={`mech-day-tab ${activeDay === day ? 'is-active' : ''}`}
                  onClick={() => setBuilder({ ...builder, activeDay: day })}
                  data-testid={`mech-day-tab-${day}`}
                >
                  {MECHANICAL_WEEKDAY_LABELS[day][lang]}
                </button>
              ))}
              <button
                type="button"
                className="btn btn-ghost mech-btn-sm"
                onClick={() => toggleDayMode(activeDay)}
                data-testid="mech-day-mode-toggle"
              >
                {builder.days[activeDay].mode === 'train' ? `${c.builderRestDay}` : `${c.builderTrainDay}`}
              </button>
            </div>
            <label className="mech-check">
              <input
                type="checkbox"
                checked={builder.applyAllDays}
                onChange={(event) => setBuilder({ ...builder, applyAllDays: event.target.checked })}
              />
              <span>{c.builderApplyAllDays}</span>
            </label>
          </fieldset>

          <div className="mech-builder-columns">
            <div>
              <h4>{c.builderListTitle} · {MECHANICAL_WEEKDAY_LABELS[activeDay][lang]} ({activePlan.scenarioIds.length})</h4>
              {activePlan.scenarioIds.length === 0 ? (
                <p className="mech-muted">{c.builderListEmpty}</p>
              ) : (
                <><small>{activePlan.scenarioIds.length} / {settingsRow.defaultExerciseCount} · {lang === 'es' ? 'Referencia diaria flexible' : 'Flexible daily target'}</small>
                <ol className="mech-exercise-list" data-testid="mech-builder-list">
                  {activePlan.scenarioIds.map((scenarioId, index) => {
                    const scenario = activeDayScenarios.find((row) => row.id === scenarioId);
                    if (!scenario) return null;
                    const category = builder.categories[scenarioId] ?? scenario.category;
                    const target = builder.targets[scenarioId] ?? { targetScore: '', targetAccuracy: '', repetitions: '' };
                    return (
                      <li key={scenario.id} data-testid={`mech-builder-exercise-${index}`}>
                        <div className="mech-exercise-head">
                          <strong>{index + 1}. {scenario.name}</strong>
                          <div className="mech-inline-actions">
                            <button type="button" className="mech-icon-btn" onClick={() => moveScenarioAt(index, -1)} aria-label={c.moveUp} disabled={index === 0}>
                              <ArrowUp size={14} aria-hidden="true" />
                            </button>
                            <button type="button" className="mech-icon-btn" onClick={() => moveScenarioAt(index, 1)} aria-label={c.moveDown} disabled={index === activePlan.scenarioIds.length - 1}>
                              <ArrowDown size={14} aria-hidden="true" />
                            </button>
                            <button type="button" className="mech-icon-btn" onClick={() => removeScenarioAt(index)} aria-label={c.removeExercise}>
                              <Trash2 size={14} aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                        <div className="mech-exercise-meta">
                          <label className="mech-field mech-field-inline">
                            <span>{c.category}</span>
                            <select value={category} onChange={(event) => updateDraftCategory(scenario.id, event.target.value as MechanicalCategory)}>
                              {MECHANICAL_CATEGORIES.map((option) => (
                                <option key={option} value={option}>{option}</option>
                              ))}
                            </select>
                          </label>
                          <label className="mech-field mech-field-inline">
                            <span>{c.repetitions}</span>
                            <input
                              type="number"
                              min={1}
                              max={99}
                              step={1}
                              value={target.repetitions}
                              onChange={(event) => updateDraftTarget(scenario.id, 'repetitions', event.target.value)}
                              placeholder="1"
                              style={{ width: 64 }}
                            />
                          </label>
                          <label className="mech-field mech-field-inline">
                            <span>{c.targetScore}</span>
                            <input
                              type="number"
                              step="any"
                              value={target.targetScore}
                              onChange={(event) => updateDraftTarget(scenario.id, 'targetScore', event.target.value)}
                            />
                          </label>
                          <label className="mech-field mech-field-inline">
                            <span>{c.targetAccuracy}</span>
                            <input
                              type="number"
                              min={0}
                              max={100}
                              step="any"
                              value={target.targetAccuracy}
                              onChange={(event) => updateDraftTarget(scenario.id, 'targetAccuracy', event.target.value)}
                            />
                          </label>
                        </div>
                      </li>
                    );
                  })}
                </ol></>
              )}
              <div className="mech-inline-actions mech-builder-save-row">
                <button type="button" className="btn btn-primary" onClick={handleSaveRoutine} data-testid="mech-builder-save">
                  {builder.routineId ? c.builderSaveVersion : c.builderSave}
                </button>
                <button type="button" className="btn btn-ghost" onClick={resetBuilderNew}>
                  {c.builderCancel}
                </button>
              </div>
            </div>
            <div>
              <h4>{c.scenarioSearch}</h4>
              <label className="mech-field">
                <span>{c.scenarioSearch}</span>
                <input
                  value={scenarioSearch}
                  onChange={(event) => setScenarioSearch(event.target.value)}
                  placeholder={c.scenarioSearchPlaceholder}
                  data-testid="mech-scenario-search"
                />
              </label>
              <ul className="mech-scenario-results">
                {filteredScenarios.length === 0 ? <li className="mech-muted">{c.scenarioSearchEmpty}</li> : null}
                {filteredScenarios.map((scenario) => (
                  <li key={scenario.id}>
                    <span>
                      <strong>{scenario.name}</strong>
                      <span className="mech-muted mech-small">{SEP}{scenario.category}</span>
                    </span>
                    <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => addScenarioToDraft(scenario.id)} data-testid={`mech-add-scenario-${scenario.id}`}>
                      {c.addScenario}
                    </button>
                  </li>
                ))}
              </ul>
              <div className="mech-new-scenario">
                <h4>{c.createScenario}</h4>
                <label className="mech-field">
                  <span>{c.newScenarioName}</span>
                  <input value={newScenarioName} onChange={(event) => setNewScenarioName(event.target.value)} data-testid="mech-new-scenario-name" />
                </label>
                <label className="mech-field">
                  <span>{c.newScenarioCategory}</span>
                  <select value={newScenarioCategory} onChange={(event) => setNewScenarioCategory(event.target.value as MechanicalCategory)} data-testid="mech-new-scenario-category">
                    {MECHANICAL_CATEGORIES.map((option) => (
                      <option key={option} value={option}>{option}</option>
                    ))}
                  </select>
                </label>
                <button type="button" className="btn btn-secondary mech-btn-sm" onClick={handleCreateScenarioAndAdd} data-testid="mech-new-scenario-add">
                  {c.createAndAdd}
                </button>
              </div>
            </div>
          </div>
        </SectionCard>

        <SectionCard title={c.routinesListTitle} subtitle={c.routineCopyNote} testId="mech-routines-list">
          {workspace.routines.length === 0 ? (
            <p className="mech-muted">{c.routinesListEmpty}</p>
          ) : (
            <div className="mech-routine-list">
              {workspace.routines.map((routine) => renderRoutineCard(routine))}
            </div>
          )}
        </SectionCard>

        <SectionCard title={c.assignTitle} testId="mech-assign-card">
          <div className="mech-form-grid">
            <label className="mech-field">
              <span>{c.assignPlayer}</span>
              <select value={effectiveAssignPlayerId} onChange={(event) => setAssignPlayerId(event.target.value)} data-testid="mech-assign-player">
                <option value="">{c.selectRoster}</option>
                {workspace.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.player}</option>
                ))}
              </select>
            </label>
            <label className="mech-field">
              <span>{c.assignRoutine}</span>
              <select value={assignRoutineId} onChange={(event) => setAssignRoutineId(event.target.value)} data-testid="mech-assign-routine">
                <option value="">{c.select}</option>
                {workspace.routines.filter((routine) => routine.status === 'active').map((routine) => (
                  <option key={routine.id} value={routine.id}>
                    {routine.name}{routine.isTemplate ? ` (${c.templateBadge})` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="mech-field">
              <span>{c.assignStartDate}</span>
              <input type="date" value={assignStartDate} onChange={(event) => setAssignStartDate(event.target.value)} data-testid="mech-assign-date" />
            </label>
          </div>
          <div className="mech-inline-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                const routine = workspace.routines.find((row) => row.id === assignRoutineId);
                if (routine?.isTemplate) handleUseTemplate(routine);
                else handleAssignRoutine();
              }}
              data-testid="mech-assign-submit"
            >
              {workspace.routines.find((row) => row.id === assignRoutineId)?.isTemplate ? c.useTemplate : c.assignButton}
            </button>
            <span className="mech-small mech-muted">{assignableTemplates.length} {c.templateBadge}(s){SEP}{nonTemplateActiveRoutines.length} {c.activeBadge}(s)</span>
          </div>
        </SectionCard>

        <MechanicalCatalogPanel
          language={lang}
          workspace={workspace}
          onChange={applyPatch}
          onNotice={pushNotice}
          nowMs={clockMs}
        />

        <MechanicalPlaylistPanel
          language={lang}
          workspace={workspace}
          today={today}
          nowMs={clockMs}
          onChange={applyPatch}
          onNotice={pushNotice}
        />
      </div>
    );
  };

  const renderCalendar = () => {
    const firstWeekday = weekdayOfIso(calendarMonthStart);
    const leading = MECHANICAL_WEEKDAYS.indexOf(firstWeekday);
    const monthLabel = (() => {
      const [year, month] = calendarMonth.split('-').map(Number);
      if (!year || !month) return calendarMonth;
      return new Intl.DateTimeFormat(regionalLocale(lang), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, 1)));
    })();
    const shiftMonth = (offset: number) => {
      const [year, month] = calendarMonth.split('-').map(Number);
      const date = new Date(Date.UTC(year, month - 1 + offset, 1));
      const pad = (value: number) => String(value).padStart(2, '0');
      const next = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
      setCalendarMonth(next);
    };
    const selectedCell = calendarCells.find((cell) => cell.date === selectedDate) ?? null;
    const detailDay = selectedPlayerId ? engine.resolveDay(selectedPlayerId, selectedDate) : null;
    const teamDetail = computeTeamDaySummary(engine, selectedDate);
    const streakSummary = calendarMode === 'player' && selectedPlayerId ? computeComplianceSummary(engine, selectedPlayerId, addDaysIso(today, -89), today) : null;
    return (
      <div className="mech-stack" data-testid="mech-view-calendar">
        <div className="mech-toolbar">
          <div className="mech-segmented" role="group" aria-label={c.calendarTitle}>
            <button type="button" className={`btn mech-btn-sm ${calendarMode === 'player' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setCalendarMode('player')} aria-pressed={calendarMode === 'player'}>
              {c.calendarModePlayer}
            </button>
            <button type="button" className={`btn mech-btn-sm ${calendarMode === 'team' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setCalendarMode('team')} aria-pressed={calendarMode === 'team'}>
              {c.calendarModeTeam}
            </button>
          </div>
          {calendarMode === 'player' ? (
            <label className="mech-field mech-field-inline">
              <span>{c.calendarSelectPlayer}</span>
              <select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)}>
                {workspace.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.player}</option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="mech-date-controls">
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => shiftMonth(-1)} aria-label={c.calendarPrev}>←</button>
            <label className="mech-field mech-field-inline">
              <span>{c.calendarMonth}</span>
              <input type="month" value={calendarMonth} onChange={(event) => setCalendarMonth(event.target.value || today.slice(0, 7))} />
            </label>
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={() => shiftMonth(1)} aria-label={c.calendarNext}>→</button>
            <button type="button" className="btn btn-ghost mech-btn-sm" onClick={() => { setCalendarMonth(today.slice(0, 7)); setSelectedDate(today); }}>{c.today}</button>
          </div>
          <strong className="mech-month-label">{monthLabel}</strong>
        </div>

        <SectionCard title={c.calendarTitle} subtitle={`${calendarMonthStart} → ${calendarMonthEnd}`} testId="mech-calendar-card">
          <div className="mech-calendar-legend">
            {(['COMPLETED', 'PARTIAL', 'PENDING', 'SYNC_PENDING', 'UNVERIFIED', 'MISSED', 'REST_DAY', 'EXCUSED', 'NO_ROUTINE'] as const).map((stateKey) => (
              <span key={stateKey} className={`mech-legend-item mech-legend-${stateTone(stateKey)}`}>
                <i aria-hidden="true" /> {stateLabel(stateKey, c)}
              </span>
            ))}
          </div>
          <div className="mech-calendar-grid" data-testid="mech-calendar-grid">
            {MECHANICAL_WEEKDAYS.map((day) => (
              <div key={day} className="mech-calendar-head">{c.weekdayLabels[day]}</div>
            ))}
            {Array.from({ length: leading }, (_, index) => (
              <div key={`blank-${index}`} className="mech-calendar-blank" aria-hidden="true" />
            ))}
            {calendarCells.map((cell) => {
              const dayNumber = Number(cell.date.slice(8, 10));
              const isSelected = cell.date === selectedDate;
              const tooltip = `${cell.date}${SEP}${stateLabel(cell.state, c)}${SEP}${cell.completed}/${cell.scheduled}${cell.observedRate !== null ? `${SEP}${fmtPercentRate(cell.observedRate, lang)}` : ''}`;
              return (
                <button
                  key={cell.date}
                  type="button"
                  className={`mech-calendar-cell mech-cal-${stateTone(cell.state)} ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => setSelectedDate(cell.date)}
                  title={tooltip}
                  aria-label={tooltip}
                  aria-pressed={isSelected}
                  data-testid={`mech-calendar-cell-${cell.date}`}
                >
                  <strong>{dayNumber}</strong>
                  <span className="mech-cal-cell-state">{stateLabel(cell.state, c)}</span>
                  {cell.scheduled > 0 ? (
                    <span className="mech-cal-cell-counts">{cell.completed}/{cell.scheduled}</span>
                  ) : null}
                  {cell.observedRate !== null && (cell.state === 'COMPLETED' || cell.state === 'PARTIAL' || cell.state === 'MISSED') ? (
                    <span className="mech-cal-cell-rate">{fmtPercentRate(cell.observedRate, lang)}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
          {calendarCells.length === 0 ? <p className="mech-muted">{c.calendarEmpty}</p> : null}
        </SectionCard>

        {streakSummary ? (
          <div className="mech-metric-grid mech-metric-grid-sm">
            <MetricCard label={c.calendarStreak} value={`${streakSummary.streaks.current} ${c.calendarDays}`} />
            <MetricCard label={c.calendarLongest} value={`${streakSummary.streaks.longest} ${c.calendarDays}`} />
            <MetricCard label={c.observed} value={fmtPercentRate(streakSummary.totals.observedRate, lang)} />
            <MetricCard label={c.evaluable} value={fmtPercentRate(streakSummary.totals.evaluableRate, lang)} />
          </div>
        ) : null}

        <SectionCard title={c.calendarDetailTitle} subtitle={fmtDate(selectedDate, lang)} testId="mech-calendar-detail">
          {calendarMode === 'player' ? (
            detailDay ? (
              <>
                <p className="mech-small mech-muted">
                  {detailDay.state === 'NO_ROUTINE'
                    ? c.dailyEmptyBody
                    : detailDay.routineName
                      ? `${detailDay.routineName}${SEP}${c.versionShort} ${detailDay.routineVersionNumber ?? 1}`
                      : ''}
                </p>
                <div className="mech-inline-actions">
                  <StateBadge state={detailDay.state} c={c} />
                  {detailDay.scheduled > 0 ? <span>{detailDay.completed}/{detailDay.scheduled}{SEP}{fmtPercentRate(detailDay.observedRate, lang)}</span> : null}
                  <button type="button" className="btn btn-primary mech-btn-sm" onClick={() => setView('daily')} data-testid="mech-calendar-open-daily">
                    {c.calendarOpenDaily}
                  </button>
                </div>
                {detailDay.results.length > 0 ? (
                  <ul className="mech-compact-list">
                    {detailDay.results.map((result) => (
                      <li key={result.exerciseId}>
                        <span>{result.order}. {result.scenarioName}</span>
                        <StateBadge state={result.state} c={c} />
                        <span>{result.official ? fmtNumber(result.official.attempt.score, lang, 2) : DASH}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : (
              <p className="mech-muted">{c.missingProfileForAction}</p>
            )
          ) : (
            <>
              <p className="mech-small mech-muted">
                {selectedCell ? stateLabel(selectedCell.state, c) : ''}{SEP}{teamDetail.completed}/{teamDetail.scheduled}{SEP}
                {c.observed}: {fmtPercentRate(teamDetail.observedRate, lang)}{SEP}{c.evaluable}: {fmtPercentRate(teamDetail.evaluableRate, lang)}
              </p>
              <ul className="mech-compact-list">
                {teamDetail.players.filter((player) => player.active).map((player) => (
                  <li key={player.playerId}>
                    <span>{player.playerName}</span>
                    <StateBadge state={player.day.state} c={c} />
                    <span>{player.day.scheduled > 0 ? `${player.day.completed}/${player.day.scheduled}` : DASH}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </SectionCard>

        {calendarMode === 'player' && selectedPlayerId && selectedCompliance ? (
          <div className="mech-two-columns">
            <SectionCard title={c.calendarWeekly} testId="mech-calendar-weekly">
              <ComplianceBucketTable buckets={selectedCompliance.weekly} lang={lang} c={c} label={c.week} />
            </SectionCard>
            <SectionCard title={c.calendarMonthly} testId="mech-calendar-monthly">
              <ComplianceBucketTable buckets={selectedCompliance.monthly} lang={lang} c={c} label={c.month} />
            </SectionCard>
          </div>
        ) : null}
      </div>
    );
  };

  const renderHistoryScenario = (scenario: ScenarioAnalytics) => {
    const accuracies = scenario.points.map((point) => point.accuracy).filter((value): value is number => value !== null);
    return (
      <details key={scenario.scenarioKey} className="mech-scenario-card" data-testid={`mech-history-scenario-${scenario.scenarioKey}`} open={scenario.sessions > 0 && scenario.sessions <= 3}>
        <summary>
          <span>
            <strong>{scenario.scenarioName}</strong>
            <span className="mech-tag">{scenario.category}</span>
            <span className="mech-muted mech-small">{SEP}{scenario.sessions} {c.historySessions.toLowerCase()}{SEP}{c.historyBestFirst}: {fmtNumber(scenario.bestOfficialFirst, lang, 2)}</span>
          </span>
          <Sparkline values={scenario.points.map((point) => point.score)} label={c.historyOfficialSeries} />
        </summary>
        <div className="mech-scenario-body">
          <div className="mech-metric-grid mech-metric-grid-sm">
            <MetricCard label={c.historySessions} value={String(scenario.sessions)} />
            <MetricCard label={c.historyBestFirst} value={fmtNumber(scenario.bestOfficialFirst, lang, 2)} />
            <MetricCard label={c.historyPersonalRecord} value={fmtNumber(scenario.personalRecordObserved, lang, 2)} />
            <MetricCard label={c.historyMeanAccuracy} value={scenario.meanAccuracy === null ? DASH : fmtPercentRate(scenario.meanAccuracy, lang)} note={`${scenario.accuracySamples} ${c.samples}`} />
            <MetricCard label={c.consistencyEnough} value={scenario.consistency.sufficient ? `${fmtNumber(scenario.consistency.cvPct, lang, 1)}% CV` : c.historyInsufficient} note={`${c.stdDev}: ${fmtNumber(scenario.standardDeviation, lang, 2)}`} />
            <MetricCard label={c.trend} value={scenario.recentTrend ? fmtSignedPercent(scenario.recentTrend.deltaPct, lang) : c.trendInsufficient} note={scenario.recentTrend ? `${scenario.recentTrend.currentN} vs ${scenario.recentTrend.previousN} ${c.samples}` : undefined} />
          </div>
          <div className="mech-history-charts">
            <div>
              <h4>{c.historyOfficialSeries}</h4>
              <Sparkline values={scenario.points.map((point) => point.score)} label={c.historyOfficialSeries} />
            </div>
            <div>
              <h4>{c.historyAccuracySeries}</h4>
              <Sparkline values={accuracies.map((value) => value * 100)} label={c.historyAccuracySeries} />
            </div>
          </div>
          <div className="mech-table-wrap">
            <table className="mech-table mech-table-compact">
              <thead>
                <tr>
                  <th>{c.historyTableDate}</th>
                  <th>{c.historyTableScore}</th>
                  <th>{c.historyTableAccuracy}</th>
                  <th>{c.historyTablePractice}</th>
                  <th>{c.practiceDiff}</th>
                </tr>
              </thead>
              <tbody>
                {[...scenario.points].reverse().map((point) => (
                  <tr key={point.date}>
                    <td>{point.date}</td>
                    <td>{fmtNumber(point.score, lang, 2)}</td>
                    <td>{point.accuracy === null ? DASH : fmtPercentRate(point.accuracy, lang)}</td>
                    <td>
                      {point.practice ? `${point.practice.count} ${c.historyAttemptsCount}${SEP}${fmtNumber(point.practice.bestScore, lang, 2)}` : DASH}
                    </td>
                    <td>{point.practice ? fmtSignedPercent(point.practice.diffPct, lang) : DASH}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {scenario.practiceComparison ? (
            <div className="mech-practice-block">
              <h4>{c.historyPractice}</h4>
              <p className="mech-small">
                {c.historyPracticeDays}: {scenario.practiceComparison.daysWithPractice}{SEP}
                {c.historyAttemptsCount}: {scenario.practiceComparison.totalAdditionalAttempts}{SEP}
                {c.historyAvgPracticeDiff}: {fmtSignedDelta(scenario.practiceComparison.avgDiffAbs, lang, 2)} ({fmtSignedPercent(scenario.practiceComparison.avgDiffPct, lang)})
              </p>
              <details>
                <summary>{c.practiceTitle}</summary>
                <ul className="mech-compact-list">
                  {scenario.points.filter((point) => point.practice).flatMap((point) =>
                    point.practice!.attempts.map((extra) => (
                      <li key={extra.id}>
                        <span>{point.date}</span>
                        <span>{timeInTimezone(extra.challengeStartUtcMs, selectedTimezone)}</span>
                        <span>{fmtNumber(extra.score, lang, 2)}</span>
                        <span>{fmtSignedDelta(extra.score - point.score, lang, 2)}</span>
                      </li>
                    )),
                  )}
                </ul>
              </details>
            </div>
          ) : (
            <p className="mech-muted mech-small">{c.historyNoPractice}</p>
          )}
        </div>
      </details>
    );
  };

  const renderHistory = () => {
    if (!historyData || !selectedProfile) {
      return <div className="mech-empty">{c.missingProfileForAction}</div>;
    }
    const routineById = new Map(workspace.routines.map((routine) => [routine.id, routine]));
    return (
      <div className="mech-stack" data-testid="mech-view-history">
        <div className="mech-toolbar">
          <label className="mech-field mech-field-inline">
            <span>{c.historyProfile}</span>
            <select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)} data-testid="mech-history-player">
              {workspace.profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>{profile.player}</option>
              ))}
            </select>
          </label>
          <span className="mech-small mech-muted">{historyData.from} → {historyData.to}</span>
        </div>
        <div className="mech-metric-grid mech-metric-grid-sm">
          <MetricCard label={c.completed} value={String(historyData.compliance.totals.completed)} note={`${historyData.compliance.totals.scheduled} ${c.scheduled.toLowerCase()}`} />
          <MetricCard label={c.observed} value={fmtPercentRate(historyData.compliance.totals.observedRate, lang)} />
          <MetricCard label={c.evaluable} value={fmtPercentRate(historyData.compliance.totals.evaluableRate, lang)} />
          <MetricCard label={c.calendarStreak} value={`${historyData.compliance.streaks.current} ${c.calendarDays}`} note={`${c.calendarLongest}: ${historyData.compliance.streaks.longest}`} />
        </div>
        <SectionCard title={c.historyNotes} testId="mech-history-notes">
          <p>{selectedProfile.notes?.trim() ? selectedProfile.notes : <span className="mech-muted">{DASH}</span>}</p>
          <p className="mech-small mech-muted">{c.openSettingsBackup}</p>
        </SectionCard>
        <SectionCard title={c.historyRoutines} testId="mech-history-routines">
          {historyData.assignments.length === 0 && historyData.auditEvents.length === 0 ? (
            <p className="mech-muted">{c.historyNoChanges}</p>
          ) : (
            <>
              <ul className="mech-compact-list">
                {historyData.assignments
                  .slice()
                  .sort((left, right) => right.startDate.localeCompare(left.startDate))
                  .map((assignment) => {
                    const routine = routineById.get(assignment.routineId);
                    return (
                      <li key={assignment.id}>
                        <span><strong>{routine?.name ?? assignment.routineId}</strong></span>
                        <span>{assignment.startDate} → {assignment.endDate ?? c.openEnded}</span>
                        <span>{routine ? `${routine.versions.length} ${c.routineVersionSummary}` : ''}</span>
                        <span className="mech-tag">{assignment.active ? c.activeBadge : c.archivedBadge}</span>
                      </li>
                    );
                  })}
              </ul>
              {historyData.auditEvents.length > 0 ? (
                <details>
                  <summary>{c.historyRoutineChanges} ({historyData.auditEvents.length})</summary>
                  <ul className="mech-compact-list">
                    {[...historyData.auditEvents].reverse().map((event) => (
                      <li key={event.id}>
                        <span>{fmtDateTime(event.atMs, selectedTimezone, lang)}</span>
                        <span>{event.summary}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </>
          )}
        </SectionCard>
        <SectionCard title={c.historyScenarios} testId="mech-history-scenarios">
          {historyData.scenarios.length === 0 ? (
            <p className="mech-muted">{c.historyNoScenarios}</p>
          ) : (
            <div className="mech-scenario-list">
              {historyData.scenarios.map((scenario) => renderHistoryScenario(scenario))}
            </div>
          )}
        </SectionCard>
      </div>
    );
  };

  const renderAnalytics = () => {
    const renderComplianceTable = (buckets: ComplianceBucket[], label: string) => (
      <div className="mech-table-wrap">
        <table className="mech-table mech-table-compact">
          <thead>
            <tr>
              <th>{label}</th>
              <th>{c.completed}</th>
              <th>{c.observed}</th>
              <th>{c.evaluable}</th>
              <th>{c.missed}</th>
              <th>{c.unverified}</th>
              <th>{c.syncPending}</th>
              <th>{c.excused}</th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket) => (
              <tr key={bucket.key}>
                <td>{bucket.key}</td>
                <td>{bucket.completed}/{bucket.effectiveScheduled}</td>
                <td>{fmtPercentRate(bucket.observedRate, lang)}</td>
                <td>{fmtPercentRate(bucket.evaluableRate, lang)}</td>
                <td>{bucket.missed}</td>
                <td>{bucket.unverified}</td>
                <td>{bucket.syncPending}</td>
                <td>{bucket.excused}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );

    return (
      <div className="mech-stack" data-testid="mech-view-analytics">
        <div className="mech-toolbar">
          <div className="mech-segmented" role="group" aria-label={c.analyticsTitle}>
            {(['individual', 'collective'] as AnalyticsMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`btn mech-btn-sm ${analyticsMode === mode ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setAnalyticsMode(mode)}
                aria-pressed={analyticsMode === mode}
                data-testid={`mech-analytics-mode-${mode}`}
              >
                {mode === 'individual' ? c.analyticsIndividual : c.analyticsCollective}
              </button>
            ))}
          </div>
          {analyticsMode === 'individual' ? (
            <label className="mech-field mech-field-inline">
              <span>{c.analyticsPlayer}</span>
              <select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)} data-testid="mech-analytics-player">
                {workspace.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.player}</option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="mech-date-controls">
            <label className="mech-field mech-field-inline">
              <span>{c.fromDate}</span>
              <input type="date" value={analyticsFrom} onChange={(event) => setAnalyticsFrom(event.target.value)} />
            </label>
            <label className="mech-field mech-field-inline">
              <span>{c.toDate}</span>
              <input type="date" value={analyticsTo} onChange={(event) => setAnalyticsTo(event.target.value)} />
            </label>
          </div>
        </div>

        {analyticsMode === 'individual' ? (
          analyticsResult ? (
            <>
              <SectionCard title={c.analyticsScenarioTable} testId="mech-analytics-scenarios">
                {analyticsResult.scenarios.length === 0 ? (
                  <p className="mech-muted">{c.analyticsEmpty}</p>
                ) : (
                  <div className="mech-table-wrap">
                    <table className="mech-table mech-table-compact mech-analytics-table">
                      <thead>
                        <tr>
                          <th>{c.scenario}</th>
                          <th>{c.historySessions}</th>
                          <th>{c.ma7} · {c.ma14} · {c.ma30}</th>
                          <th>{c.median} · {c.stdDev}</th>
                          <th>{c.cv}</th>
                          <th>{c.trend}</th>
                          <th>{c.baseline}</th>
                          <th>{c.firstVsPractice}</th>
                          <th>{c.historyMeanAccuracy} · {c.historyBestFirst}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {analyticsResult.scenarios.map((scenario) => (
                          <tr key={scenario.scenarioKey}>
                            <td>
                              <strong>{scenario.scenarioName}</strong>
                              <span className="mech-tag mech-tag-block">{scenario.category}</span>
                            </td>
                            <td>{scenario.sessions}</td>
                            <td>
                              <div className="mech-ma-grid">
                                <span title={c.ma7}>{fmtNumber(scenario.movingAverage7, lang, 2)} <small className="mech-muted">({scenario.movingAverageSamples.days7})</small></span>
                                <span title={c.ma14}>{fmtNumber(scenario.movingAverage14, lang, 2)} <small className="mech-muted">({scenario.movingAverageSamples.days14})</small></span>
                                <span title={c.ma30}>{fmtNumber(scenario.movingAverage30, lang, 2)} <small className="mech-muted">({scenario.movingAverageSamples.days30})</small></span>
                              </div>
                            </td>
                            <td>
                              <div className="mech-ma-grid">
                                <span>{fmtNumber(scenario.median, lang, 2)}</span>
                                <small className="mech-muted">{fmtNumber(scenario.standardDeviation, lang, 2)}</small>
                              </div>
                            </td>
                            <td>{scenario.consistency.sufficient ? `${fmtNumber(scenario.consistency.cvPct, lang, 1)}%` : <span className="mech-muted">{c.consistencyInsufficient}</span>}</td>
                            <td>{scenario.recentTrend ? <span>{fmtSignedPercent(scenario.recentTrend.deltaPct, lang)}<small className="mech-muted mech-block">{fmtSignedDelta(scenario.recentTrend.deltaAbs, lang, 2)}</small></span> : <span className="mech-muted">{c.trendInsufficient}</span>}</td>
                            <td>{scenario.baselineChangePct === null ? <span className="mech-muted">{c.baselineInsufficient}</span> : fmtSignedPercent(scenario.baselineChangePct, lang)}</td>
                            <td>{scenario.practiceComparison ? <span>{fmtSignedPercent(scenario.practiceComparison.avgDiffPct, lang)}<small className="mech-muted mech-block">{fmtSignedDelta(scenario.practiceComparison.avgDiffAbs, lang, 2)} · {scenario.practiceComparison.daysWithPractice}d</small></span> : DASH}</td>
                            <td>
                              <div className="mech-ma-grid">
                                <span>{scenario.meanAccuracy === null ? DASH : fmtPercentRate(scenario.meanAccuracy, lang)}</span>
                                <small className="mech-muted">{fmtNumber(scenario.bestOfficialFirst, lang, 2)}</small>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </SectionCard>
              <div className="mech-two-columns">
                <SectionCard title={c.categoriesTable} testId="mech-analytics-categories">
                  <div className="mech-table-wrap">
                    <table className="mech-table mech-table-compact">
                      <thead>
                        <tr>
                          <th>{c.categoryCol}</th>
                          <th>{c.scheduled}</th>
                          <th>{c.completed}</th>
                          <th>{c.observed}</th>
                          <th>{c.evaluable}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {analyticsResult.categories.map(([category, bucket]) => {
                          const effective = bucket.scheduled - bucket.excused;
                          const decidable = bucket.completed + bucket.missed + bucket.abandoned;
                          return (
                            <tr key={category}>
                              <td>{category}</td>
                              <td>{bucket.scheduled}</td>
                              <td>{bucket.completed}</td>
                              <td>{effective > 0 ? fmtPercentRate(bucket.completed / effective, lang) : DASH}</td>
                              <td>{decidable > 0 ? fmtPercentRate(bucket.completed / decidable, lang) : DASH}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </SectionCard>
                <SectionCard title={c.weeklyTable} testId="mech-analytics-weekly">
                  {renderComplianceTable(analyticsResult.compliance.weekly, c.week)}
                </SectionCard>
              </div>
              <SectionCard title={c.monthlyTable} testId="mech-analytics-monthly">
                {renderComplianceTable(analyticsResult.compliance.monthly, c.month)}
              </SectionCard>
            </>
          ) : (
            <div className="mech-empty">{c.analyticsEmpty}</div>
          )
        ) : null}

        {analyticsMode === 'collective' ? (
          collectiveData ? (
            <>
              <p className="mech-note">{c.collectiveNote}</p>
              <SectionCard title={c.collectivePlayerTable} testId="mech-analytics-collective">
                <div className="mech-table-wrap">
                  <table className="mech-table mech-table-compact">
                    <thead>
                      <tr>
                        <th>{c.player}</th>
                        <th>{c.completed}</th>
                        <th>{c.observed}</th>
                        <th>{c.evaluable}</th>
                        <th>{c.officialSessions}</th>
                        <th>{c.baselineAvg}</th>
                        <th>{c.consistencyMedian}</th>
                        <th>{c.scenario}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {collectiveData.players.map((player) => (
                        <tr key={player.playerId}>
                          <td><strong>{player.playerName}</strong>{player.active ? '' : ` (${c.inactivePlayer})`}</td>
                          <td>{player.compliance.totals.completed}/{player.compliance.totals.effectiveScheduled}</td>
                          <td>{fmtPercentRate(player.compliance.totals.observedRate, lang)}</td>
                          <td>{fmtPercentRate(player.compliance.totals.evaluableRate, lang)}</td>
                          <td>{player.totalOfficialSessions}</td>
                          <td>{player.baselineChangeAvgPct === null ? c.insufficientShort : fmtSignedPercent(player.baselineChangeAvgPct, lang)}</td>
                          <td>{player.consistencyMedianCv === null ? c.insufficientShort : `${fmtNumber(player.consistencyMedianCv, lang, 1)}%`}</td>
                          <td>{player.scenariosWithData}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </SectionCard>
              <SectionCard title={c.sharedScenarios} testId="mech-analytics-shared">
                {collectiveData.sharedScenarios.length === 0 ? (
                  <p className="mech-muted">{c.sharedScenariosEmpty}</p>
                ) : (
                  <div className="mech-table-wrap">
                    <table className="mech-table mech-table-compact">
                      <thead>
                        <tr>
                          <th>{c.scenario}</th>
                          <th>{c.category}</th>
                          {collectiveData.players.map((player) => (
                            <th key={player.playerId}>{player.playerName}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {collectiveData.sharedScenarios.map((row) => (
                          <tr key={row.scenarioKey}>
                            <td><strong>{row.scenarioName}</strong></td>
                            <td>{row.category}</td>
                            {collectiveData.players.map((player) => {
                              const cell = row.players.find((entry) => entry.playerId === player.playerId);
                              return (
                                <td key={player.playerId}>
                                  {cell ? `${fmtNumber(cell.median, lang, 2)}${SEP}${cell.sessions} ${c.historySessions.toLowerCase()}` : DASH}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </SectionCard>
            </>
          ) : (
            <div className="mech-empty">{c.analyticsEmpty}</div>
          )
        ) : null}

      </div>
    );
  };

  const renderSync = () => {
    const latestBatch = [...workspace.batches].filter((batch) => batch.playerId === selectedPlayerId).sort((left, right) => right.importedAtMs - left.importedAtMs)[0] ?? null;
    const playerDevices = workspace.devices.filter((device) => device.playerId === selectedPlayerId);
    const playerCoverage = selectedPlayerId ? engine.coverageForPlayer(selectedPlayerId) : null;
    const auditEvents = workspace.audit
      .filter((event) => !selectedPlayerId || !event.playerId || event.playerId === selectedPlayerId)
      .slice()
      .sort((left, right) => right.atMs - left.atMs)
      .slice(0, 30);
    return (
      <div className="mech-stack" data-testid="mech-view-sync">
        {apiDown ? (
          <div className="mech-banner mech-banner-warn" role="status" data-testid="mech-api-unavailable">
            <AlertTriangle size={16} aria-hidden="true" /> {c.apiUnavailable}
          </div>
        ) : null}
        <div className="mech-toolbar">
          <label className="mech-field mech-field-inline">
            <span>{c.dailyPlayer}</span>
            <select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)} data-testid="mech-sync-player">
              {workspace.profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>{profile.player}</option>
              ))}
            </select>
          </label>
          <div className="mech-inline-actions">
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={handleGeneratePairing} disabled={busy !== null} data-testid="mech-pairing-generate">
              {busy === 'pairing' ? <Loader2 size={14} className="mech-spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />} {c.pairingGenerate}
            </button>
            <button type="button" className="btn btn-secondary mech-btn-sm" onClick={handleRefreshDevices} disabled={busy !== null} data-testid="mech-refresh-devices">
              {busy === 'devices' ? <Loader2 size={14} className="mech-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />} {c.devicesRefresh}
            </button>
          </div>
        </div>

        <SectionCard title={c.teamTimezoneLabel} subtitle={c.timezoneHelp} testId="mech-team-settings">
          <TeamTimezoneEditor current={teamTimezone} c={c} onSave={handleSaveTeamTimezone} />
        </SectionCard>

        {props.autoSync ? (
          <SectionCard
            title={c.autoSyncTitle}
            subtitle={c.autoSyncBody}
            testId="mech-auto-sync"
            actions={
              <button
                type="button"
                className="btn btn-primary mech-btn-sm"
                onClick={handleAutoSyncNow}
                disabled={props.autoSync.syncing || busy !== null}
                data-testid="mech-auto-sync-now"
              >
                {props.autoSync.syncing ? <Loader2 size={14} className="mech-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
                {props.autoSync.syncing ? c.autoSyncing : c.autoSyncNow}
              </button>
            }
          >
            <div className="mech-metric-grid mech-metric-grid-sm">
              <MetricCard
                label={c.state}
                value={c.autoSyncStateLabels[props.autoSync.status.state]}
                note={props.autoSync.status.lastSyncAtMs
                  ? fmtDateTime(props.autoSync.status.lastSyncAtMs, teamTimezone, lang)
                  : c.autoSyncNever}
                tone={props.autoSync.status.state === 'success' ? 'good' : props.autoSync.status.state === 'error' || props.autoSync.status.state === 'offline' ? 'warn' : undefined}
              />
              <MetricCard label={c.autoSyncAdded} value={String(props.autoSync.status.added)} />
              <MetricCard label={c.autoSyncUpdated} value={String(props.autoSync.status.updated)} />
              <MetricCard label={c.autoSyncDuplicates} value={String(props.autoSync.status.duplicates)} />
              <MetricCard label={c.autoSyncPages} value={String(props.autoSync.status.pages)} />
              <MetricCard label={c.autoSyncPlans} value={String(props.autoSync.status.plansPublished)} />
            </div>
            {props.autoSync.status.lastError ? (
              <p className="mech-inline-error" role="status">{props.autoSync.status.lastError}</p>
            ) : null}
            {props.autoSync.status.lastPlanError ? (
              <p className="mech-small mech-muted">{props.autoSync.status.lastPlanError}</p>
            ) : null}
            <p className="mech-small mech-muted">{c.autoSyncHint}</p>
          </SectionCard>
        ) : null}

        {pairingInfo ? (
          <div className="mech-pairing-card" data-testid="mech-pairing-panel">
            <h4>{c.pairingTitle}{SEP}{pairingInfo.playerName}</h4>
            <p className="mech-small">{c.pairingInstructions}</p>
            <div className="mech-pairing-code" data-testid="mech-pairing-code">{pairingInfo.code}</div>
            <p className="mech-small mech-muted">{c.pairingExpires}: {fmtDateTime(pairingInfo.expiresAtMs, teamTimezone, lang)}</p>
          </div>
        ) : null}
        {pendingPairingCodes.length > 0 ? (
          <div className="mech-muted mech-small">
            {c.pairingTitle}: {pendingPairingCodes.map((row) => `${String(row.playerName ?? row.playerId ?? '')} (${fmtDateTime(Number(row.expiresAtMs), teamTimezone, lang)})`).join(SEP)}
          </div>
        ) : null}

        <div className="mech-two-columns">
          <SectionCard title={c.localScanTitle} subtitle={c.localScanBody} testId="mech-local-scan-card">
            <label className="mech-field">
              <span>{c.localScanPlayer}</span>
              <select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)}>
                {workspace.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.player}</option>
                ))}
              </select>
            </label>
            <div className="mech-inline-actions">
              <button type="button" className="btn btn-primary" onClick={() => handleScanLocal()} disabled={busy !== null || !selectedPlayerId} data-testid="mech-scan-local">
                {busy === 'scan' ? <Loader2 size={14} className="mech-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />} {busy === 'scan' ? c.scanning : c.scanLocalButton}
              </button>
            </div>
            <label className="mech-field">
              <span>{c.resultsLabel}</span>
              <input type="file" multiple accept=".csv,.perf" data-testid="mech-import-files"
                disabled={busy !== null || !selectedPlayerId}
                onChange={(event) => {
                  const selection = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = '';
                  if (selection.length) void handleScanLocal(selection);
                }}
              />
              <small className="mech-muted">{c.resultsHelp}</small>
            </label>
            {playerCoverage ? (
              <div className="mech-coverage-box" data-testid="mech-coverage-box">
                <strong>{c.syncCoverage}:</strong>{' '}
                {playerCoverage.hasSource ? (playerCoverage.complete ? c.coverageComplete : c.coveragePartial) : c.coverageNone}
                <ul>
                  <li>{c.coverageFrom}: {playerCoverage.coveredFromDate ?? DASH}</li>
                  <li>{c.coverageSyncedThrough}: {playerCoverage.coveredThroughMs ? fmtDateTime(playerCoverage.coveredThroughMs, selectedTimezone, lang) : DASH}</li>
                  <li>{c.coverageRejected}: {playerCoverage.rejectedFiles}</li>
                </ul>
              </div>
            ) : null}
          </SectionCard>

          <SectionCard title={c.receiverTitle} subtitle={c.receiverBody} testId="mech-receiver-card">
            <h4>{c.receivedTitle}</h4>
            <div className="mech-inline-actions">
              <button type="button" className="btn btn-primary" onClick={handlePullReceived} disabled={busy !== null || !selectedPlayerId} data-testid="mech-pull-received">
                {busy === 'pull' ? <Loader2 size={14} className="mech-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />} {busy === 'pull' ? c.pulling : c.pullReceived}
              </button>
            </div>
            <h4>{c.pairingTitle}</h4>
            <p className="mech-small mech-muted">{c.pairingInstructions}</p>
            <details className="mech-small">
              <summary>{c.pairingTitle}</summary>
              <pre className="mech-command">{'python tools/kovaaks_sync_client.py pair --server http://127.0.0.1:18972 --code CODE'}</pre>
              <p className="mech-muted">{c.pairingExample}</p>
            </details>
          </SectionCard>
        </div>

        <SectionCard title={c.devicesTitle} testId="mech-devices-card">
          {playerDevices.length === 0 && workspace.devices.filter((device) => device.playerId === selectedPlayerId).length === 0 ? (
            <p className="mech-muted">{c.devicesEmpty}</p>
          ) : (
            <div className="mech-table-wrap">
              <table className="mech-table mech-table-compact">
                <thead>
                  <tr>
                    <th>{c.deviceName}</th>
                    <th>{c.deviceStatus}</th>
                    <th>{c.lastSeen}</th>
                    <th>{c.lastSync}</th>
                    <th>{c.batchCoverage}</th>
                    <th>{c.actions}</th>
                  </tr>
                </thead>
                <tbody>
                  {playerDevices.map((device) => (
                    <tr key={device.id} data-testid={`mech-device-row-${device.id}`}>
                      <td>
                        <strong>{device.name}</strong>
                        {device.platform ? <span className="mech-muted mech-small">{SEP}{device.platform}</span> : null}
                        {(device.sharedSteamProfiles ?? 0) > 1 ? (
                          <div className="mech-inline-warning"><AlertTriangle size={14} aria-hidden="true" /> {c.sharedProfilesWarning}</div>
                        ) : null}
                      </td>
                      <td><span className={`mech-tag ${device.status === 'active' ? 'mech-tag-good' : device.status === 'revoked' ? 'mech-tag-bad' : ''}`}>{c.deviceStatusLabels[device.status]}</span></td>
                      <td>{device.lastSeenAt ? fmtDateTime(Date.parse(device.lastSeenAt), teamTimezone, lang) : DASH}</td>
                      <td>{device.lastSyncAt ? fmtDateTime(Date.parse(device.lastSyncAt), teamTimezone, lang) : DASH}</td>
                      <td>
                        {device.coverageStartUtcMs ? fmtDateTime(device.coverageStartUtcMs, selectedTimezone, lang) : DASH} →{' '}
                        {device.coverageEndUtcMs ? fmtDateTime(device.coverageEndUtcMs, selectedTimezone, lang) : DASH}
                      </td>
                      <td>
                        {device.status === 'active' ? (
                          <button
                            type="button"
                            className={`btn mech-btn-sm ${pendingRevokeId === device.id ? 'btn-danger-solid' : 'btn-ghost'}`}
                            onClick={() => handleRevokeDevice(device.id)}
                            disabled={busy !== null}
                            data-testid={`mech-revoke-device-${device.id}`}
                          >
                            {pendingRevokeId === device.id ? c.revokeConfirm : c.revokeDevice}
                          </button>
                        ) : (
                          <span className="mech-muted">{DASH}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>

        <div className="mech-two-columns">
          <SectionCard title={c.recentBatches} testId="mech-batches-card">
            {workspace.batches.length === 0 ? (
              <p className="mech-muted">{c.noResults}</p>
            ) : (
              <div className="mech-table-wrap">
                <table className="mech-table mech-table-compact">
                  <thead>
                    <tr>
                      <th>{c.batchDate}</th>
                      <th>{c.player}</th>
                      <th>{c.batchSource}</th>
                      <th>{c.batchFiles}</th>
                      <th>{c.batchCounts}</th>
                      <th>{c.batchCoverage}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...workspace.batches]
                      .filter((batch) => batch.playerId === selectedPlayerId)
                      .sort((left, right) => right.importedAtMs - left.importedAtMs)
                      .slice(0, 12)
                      .map((batch) => (
                        <tr key={batch.id}>
                          <td>{fmtDateTime(batch.importedAtMs, selectedTimezone, lang)}</td>
                          <td>{workspace.profiles.find((profile) => profile.id === batch.playerId)?.player ?? batch.playerId}</td>
                          <td>{batch.source}{SEP}{batch.fullScan ? 'full' : 'incremental'}</td>
                          <td>{batch.filesScanned}</td>
                          <td>{batch.attemptsAdded} / {batch.duplicatesIgnored} / {batch.rejectedCount}</td>
                          <td>
                            {batch.coverageStartUtcMs ? fmtDateTime(batch.coverageStartUtcMs, selectedTimezone, lang) : DASH} →{' '}
                            {batch.coverageEndUtcMs ? fmtDateTime(batch.coverageEndUtcMs, selectedTimezone, lang) : DASH}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
            <h4>{c.rejectedFiles}</h4>
            {latestBatch && (latestBatch.rejectedDetails?.length ?? 0) > 0 ? (
              <ul className="mech-compact-list">
                {latestBatch.rejectedDetails?.slice(0, 10).map((item, index) => (
                  <li key={`${item.file ?? 'file'}-${index}`}>
                    <span>{item.file ?? DASH}</span>
                    <span className="mech-muted">{c.rejectedReason}: {item.reason}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mech-muted mech-small">{c.rejectedEmpty}</p>
            )}
          </SectionCard>

          <SectionCard title={c.auditTitle} testId="mech-audit-card">
            {auditEvents.length === 0 ? (
              <p className="mech-muted">{c.auditEmpty}</p>
            ) : (
              <ul className="mech-compact-list">
                {auditEvents.map((event) => (
                  <li key={event.id}>
                    <span>{fmtDateTime(event.atMs, selectedTimezone, lang)}</span>
                    <span className="mech-tag">{event.type}</span>
                    <span>{event.summary}</span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>

        <SectionCard title={c.coverageStatesTitle} subtitle={c.privacyTitle} testId="mech-sync-legend">
          <ul className="mech-state-legend">
            {(['COMPLETED', 'PENDING', 'MISSED', 'SYNC_PENDING', 'UNVERIFIED', 'ABANDONED', 'REST_DAY', 'EXCUSED', 'NO_ROUTINE'] as const).map((stateKey) => (
              <li key={stateKey}>
                <StateBadge state={stateKey} c={c} />
                <span>{c.stateExplanations[stateKey]}</span>
              </li>
            ))}
          </ul>
          <p className="mech-small mech-muted">{c.privacyBody}</p>
        </SectionCard>
      </div>
    );
  };

  // ---- Layout ------------------------------------------------------------
  const tabLabels: Record<View, string> = {
    summary: c.tabs.summary,
    daily: c.tabs.daily,
    routines: c.tabs.routines,
    calendar: c.tabs.calendar,
    history: c.tabs.history,
    analytics: c.tabs.analytics,
    sync: c.tabs.sync,
  };

  return (
    <div className="mech-page" data-testid="mechanical-training-page" data-language={lang}>
      <header className="mech-page-header">
        <div>
          <h2>{c.title}</h2>
          <p>{c.subtitle}</p>
        </div>
        <span className="mech-header-note">{props.demoMode || props.onExitDemo ? c.seedDone : c.localOnlyNote}</span>
      </header>

      {props.onExitDemo && (
        <div className="mech-banner mech-banner-warn" role="status" data-testid="mech-demo">
          <span>{c.seedDone}</span>
          <button type="button" className="btn btn-secondary" onClick={props.onExitDemo} data-testid="mech-exit-demo">
            {lang === 'es' ? 'Salir de la demo' : 'Leave demo'}
          </button>
        </div>
      )}
      <nav className="mech-tabs" aria-label={c.tabsAria} role="tablist">
        {VIEWS.map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={view === item}
            className={`mech-tab ${view === item ? 'is-active' : ''}`}
            onClick={() => setView(item)}
            data-testid={`mech-tab-${item}`}
          >
            {tabLabels[item]}
          </button>
        ))}
      </nav>

      {props.storageWarning || props.storageNotice ? (
        <div className="mech-banner mech-banner-warn" role="status">
          <AlertTriangle size={16} aria-hidden="true" /> {props.storageNotice ?? c.loadingError}
        </div>
      ) : null}
      {notice ? (
        <div className={`mech-banner mech-banner-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'} data-testid="mech-notice">
          {notice.kind === 'ok' ? <CheckCircle2 size={16} aria-hidden="true" /> : notice.kind === 'error' ? <AlertTriangle size={16} aria-hidden="true" /> : null}
          <span>{notice.text}</span>
          <button type="button" className="mech-banner-close" onClick={() => setNotice(null)} aria-label={c.close}>×</button>
        </div>
      ) : null}

      <div className="mech-content" role="tabpanel">
        {view === 'summary' ? renderSummary() : null}
        {view === 'daily' ? renderDaily() : null}
        {view === 'routines' ? renderRoutines() : null}
        {view === 'calendar' ? renderCalendar() : null}
        {view === 'history' ? renderHistory() : null}
        {view === 'analytics' ? renderAnalytics() : null}
        {view === 'sync' ? (props.demoMode || props.onExitDemo ? <p className="mech-muted">{c.seedDone}</p> : renderSync()) : null}
      </div>
    </div>
  );
}

function TeamTimezoneEditor({
  current,
  c,
  onSave,
}: {
  current: string;
  c: Copy;
  onSave: (timezone: string) => boolean;
}) {
  const [value, setValue] = useState(current);
  useEffect(() => setValue(current), [current]);
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    onSave(value.trim());
  };
  return (
    <form className="mech-inline-form" onSubmit={handleSubmit} data-testid="mech-team-timezone-form">
      <label className="mech-field mech-field-inline">
        <span>{c.teamTimezoneLabel}</span>
        <input value={value} onChange={(event) => setValue(event.target.value)} list="mech-timezone-options" data-testid="mech-team-timezone-input" />
      </label>
      <button type="submit" className="btn btn-secondary mech-btn-sm" data-testid="mech-team-timezone-save">{c.save}</button>
      <span className="mech-small mech-muted">{c.timezoneHelp}</span>
    </form>
  );
}

// Separate small component so compliance tables share one implementation.
function ComplianceBucketTable({
  buckets,
  lang,
  c,
  label,
}: {
  buckets: ComplianceBucket[];
  lang: 'es' | 'en';
  c: Copy;
  label: string;
}) {
  const id = useId();
  return (
    <div className="mech-table-wrap">
      <table className="mech-table mech-table-compact" aria-labelledby={id}>
        <caption id={id} className="mech-sr-only">{label}</caption>
        <thead>
          <tr>
            <th>{label}</th>
            <th>{c.completed}</th>
            <th>{c.observed}</th>
            <th>{c.evaluable}</th>
            <th>{c.missed}</th>
            <th>{c.unverified}</th>
          </tr>
        </thead>
        <tbody>
          {buckets.map((bucket) => (
            <tr key={bucket.key}>
              <td>{bucket.key}</td>
              <td>{bucket.completed}/{bucket.effectiveScheduled}</td>
              <td>{fmtPercentRate(bucket.observedRate, lang)}</td>
              <td>{fmtPercentRate(bucket.evaluableRate, lang)}</td>
              <td>{bucket.missed}</td>
              <td>{bucket.unverified}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
