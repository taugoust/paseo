// The state the Pi provider model tracks: the Pi process, the Paseo session that talks to it
// (PiRpcAgentSession), the agent manager's run, cancel and archive bookkeeping, and the
// provider-subagent store.
//
// The Pi process is ground truth. Its runs carry a number the real protocol does not send, so
// the model can say which run an event belongs to. The session must behave as if it knew.
module state {
  // ---------------------------------------------------------------- Bounds
  // Paseo turns 1..3, Pi runs 1..3, three interruptions and three cancel calls.
  pure val MAX_TURN = 3
  pure val MAX_RUN = 3
  pure val MAX_INTR = 3
  pure val MAX_CANCEL = 3
  pure val CHILDREN = Set("c1", "c2")
  pure val MAX_LOG = 4

  pure val TURNS = 1.to(MAX_TURN)
  pure val RUNS = 1.to(MAX_RUN)
  pure val INTRS = 1.to(MAX_INTR)
  pure val CANCELS = 1.to(MAX_CANCEL)

  // ---------------------------------------------------------------- Turns
  // The turn the session and the manager track.
  //   NoSlot       nothing runs
  //   TurnSlot(n)  Paseo turn n, admitted by a send
  //   AutoSlot(r)  a run Pi started by itself (run r), which Paseo tracks like a turn
  type Slot = NoSlot | TurnSlot(int) | AutoSlot(int)

  // The terminal event a turn ends with. A turn gets at most one.
  type Term = TermCompleted | TermCanceled | TermFailed

  // ---------------------------------------------------------------- The Pi process
  // How a Pi run ended (agent_end): normally, aborted by Stop, or with an error.
  type EndKind = EndDone | EndAborted | EndError

  //   PiIdle       no run
  //   PiRunning(r) run r is generating
  //   PiEnded(r)   run r sent agent_end, agent_settled has not followed yet
  type PiPhase = PiIdle | PiRunning(int) | PiEnded(int)

  // How Pi answers a prompt: it started a run, queued it into the current run, or an
  // extension handled it without a run.
  type Disp = DispStarted | DispQueued | DispHandled

  // A request the session sent that Pi has not answered. Prompts carry their turn, stop
  // requests (clear_queue, abort) their interruption.
  type Rpc = RpcPrompt(int) | RpcClear(int) | RpcAbort(int)

  type Pi = {
    alive: bool,
    // Paseo killed Pi after a stop request timed out.
    retired: bool,
    // The interruption that retired Pi still owned the turn at that moment.
    retireOwned: bool,
    phase: PiPhase,
    // How each run ended, once it did.
    endKind: int -> EndKind,
    nextRun: int,
    // Turns whose prompts Pi queued into the current run as follow-ups.
    queued: Set[int],
    // Unanswered requests, oldest first. Stop requests time out in this order.
    rpcs: List[Rpc],
  }

  // ---------------------------------------------------------------- The session
  // Why the session's process went away.
  type Exit = ExitNone | ExitUnexpected | ExitStopped

  //   INone      unused
  //   IClearing  clear_queue sent
  //   IAborting  abort sent
  //   IAcked     interrupt() resolved
  //   IFailed    interrupt() rejected
  type IStage = INone | IClearing | IAborting | IAcked | IFailed

  // One interrupt() call and the turn it captured.
  type Intr = { slot: Slot, stage: IStage }

  type Session = {
    turn: Slot,
    // The Pi run the turn is bound to, or 0 while its prompt has not started one.
    bound: int,
    // The bound run sent agent_end, with this kind. The turn settles on agent_settled.
    ended: bool,
    endKind: EndKind,
    // The interruption that owns the turn, or 0. Only the owner may abort Pi or retire it.
    owner: int,
    // The run ended aborted or failed during an interruption. The turn settles when the
    // interruption's abort is answered.
    deferred: bool,
    intrs: int -> Intr,
    nextIntr: int,
    exit: Exit,
    closed: bool,
    // Every terminal event, with the Pi run behind it (0 when no run caused it).
    terms: List[(Slot, Term, int)],
    // Every (turn, run) pair the session ever bound.
    bindings: Set[(Slot, int)],
  }

  // ---------------------------------------------------------------- The agent manager
  type Reason = ReasonSwitching | ReasonInterruptFailed

  // The answer of one cancelAgentRun call.
  type Result =
    | ResNone
    | ResPending
    | ResNotRunning
    | ResSettled
    | ResInProgress
    | ResRefused(Reason)

  //   WAck     waiting for the interrupt to answer or the run to settle (15 s window)
  //   WSettle  the interrupt answered, waiting for the run to settle (2 s window)
  //   WDone    returned its result
  type WPhase = WAck | WSettle | WDone

  type Waiter = {
    phase: WPhase,
    result: Result,
    // The call was made while a provider switch held the agent.
    duringSwitch: bool,
  }

  //   ArchNone          not archived
  //   ArchCancelling(w) archive asked cancel call w to stop the run first
  //   ArchDone          archived. The session is closed
  //   ArchRefused       the run did not stop, so the archive was refused
  type Arch = ArchNone | ArchCancelling(int) | ArchDone | ArchRefused

  //   SwNone      no switch
  //   SwReserved  the switch reserved the agent and closed the Pi session
  //   SwDone      the agent runs on another provider
  type Switch = SwNone | SwReserved | SwDone

  // A replacing send (replaceAgentRun): it stops the run, then sends its prompt as a new turn.
  //   RepNone     no replacement
  //   RepWaiting  waiting for the old run to settle or its interrupt to fail
  //   RepDone     the old run settled and the replacement was sent as a new turn
  //   RepRefused  the interrupt failed, so the replacement was refused
  //   RepFailed   the old run ended with the process, so the new turn could not start
  type Rep = RepNone | RepWaiting | RepDone | RepRefused | RepFailed

  type Manager = {
    active: Slot,
    // The interruption working on the current run, or 0.
    intr: int,
    waiters: int -> Waiter,
    nextCancel: int,
    arch: Arch,
    // The archive went ahead while a tracked run was still live.
    archLive: bool,
    switching: Switch,
    replacing: Rep,
    nextTurn: int,
  }

  // ---------------------------------------------------------------- Provider subagents
  // Child events in the provider's history (the Pi session file), in order.
  type SubEv = SubUpsert(str) | SubHide(str) | SubRemove(str)

  type Subs = {
    log: List[SubEv],
    // Children with a stored descriptor in the parent's timeline. Durable.
    held: Set[str],
    // Children the provider hid.
    hidden: Set[str],
    restarts: int,
  }

  type S = { pi: Pi, ses: Session, mgr: Manager, subs: Subs }

  // ---------------------------------------------------------------- Initial state
  pure val noIntr: Intr = { slot: NoSlot, stage: INone }
  pure val noWaiter: Waiter = { phase: WDone, result: ResNone, duringSwitch: false }

  pure val initialState: S = {
    pi: {
      alive: true,
      retired: false,
      retireOwned: true,
      phase: PiIdle,
      endKind: RUNS.mapBy(_ => EndDone),
      nextRun: 1,
      queued: Set(),
      rpcs: List(),
    },
    ses: {
      turn: NoSlot,
      bound: 0,
      ended: false,
      endKind: EndDone,
      owner: 0,
      deferred: false,
      intrs: INTRS.mapBy(_ => noIntr),
      nextIntr: 1,
      exit: ExitNone,
      closed: false,
      terms: List(),
      bindings: Set(),
    },
    mgr: {
      active: NoSlot,
      intr: 0,
      waiters: CANCELS.mapBy(_ => noWaiter),
      nextCancel: 1,
      arch: ArchNone,
      archLive: false,
      switching: SwNone,
      replacing: RepNone,
      nextTurn: 1,
    },
    subs: { log: List(), held: Set(), hidden: Set(), restarts: 0 },
  }
}
