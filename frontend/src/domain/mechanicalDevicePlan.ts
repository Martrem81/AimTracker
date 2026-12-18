/**
 * Daily device plan published by the coach workspace to the receiver so the
 * player's Windows client can show today's routine and local progress without
 * exposing any other player's data.
 */
import {
  createMechanicalEngine,
  dateInTimezone,
  teamTimezoneOf,
  type MechanicalWorkspace,
} from './mechanicalTraining.ts';

export interface DevicePlanExercise {
  order: number;
  scenarioName: string;
  category: string;
  targetScore?: number;
  targetAccuracy?: number;
  notes?: string;
}

export interface DevicePlanPayload {
  playerId: string;
  playerName: string;
  teamName: string;
  date: string;
  timezone: string;
  mode: 'train' | 'rest' | 'no_routine' | 'excused';
  routineName: string | null;
  routineVersionNumber: number | null;
  exercises: DevicePlanExercise[];
  generatedAtMs: number;
}

export interface DevicePlansSnapshot {
  teamName: string;
  generatedAtMs: number;
  plans: DevicePlanPayload[];
}

export function buildDevicePlans(
  workspace: MechanicalWorkspace,
  teamName: string,
  nowMs: number,
): DevicePlansSnapshot {
  const teamTimezone = teamTimezoneOf(workspace);
  const teamToday = dateInTimezone(nowMs, teamTimezone);
  const engine = createMechanicalEngine(workspace, { today: teamToday, nowMs });
  const plans: DevicePlanPayload[] = [];
  for (const profile of workspace.profiles) {
    if (!profile.active) continue;
    const timezone = profile.timezone || teamTimezone;
    const date = dateInTimezone(nowMs, timezone);
    const day = engine.resolveDay(profile.id, date);
    const mode: DevicePlanPayload['mode'] =
      day.mode === 'train' ? 'train' : day.mode === 'rest' ? 'rest' : day.mode === 'excused' ? 'excused' : 'no_routine';
    plans.push({
      playerId: profile.id,
      playerName: profile.player,
      teamName,
      date,
      timezone,
      mode,
      routineName: day.routineName,
      routineVersionNumber: day.routineVersionNumber,
      exercises: day.mode === 'train' || day.mode === 'excused'
        ? day.results.map((result) => ({
            order: result.order,
            scenarioName: result.scenarioName,
            category: result.category,
            ...(result.targetScore !== undefined ? { targetScore: result.targetScore } : {}),
            ...(result.targetAccuracy !== undefined ? { targetAccuracy: result.targetAccuracy } : {}),
            ...(result.notes ? { notes: result.notes } : {}),
          }))
        : [],
      generatedAtMs: nowMs,
    });
  }
  return { teamName, generatedAtMs: nowMs, plans };
}
