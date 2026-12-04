// The agent manager around one Pi agent: sends, replacing sends (replaceAgentRun), Stop
// (cancelAgentRun), archive (archiveAgentCommand) and a provider switch (switchAgentProvider).
//
// A cancel call waits for its interrupt to answer or the run to settle (15 s), then for the run
// to settle (2 s). Only a settled run counts as stopped. Archive goes ahead only after its
// cancel call reports the run settled or not running.
module manager {
  import state.* from "./state"
  import session.* from "./session"

  pure def waiterOf(s: S, w: int): Waiter =
    if (s.mgr.waiters.keys().contains(w)) s.mgr.waiters.get(w) else noWaiter

  pure def setWaiter(s: S, w: int, x: Waiter): S =
    s.with("mgr", s.mgr.with("waiters", s.mgr.waiters.put(w, x)))

  pure def done(r: Result): Waiter = { phase: WDone, result: r, duringSwitch: false }

  // A run is in flight: the manager tracks one, or a switch holds the agent.
  pure def inFlight(s: S): bool = s.mgr.active != NoSlot or s.mgr.switching == SwReserved

  pure def archiving(s: S): bool = match s.mgr.arch {
    | ArchCancelling(_) => true
    | _ => false
  }

  // The manager interrupts again when the run has no interruption or its last one failed.
  pure def needsInterrupt(s: S): bool =
    s.mgr.intr == 0 or intrOf(s, s.mgr.intr).stage == IFailed

  // ---------------------------------------------------------------- Send
  pure def canSend(s: S): bool = all {
    s.pi.alive,
    not(s.ses.closed),
    s.ses.exit == ExitNone,
    s.ses.turn == NoSlot,
    s.mgr.active == NoSlot,
    s.mgr.switching == SwNone,
    not(archiving(s)),
    s.mgr.arch != ArchDone,
    s.mgr.nextTurn <= MAX_TURN,
  }

  // startTurn: a new admission. It ends the ownership of any earlier interruption.
  pure def doSend(s: S): S = {
    val n = s.mgr.nextTurn
    val s1 = s.with("ses", s.ses
        .with("turn", TurnSlot(n))
        .with("bound", 0)
        .with("ended", false)
        .with("deferred", false)
        .with("owner", 0))
      .with("mgr", s.mgr.with("active", TurnSlot(n)).with("intr", 0).with("nextTurn", n + 1))
    sendRpc(s1, RpcPrompt(n))
  }

  // ---------------------------------------------------------------- Replace
  // A replacing send. Without a run it is a send. With one, it stops the run like Stop, but
  // without the 15 s window: it waits until the run settled or its interrupt failed. Archive
  // waits for it to finish, so the two never race for the session.
  pure def replacingNow(s: S): bool = s.mgr.replacing == RepWaiting

  pure def canReplace(s: S): bool = all {
    s.pi.alive,
    not(s.ses.closed),
    s.ses.exit == ExitNone,
    s.mgr.switching == SwNone,
    not(archiving(s)),
    s.mgr.arch != ArchDone,
    not(replacingNow(s)),
    s.mgr.nextTurn <= MAX_TURN,
    s.mgr.active == NoSlot or not(needsInterrupt(s)) or s.ses.nextIntr <= MAX_INTR,
  }

  pure def withRep(s: S, r: Rep): S = s.with("mgr", s.mgr.with("replacing", r))

  pure def doReplace(s: S): S =
    if (s.mgr.active == NoSlot) withRep(doSend(s), RepDone)
    else if (needsInterrupt(s)) {
      val k = s.ses.nextIntr
      withRep(doInterrupt(s).with("mgr", s.mgr.with("intr", k)), RepWaiting)
    } else withRep(s, RepWaiting)

  // The old run settled: the replacement goes out as a new turn, unless the process went with
  // the run. A failed interrupt refuses the replacement.
  pure def resolveReplace(s: S): S =
    if (not(replacingNow(s))) s
    else if (s.mgr.active == NoSlot)
      if (s.pi.alive and s.ses.exit == ExitNone and not(s.ses.closed))
        withRep(doSend(s), RepDone)
      else withRep(s, RepFailed)
    else if (intrOf(s, s.mgr.intr).stage == IFailed) withRep(s, RepRefused)
    else s

  // ---------------------------------------------------------------- Cancel
  pure def canCancel(s: S): bool = all {
    s.mgr.arch != ArchDone,
    s.mgr.nextCancel <= MAX_CANCEL,
    s.mgr.active == NoSlot or not(needsInterrupt(s)) or s.ses.nextIntr <= MAX_INTR,
  }

  // cancelAgentRun. Without a run the answer is immediate: refused with a reason while a
  // switch holds the agent, not running otherwise.
  pure def startCancel(s: S): (S, int) = {
    val w = s.mgr.nextCancel
    val s1 = s.with("mgr", s.mgr.with("nextCancel", w + 1))
    if (s.mgr.active == NoSlot) {
      val result =
        if (s.mgr.switching == SwReserved) ResRefused(ReasonSwitching) else ResNotRunning
      val during = s.mgr.switching == SwReserved
      (setWaiter(s1, w, { phase: WDone, result: result, duringSwitch: during }), w)
    } else {
      val s2 =
        if (needsInterrupt(s1)) {
          val k = s1.ses.nextIntr
          doInterrupt(s1).with("mgr", s1.mgr.with("intr", k))
        } else s1
      (setWaiter(s2, w, { phase: WAck, result: ResPending, duringSwitch: false }), w)
    }
  }

  pure def doCancel(s: S): S = startCancel(s)._1

  // The 15 s window ends before the interrupt answered.
  pure def canAckTimeout(s: S, w: int): bool =
    waiterOf(s, w).phase == WAck and waiterOf(s, w).result == ResPending

  pure def doAckTimeout(s: S, w: int): S = setWaiter(s, w, done(ResInProgress))

  // The 2 s settlement window ends before the run settled.
  pure def canSettleTimeout(s: S, w: int): bool = waiterOf(s, w).phase == WSettle

  pure def doSettleTimeout(s: S, w: int): S = setWaiter(s, w, done(ResInProgress))

  // ---------------------------------------------------------------- Archive
  pure def canArchive(s: S): bool = all {
    s.mgr.arch == ArchNone or s.mgr.arch == ArchRefused,
    not(replacingNow(s)),
    s.mgr.switching != SwDone,
    not(inFlight(s)) or canCancel(s),
  }

  pure def archiveDone(s: S): S =
    closeSession(s.with("mgr", s.mgr
      .with("arch", ArchDone)
      .with("archLive", s.mgr.active != NoSlot)))

  // archiveAgentCommand: stop the run first, then archive and close the session.
  pure def doArchive(s: S): S =
    if (inFlight(s)) {
      val started = startCancel(s)
      val s1 = started._1
      s1.with("mgr", s1.mgr.with("arch", ArchCancelling(started._2)))
    } else archiveDone(s)

  // ---------------------------------------------------------------- Provider switch
  pure def canSwitchStart(s: S): bool = all {
    s.mgr.switching == SwNone,
    s.mgr.active == NoSlot,
    s.mgr.arch == ArchNone or s.mgr.arch == ArchRefused,
    not(s.ses.closed),
  }

  // The switch reserves the agent and closes the Pi session.
  pure def doSwitchStart(s: S): S = closeSession(s.with("mgr", s.mgr.with("switching", SwReserved)))

  pure def canSwitchFinish(s: S): bool = s.mgr.switching == SwReserved

  pure def doSwitchFinish(s: S): S = s.with("mgr", s.mgr.with("switching", SwDone))

  // ---------------------------------------------------------------- After every move
  // Waiting cancel calls answer as soon as their run settles or their interrupt fails. An
  // answered interrupt moves them to the settlement window. Archive then goes ahead or is
  // refused, and a waiting replacement is sent or refused.
  pure def resolveWaiter(s: S, x: Waiter): Waiter =
    if (x.result != ResPending) x
    else if (s.mgr.active == NoSlot) done(ResSettled)
    else if (intrOf(s, s.mgr.intr).stage == IFailed) done(ResRefused(ReasonInterruptFailed))
    else if (x.phase == WAck and intrOf(s, s.mgr.intr).stage == IAcked) x.with("phase", WSettle)
    else x

  pure def normalize(s: S): S = {
    val s0 = s.with("mgr", s.mgr.with("waiters", s.mgr.waiters.keys().mapBy(w =>
      resolveWaiter(s, s.mgr.waiters.get(w)))))
    val s1 = resolveReplace(s0)
    match s1.mgr.arch {
      | ArchCancelling(w) => {
        val r = waiterOf(s1, w).result
        if (r == ResSettled or r == ResNotRunning) archiveDone(s1)
        else if (r == ResPending) s1
        else s1.with("mgr", s1.mgr.with("arch", ArchRefused))
      }
      | _ => s1
    }
  }
}
