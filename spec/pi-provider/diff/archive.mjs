// Differential adapter for archive and the provider switch: the turns adapter (turns.mjs) on
// traces from the full run step, which adds archive, switchStart and switchFinish. An archive
// or a switch closes the Pi session, so these traces end the Pi part early.
export { replay, setup } from "./turns.mjs";

export const name = "archive";
export const step = "runStep";
export const traces = 200;
export const maxSteps = 20;
export const witnesses = [
  { invariant: "w_archiveRefused", step: "runStep" },
  { invariant: "w_switchRefused", step: "runStep" },
  { invariant: "w_secondRunAborted", step: "runStep", samples: 4000, seeds: 2 },
  { invariant: "w_secondRunRetired", step: "runStep", samples: 4000, seeds: 2 },
];
