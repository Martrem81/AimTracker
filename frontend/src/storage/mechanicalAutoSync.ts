/**
 * Automatic coach synchronization.
 *
 * Pulls only new receiver rows using the stable rowid cursor, merges attempts
 * into IndexedDB in the same transaction that advances the cursor, mirrors
 * receiver coverage batches/devices, reconciles late official results and
 * publishes today's device plans. Serialized: overlapping triggers coalesce
 * into one follow-up run. A network failure never advances the cursor and
 * never marks results as processed.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createMechanicalEngine,
  dateInTimezone,
  stableHash,
  teamTimezoneOf,
  type MechanicalAuditEvent,
  type MechanicalImportBatch,
  type MechanicalTrainingProfile,
  type MechanicalWorkspace,
  type TrainingAttempt,
} from '../domain/mechanicalTraining.ts';
import {
  attemptFromKovaaks,
  ensureScenarioFromAttempt,
  mergeAttempts,
  mergeDevicesFromReceiver,
  scanAttemptFromReceiver,
} from '../domain/mechanicalIngestion.ts';
import { buildDevicePlans } from '../domain/mechanicalDevicePlan.ts';
interface MergeAttemptsStoreResult { added: number; updated: number; duplicatesIgnored: number }


export type AutoSyncState = 'idle' | 'syncing' | 'success' | 'error' | 'offline';

export interface MechanicalAutoSyncStatus {
  state: AutoSyncState;
  lastSyncAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastError: string | null;
  added: number;
  updated: number;
  duplicates: number;
  pages: number;
  cursor: number | null;
  plansPublished: number;
  lastPlanError: string | null;
}

export interface MechanicalAutoSyncOutcome extends MechanicalAutoSyncStatus {
  ok: boolean;
}

const initialStatus = (): MechanicalAutoSyncStatus => ({
  state: 'idle',
  lastSyncAtMs: null,
  lastAttemptAtMs: null,
  lastError: null,
  added: 0,
  updated: 0,
  duplicates: 0,
  pages: 0,
  cursor: null,
  plansPublished: 0,
  lastPlanError: null,
});

class SyncRequestError extends Error {
  readonly network: boolean;
  constructor(message: string, network: boolean) {
    super(message);
    this.network = network;
  }
}

export interface MechanicalAutoSyncOptions {
  apiBase: string;
  fetchImpl?: typeof fetch;
  getWorkspace: () => MechanicalWorkspace;
  getTeamName: () => string;
  attemptStore: {
    mergeSyncedAttempts: (
      incoming: TrainingAttempt[],
      metaPuts?: Record<string, unknown>,
      options?: { deferState?: boolean },
    ) => Promise<MergeAttemptsStoreResult>;
    flushSyncedAttempts: () => void;
    readSyncCursor: () => Promise<number>;
  };
  applyLocalPatch: (patch: Partial<MechanicalWorkspace>) => void;
  notifyBackup: () => void;
  onStatus?: (status: MechanicalAutoSyncStatus) => void;
  now?: () => number;
  pageSize?: number;
}

interface ReceiverSummaryPayload {
  devices?: Array<Record<string, unknown>>;
  batches?: Array<Record<string, unknown>>;
  stats?: Record<string, unknown>;
}

interface ReceivedPayload {
  attempts?: Array<Record<string, unknown>>;
  nextAfterRowId?: number;
  hasMore?: boolean;
  totalStored?: number;
}

export class MechanicalAutoSyncController {
  private readonly options: MechanicalAutoSyncOptions;
  private status: MechanicalAutoSyncStatus = initialStatus();
  private running: Promise<MechanicalAutoSyncOutcome> | null = null;
  private queued = false;
  private disposed = false;
  private lastPlanFingerprint: string | null = null;

  constructor(options: MechanicalAutoSyncOptions) {
    this.options = options;
  }

  getStatus(): MechanicalAutoSyncStatus {
    return this.status;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private setStatus(patch: Partial<MechanicalAutoSyncStatus>): void {
    if (this.disposed) return;
    this.status = { ...this.status, ...patch };
    this.options.onStatus?.({ ...this.status });
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    let response: Response;
    try {
      response = await fetchImpl(`${this.options.apiBase.replace(/\/$/, '')}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(init?.headers ?? {}) },
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timeout);
      const message = error instanceof Error && error.name === 'AbortError'
        ? 'La API local tardó demasiado en responder.'
        : 'Sin conexión con la API local de AimTracker.';
      throw new SyncRequestError(message, true);
    } finally {
      clearTimeout(timeout);
    }
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const detail = payload && typeof payload === 'object' && 'detail' in payload
        ? String((payload as { detail: unknown }).detail)
        : `La API local respondió ${response.status}.`;
      throw new SyncRequestError(detail, false);
    }
    return payload as T;
  }

  trigger(_reason: string = 'manual'): Promise<MechanicalAutoSyncOutcome> {
    if (this.running) {
      this.queued = true;
      return this.running;
    }
    this.running = this.run().finally(() => {
      this.running = null;
      if (this.queued && !this.disposed) {
        this.queued = false;
        window.setTimeout(() => {
          if (!this.disposed) void this.trigger('queued');
        }, 0);
      }
    });
    return this.running;
  }

  private finalizeLocal(
    workspace: MechanicalWorkspace,
    nextDevices: MechanicalWorkspace['devices'],
    nextBatches: MechanicalWorkspace['batches'],
    nextScenarios: MechanicalWorkspace['scenarios'],
    nextAudit: MechanicalWorkspace['audit'],
    devicesChanged: boolean,
    batchesChanged: boolean,
    scenariosChanged: boolean,
    auditChanged: boolean,
    committedAny: boolean,
  ): void {
    const patch: Partial<MechanicalWorkspace> = {};
    if (devicesChanged) patch.devices = nextDevices;
    if (batchesChanged) patch.batches = nextBatches;
    if (scenariosChanged) patch.scenarios = nextScenarios;
    if (auditChanged) patch.audit = nextAudit;
    if (Object.keys(patch).length > 0) this.options.applyLocalPatch(patch);
    if (committedAny) {
      this.options.attemptStore.flushSyncedAttempts();
      this.options.notifyBackup();
    }
    void workspace;
  }

  private async run(): Promise<MechanicalAutoSyncOutcome> {
    const startedAt = this.now();
    this.setStatus({
      state: 'syncing',
      lastAttemptAtMs: startedAt,
      lastError: null,
      added: 0,
      updated: 0,
      duplicates: 0,
      pages: 0,
      plansPublished: 0,
      lastPlanError: null,
    });
    const workspace = this.options.getWorkspace();
    if (workspace.profiles.length === 0) {
      this.setStatus({ state: 'idle', lastSyncAtMs: startedAt });
      return { ...this.status, ok: true };
    }
    const profilesById = new Map<string, MechanicalTrainingProfile>(
      workspace.profiles.map((profile) => [profile.id, profile]),
    );
    let nextScenarios = [...workspace.scenarios];
    let nextDevices = [...workspace.devices];
    let nextBatches = [...workspace.batches];
    let nextAudit = [...workspace.audit];
    let devicesChanged = false;
    let batchesChanged = false;
    let scenariosChanged = false;
    let auditChanged = false;
    let totalAdded = 0;
    let totalUpdated = 0;
    let totalDuplicates = 0;
    let pages = 0;
    let committedAny = false;
    const addedAttempts: TrainingAttempt[] = [];
    let cursor = 0;

    try {
      cursor = await this.options.attemptStore.readSyncCursor();
      // Receiver coverage/devices summary is cumulative state (small), so it
      // also works when the coach opens the app after several days offline.
      const summary = await this.requestJson<ReceiverSummaryPayload>('/api/mechanical/receiver-summary');
      const nowIso = new Date(this.now()).toISOString();
      const remoteDevices = Array.isArray(summary.devices) ? summary.devices : [];
      const mergedDevices = mergeDevicesFromReceiver(nextDevices, remoteDevices, nowIso);
      if (stableHash(JSON.stringify(mergedDevices)) !== stableHash(JSON.stringify(nextDevices))) {
        nextDevices = mergedDevices;
        devicesChanged = true;
      }
      const rawBatches = Array.isArray(summary.batches) ? summary.batches : [];
      const batchMap = new Map(nextBatches.map((batch) => [batch.id, batch]));
      for (const raw of rawBatches) {
        const remoteId = typeof raw.id === 'string' ? raw.id : '';
        const playerId = typeof raw.playerId === 'string' ? raw.playerId : '';
        if (!remoteId || !playerId) continue;
        const localId = `recv_${remoteId}`;
        const receivedAtMs = typeof raw.receivedAtMs === 'number' ? raw.receivedAtMs : 0;
        const mapped: MechanicalImportBatch = {
          id: localId,
          playerId,
          source: 'sync-client',
          ...(typeof raw.deviceId === 'string' && raw.deviceId ? { deviceId: raw.deviceId } : {}),
          importedAt: new Date(receivedAtMs).toISOString(),
          importedAtMs: receivedAtMs,
          filesScanned: typeof raw.filesScanned === 'number' ? raw.filesScanned : 0,
          attemptsReceived: typeof raw.received === 'number' ? raw.received : 0,
          attemptsAdded: typeof raw.new === 'number' ? raw.new : 0,
          duplicatesIgnored: typeof raw.duplicates === 'number' ? raw.duplicates : 0,
          rejectedCount: typeof raw.rejected === 'number' ? raw.rejected : 0,
          rejectedDetails: [],
          coverageStartUtcMs: typeof raw.coverageStartUtcMs === 'number' ? raw.coverageStartUtcMs : null,
          coverageEndUtcMs: typeof raw.coverageEndUtcMs === 'number' ? raw.coverageEndUtcMs : null,
          fullScan: raw.fullScan !== false,
          warnings: [],
        };
        const existing = batchMap.get(localId);
        if (!existing || JSON.stringify(existing) !== JSON.stringify(mapped)) {
          batchMap.set(localId, mapped);
          batchesChanged = true;
        }
      }
      if (batchesChanged) nextBatches = [...batchMap.values()];

      const pageSize = this.options.pageSize ?? 1000;
      for (let page = 0; page < 1000; page += 1) {
        const previousCursor = cursor;
        const params = new URLSearchParams({ afterRowId: String(cursor), limit: String(pageSize) });
        const payload = await this.requestJson<ReceivedPayload>(`/api/mechanical/received?${params.toString()}`);
        const rawAttempts = Array.isArray(payload.attempts) ? payload.attempts : [];
        const nextCursor = typeof payload.nextAfterRowId === 'number' ? payload.nextAfterRowId : cursor;
        const mappedAttempts: TrainingAttempt[] = [];
        const scenarioNowIso = new Date(this.now()).toISOString();
        for (const raw of rawAttempts) {
          const playerId = typeof raw.playerId === 'string' ? raw.playerId : '';
          if (!playerId || !profilesById.has(playerId)) continue;
          const scanRaw = scanAttemptFromReceiver(raw);
          if (!scanRaw) continue;
          const attempt = attemptFromKovaaks(playerId, scanRaw, {
            receivedAtMs: typeof raw.receivedAtMs === 'number' ? raw.receivedAtMs : this.now(),
            origin: 'sync-client',
          });
          if (!attempt) continue;
          mappedAttempts.push(attempt);
          const ensured = ensureScenarioFromAttempt(nextScenarios, attempt, scenarioNowIso);
          if (ensured.created) {
            nextScenarios = ensured.scenarios;
            scenariosChanged = true;
          }
        }
        if (mappedAttempts.length > 0 || nextCursor !== cursor) {
          const result = await this.options.attemptStore.mergeSyncedAttempts(
            mappedAttempts,
            { syncCursor: nextCursor },
            { deferState: true },
          );
          totalAdded += result.added;
          totalUpdated += result.updated;
          totalDuplicates += result.duplicatesIgnored;
          if (mappedAttempts.length > 0) {
            addedAttempts.push(...mappedAttempts);
            committedAny = true;
          }
          cursor = nextCursor;
        }
        pages += 1;
        this.setStatus({ pages, added: totalAdded, updated: totalUpdated, duplicates: totalDuplicates, cursor });
        const hasMore = payload.hasMore === true;
        if (!hasMore) break;
        if (typeof payload.nextAfterRowId !== 'number') break;
        if (nextCursor === previousCursor) break;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }

      // Late-arrival reconciliation: only significant when the workspace
      // already had history; a first import has nothing to correct.
      if (addedAttempts.length > 0 && workspace.attempts.length > 0) {
        try {
          const merged = mergeAttempts(workspace.attempts, addedAttempts);
          const afterWorkspace: MechanicalWorkspace = {
            ...workspace,
            attempts: merged.attempts,
            scenarios: nextScenarios,
            batches: nextBatches,
            devices: nextDevices,
          };
          const teamToday = dateInTimezone(this.now(), teamTimezoneOf(workspace));
          const beforeEngine = createMechanicalEngine(workspace, { today: teamToday, nowMs: this.now() });
          const afterEngine = createMechanicalEngine(afterWorkspace, { today: teamToday, nowMs: this.now() });
          const affected = new Map<string, { playerId: string; date: string }>();
          for (const attempt of addedAttempts) {
            const profile = profilesById.get(attempt.playerId);
            if (!profile) continue;
            const date = dateInTimezone(attempt.challengeStartUtcMs, profile.timezone);
            affected.set(`${attempt.playerId}|${date}`, { playerId: attempt.playerId, date });
          }
          let corrections = 0;
          for (const { playerId, date } of [...affected.values()].slice(0, 120)) {
            const beforeDay = beforeEngine.resolveDay(playerId, date);
            const afterDay = afterEngine.resolveDay(playerId, date);
            if (afterDay.state !== 'COMPLETED' && afterDay.state !== 'PARTIAL') continue;
            for (const afterResult of afterDay.results) {
              if (afterResult.state !== 'COMPLETED' || !afterResult.official) continue;
              const beforeResult = beforeDay.results.find(
                (result) => result.exerciseId === afterResult.exerciseId || result.order === afterResult.order,
              );
              const beforeId = beforeResult?.official?.attempt.id ?? null;
              const afterId = afterResult.official.attempt.id;
              if (beforeId === afterId) continue;
              if (!(beforeId !== null || beforeDay.state === 'MISSED' || beforeDay.state === 'PARTIAL')) continue;
              if (corrections >= 200) break;
              const event: MechanicalAuditEvent = {
                id: `aud_${stableHash(`autosync|${playerId}|${date}|${afterResult.exerciseId}|${afterId}`)}`,
                at: new Date(this.now()).toISOString(),
                atMs: this.now(),
                actor: 'system',
                type: 'official-recalculated',
                playerId,
                entityType: 'official-result',
                entityId: `${playerId}|${date}|${afterResult.exerciseId}`,
                summary: `Sincronización automática recalculó el resultado oficial de ${afterResult.scenarioName} el ${date}`,
                details: {
                  date,
                  scenarioName: afterResult.scenarioName,
                  previousAttemptId: beforeId,
                  newAttemptId: afterId,
                  previousScore: beforeResult?.official?.attempt.score ?? null,
                  newScore: afterResult.official.attempt.score,
                },
              };
              if (!nextAudit.some((existing) => existing.id === event.id)) {
                nextAudit = [...nextAudit, event];
                auditChanged = true;
                corrections += 1;
              }
            }
          }
        } catch {
          // Reconciliation is best-effort; the deterministic engine still
          // resolves the correct official attempt from stored data.
        }
      }

      if (committedAny || batchesChanged || devicesChanged) {
        nextAudit = [
          ...nextAudit,
          {
            id: `aud_${stableHash(`autosync|${startedAt}|${totalAdded}|${totalUpdated}|${cursor}`)}`,
            at: new Date(this.now()).toISOString(),
            atMs: this.now(),
            actor: 'import',
            type: 'import-batch',
            entityType: 'sync',
            entityId: `autosync_${cursor}`,
            summary: `Sincronización automática: ${totalAdded} nuevos, ${totalUpdated} actualizados, ${totalDuplicates} duplicados`,
            details: {
              trigger: 'auto',
              added: totalAdded,
              updated: totalUpdated,
              duplicates: totalDuplicates,
              pages,
              cursor,
            },
          },
        ];
        auditChanged = true;
      }
      this.finalizeLocal(
        workspace, nextDevices, nextBatches, nextScenarios, nextAudit,
        devicesChanged, batchesChanged, scenariosChanged, auditChanged, committedAny || devicesChanged || batchesChanged,
      );

      // Publish today's plan for every active player if it changed.
      let plansPublished = 0;
      let lastPlanError: string | null = null;
      try {
        const planWorkspace: MechanicalWorkspace = { ...workspace, scenarios: nextScenarios, batches: nextBatches, devices: nextDevices };
        const snapshot = buildDevicePlans(planWorkspace, this.options.getTeamName(), this.now());
        const fingerprint = stableHash(JSON.stringify(snapshot.plans));
        if (fingerprint !== this.lastPlanFingerprint) {
          await this.requestJson('/api/mechanical/plans', {
            method: 'POST',
            body: JSON.stringify({ teamName: snapshot.teamName, plans: snapshot.plans }),
          });
          this.lastPlanFingerprint = fingerprint;
          plansPublished = snapshot.plans.length;
        }
      } catch (error) {
        lastPlanError = error instanceof Error ? error.message : String(error);
      }
      this.setStatus({
        state: 'success',
        lastSyncAtMs: this.now(),
        lastError: null,
        added: totalAdded,
        updated: totalUpdated,
        duplicates: totalDuplicates,
        pages,
        cursor,
        plansPublished,
        lastPlanError,
      });
      return { ...this.status, ok: true };
    } catch (error) {
      // Keep every page already committed in IndexedDB; never advance the
      // cursor past an uncommitted page. Flush React state for committed pages.
      try {
        this.finalizeLocal(
          workspace, nextDevices, nextBatches, nextScenarios, nextAudit,
          devicesChanged, batchesChanged, scenariosChanged, auditChanged, committedAny || devicesChanged || batchesChanged,
        );
      } catch {
        // local patch notification failed; IndexedDB cursor remains safe
      }
      const network = error instanceof SyncRequestError ? error.network : false;
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus({
        state: network ? 'offline' : 'error',
        lastError: network ? `${message} Los resultados pendientes se recuperarán al volver la conexión.` : message,
        added: totalAdded,
        updated: totalUpdated,
        duplicates: totalDuplicates,
        pages,
        cursor,
      });
      return { ...this.status, ok: false };
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}

export interface UseMechanicalAutoSyncOptions {
  apiBase: string;
  enabled: boolean;
  profilesCount: number;
  activeTab: string;
  getWorkspace: () => MechanicalWorkspace;
  getTeamName: () => string;
  attemptStore: MechanicalAutoSyncOptions['attemptStore'];
  applyLocalPatch: (patch: Partial<MechanicalWorkspace>) => void;
  notifyBackup: () => void;
  pollIntervalMs?: number;
  planRevision?: string;
}

export function useMechanicalAutoSync(options: UseMechanicalAutoSyncOptions): {
  status: MechanicalAutoSyncStatus;
  syncing: boolean;
  syncNow: () => Promise<MechanicalAutoSyncOutcome>;
} {
  const [status, setStatus] = useState<MechanicalAutoSyncStatus>(initialStatus);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const controllerRef = useRef<MechanicalAutoSyncController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new MechanicalAutoSyncController({
      apiBase: options.apiBase,
      getWorkspace: () => optionsRef.current.getWorkspace(),
      getTeamName: () => optionsRef.current.getTeamName(),
      attemptStore: {
        mergeSyncedAttempts: (incoming, metaPuts, mergeOptions) => optionsRef.current.attemptStore.mergeSyncedAttempts(incoming, metaPuts, mergeOptions),
        flushSyncedAttempts: () => optionsRef.current.attemptStore.flushSyncedAttempts(),
        readSyncCursor: () => optionsRef.current.attemptStore.readSyncCursor(),
      },
      applyLocalPatch: (patch) => optionsRef.current.applyLocalPatch(patch),
      notifyBackup: () => optionsRef.current.notifyBackup(),
      onStatus: (next) => setStatus(next),
    });
  }
  const controller = controllerRef.current;

  useEffect(() => {
    setStatus(controller.getStatus());
    // No dispose on cleanup: React StrictMode remounts effects in development
    // with the same refs, and disposing here would permanently disable sync.
  }, [controller]);

  const enabled = options.enabled;
  const profilesCount = options.profilesCount;
  const activeTab = options.activeTab;
  const pollIntervalMs = options.pollIntervalMs ?? 45_000;
  const planRevision = options.planRevision ?? '';

  useEffect(() => {
    if (!enabled || profilesCount === 0) return;
    void controller.trigger('open');
  }, [controller, enabled, profilesCount]);

  useEffect(() => {
    if (!enabled || profilesCount === 0 || activeTab !== 'MechanicalTraining') return;
    void controller.trigger('module');
  }, [controller, enabled, profilesCount, activeTab]);

  useEffect(() => {
    if (!enabled || profilesCount === 0 || !planRevision) return;
    void controller.trigger('plan-revision');
  }, [controller, enabled, profilesCount, planRevision]);

  useEffect(() => {
    if (!enabled || profilesCount === 0 || typeof window === 'undefined') return undefined;
    const onOnline = () => { void controller.trigger('online'); };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void controller.trigger('visible');
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void controller.trigger('periodic');
    }, pollIntervalMs);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, [controller, enabled, profilesCount, pollIntervalMs]);

  const syncNow = useCallback(() => controller.trigger('manual'), [controller]);
  return { status, syncing: status.state === 'syncing', syncNow };
}
