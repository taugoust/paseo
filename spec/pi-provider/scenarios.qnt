// Stories, step by step. Each step is a guarded move, so a run fails if any guard refuses.
// They reach the deep states and pin down the target behaviour behind each bug found while
// writing the model.
//
//   quint test scenarios.qnt
module scenarios {
  import state.* from "./state"
  import session.* from "./session"
  import manager.* from "./manager"
  import subagents.* from "./subagents"
  import provider.* from "./provider"

  // A refused move has no effect and must be refused.
  action refused(guard: bool): bool = all { not(guard), s' = s, last' = "refused" }

  action send = move("send", canSend(s), doSend(s))
  action accept(n: int, d: Disp): bool = move("piAccept", canAccept(s, n, d), doAccept(s, n, d))
  action cancel = move("cancel", canCancel(s), doCancel(s))
  action clear(k: int): bool = move("piClear", canClear(s, k), doClear(s, k))
  action abort(k: int): bool = move("piAbort", canAbort(s, k), doAbort(s, k))
  action end(kind: EndKind): bool = move("piEnd", canEnd(s, kind), doEnd(s, kind))
  action settleRun = move("piSettle", canSettleRun(s), doSettleRun(s))
  action stopTimeout = move("stopTimeout", canStopTimeout(s), doStopTimeout(s))
  action rejectStop(r: Rpc): bool = move("piRejectStop", canRejectStop(s, r), doRejectStop(s, r))
  action archive = move("archive", canArchive(s), doArchive(s))
  action replace = move("replace", canReplace(s), doReplace(s))
  action sub(e: SubEv): bool = move("subEvent", canLive(s), doLive(s, e))

  pure def result(st: S, w: int): Result = waiterOf(st, w).result

  // ---------------------------------------------------------------- Turns
  // A turn runs and completes once, on agent_settled.
  run turnCompletesTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(end(EndDone))
      .expect(s.ses.turn == TurnSlot(1))
      .then(settleRun)
      .expect(s.ses.terms == [(TurnSlot(1), TermCompleted, 1)] and s.mgr.active == NoSlot)

  // An extension handles the prompt. The turn completes without a run.
  run handledPromptTest =
    init
      .then(send)
      .then(accept(1, DispHandled))
      .expect(s.ses.terms == [(TurnSlot(1), TermCompleted, 0)] and safety)

  // Pi starts a run by itself. Paseo tracks it, and Stop ends it.
  run autonomousRunStopsTest =
    init
      .then(move("piAutoStart", canAutoStart(s), doAutoStart(s)))
      .expect(s.ses.turn == AutoSlot(1) and s.mgr.active == AutoSlot(1))
      .then(refused(canSend(s)))
      .then(cancel)
      .then(clear(1))
      .then(abort(1))
      .expect(s.ses.terms == [(AutoSlot(1), TermCanceled, 1)] and result(s, 1) == ResSettled)

  // A prompt sent while Pi runs by itself joins that run as a follow-up.
  run followUpJoinsRunTest =
    init
      .then(send)
      .then(move("piAutoStart", canAutoStart(s), doAutoStart(s)))
      .then(accept(1, DispQueued))
      .then(end(EndDone))
      .then(settleRun)
      .expect(s.ses.terms == [(TurnSlot(1), TermCompleted, 1)])

  // ---------------------------------------------------------------- Stop
  // Stop clears the queue, aborts the run, and the turn ends canceled once.
  run stopAbortsRunTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .expect(result(s, 1) == ResPending and s.ses.owner == 1)
      .then(clear(1))
      .then(abort(1))
      .expect(s.ses.terms == [(TurnSlot(1), TermCanceled, 1)] and result(s, 1) == ResSettled)

  // The run ends failed while Stop is under way. The turn waits for the abort answer and ends
  // once.
  run endDuringStopIsDeferredTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .then(end(EndError))
      .then(settleRun)
      .expect(s.ses.deferred and s.ses.turn == TurnSlot(1))
      .then(clear(1))
      .then(abort(1))
      .expect(s.ses.terms == [(TurnSlot(1), TermCanceled, 1)] and stoppedOnce)

  // Pi stays silent. The stop request times out and Paseo retires Pi.
  run silentPiIsRetiredTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .then(stopTimeout)
      .expect(s.pi.retired and s.ses.exit == ExitStopped and result(s, 1) == ResSettled)
      .expect(s.ses.terms == [(TurnSlot(1), TermCanceled, 0)])
      .then(refused(canSend(s)))

  // The turn ended on its own before its interruption's request timed out. A newer turn now
  // runs, so the old interruption fails instead of killing Pi.
  run staleInterruptionDoesNotRetireTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .then(end(EndDone))
      .then(settleRun)
      .expect(s.ses.terms == [(TurnSlot(1), TermCompleted, 1)] and result(s, 1) == ResSettled)
      .then(send)
      .then(refused(canAccept(s, 2, DispStarted)))
      .then(stopTimeout)
      .expect(not(s.pi.retired) and s.pi.alive and intrOf(s, 1).stage == IFailed)
      .expect(s.ses.turn == TurnSlot(2))

  // Autonomous turns have null explicit ids. The epoch must keep an old clear answer
  // from aborting a successor after the stopped turn completed naturally.
  run staleClearDoesNotAbortAutonomousSuccessorTest =
    init
      .then(move("piAutoStart", canAutoStart(s), doAutoStart(s)))
      .then(cancel)
      .then(end(EndDone))
      .then(settleRun)
      .then(move("piAutoStart", canAutoStart(s), doAutoStart(s)))
      .then(clear(1))
      .expect(s.ses.turn == AutoSlot(2) and s.pi.rpcs == [])
      .expect(s.pi.phase == PiRunning(2) and result(s, 1) == ResSettled)
      .then(end(EndDone))
      .then(settleRun)
      .expect(s.ses.terms == [
        (AutoSlot(1), TermCompleted, 1),
        (AutoSlot(2), TermCompleted, 2),
      ])

  // A run fails during Stop and Pi then refuses the abort. The failure ends the turn, so Stop
  // and a waiting replacement see the run settled.
  run abortRefusedAfterFailedRunTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .then(end(EndError))
      .then(settleRun)
      .then(clear(1))
      .then(rejectStop(RpcAbort(1)))
      .expect(all {
        s.ses.terms == [(TurnSlot(1), TermFailed, 1)],
        result(s, 1) == ResSettled,
        s.mgr.active == NoSlot,
      })

  // ---------------------------------------------------------------- Replace
  // A replacing send stops the run first. Its prompt goes out once the run settled.
  run replaceAfterStopTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(replace)
      .expect(s.mgr.replacing == RepWaiting and s.pi.rpcs == [RpcClear(1)])
      .then(clear(1))
      .expect(s.mgr.replacing == RepWaiting and s.mgr.active == TurnSlot(1))
      .then(abort(1))
      .expect(all {
        s.ses.terms == [(TurnSlot(1), TermCanceled, 1)],
        s.mgr.replacing == RepDone,
        s.ses.turn == TurnSlot(2),
        s.pi.rpcs == [RpcPrompt(2)],
      })

  // Without a run a replacing send is a plain send.
  run replaceWhenIdleTest =
    init
      .then(replace)
      .expect(s.mgr.replacing == RepDone and s.ses.turn == TurnSlot(1))

  // A failed interrupt refuses the replacement and leaves the run alone. The run then
  // completes, and nothing waits for it any more.
  run replaceRefusedTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(replace)
      .then(rejectStop(RpcClear(1)))
      .expect(s.mgr.replacing == RepRefused and s.mgr.active == TurnSlot(1))
      .then(end(EndDone))
      .then(settleRun)
      .expect(s.ses.terms == [(TurnSlot(1), TermCompleted, 1)] and s.mgr.active == NoSlot)

  // The process goes with the run, so the replacement cannot start.
  run replaceAfterCrashFailsTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(replace)
      .then(move("piCrash", canCrash(s), doCrash(s)))
      .expect(s.mgr.replacing == RepFailed and s.ses.turn == NoSlot)

  // ---------------------------------------------------------------- Bugs
  // The run fails during Stop, then Pi starts another run before it answers clear_queue. The
  // turn goes on with the new run, which completes it.
  run secondRunCompletesTurnTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .then(end(EndError))
      .then(settleRun)
      .expect(s.ses.deferred)
      .then(move("piAutoStart", canAutoStart(s), doAutoStart(s)))
      .expect(s.ses.turn == TurnSlot(1) and s.ses.bound == 2 and not(s.ses.deferred))
      .then(end(EndDone))
      .then(settleRun)
      .expect(s.ses.terms == [(TurnSlot(1), TermCompleted, 2)] and result(s, 1) == ResSettled)

  // The same for a run Pi started by itself. Stop still owns the turn, so it aborts the second
  // run.
  run secondRunIsStoppedTest =
    init
      .then(move("piAutoStart", canAutoStart(s), doAutoStart(s)))
      .then(cancel)
      .then(end(EndError))
      .then(settleRun)
      .then(move("piAutoStart", canAutoStart(s), doAutoStart(s)))
      .expect(s.ses.turn == AutoSlot(1) and s.ses.owner == 1)
      .then(clear(1))
      .expect(hasRpc(s, RpcAbort(1)))
      .then(abort(1))
      .expect(s.ses.terms == [(AutoSlot(1), TermCanceled, 2)] and result(s, 1) == ResSettled)

  // Pi refuses clear_queue. The failed interruption gives up the turn, and the next Stop
  // interrupts again.
  run failedInterruptIsRetriedTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .then(rejectStop(RpcClear(1)))
      .expect(result(s, 1) == ResRefused(ReasonInterruptFailed) and s.ses.owner == 0)
      .then(cancel)
      .expect(s.mgr.intr == 2 and hasRpc(s, RpcClear(2)))
      .then(clear(2))
      .then(abort(2))
      .expect(s.ses.terms == [(TurnSlot(1), TermCanceled, 1)] and result(s, 2) == ResSettled)

  // After a failed interruption, a run that ends with an error ends its turn.
  run failedInterruptReleasesTurnTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(cancel)
      .then(rejectStop(RpcClear(1)))
      .then(end(EndError))
      .then(settleRun)
      .expect(s.ses.terms == [(TurnSlot(1), TermFailed, 1)] and s.mgr.active == NoSlot)

  // A hidden child stays hidden across a daemon restart and a history replay.
  run hiddenSurvivesRestartTest =
    init
      .then(sub(SubUpsert("c1")))
      .then(sub(SubHide("c1")))
      .expect(not(listed(s.subs, "c1")))
      .then(move("restart", canRestart(s), doRestart(s)))
      .expect(not(listed(s.subs, "c1")))
      .then(move("replay", true, doReplay(s)))
      .expect(not(listed(s.subs, "c1")) and hiddenStaysHidden)

  // ---------------------------------------------------------------- Archive and switch
  // Archive stops the run first, then archives and closes the session.
  run archiveWaitsForStopTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(archive)
      .expect(s.mgr.arch == ArchCancelling(1))
      .then(clear(1))
      .then(abort(1))
      .expect(s.mgr.arch == ArchDone and not(s.mgr.archLive) and s.ses.closed and not(s.pi.alive))

  // The run does not stop in time. Archive is refused and the run goes on.
  run archiveRefusedWhileRunningTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(archive)
      .then(move("ackTimeout", canAckTimeout(s, 1), doAckTimeout(s, 1)))
      .expect(s.mgr.arch == ArchRefused and s.mgr.active == TurnSlot(1) and s.pi.alive)
      .then(end(EndDone))
      .then(settleRun)
      .then(archive)
      .expect(s.mgr.arch == ArchDone)

  // A Stop or an archive during a provider switch is refused with the switch as the reason.
  run switchRefusesCancelTest =
    init
      .then(move("switchStart", canSwitchStart(s), doSwitchStart(s)))
      .then(cancel)
      .expect(result(s, 1) == ResRefused(ReasonSwitching))
      .then(archive)
      .expect(s.mgr.arch == ArchRefused and result(s, 2) == ResRefused(ReasonSwitching))
      .then(move("switchFinish", canSwitchFinish(s), doSwitchFinish(s)))
      .then(cancel)
      .expect(result(s, 3) == ResNotRunning and switchCancelRefused)

  // A crash fails the running turn.
  run crashFailsTurnTest =
    init
      .then(send)
      .then(accept(1, DispStarted))
      .then(move("piCrash", canCrash(s), doCrash(s)))
      .expect(s.ses.terms == [(TurnSlot(1), TermFailed, 0)] and s.ses.exit == ExitUnexpected)
      .then(refused(canSend(s)))
}
