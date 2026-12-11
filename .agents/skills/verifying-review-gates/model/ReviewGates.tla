---------------------------- MODULE ReviewGates ----------------------------
(***************************************************************************)
(* The review gates of extensions/core-adapter as a state machine: the     *)
(* finish verdict, the drop of a deleted checkout (D189b) and of a settled one (finish-stale-checkouts) and of a covered one (worktree-containment), `mark V`, the reviewer-launch repeat refusal (D203) and the *)
(* V line on a tier rise (D164), and the words of an ended dialog episode  *)
(* (D159 rule c). It is the model of the same rules the TypeScript walk    *)
(* test/review-gates-generator.test.ts checks on the real code; this file  *)
(* is a model, so it can drift from the code (see SKILL.md, "After an      *)
(* intended change").                                                      *)
(*                                                                         *)
(* The dialog rule uses time stamps, as the code does (one tick per       *)
(* event, so no two times tie). Its invariants use history variables      *)
(* (`ghostAns`, `ghostRst`) that record what happened without any time    *)
(* stamp: a rule is checked against the events, not against the           *)
(* mechanism's own numbers.                                                *)
(***************************************************************************)
EXTENDS Integers

CONSTANT MaxSteps          \* the bound: at most this many events from the start

Checkouts == {1, 2}
Since == 0                 \* the dialog episode starts before the first event

VARIABLES
  now,                     \* event counter, the clock
  seen, gone, settled,     \* per checkout: has a gate entry; deleted; git calls it settled (clean, state already in the default branch)
  coveredBy,               \* per checkout: 0, or the other checkout whose recorded PASS head holds this one's HEAD while it is clean (git fact)
  last, revised, hasPass,  \* per checkout: last verdict, work since it, a counted PASS ever
  vLine, tier,             \* ledger V line: "none" | "open" | "closed"; tier: "trivial" | "standard"
  ansAt, rstAt,            \* dialog: time of the last stored answer, of the last restart
  ghostAns, ghostRst       \* history: an answer, a restart happened inside the episode

vars == <<now, seen, gone, settled, coveredBy, last, revised, hasPass, vLine, tier, ansAt, rstAt, ghostAns, ghostRst>>

NoAns == -2
StaleAns == -1             \* an answer stored before the episode began

Init ==
  /\ now = 0
  /\ seen = [c \in Checkouts |-> FALSE]
  /\ gone = [c \in Checkouts |-> FALSE]
  /\ settled = [c \in Checkouts |-> FALSE]
  /\ coveredBy = [c \in Checkouts |-> 0]
  /\ last = [c \in Checkouts |-> "none"]
  /\ revised = [c \in Checkouts |-> FALSE]
  /\ hasPass = [c \in Checkouts |-> FALSE]
  /\ vLine = "none"
  /\ tier = "trivial"
  /\ ansAt \in {NoAns, StaleAns}
  /\ rstAt = 0
  /\ ghostAns = FALSE
  /\ ghostRst = FALSE

(***************************************************************************)
(* Derived rules.                                                          *)
(***************************************************************************)
Stands(c) == last[c] = "pass" /\ ~revised[c]

\* reviewgates.ts goneDropped: an entry whose checkout no longer exists is dropped unless it stands (D361: a PASS on the last build stays a pass after the worktree is removed)
Dropped(c) == seen[c] /\ gone[c] /\ ~Stands(c)

\* reviewgates.ts settledDropped: the finish view also leaves out a settled checkout that does not stand and whose last verdict is not FAIL
SettledOut(c) == settled[c] /\ ~Stands(c) /\ last[c] /= "fail"

\* reviewgates.ts coveredDropped: also a covered checkout: it does not stand, its last verdict is not FAIL, and the checkout covering it stands (a PASS that no longer stands covers nothing)
CoveredOut(c) == coveredBy[c] /= 0 /\ ~Stands(c) /\ last[c] /= "fail" /\ Stands(coveredBy[c]) /\ seen[coveredBy[c]] /\ ~gone[coveredBy[c]]

Kept == {c \in Checkouts : seen[c] /\ ~Dropped(c)}           \* what mark V and the launch refusal read (liveGates)
FinishKept == {c \in Kept : ~SettledOut(c) /\ ~CoveredOut(c)}                    \* what the finish gate reads (ceremonyFinishGate)
Finish == FinishKept /= {} /\ \A c \in FinishKept : Stands(c)       \* combined(): the finish verdict is a PASS
VAccept == (\E c \in Kept : hasPass[c]) /\ (\A c \in Kept : last[c] /= "fail")   \* reviewgates.ts vAccepts: mark V
LaunchRefused(c) == Stands(c) /\ VAccept                                   \* index.ts reviewer launch: a repeat of passed work is refused only while V is accepted

\* childblocked.ts clearOf: a restart comes first, then an answer at or after the episode start
Words ==
  IF rstAt > Since THEN "restart"
  ELSE IF ansAt >= Since THEN "answered"
  ELSE "none"

(***************************************************************************)
(* Actions; each stands for one step of the code no other actor interrupts.*)
(***************************************************************************)
Tick == now < MaxSteps /\ now' = now + 1

\* a build in the checkout (gatesRevise at a builder's work, a builder launch included; a builder end changes no gate)
Build(c) ==
  /\ Tick /\ ~gone[c]
  /\ seen' = [seen EXCEPT ![c] = TRUE]
  /\ revised' = [revised EXCEPT ![c] = TRUE]
  /\ settled' = [settled EXCEPT ![c] = FALSE]
  /\ coveredBy' = [coveredBy EXCEPT ![c] = 0]
  /\ UNCHANGED <<gone, last, hasPass, vLine, tier, ansAt, rstAt, ghostAns, ghostRst>>

\* a review verdict PASS in the checkout (gatesVerdict)
Pass(c) ==
  /\ Tick /\ ~gone[c]
  /\ seen' = [seen EXCEPT ![c] = TRUE]
  /\ last' = [last EXCEPT ![c] = "pass"]
  /\ revised' = [revised EXCEPT ![c] = FALSE]
  /\ hasPass' = [hasPass EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<gone, settled, coveredBy, vLine, tier, ansAt, rstAt, ghostAns, ghostRst>>

\* a review verdict FAIL in the checkout
Fail(c) ==
  /\ Tick /\ ~gone[c]
  /\ seen' = [seen EXCEPT ![c] = TRUE]
  /\ last' = [last EXCEPT ![c] = "fail"]
  /\ revised' = [revised EXCEPT ![c] = FALSE]
  /\ settled' = [settled EXCEPT ![c] = FALSE]
  /\ coveredBy' = [coveredBy EXCEPT ![c] = 0]
  /\ UNCHANGED <<gone, hasPass, vLine, tier, ansAt, rstAt, ghostAns, ghostRst>>

\* the checkout is deleted (its `exists` check turns false)
Delete(c) ==
  /\ Tick
  /\ gone' = [gone EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<seen, settled, coveredBy, last, revised, hasPass, vLine, tier, ansAt, rstAt, ghostAns, ghostRst>>

\* git says the checkout is settled (settled.ts isSettled: clean, HEAD in the default branch): a fact, true for any existing checkout with an entry, a FAIL one included;
\* it holds until the next build or FAIL there (new work, G); the code reads git fresh at each finish
Settle(c) ==
  /\ Tick /\ seen[c] /\ ~gone[c]
  /\ settled' = [settled EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<seen, gone, coveredBy, last, revised, hasPass, vLine, tier, ansAt, rstAt, ghostAns, ghostRst>>

\* git says the checkout is covered by the other one (settled.ts coveredByHead: clean, HEAD an ancestor of the PASS head recorded for that checkout): a fact for any existing checkout with an entry, a FAIL one included;
\* it holds until the next build or FAIL there (G); the PASS head is the recorded one, so the covering checkout's later work covers nothing (`CoveredOut` asks that it stands)
Cover(c, d) ==
  /\ Tick /\ c /= d /\ seen[c] /\ ~gone[c] /\ seen[d] /\ ~gone[d]
  /\ coveredBy' = [coveredBy EXCEPT ![c] = d]
  /\ UNCHANGED <<seen, gone, settled, last, revised, hasPass, vLine, tier, ansAt, rstAt, ghostAns, ghostRst>>

\* the verifier item is marked: accepted only when VAccept, then the ledger script closes the line
MarkV ==
  /\ Tick
  /\ vLine' = IF VAccept /\ vLine = "open" THEN "closed" ELSE vLine
  /\ UNCHANGED <<seen, gone, settled, coveredBy, last, revised, hasPass, tier, ansAt, rstAt, ghostAns, ghostRst>>

\* the tier rises above trivial: ledgercall.ts withVItem appends V once (D164), also when V is closed
TierRise ==
  /\ Tick
  /\ tier' = "standard"
  /\ vLine' = IF vLine = "none" THEN "open" ELSE vLine
  /\ UNCHANGED <<seen, gone, settled, coveredBy, last, revised, hasPass, ansAt, rstAt, ghostAns, ghostRst>>

\* the owner answers the dialog: a stored checkpoint answer
Answer ==
  /\ Tick
  /\ ansAt' = now + 1
  /\ ghostAns' = TRUE
  /\ UNCHANGED <<seen, gone, settled, coveredBy, last, revised, hasPass, vLine, tier, rstAt, ghostRst>>

\* the session restarts: its start time moves past the episode start
Restart ==
  /\ Tick
  /\ rstAt' = now + 1
  /\ ghostRst' = TRUE
  /\ UNCHANGED <<seen, gone, settled, coveredBy, last, revised, hasPass, vLine, tier, ansAt, ghostAns>>

Next ==
  \/ \E c \in Checkouts : Build(c) \/ Pass(c) \/ Fail(c) \/ Delete(c) \/ Settle(c)
  \/ \E c, d \in Checkouts : Cover(c, d)
  \/ MarkV \/ TierRise \/ Answer \/ Restart

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* The rules, stated on the events (history variables), not on time stamps.*)
(***************************************************************************)
\* A drop is justified: dropped exactly when the checkout was deleted (and has an entry) and does not stand (D361: a standing PASS of a deleted checkout is kept)
DropJustified == \A c \in Checkouts : Dropped(c) <=> (seen[c] /\ gone[c] /\ ~Stands(c))

\* The finish verdict passes only when no existing checkout with unreviewed work is kept
\* (a settled checkout without a FAIL is left out: it holds nothing to review); at least one checkout stands
NoUnreviewedFinish == Finish =>
  /\ \A c \in Checkouts : (seen[c] /\ ~Stands(c)) => (gone[c] \/ (settled[c] /\ last[c] /= "fail") \/ (coveredBy[c] /= 0 /\ last[c] /= "fail"))
  /\ \E c \in Checkouts : seen[c] /\ Stands(c)    \* D361: the standing PASS may sit in a removed checkout

\* ledger finish-stale-checkouts: a checkout whose last review failed is never left out as settled
SettledKeepsFail == \A c \in Checkouts : (seen[c] /\ ~gone[c] /\ last[c] = "fail") => c \in FinishKept

\* ledger worktree-containment: a covered checkout is never a FAIL one and always has a standing, existing covering checkout; a standing checkout is never covered out
CoveredNeedsStanding == \A c \in Checkouts : CoveredOut(c) =>
  /\ last[c] /= "fail" /\ ~Stands(c)
  /\ \E d \in Checkouts : d /= c /\ seen[d] /\ ~gone[d] /\ Stands(d)

\* D203: when mark V is refused, a new review launch is allowed (never both refused)
VRefusedAllowsLaunch == ~VAccept => \A c \in Checkouts : ~LaunchRefused(c)

\* V closes only after a counted PASS exists
VClosedNeedsPass == vLine = "closed" => \E c \in Checkouts : hasPass[c]

\* V line exists exactly when the tier rose above trivial
VLineFollowsTier == (vLine /= "none") <=> (tier = "standard")

\* Dialog words (D159 c): "answered" only with an answer inside the episode and no restart; a restart wins over any answer
DialogWords ==
  /\ (Words = "answered") => (ghostAns /\ ~ghostRst)
  /\ ghostRst => Words = "restart"
  /\ (ghostAns /\ ~ghostRst) => Words = "answered"
  /\ (~ghostAns /\ ~ghostRst) => Words = "none"

\* later revisions or a tier rise never reopen a closed V line
VStaysClosed == [][vLine = "closed" => vLine' = "closed"]_vars
=============================================================================
