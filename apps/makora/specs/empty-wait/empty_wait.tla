---- MODULE empty_wait ----
\* One conversation's empty `wait_agents` (names []), the job it waits on, the job's `<job_result>` steer and the
\* model's turn around it: the call parks, the job ends, the steer is placed, the model reads it.
\*
\* Code:
\*   apps/makora/src/agents/wait.ts   waitFor/endedNow: in the commit that would register the waiter, read the inbox
\*                                    (a steer already queued ends the call), the job's record and the children, and
\*                                    return at once when nothing is running; otherwise register the waiter (reportsBack)
\*   apps/makora/src/repl/ends.ts     tellEnd: a job's end writes its record and admits the `<job_result>` steer in
\*                                    one commit, wakes its parked wait, then a boundary places the steer
\*
\* One step is one commit or one event. A crash loses the record's steer only when the end is two commits.
EXTENDS Naturals

CONSTANTS
  \* The code: an empty wait with nothing running returns at once instead of parking. FALSE: it parks anyway.
  NOTHING_RUNNING,
  \* The code: a call that finds a steer already queued returns at once instead of parking. FALSE: it parks.
  CONSULT_INBOX,
  \* The code: a job's end writes its record and admits its steer in one commit. FALSE: the record first, the steer
  \* later, so a crash between the two loses the steer.
  ONE_COMMIT,
  MAX_CRASHES

VARIABLES
  job,         \* the conversation's background job: "absent" | "running" | "done"
  inbox,       \* the `<job_result>` steer waiting for a boundary: "empty" | "end"
  wait,        \* the empty wait_agents call: "idle" | "parked" | "returned"
  waiter,      \* its entry in makora.agent-waiters: "none" | "registered"
  wakes,       \* wake attempts made for the job's end: 0 | 1
  fired,       \* of those, the ones a registered waiter took
  read,        \* ends the model has read
  pendingTell, \* two commits only: the end is recorded, its steer not yet admitted
  crashes

vars == <<job, inbox, wait, waiter, wakes, fired, read, pendingTell, crashes>>

Init ==
  /\ job = "absent" /\ inbox = "empty" /\ wait = "idle" /\ waiter = "none"
  /\ wakes = 0 /\ fired = 0 /\ read = 0 /\ pendingTell = FALSE /\ crashes = 0

\* A cell starts a background job; its tool call returns and the turn goes on.
StartJob ==
  /\ job = "absent"
  /\ job' = "running"
  /\ UNCHANGED <<inbox, wait, waiter, wakes, fired, read, pendingTell, crashes>>

\* The job ends: record and `<job_result>` in one commit, or (bug) the record first.
EndJob ==
  /\ job = "running"
  /\ job' = "done"
  /\ IF ONE_COMMIT
       THEN /\ inbox' = "end" /\ pendingTell' = FALSE
       ELSE /\ UNCHANGED <<inbox>> /\ pendingTell' = TRUE
  /\ UNCHANGED <<wait, waiter, wakes, fired, read, crashes>>

\* Two commits only: the steer follows, unless the crash below came first.
TellLate ==
  /\ pendingTell
  /\ inbox' = "end" /\ pendingTell' = FALSE
  /\ UNCHANGED <<job, wait, waiter, wakes, fired, read, crashes>>

\* makora dies between the two commits: the record says done, the steer is gone.
Crash ==
  /\ crashes < MAX_CRASHES
  /\ crashes' = crashes + 1
  /\ pendingTell' = FALSE
  /\ UNCHANGED <<job, inbox, wait, waiter, wakes, fired, read>>

\* The model's empty wait_agents with nothing running: nothing but the user could end it.
WaitNothing ==
  /\ wait = "idle" /\ job = "absent" /\ inbox = "empty"
  /\ IF NOTHING_RUNNING
       THEN wait' = "returned" /\ waiter' = "none"
       ELSE wait' = "parked" /\ waiter' = "registered"
  /\ UNCHANGED <<job, inbox, wakes, fired, read, pendingTell, crashes>>

\* With a running job: park, and the job's end wakes the call.
WaitJob ==
  /\ wait = "idle" /\ job = "running" /\ inbox = "empty"
  /\ wait' = "parked" /\ waiter' = "registered"
  /\ UNCHANGED <<job, inbox, wakes, fired, read, pendingTell, crashes>>

\* With the job's end already queued: return at once with the message, or (bug) park and never be signalled.
WaitEnded ==
  /\ wait = "idle" /\ inbox = "end"
  /\ IF CONSULT_INBOX
       THEN wait' = "returned" /\ waiter' = "none"
       ELSE wait' = "parked" /\ waiter' = "registered"
  /\ UNCHANGED <<job, inbox, wakes, fired, read, pendingTell, crashes>>

\* The wake the tell makes after its commit (ends.ts tellEnd): the queued end is signalled to a registered waiter,
\* and a call that registers afterwards is not signalled again.
Wake ==
  /\ inbox = "end" /\ wakes = 0
  /\ wakes' = 1
  /\ IF waiter = "registered"
       THEN /\ wait' = "returned" /\ waiter' = "none" /\ fired' = fired + 1
       ELSE /\ UNCHANGED <<wait, waiter, fired>>
  /\ UNCHANGED <<job, inbox, read, pendingTell, crashes>>

\* The boundary places the steer and the model reads it.
Read ==
  /\ wait = "returned" /\ inbox = "end"
  /\ inbox' = "empty" /\ read' = read + 1
  /\ UNCHANGED <<job, wait, waiter, wakes, fired, pendingTell, crashes>>

Next == StartJob \/ EndJob \/ TellLate \/ Crash \/ WaitNothing \/ WaitJob \/ WaitEnded \/ Wake \/ Read

Spec == Init /\ [][Next]_vars

\* A parked empty wait always has a report still to come: a running job, or its end queued for the next boundary. Two
\* commits and a crash between them break it: the record says done and no steer is coming.
ParkedHasAwake == wait = "parked" => (job = "running" \/ inbox = "end" \/ pendingTell)

\* A wait never parks after the wake of a queued end has gone by: it is signalled, or it reads the end at once.
WakeNotMissed == wait = "parked" => wakes = 0

\* Every job end is either still queued as a steer or read by the model.
EndNeverLost == job = "done" /\ ~pendingTell => (inbox = "end" \/ read >= 1)

\* The model reads a job's end at most once.
EndReadOnce == read <= 1

====
