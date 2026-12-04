// Differential adapter for archive and the provider switch: the turns adapter (turns.mjs) on
// traces from the full run step, which adds archive, switchStart and switchFinish. An archive
// or a switch closes the Pi session, so these traces end the Pi part early.
export { replay, setup } from "./turns.mjs";

export const name = "archive";
export const step = "runStep";
export const traces = 200;
export const maxSteps = 20;
