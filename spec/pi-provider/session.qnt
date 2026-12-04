// The Pi process and the Paseo session that talks to it (PiRpcAgentSession, PiCliRuntime and
// JsonlRpcProcess). Every move is a pure guard `canX` and a pure effect `doX`.
//
// Pi answers requests in any order. A stop request (clear_queue or abort) that Pi does not
// answer times out after 5 s, oldest first. The session may then retire Pi (kill it), but only
// while the interruption that sent the request still owns the turn.
module session {
  import state.* from "./state"

  // ---------------------------------------------------------------- Queries
  pure def intrOf(s: S, k: int): Intr =
    if (s.ses.intrs.keys().contains(k)) s.ses.intrs.get(k) else noIntr

  pure def setIntr(s: S, k: int, i: Intr): S =
    s.with("ses", s.ses.with("intrs", s.ses.intrs.put(k, i)))

  pure def setStage(s: S, k: int, stage: IStage): S =
    setIntr(s, k, intrOf(s, k).with("stage", stage))

  // Interruption k still owns the turn it captured: no newer admission or interruption came,
  // and the turn has not settled.
  pure def owns(s: S, k: int): bool =
    k > 0 and s.ses.owner == k and s.ses.turn != NoSlot and intrOf(s, k).slot == s.ses.turn

  // Pi may be retired after a stop timeout only while the interruption owns the turn.
  pure def canRetire(s: S, k: int): bool = owns(s, k)

  pure def isStop(r: Rpc): bool = match r {
    | RpcPrompt(_) => false
    | _ => true
  }

  pure def intrOfRpc(r: Rpc): int = match r {
    | RpcPrompt(_) => 0
    | RpcClear(k) => k
    | RpcAbort(k) => k
  }

  pure def stopRpcs(s: S): List[Rpc] = s.pi.rpcs.select(r => isStop(r))

  pure def hasRpc(s: S, r: Rpc): bool = s.pi.rpcs.indices().exists(i => s.pi.rpcs[i] == r)

  pure def dropRpc(s: S, r: Rpc): S = s.with("pi", s.pi.with("rpcs", s.pi.rpcs.select(x => x != r)))

  pure def sendRpc(s: S, r: Rpc): S = s.with("pi", s.pi.with("rpcs", s.pi.rpcs.append(r)))

  pure def runOf(p: PiPhase): int = match p {
    | PiIdle => 0
    | PiRunning(r) => r
    | PiEnded(r) => r
  }

  pure def isRunning(p: PiPhase): bool = match p {
    | PiRunning(_) => true
    | _ => false
  }

  pure def isEnded(p: PiPhase): bool = match p {
    | PiEnded(_) => true
    | _ => false
  }

  pure def termOf(k: EndKind): Term = match k {
    | EndDone => TermCompleted
    | EndAborted => TermCanceled
    | EndError => TermFailed
  }

  pure def isPending(stage: IStage): bool = stage == IClearing or stage == IAborting

  // ---------------------------------------------------------------- Shared effects
  // The active turn ends with one terminal event. The manager's run ends with it.
  pure def settle(s: S, term: Term, cause: int): S = {
    val slot = s.ses.turn
    s.with("ses", s.ses
        .with("turn", NoSlot)
        .with("bound", 0)
        .with("ended", false)
        .with("deferred", false)
        .with("owner", 0)
        .with("terms", s.ses.terms.append((slot, term, cause))))
      .with("mgr",
        if (s.mgr.active == slot) s.mgr.with("active", NoSlot).with("intr", 0) else s.mgr)
  }

  // Bind the active turn to run r.
  pure def bind(s: S, r: int): S =
    s.with("ses", s.ses
      .with("bound", r)
      .with("bindings", s.ses.bindings.union(Set((s.ses.turn, r)))))

  // Pi starts run r (agent_start). With no turn, the session claims it as an autonomous run
  // and the manager tracks it. Otherwise the active turn is bound to it: a turn whose prompt
  // has not started a run yet, or a turn whose last run ended while its interruption was under
  // way, which then goes on with the new run.
  pure def startRun(s: S, r: int): S = {
    val s1 = s.with("pi", s.pi.with("phase", PiRunning(r)).with("nextRun", r + 1))
    if (s.ses.turn == NoSlot)
      s1.with("ses", s1.ses
          .with("turn", AutoSlot(r))
          .with("bound", r)
          .with("ended", false)
          .with("deferred", false)
          .with("owner", 0)
          .with("bindings", s1.ses.bindings.union(Set((AutoSlot(r), r)))))
        .with("mgr", s1.mgr.with("active", AutoSlot(r)).with("intr", 0))
    else bind(s1.with("ses", s1.ses.with("ended", false).with("deferred", false)), r)
  }

  // agent_end of run r.
  pure def runEnded(s: S, r: int, kind: EndKind): S =
    if (s.ses.turn != NoSlot and s.ses.bound == r)
      s.with("ses", s.ses.with("ended", true).with("endKind", kind))
    else s

  // agent_settled of run r. A run that ended aborted or failed while an interruption owns the
  // turn waits for the interruption's abort to settle it. Events of a run the turn is not bound
  // to change nothing.
  pure def runSettled(s: S, r: int): S =
    if (s.ses.turn != NoSlot and s.ses.bound == r and s.ses.ended)
      if (s.ses.owner != 0 and s.ses.endKind != EndDone)
        s.with("ses", s.ses.with("deferred", true))
      else settle(s, termOf(s.ses.endKind), r)
    else s

  // The process exited. The active turn ends, every request is answered by the exit, and
  // every interruption still waiting on a stop request continues and resolves.
  pure def processExit(s: S, exit: Exit): S = {
    val s1 = s.with("pi", s.pi
        .with("alive", false)
        .with("phase", PiIdle)
        .with("queued", Set())
        .with("rpcs", List()))
      .with("ses", s.ses.with("exit", exit).with("owner", 0))
    val s2 =
      if (s1.ses.turn != NoSlot)
        settle(s1, if (exit == ExitStopped) TermCanceled else TermFailed, 0)
      else s1
    s2.with("ses", s2.ses.with("intrs", s2.ses.intrs.keys().mapBy(k => {
      val i = s2.ses.intrs.get(k)
      if (isPending(i.stage)) i.with("stage", IAcked) else i
    })))
  }

  // Close the session (archive or provider switch). Close kills Pi. An interruption waiting on
  // clear_queue then fails, one waiting on abort resolves.
  pure def closeSession(s: S): S =
    s.with("pi", s.pi
        .with("alive", false)
        .with("phase", PiIdle)
        .with("queued", Set())
        .with("rpcs", List()))
      .with("ses", s.ses
        .with("closed", true)
        .with("owner", 0)
        .with("intrs", s.ses.intrs.keys().mapBy(k => {
          val i = s.ses.intrs.get(k)
          if (i.stage == IClearing) i.with("stage", IFailed)
          else if (i.stage == IAborting) i.with("stage", IAcked)
          else i
        })))

  // interrupt(): the new interruption owns the active turn, if there is one, and sends
  // clear_queue. A dead process has nothing queued, so the call resolves at once.
  pure def doInterrupt(s: S): S = {
    val k = s.ses.nextIntr
    val s1 = s.with("ses", s.ses.with("nextIntr", k + 1))
    if (s.ses.closed) setIntr(s1, k, { slot: s.ses.turn, stage: IFailed })
    else {
      val s2 = s1.with("ses", s1.ses
        .with("intrs", s1.ses.intrs.put(k, { slot: s.ses.turn, stage: IClearing }))
        .with("owner", if (s.ses.turn != NoSlot) k else 0))
      if (s.pi.alive) sendRpc(s2, RpcClear(k)) else setStage(s2, k, IAcked)
    }
  }

  // ---------------------------------------------------------------- Pi answers a prompt
  // Pi handles a stop request before any prompt sent after it, so a stop request never
  // reaches a run that a later prompt started.
  pure def sentBefore(s: S, a: Rpc, b: Rpc): bool =
    s.pi.rpcs.indices().exists(i => s.pi.rpcs[i] == a and
      s.pi.rpcs.indices().exists(j => j > i and s.pi.rpcs[j] == b))

  pure def noStopBefore(s: S, n: int): bool =
    s.pi.rpcs.indices().forall(i =>
      not(isStop(s.pi.rpcs[i])) or sentBefore(s, RpcPrompt(n), s.pi.rpcs[i]))

  pure def canAccept(s: S, n: int, d: Disp): bool = all {
    s.pi.alive,
    hasRpc(s, RpcPrompt(n)),
    noStopBefore(s, n),
    match d {
      | DispStarted => s.pi.phase == PiIdle and s.pi.nextRun <= MAX_RUN
      | DispQueued => isRunning(s.pi.phase)
      | DispHandled => true
    },
  }

  pure def doAccept(s: S, n: int, d: Disp): S = {
    val s1 = dropRpc(s, RpcPrompt(n))
    val mine = s1.ses.turn == TurnSlot(n) and s1.ses.bound == 0
    match d {
      | DispStarted => startRun(s1, s1.pi.nextRun)
      | DispQueued => {
        val s2 = s1.with("pi", s1.pi.with("queued", s1.pi.queued.union(Set(n))))
        if (mine) bind(s2, runOf(s2.pi.phase)) else s2
      }
      // An extension consumed the prompt. Its turn completes without a run.
      | DispHandled => if (mine) settle(s1, TermCompleted, 0) else s1
    }
  }

  // ---------------------------------------------------------------- Pi runs by itself
  pure def canAutoStart(s: S): bool =
    s.pi.alive and s.pi.phase == PiIdle and s.pi.nextRun <= MAX_RUN

  pure def doAutoStart(s: S): S = startRun(s, s.pi.nextRun)

  // The run ends normally or with an error (agent_end). Follow-ups ran inside it.
  pure def canEnd(s: S, kind: EndKind): bool =
    s.pi.alive and isRunning(s.pi.phase) and kind != EndAborted

  pure def doEnd(s: S, kind: EndKind): S = {
    val r = runOf(s.pi.phase)
    val s1 = s.with("pi", s.pi
      .with("phase", PiEnded(r))
      .with("endKind", s.pi.endKind.put(r, kind))
      .with("queued", Set()))
    runEnded(s1, r, kind)
  }

  // agent_settled.
  pure def canSettleRun(s: S): bool = s.pi.alive and isEnded(s.pi.phase)

  pure def doSettleRun(s: S): S = {
    val r = runOf(s.pi.phase)
    runSettled(s.with("pi", s.pi.with("phase", PiIdle)), r)
  }

  // ---------------------------------------------------------------- Pi answers a stop request
  pure def canClear(s: S, k: int): bool = s.pi.alive and hasRpc(s, RpcClear(k))

  // clear_queue answered: abort only if the interruption still owns the turn.
  pure def doClear(s: S, k: int): S = {
    val s0 = dropRpc(s, RpcClear(k))
    val s1 = s0.with("pi", s0.pi.with("queued", Set()))
    if (owns(s1, k)) sendRpc(setStage(s1, k, IAborting), RpcAbort(k))
    else setStage(s1, k, IAcked)
  }

  // abort answered. Pi aborts the running run and waits until it settled before it answers
  // (agent-session.js abort waits for idle), so agent_end and agent_settled come first.
  pure def canAbort(s: S, k: int): bool = s.pi.alive and hasRpc(s, RpcAbort(k))

  pure def doAbort(s: S, k: int): S = {
    val s1 = dropRpc(s, RpcAbort(k))
    val r = runOf(s1.pi.phase)
    val s2 = if (isRunning(s1.pi.phase)) {
      val ended = s1.with("pi", s1.pi
        .with("phase", PiEnded(r))
        .with("endKind", s1.pi.endKind.put(r, EndAborted))
        .with("queued", Set()))
      runEnded(ended, r, EndAborted)
    } else s1
    val s3 = if (isEnded(s2.pi.phase)) doSettleRun(s2) else s2
    abortAnswered(s3, k)
  }

  // The abort answer settles the turn the interruption still owns, once.
  pure def abortAnswered(s: S, k: int): S = {
    val s1 = if (owns(s, k)) settle(s, TermCanceled, s.ses.bound) else s
    setStage(s1, k, IAcked)
  }

  // Pi answers a stop request with an error. The interruption fails and gives up the turn.
  // A turn whose run already ended aborted or failed settles as failed.
  pure def canRejectStop(s: S, r: Rpc): bool = s.pi.alive and isStop(r) and hasRpc(s, r)

  pure def failIntr(s: S, k: int): S = {
    val s1 =
      if (owns(s, k) and s.ses.deferred) settle(s, TermFailed, s.ses.bound)
      else if (s.ses.owner == k) s.with("ses", s.ses.with("owner", 0))
      else s
    setStage(s1, k, IFailed)
  }

  pure def doRejectStop(s: S, r: Rpc): S = failIntr(dropRpc(s, r), intrOfRpc(r))

  // ---------------------------------------------------------------- Stop timeout
  // The oldest unanswered stop request times out after 5 s.
  pure def canStopTimeout(s: S): bool = s.pi.alive and stopRpcs(s).length() > 0

  pure def doStopTimeout(s: S): S = {
    val r = if (stopRpcs(s).length() > 0) stopRpcs(s)[0] else RpcClear(0)
    val k = intrOfRpc(r)
    if (canRetire(s, k)) {
      val s1 = s.with("pi", s.pi.with("retired", true).with("retireOwned", owns(s, k)))
      processExit(s1, ExitStopped)
    } else failIntr(dropRpc(s, r), k)
  }

  // ---------------------------------------------------------------- Pi crashes
  pure def canCrash(s: S): bool = s.pi.alive

  pure def doCrash(s: S): S = processExit(s, ExitUnexpected)
}
