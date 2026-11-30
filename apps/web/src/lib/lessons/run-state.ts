/**
 * Whether a lesson's editor has a run or build in flight, for the deploy card
 * that sits apart from the editor. The editor announces each change, and "not
 * running" when it unmounts; the card listens, and a card that mounts mid-run
 * reads the current state.
 */
export const RUN_STATE_EVENT = "superteam:run-state";

export interface RunStateDetail {
  lessonId: string;
  running: boolean;
}

const inFlight = new Set<string>();

export function announceRunState(lessonId: string, running: boolean): void {
  if (running) inFlight.add(lessonId);
  else inFlight.delete(lessonId);
  window.dispatchEvent(
    new CustomEvent<RunStateDetail>(RUN_STATE_EVENT, {
      detail: { lessonId, running },
    })
  );
}

export function isRunInFlight(lessonId: string): boolean {
  return inFlight.has(lessonId);
}
