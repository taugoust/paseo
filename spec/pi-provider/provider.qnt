// The reference model of the Pi provider's run and session lifecycle.
//
// One state variable holds everything (state.qnt). Each step is one guarded move: Pi answers
// a request, starts, ends or settles a run, crashes, or a stop request times out
// (session.qnt); the user sends, stops, archives or switches providers, or a manager wait
// times out (manager.qnt); or a provider child event, a daemon restart or a history replay
// happens (subagents.qnt).
//
// Checks:
//   invariants   safety rules that must hold in every reachable state (`safety`)
//   recoverable  Stop, repeated as needed, ends every run (`recoverable`)
//   witnesses    each `w_` invariant is expected to FAIL, which proves its state is reachable
module provider {
  import state.* from "./state"
  import session.* from "./session"
  import manager.* from "./manager"
  import subagents.* from "./subagents"

  var s: S
  // The last move, for witnesses and for reading traces.
  var last: str

  pure val DISPS = Set(DispStarted, DispQueued, DispHandled)
  pure val END_KINDS = Set(EndDone, EndError)

  action init = all { s' = initialState, last' = "init" }

  action move(name: str, guard: bool, after: S): bool =
    all { guard, s' = normalize(after), last' = name }

  // ---------------------------------------------------------------- Pi
  action piMove = {
    nondet n = TURNS.oneOf()
    nondet disp = DISPS.oneOf()
    nondet k = INTRS.oneOf()
    nondet kind = END_KINDS.oneOf()
    nondet stop = Set(RpcClear(k), RpcAbort(k)).oneOf()
    any {
      move("piAccept", canAccept(s, n, disp), doAccept(s, n, disp)),
      move("piAutoStart", canAutoStart(s), doAutoStart(s)),
      move("piEnd", canEnd(s, kind), doEnd(s, kind)),
      move("piSettle", canSettleRun(s), doSettleRun(s)),
      move("piClear", canClear(s, k), doClear(s, k)),
      move("piAbort", canAbort(s, k), doAbort(s, k)),
      move("piRejectStop", canRejectStop(s, stop), doRejectStop(s, stop)),
      move("stopTimeout", canStopTimeout(s), doStopTimeout(s)),
      move("piCrash", canCrash(s), doCrash(s)),
    }
  }

  // ---------------------------------------------------------------- Manager
  action managerMove = {
    nondet w = CANCELS.oneOf()
    any {
      move("send", canSend(s), doSend(s)),
      move("replace", canReplace(s), doReplace(s)),
      move("cancel", canCancel(s), doCancel(s)),
      move("archive", canArchive(s), doArchive(s)),
      move("ackTimeout", canAckTimeout(s, w), doAckTimeout(s, w)),
      move("settleTimeout", canSettleTimeout(s, w), doSettleTimeout(s, w)),
      move("switchStart", canSwitchStart(s), doSwitchStart(s)),
      move("switchFinish", canSwitchFinish(s), doSwitchFinish(s)),
    }
  }

  // ---------------------------------------------------------------- Provider subagents
  action subMove = {
    nondet c = CHILDREN.oneOf()
    nondet ev = Set(SubUpsert(c), SubHide(c), SubRemove(c)).oneOf()
    any {
      move("subEvent", canLive(s), doLive(s, ev)),
      move("restart", canRestart(s), doRestart(s)),
      move("replay", true, doReplay(s)),
    }
  }

  action step = any { piMove, managerMove, subMove }

  // Focused steps for differential testing (diff/). Each spends its trace on one area.
  action runStep = any { piMove, managerMove }
  // Without archive and switch, which end the Pi part of a trace.
  action turnMove = {
    nondet w = CANCELS.oneOf()
    any {
      move("send", canSend(s), doSend(s)),
      move("replace", canReplace(s), doReplace(s)),
      move("cancel", canCancel(s), doCancel(s)),
      move("ackTimeout", canAckTimeout(s, w), doAckTimeout(s, w)),
      move("settleTimeout", canSettleTimeout(s, w), doSettleTimeout(s, w)),
    }
  }
  action turnStep = any { piMove, turnMove }
  // Pi cooperates: no crash, no refusal.
  action calmPiMove = {
    nondet n = TURNS.oneOf()
    nondet disp = DISPS.oneOf()
    nondet k = INTRS.oneOf()
    nondet kind = END_KINDS.oneOf()
    any {
      move("piAccept", canAccept(s, n, disp), doAccept(s, n, disp)),
      move("piAutoStart", canAutoStart(s), doAutoStart(s)),
      move("piEnd", canEnd(s, kind), doEnd(s, kind)),
      move("piSettle", canSettleRun(s), doSettleRun(s)),
      move("piClear", canClear(s, k), doClear(s, k)),
      move("piAbort", canAbort(s, k), doAbort(s, k)),
    }
  }
  action calmStep = any { calmPiMove, turnMove }
  action subStep = subMove

  // ---------------------------------------------------------------- Safety
  pure def sameSlot(a: (Slot, Term, int), b: (Slot, Term, int)): bool = a._1 == b._1

  // A turn ends at most once.
  val stoppedOnce = s.ses.terms.indices().forall(i =>
    s.ses.terms.indices().forall(j => i == j or not(sameSlot(s.ses.terms[i], s.ses.terms[j]))))

  // A terminal caused by a Pi run belongs to the turn bound to that run. A late event from
  // an earlier run never ends a newer turn.
  val noForeignTerminal = s.ses.terms.indices().forall(i => {
    val t = s.ses.terms[i]
    t._3 == 0 or s.ses.bindings.contains((t._1, t._3))
  })

  // A turn is canceled only by an interruption of that turn.
  val cancelNeedsStop = s.ses.terms.indices().forall(i => {
    val t = s.ses.terms[i]
    t._2 != TermCanceled or s.ses.intrs.keys().exists(k =>
      s.ses.intrs.get(k).stage != INone and s.ses.intrs.get(k).slot == t._1)
  })

  // Pi is retired only while the interruption that asked for it still owns the turn.
  val retireOnlyOwned = s.pi.retired implies s.pi.retireOwned

  // Only the current owner can hold the turn.
  val ownerOwnsActive = s.ses.owner != 0 implies
    (s.ses.turn != NoSlot and intrOf(s, s.ses.owner).slot == s.ses.turn)

  // The manager tracks exactly the session's turn.
  val runsAgree = s.mgr.active == s.ses.turn

  // A process exit ends the turn.
  val exitSettles = s.ses.exit != ExitNone implies s.ses.turn == NoSlot

  // No run waits to settle behind a turn it does not serve, so no late agent_settled exists.
  val noLateRun =
    not(isEnded(s.pi.phase) and s.ses.turn != NoSlot and s.ses.bound != runOf(s.pi.phase))

  // A dead Pi has no unanswered requests.
  val deadHasNoRpcs = not(s.pi.alive) implies s.pi.rpcs.length() == 0

  // Archive never goes ahead while a run that has not stopped is live.
  val archiveAfterStop = s.mgr.arch == ArchDone implies not(s.mgr.archLive)

  // A cancel during a provider switch is refused, with the switch as its reason.
  val switchCancelRefused = s.mgr.waiters.keys().forall(w => {
    val x = s.mgr.waiters.get(w)
    x.duringSwitch implies x.result == ResRefused(ReasonSwitching)
  })

  // A waiting replacement has an interruption working on the run it replaces.
  val replaceInterrupts = s.mgr.replacing == RepWaiting implies
    (s.mgr.active != NoSlot and s.mgr.intr != 0)

  // A child the provider hid is never listed.
  val hiddenStaysHidden =
    CHILDREN.forall(c => hiddenInLog(s.subs, c) implies not(listed(s.subs, c)))

  // The store says what the provider's history says.
  val storeMatchesLog = CHILDREN.forall(c =>
    s.subs.held.contains(c) == heldInLog(s.subs, c) and
    s.subs.hidden.contains(c) == hiddenInLog(s.subs, c))

  val safety = all {
    stoppedOnce,
    noForeignTerminal,
    cancelNeedsStop,
    retireOnlyOwned,
    ownerOwnsActive,
    runsAgree,
    exitSettles,
    deadHasNoRpcs,
    noLateRun,
    archiveAfterStop,
    switchCancelRefused,
    replaceInterrupts,
    hiddenStaysHidden,
    storeMatchesLog,
  }

  // ---------------------------------------------------------------- Recovery
  // What a user can always do: press Stop, and wait while Pi stays silent. Stop interrupts the
  // run when it has no working interruption, and each unanswered stop request times out.
  pure def recoverStep(st: S): S =
    if (st.ses.closed or st.mgr.active == NoSlot) st
    else if (needsInterrupt(st)) {
      val k = st.ses.nextIntr
      normalize(doInterrupt(st).with("mgr", st.mgr.with("intr", k)))
    } else if (canStopTimeout(st)) normalize(doStopTimeout(st))
    else st

  pure def recover(st: S): S = range(0, 8).foldl(st, (acc, _) => recoverStep(acc))

  // Stop ends every run, by retiring Pi if it must.
  val recoverable = {
    val r = recover(s)
    r.mgr.active == NoSlot and r.ses.turn == NoSlot
  }

  // ---------------------------------------------------------------- Witnesses
  pure def hasTerm(st: S, term: Term, withRun: bool): bool =
    st.ses.terms.indices().exists(i =>
      st.ses.terms[i]._2 == term and (st.ses.terms[i]._3 > 0) == withRun)

  pure def hasResult(st: S, r: Result): bool =
    st.mgr.waiters.keys().exists(w => st.mgr.waiters.get(w).result == r)

  val w_completed = not(hasTerm(s, TermCompleted, true))
  val w_canceledByAbort = not(s.ses.terms.indices().exists(i =>
    s.ses.terms[i]._2 == TermCanceled and s.ses.terms[i]._3 > 0 and s.pi.alive))
  val w_retired = not(s.pi.retired)
  val w_crashed = not(s.ses.exit == ExitUnexpected)
  val w_autoRun = not(match s.ses.turn { | AutoSlot(_) => true | _ => false })
  val w_queued = not(s.pi.queued.size() > 0)
  val w_handled = not(hasTerm(s, TermCompleted, false))
  val w_deferred = not(s.ses.deferred)
  val w_interruptFailed = not(s.ses.intrs.keys().exists(k => s.ses.intrs.get(k).stage == IFailed))
  val w_settled = not(hasResult(s, ResSettled))
  val w_inProgress = not(hasResult(s, ResInProgress))
  val w_refusedFailed = not(hasResult(s, ResRefused(ReasonInterruptFailed)))
  val w_switchRefused = not(hasResult(s, ResRefused(ReasonSwitching)))
  val w_archived = not(s.mgr.arch == ArchDone)
  val w_archiveRefused = not(s.mgr.arch == ArchRefused)
  // A turn goes on with a second run that Pi started while its interruption was under way.
  val w_secondRun = not(s.ses.turn != NoSlot and
    s.ses.bindings.exists(b => b._1 == s.ses.turn and b._2 != s.ses.bound))
  // Stop aborts a turn that went on with a second run.
  val w_secondRunAborted = not(s.ses.turn != NoSlot and
    s.ses.bindings.exists(b => b._1 == s.ses.turn and b._2 != s.ses.bound) and
    intrOf(s, s.ses.owner).stage == IAborting)
  // Pi is retired for a turn that went on with a second run.
  val w_secondRunRetired = not(s.pi.retired and s.ses.bindings.exists(a =>
    s.ses.bindings.exists(b => a._1 == b._1 and a._2 != b._2)))
  // A replacement went out after the run it replaced was stopped.
  val w_replaceWaited = not(s.mgr.replacing == RepDone and hasTerm(s, TermCanceled, true))
  val w_replaceRefused = not(s.mgr.replacing == RepRefused)
  val w_replaceFailed = not(s.mgr.replacing == RepFailed)
  // The run a refused replacement wanted to stop completed after all.
  val w_refusedReplaceCompleted = not(all {
    s.mgr.replacing == RepRefused,
    s.ses.turn == NoSlot,
    s.ses.terms.length() > 0,
    s.ses.terms[s.ses.terms.length() - 1]._2 == TermCompleted,
  })
  // A child is listed after the provider hid it and removed it before it ever reported it.
  val w_relistedAfterRemove = not(CHILDREN.exists(c => listed(s.subs, c) and
    s.subs.log.indices().exists(i => s.subs.log[i] == SubHide(c) and
      s.subs.log.indices().exists(j => j > i and s.subs.log[j] == SubRemove(c) and
        s.subs.log.indices().forall(k => k > j or s.subs.log[k] != SubUpsert(c))))))
  val w_hiddenAfterRestart = not(s.subs.restarts > 0 and CHILDREN.exists(c =>
    s.subs.hidden.contains(c) and s.subs.held.contains(c)))
}
