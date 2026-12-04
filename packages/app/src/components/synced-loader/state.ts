import {
  getSpinnerDotOpacity,
  getSpinnerStep,
  SPINNER_DOT_COUNT,
  SPINNER_DURATION_MS,
} from "@getpaseo/plugin/shared";

// Keep the app-facing names stable while the spinner table lives in the bundled SDK,
// so plugin spinners stay in step with the app.
export const SYNCED_LOADER_DURATION_MS = SPINNER_DURATION_MS;
export const SYNCED_LOADER_DOT_COUNT = SPINNER_DOT_COUNT;
export const getSyncedLoaderStep = getSpinnerStep;
export const getSyncedLoaderDotOpacity = getSpinnerDotOpacity;

// The frame a loader rests on when it is not moving.
export const SYNCED_LOADER_RESTING_STEP = 0;

/** How long after `nowMs` the loader shows its next step. Always at least a millisecond. */
export function getSyncedLoaderStepRemainingMs(nowMs: number): number {
  const elapsedMs = nowMs % SYNCED_LOADER_DURATION_MS;
  const nextStepAtMs =
    ((getSyncedLoaderStep(nowMs) + 1) * SYNCED_LOADER_DURATION_MS) / SYNCED_LOADER_DOT_COUNT;
  return Math.max(1, Math.ceil(nextStepAtMs - elapsedMs));
}
