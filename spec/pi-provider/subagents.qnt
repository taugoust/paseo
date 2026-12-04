// The provider-subagent store (provider-subagents/store.ts). Pi reports child events live and
// writes them into its session file, so a history read (applyHistory) replays them.
//
// A hidden child is never listed again: not after a later upsert, not after a daemon restart,
// and not after a history replay. A remove deletes the child and its hide; a later upsert
// lists it again.
module subagents {
  import state.* from "./state"

  // One child event, applied to the store.
  pure def applyEv(x: Subs, e: SubEv): Subs = match e {
    | SubUpsert(c) => x.with("held", x.held.union(Set(c)))
    | SubHide(c) => x.with("hidden", x.hidden.union(Set(c)))
    | SubRemove(c) =>
      x.with("held", x.held.exclude(Set(c))).with("hidden", x.hidden.exclude(Set(c)))
  }

  // What the history says about c: the last of its events that decides.
  pure def lastOf(x: Subs, c: str, a: SubEv, b: SubEv): bool =
    x.log.indices().exists(i => x.log[i] == a and
      x.log.indices().forall(j => j <= i or x.log[j] != b))

  // The provider hid c and did not remove it after that.
  pure def hiddenInLog(x: Subs, c: str): bool = lastOf(x, c, SubHide(c), SubRemove(c))

  // The provider reported c and did not remove it after that.
  pure def heldInLog(x: Subs, c: str): bool = lastOf(x, c, SubUpsert(c), SubRemove(c))

  pure def listed(x: Subs, c: str): bool = x.held.contains(c) and not(x.hidden.contains(c))

  pure def canLive(s: S): bool = s.subs.log.length() < MAX_LOG

  // A live child event: Pi writes it to its session file and Paseo applies it.
  pure def doLive(s: S, e: SubEv): S =
    s.with("subs", applyEv(s.subs.with("log", s.subs.log.append(e)), e))

  pure def canRestart(s: S): bool = s.subs.restarts < 2

  // The daemon restarts. The timeline is durable, and so are hides.
  pure def doRestart(s: S): S =
    s.with("subs", s.subs.with("restarts", s.subs.restarts + 1))

  // applyHistory brings the store to what the history says. The store already says it, so a
  // replay changes nothing.
  pure def doReplay(s: S): S = s
}
