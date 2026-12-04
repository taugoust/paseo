# Pi provider reference model

This is a Quint model of how a Pi agent's turns, Stop, archive and provider switch should behave,
from the Pi process up through `PiRpcAgentSession` to the agent manager, plus the provider-subagent
store's hide rule. It describes the target, not the code as it is. When the code and the model
disagree, the model is the reference, unless the disagreement shows the model is wrong. Then fix
the model first.

The model is small on purpose: three turns, three Pi runs, three interruptions, three cancel calls
and two provider children. Time, text, tools and permissions are left out.

## Files

| File             | What it holds                                                          |
| ---------------- | ---------------------------------------------------------------------- |
| `state.qnt`      | Types and the whole state in one record                                |
| `session.qnt`    | The Pi process and the session: Pi's answers, runs, timeouts, crashes  |
| `manager.qnt`    | Send, Stop (`cancelAgentRun`), archive, provider switch, manager waits |
| `subagents.qnt`  | The provider-subagent store: child events, restart, history replay     |
| `provider.qnt`   | The state variable, every move, the safety rules, recovery, witnesses  |
| `scenarios.qnt`  | Stories step by step, including one for each bug found                 |
| `mutations.json` | Broken guards the checks must catch                                    |
| `check.mjs`      | Runs all model checks                                                  |
| `diff/`          | Differential tests against the real code                               |

Every move is a pair of pure functions, `canX` (the guard) and `doX` (the effect).

## The pieces

**Pi** is ground truth. Its runs carry a number the real protocol never sends, so the model can
say which run an event belongs to. The session must behave as if it knew.

| Pi phase       | Meaning                                                    |
| -------------- | ---------------------------------------------------------- |
| `PiIdle`       | No run                                                     |
| `PiRunning(r)` | Run `r` is generating                                      |
| `PiEnded(r)`   | Run `r` sent `agent_end`, `agent_settled` has not followed |

Paseo sends three kinds of request: a prompt per turn, and `clear_queue` and `abort` per
interruption. Pi answers them in any order, except that it handles a stop request before any
prompt sent after it. Pi answers `abort` only once the run it aborted has sent `agent_settled`
(Pi 1.5.2: `abort()` waits for idle in `agent-session.js`). A stop request Pi does not answer
times out after 5 s, oldest first.

**The session** tracks one turn at a time.

| Turn          | Meaning                                                    |
| ------------- | ---------------------------------------------------------- |
| `NoSlot`      | Nothing runs                                               |
| `TurnSlot(n)` | Paseo turn `n`, admitted by a send                         |
| `AutoSlot(r)` | A run Pi started by itself, which Paseo tracks like a turn |

A turn is bound to the Pi run that serves it: the run its prompt started, the run its prompt was
queued into, a run Pi started while the prompt waited, or a run Pi started after the turn's run
ended while Stop was under way. An interruption (`interrupt()`) captures the turn and owns it
until the turn settles, a new turn is admitted, or the interruption fails.

| Interruption | Meaning                |
| ------------ | ---------------------- |
| `IClearing`  | `clear_queue` sent     |
| `IAborting`  | `abort` sent           |
| `IAcked`     | `interrupt()` resolved |
| `IFailed`    | `interrupt()` rejected |

**The manager** tracks the run, the cancel calls, archive and a provider switch.

| Cancel call | Meaning                                                              |
| ----------- | -------------------------------------------------------------------- |
| `WAck`      | Waits for the interrupt to answer or the run to settle (15 s)        |
| `WSettle`   | The interrupt answered, waits for the run to settle (2 s)            |
| `WDone`     | Returned settled, not running, in progress, or refused with a reason |

| Archive             | Meaning                                          |
| ------------------- | ------------------------------------------------ |
| `ArchCancelling(w)` | Asked cancel call `w` to stop the run first      |
| `ArchDone`          | Archived. The session is closed and Pi is gone   |
| `ArchRefused`       | The run did not stop, so the archive was refused |

A provider switch reserves the agent and closes the Pi session (`SwReserved`), then hands the
agent to the other provider (`SwDone`).

## Moves

| Move            | Guard                                | Effect                              |
| --------------- | ------------------------------------ | ----------------------------------- |
| `send`          | Pi alive, no turn, no run, no switch | turn `n`, its prompt, owner ends    |
| `cancel`        | not archived                         | interrupts unless one is working    |
| `archive`       | not archived, archiving or switched  | cancels first if a run is in flight |
| `ackTimeout`    | a cancel call in `WAck`              | it returns in progress              |
| `settleTimeout` | a cancel call in `WSettle`           | it returns in progress              |
| `switchStart`   | no run, no switch                    | reserves, closes the session        |
| `switchFinish`  | reserved                             | the agent is on the other provider  |
| `piAccept`      | prompt open, no older stop request   | starts, joins a run, or handled     |
| `piAutoStart`   | Pi idle                              | a run by itself, claimed or bound   |
| `piEnd`         | a run going                          | `agent_end`, normal or failed       |
| `piSettle`      | a run ended                          | `agent_settled`                     |
| `piClear`       | `clear_queue` open                   | abort if the owner still owns       |
| `piAbort`       | `abort` open                         | run ends aborted, settles, answer   |
| `piRejectStop`  | a stop request open                  | interruption fails, gives up turn   |
| `stopTimeout`   | a stop request open                  | retire Pi if owned, else fail       |
| `piCrash`       | Pi alive                             | turn fails, every request ends      |
| `subEvent`      | room in the history                  | upsert, hide or remove a child      |
| `restart`       | at most two                          | the daemon restarts                 |
| `replay`        | always                               | `applyHistory` with the history     |

Rules worth knowing:

- Only events of the run a turn is bound to change that turn. No run waits to settle behind a turn
  it does not serve, so a late `agent_settled` cannot exist (`noLateRun`).
- A run that ends aborted or failed while an interruption owns its turn settles once, when the
  abort is answered.
- A failed interruption gives up the turn. The next Stop interrupts again.
- A run Pi starts after the turn's run ended during Stop continues that turn, and Stop still owns
  it.
- Pi is retired after a stop timeout only while the interruption that sent the request owns the
  turn. Retirement ends the turn as canceled.
- Only a settled run counts as stopped. Archive goes ahead only when its cancel call returns
  settled or not running.
- A cancel without a run during a switch is refused with the switch as its reason.
- A hide outlives a daemon restart. A remove deletes the child and its hide.
- The 2 s settlement window never matters for Pi in the target: an interrupt resolves only after
  its turn settled or after it lost the turn to a newer one. `settleTimeout` is never enabled.

## What is checked

`nix run .#spec -- pi-provider` runs everything below, then the differential tests. The flake
checks `spec-pi-provider` and `spec-pi-provider-diff` run the same in the nix sandbox.

**Safety.** These hold in every state random runs reach.

| Rule                  | Meaning                                                        |
| --------------------- | -------------------------------------------------------------- |
| `stoppedOnce`         | A turn ends at most once                                       |
| `noForeignTerminal`   | A run's terminal event ends only the turn bound to that run    |
| `cancelNeedsStop`     | A turn is canceled only by an interruption of that turn        |
| `retireOnlyOwned`     | Pi is retired only while the asking interruption owns the turn |
| `ownerOwnsActive`     | Only the active turn has an owner                              |
| `runsAgree`           | The manager tracks exactly the session's turn                  |
| `exitSettles`         | A process exit ends the turn                                   |
| `deadHasNoRpcs`       | A dead Pi has no open requests                                 |
| `noLateRun`           | No run waits to settle behind a turn it does not serve         |
| `archiveAfterStop`    | Archive never goes ahead while a live run has not stopped      |
| `switchCancelRefused` | A cancel during a switch is refused with the switch as reason  |
| `hiddenStaysHidden`   | A child the provider hid is never listed                       |
| `storeMatchesLog`     | The store says what the provider's history says                |

**Recovery.** `recoverable` presses Stop and lets Pi stay silent: it interrupts when the run has
no working interruption and lets each open stop request time out. Every run must end. This is the
property that a run that won't stop can always be stopped by retiring Pi.

**Witnesses.** Each `w_` invariant must be violated by some run, which proves the state is
reachable. Deeper states come from the scenarios.

**Scenarios.** `quint test scenarios.qnt` walks 17 stories move by move.

**Mutations.** Each entry in `mutations.json` breaks one guard. The named scenario or invariant
must then fail.

Results at the default settings (2000 samples, 30 steps, seed `0x5eed`): 6 typechecks, 17
scenarios, safety on four steps, recovery, Apalache to depth 1, 17 witnesses and 12 mutations,
42 checks in all. Apalache is slow on this model: depth 1 takes about a minute, depth 3 more than
ten.

## Differential testing

`diff/` replays model traces against the real code. Quint generates random traces with `--mbt`
and one trace per scenario. An adapter performs each move on the real code, compares the real
state with the model after every step, and stops a trace at its first mismatch. The adapters read
each move from the states before and after, so scenario traces replay too.

| Adapter     | Real code it drives                                       | Step       |
| ----------- | --------------------------------------------------------- | ---------- |
| `turns`     | `AgentManager`, `PiRpcAgentClient`, `PiRpcAgentSession`,  | `turnStep` |
|             | `PiCliRuntime`, `JsonlRpcProcess`, `archiveAgentCommand`, |            |
|             | `switchAgentProvider`                                     |            |
| `archive`   | the same, on traces that archive and switch               | `runStep`  |
| `subagents` | `ProviderSubagentStore` over a real `AgentTimeline`       | `subStep`  |

Only the Pi child process is fake (`diff/fakes.mjs`). It speaks Pi's JSONL RPC, answers state
queries at once, and holds prompts, `clear_queue` and `abort` until the trace answers them. The
5 s stop timeout, the manager's 15 s wait and its 2 s settlement wait are manual timers the trace
fires. A daemon restart is a new `ProviderSubagentStore` over the same timeline.

After every step the `turns` adapter compares the terminal events, the turn, the exit, whether Pi
is alive or retired, the open requests, the manager's in-flight run, every cancel call's answer,
and the archive and switch outcomes. A rule names the first field that differs, whether the real
side has more or fewer entries, and the move. Every rule is listed in `diff/expected.json` with
the bug below that explains it. An unlisted or unexplained rule fails the run, and so does a
listed rule no trace hits any more.

The default run replays 417 `turns` traces (400 random, 17 scenarios), 200 `archive` traces and
80 `subagents` traces, and covers every move except `settleTimeout`, which the model never
enables.

| Rule                                  | Adapter        | Example                           | Bug |
| ------------------------------------- | -------------- | --------------------------------- | --- |
| `requests-missing-after-cancel`       | turns, archive | `failedInterruptIsRetriedTest`    | A   |
| `terminals-missing-after-piSettle`    | turns          | `failedInterruptReleasesTurnTest` | B   |
| `requests-missing-after-piClear`      | turns, archive | `secondRunIsStoppedTest`          | E   |
| `terminals-missing-after-stopTimeout` | archive        | the same with Pi silent           | E   |
| `listed-extra-after-restart`          | subagents      | `hiddenSurvivesRestartTest`       | C   |
| `listed-missing-after-replay`         | subagents      | hide, remove, upsert, then replay | D   |

Bigger budgets also show `requests-missing-after-archive` (A) and
`terminals-missing-after-piRejectStop` (B).

```sh
npm ci && npm run build:server-deps    # once
nix run .#spec -- pi-provider --diff
nix shell --inputs-from . nixpkgs#quint nixpkgs#nodejs_22 --command \
  node spec/pi-provider/diff/run.mjs --adapters turns --traces 1000
```

## Bugs this model exposed

Each was confirmed in the code. None is filed yet.

**A. Stop reuses a failed interrupt.** `cancelAgentRunNow` (`agent-manager.ts:5655`) keeps one
interrupt per run and reuses it whatever its status. Once an interrupt fails, every later Stop and
archive for that run returns refused at once (`agent-manager.ts:5736`) and sends nothing to Pi.
Interleaving: turn 1 runs, Stop, Pi answers `clear_queue` with an error, Stop again: no request,
refused; archive: refused the same way. The run stops only by ending on its own. The model
interrupts again.

**B. A refused `clear_queue` keeps the interruption.** `interrupt()` rethrows the `clear_queue`
error (`providers/pi/agent.ts:1947`) without clearing `interruptingTurn`, and without the terminal
handling the abort path has (`agent.ts:1972`). `completeTurn` (`agent.ts:3294`) then defers an
error or abort of that turn to an abort answer that never comes. Interleaving: turn 1 runs, Stop,
Pi refuses `clear_queue`, the run fails (`agent_end` with an error, then `agent_settled`): turn 1
never ends and the manager keeps it running. With A, Stop cannot recover it; only a process exit
can. The other order loses the error too: the run fails during Stop, then `clear_queue` is
refused. In the model a failed interruption gives up the turn, so the failure ends it.

A and B need an interrupt to fail. Pi 1.5.2 answers `clear_queue` at once and `abort` after the
run settles, so this takes an error inside Pi's handlers, a transport failure that is not an
exit, or E.

**C. Hidden provider subagents come back after a daemon restart.** Hides live only in memory
(`provider-subagents/store.ts:89`), while the children's descriptors are durable in the timeline.
After a restart, `listProviderSubagents` lists them again. History replay re-applies hides
(`store.ts:176`), but a loaded agent replays only when its timeline is imported
(`agent-manager.ts:6453`) or when reconciling appends rows; an unchanged reconcile returns first
(`agent-manager.ts:3243`). Interleaving: Pi hides a legacy bridge child (the native subagent links
mapper) or a managed subagent's row, the daemon restarts, the parent lists the child again. The
model keeps hides durable.

**D. Replay hides a child that a later remove re-listed.** `applyHistory` applies every hide but
skips everything else for children the parent holds (`store.ts:176`). History hide, remove, upsert
lists the child live, but after a restart the replay applies only the hide. Minor: Pi's mappers
emit hides and upserts, not removes.

**E. A second autonomous run takes the turn from Stop.** `agent_start` with no explicit turn
advances `runAdmissionEpoch` (`agent.ts:2825`) even while an autonomous turn is still active, and
keeps the old autonomous turn id. Interleaving: Pi runs by itself (turn A1), Stop sends
`clear_queue`, the run fails (`agent_end` with an error, `agent_settled`), Pi starts another run
before it answers. The interruption no longer owns A1: the `clear_queue` answer sends no `abort`,
and a stop timeout fails instead of retiring Pi, which leads into A and B. The new run continues
A1 and its end settles it. The model lets the new run continue the turn and keeps Stop in charge,
which is what the code already does for an explicit turn.

**Latent: a late `agent_settled` would end the next turn.** `handleTurnBoundaryEvent`
(`agent.ts:2963`) ends whatever turn is active, and `settleInterruptedAdmission` (`agent.ts:2013`)
settles a turn on the abort answer. This is safe only because Pi sends `agent_settled` before it
answers `abort`. If that order ever changes, Stop after `agent_end` followed by a new send would
let the old run's `agent_settled` complete the new turn. The model encodes the order as an
assumption and checks it with `noLateRun`.

## The two failing manager tests

- The #3256 test "cancelAgentRun still force-cancels after 2s" (`agent-manager.test.ts:17887`)
  is not target behaviour. It expects Stop to report a run settled that the provider never
  settled. The model settles a run only on the provider's terminal event or the process exit
  (`runsAgree`, `archiveAfterStop`). The test should expect `in_progress` and a running agent.
  The replace path still force-cancels (`agent-manager.ts:5711`). The model has no replace move,
  so that path is unchecked.
- The removed test "archives a live agent when its graceful cancellation is rejected"
  (`lifecycle-command.test.ts`) described an archive that goes ahead after its cancel was
  refused. That breaks `archiveAfterStop`. Removing it was right; archive must refuse.

## Running it by hand

```sh
cd spec/pi-provider
nix shell --inputs-from ../.. nixpkgs#quint --command quint test scenarios.qnt
nix shell --inputs-from ../.. nixpkgs#quint --command \
  quint run provider.qnt --step runStep --invariant safety \
  --max-steps 30 --max-samples 2000 --backend rust
nix shell --inputs-from ../.. nixpkgs#quint nixpkgs#nodejs_22 --command node check.mjs --samples 300
```

## Limits

- Random simulation and a depth-1 Apalache run are not proofs. They check what they reach.
- No time. Timeouts are moves. The model lets the manager's waits and the stop timeout fire in any
  order, which real time does not always allow.
- Slash commands, compaction, steering, permissions and replacement sends are left out. So is the
  reload a stopped Pi needs before the next send.
- Pi's behaviour is taken from Pi 1.5.2's RPC mode: it may answer a prompt after Stop, handles a
  stop request before a later prompt, and answers `abort` after `agent_settled`.
- One Pi process per trace. A crash or retirement ends the Pi part of a trace; archive and switch
  end it too.
- The archive adapter drives `archiveAgentCommand` without tmux. The tmux ghost path is unchecked.
