---- MODULE agent_retry ----
\* spawn(..., checks=[...], retry=N): one child, its anchor (the durable task that runs it), the host checks, the
\* parent's stop(), the time and cost limits, and makora restarting between any two commits.
\*
\* Code (names a reviewer can open):
\*   apps/makora/src/agents/anchor.ts    settle: the judgement memoized as finished-<round>, then one commit that retries
\*                                       (retryAfterChecks) or records the end (setState, withAttempts); queue: claimSlot
\*                                       keeps the slot the child holds; start: submits the held input in the same commit
\*                                       that marks the child running, only while its record is queued
\*   apps/makora/src/agents/worktree.ts  finishedResult: commit the work, judgeChild (the host checks), delete the folder
\*   apps/makora/src/agents/control.ts   stopAgent: a queued or running child becomes stopped, its held input dropped
\*   apps/makora/src/agents/family.ts    admitInput refuses a queued child, so nothing replaces the held failures
\*   apps/makora/src/agents/budget.ts    the cost limit, checked only after a tool round
\*
\* One step of the model is one commit of the code. A restart re-runs the anchor's phase from its checkpoint, which
\* repeats nothing a commit already did, except settle's checks, which run before its commit: the model's one restart
\* step. Left out: the worktree setup, the slot queue (a retried child keeps its slot), waits on its own children, wakes
\* after it reported, and review and shared children.
EXTENDS Naturals

CONSTANTS
  \* spawn's retry=N.
  RETRY,
  \* How many times makora may restart.
  MAX_RESTARTS,
  \* The code: settle reads the memoized judgement before running the checks. FALSE: it runs them again after a restart.
  MEMO,
  \* The code: settle's commit retries or records only a child still running in its round. FALSE: it does so anyway.
  SETTLE_GUARD,
  \* The code: start submits only for a child still queued. FALSE: it submits anyway.
  START_GUARD,
  \* The code: settle does not retry a child whose spend reached its usd budget (spentBudget, as a wake refuses one).
  \* FALSE: the code before that fix.
  BUDGET_GUARD

VARIABLES
  \* The anchor's checkpoint.
  phase,
  \* The child's state in its parent's AgentsDoc.
  record,
  \* How the run settle handles ended: "done" (the child answered) or "stopped" (a limit or the parent's stop).
  final,
  \* runtime.attempt (1 when unset).
  attempt,
  \* The judgement memoized for this run: "none", "pass" or "fail".
  memo,
  \* Whether the child's spend has reached its usd budget.
  spent,
  restarts,
  \* History for the rules: judgements and failure inputs per attempt, results the parent got, whether the parent
  \* stopped the child, and a run started after that stop.
  judged,
  submitted,
  reports,
  stopRequested,
  ranStopped

vars == <<phase, record, final, attempt, memo, spent, restarts, judged, submitted, reports, stopRequested, ranStopped>>

Attempts == 1..(RETRY + 1)

Init ==
  /\ phase = "run"
  /\ record = "running"
  /\ final = "none"
  /\ attempt = 1
  /\ memo = "none"
  /\ spent = FALSE
  /\ restarts = 0
  /\ judged = [a \in Attempts |-> 0]
  /\ submitted = [a \in Attempts |-> 0]
  /\ reports = 0
  /\ stopRequested = FALSE
  /\ ranStopped = FALSE

History == <<judged, submitted, reports, stopRequested, ranStopped>>

\* The child's run ends with its answer; the answer's own request may take its spend past the budget unchecked.
RunEnds ==
  /\ phase = "run" /\ record = "running"
  /\ phase' = "settle" /\ final' = "done"
  /\ spent' \in {spent, TRUE}
  /\ UNCHANGED <<record, attempt, memo, restarts, History>>

\* The time limit, or the cost limit after a tool round, ends the run.
Limit ==
  /\ phase = "run" /\ record = "running"
  /\ phase' = "settle" /\ final' = "stopped"
  /\ spent' \in {spent, TRUE}
  /\ UNCHANGED <<record, attempt, memo, restarts, History>>

\* stopAgent: one commit; the anchor sees it at its next step.
Stop ==
  /\ record \in {"running", "queued"}
  /\ record' = "stopped" /\ stopRequested' = TRUE
  /\ UNCHANGED <<phase, final, attempt, memo, spent, restarts, judged, submitted, reports, ranStopped>>

\* A running anchor woken by the stop settles the run as stopped.
SeeStop ==
  /\ phase = "run" /\ record = "stopped"
  /\ phase' = "settle" /\ final' = "stopped"
  /\ UNCHANGED <<record, attempt, memo, spent, restarts, History>>

\* finishedResult: the checks run, the folder is deleted, the judgement is memoized.
Judge ==
  /\ phase = "settle" /\ final = "done" /\ memo = "none"
  /\ memo' \in {"pass", "fail"}
  /\ judged' = [judged EXCEPT ![attempt] = @ + 1]
  /\ UNCHANGED <<phase, record, final, attempt, spent, restarts, submitted, reports, stopRequested, ranStopped>>

\* A restart before settle's commit re-runs settle: without the memo, the checks run again.
Rejudge ==
  /\ phase = "settle" /\ final = "done" /\ memo # "none" /\ ~MEMO
  /\ restarts < MAX_RESTARTS
  /\ restarts' = restarts + 1
  /\ memo' \in {"pass", "fail"}
  /\ judged' = [judged EXCEPT ![attempt] = @ + 1]
  /\ UNCHANGED <<phase, record, final, attempt, spent, submitted, reports, stopRequested, ranStopped>>

Retries ==
  /\ final = "done" /\ memo = "fail" /\ attempt <= RETRY
  /\ (BUDGET_GUARD => ~spent)

\* settle's one commit: retry (retryAfterChecks), or record how the run ended (setState), or nothing when the parent
\* stopped the child meanwhile.
SettleCommit ==
  /\ phase = "settle" /\ (final = "stopped" \/ memo # "none")
  /\ IF ~SETTLE_GUARD \/ record = "running"
       THEN IF Retries
              THEN /\ record' = "queued" /\ attempt' = attempt + 1 /\ memo' = "none" /\ phase' = "queue"
              ELSE /\ record' = IF final = "done" THEN "done" ELSE "stopped"
                   /\ phase' = "report" /\ UNCHANGED <<attempt, memo>>
       ELSE /\ phase' = "report" /\ UNCHANGED <<record, attempt, memo>>
  /\ UNCHANGED <<final, spent, restarts, History>>

\* queue: the anchor still holds its slot, so it goes straight on.
Queue ==
  /\ phase = "queue"
  /\ phase' = "start"
  /\ UNCHANGED <<record, final, attempt, memo, spent, restarts, History>>

\* start: the held failures are submitted in the commit that marks the child running, or the slot is given back.
Start ==
  /\ phase = "start"
  /\ IF START_GUARD /\ record # "queued"
       THEN /\ phase' = "end"
            /\ UNCHANGED <<record, final, submitted, ranStopped>>
       ELSE /\ phase' = "run" /\ record' = "running" /\ final' = "none"
            /\ submitted' = [submitted EXCEPT ![attempt] = @ + 1]
            /\ ranStopped' = (ranStopped \/ stopRequested)
  /\ UNCHANGED <<attempt, memo, spent, restarts, judged, reports, stopRequested>>

\* notify and report: the parent gets the result.
Report ==
  /\ phase = "report"
  /\ phase' = "end" /\ reports' = reports + 1
  /\ UNCHANGED <<record, final, attempt, memo, spent, restarts, judged, submitted, stopRequested, ranStopped>>

\* The anchor has ended: nothing more happens. A step, so the end is not a deadlock.
Done ==
  /\ phase = "end"
  /\ UNCHANGED vars

Next == RunEnds \/ Limit \/ Stop \/ SeeStop \/ Judge \/ Rejudge \/ SettleCommit \/ Queue \/ Start \/ Report \/ Done

\* The checks of one attempt are judged once: a restart reuses the judgement, and the deleted folder is not checked again.
OneJudgement == \A a \in Attempts : judged[a] <= 1
\* The failures of one attempt reach the child once.
OneSubmission == \A a \in Attempts : submitted[a] <= 1
\* A child its parent stopped never runs again.
NeverRunAfterStop == ~ranStopped
\* No retry runs once the child has spent its usd budget. A run moves `spent` only as it ends, so a retry that runs
\* with it set started with it set.
RetryWithinBudget == ~(phase = "run" /\ attempt > 1 /\ spent)
\* Never more runs than retry=N allows.
AttemptsBounded == attempt <= RETRY + 1
\* The parent gets one result.
OneReport == reports <= 1
====
