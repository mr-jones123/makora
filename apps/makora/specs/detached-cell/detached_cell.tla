---- MODULE detached_cell ----
\* One python cell and its conversation: the tool call that starts it, the detach delay, the CellHost that keeps
\* answering it, its end, the <cell_done> input, a second python call while it is detached, and makora restarting.
\*
\* Code (slice 1 of detached cells):
\*   apps/makora/src/repl/python-tool.ts  runCell: start the cell on the CellHost, wait up to detach_after, then
\*                                        return the result (attached) or "still running" (detached)
\*   apps/makora/src/repl/cells.ts        CellHost: detach, the cell's end (snapshot, record and <cell_done> in one
\*                                        commit), reportLost on reopen
\*   a second python call                 refused while the conversation's cell is detached (slice 1)
\*
\* One step is one commit or one event. A restart kills the kernel; the makora.cells record survives it.
EXTENDS Naturals

CONSTANTS
  MAX_RESTARTS,
  \* The code: the end of a detached cell writes its record and admits <cell_done> in one commit. FALSE: two commits.
  ONE_COMMIT,
  \* The code: a python call while a cell is detached is refused. FALSE: it runs on the same kernel.
  REFUSE_SECOND,
  \* The code: reportLost tells only records still detached and marks them lost in the same commit. FALSE: it tells
  \* every detached record each time it runs.
  LOST_ONCE

VARIABLES
  cell,        \* "idle" | "running" | "detached" | "ended"
  record,      \* makora.cells record: "none" | "running" | "detached" | "done" | "lost"
  call,        \* the python tool call: "none" | "waiting" | "returned_result" | "returned_running"
  told,        \* how many <cell_done> / lost inputs reached the conversation
  pendingTell, \* two commits only: the end is recorded, its <cell_done> not yet admitted
  kernelBusy,  \* how many cells run in the kernel at once
  restarts

vars == <<cell, record, call, told, pendingTell, kernelBusy, restarts>>

Init ==
  /\ cell = "idle" /\ record = "none" /\ call = "none"
  /\ told = 0 /\ pendingTell = FALSE /\ kernelBusy = 0 /\ restarts = 0

Start ==
  /\ cell = "idle" /\ call = "none"
  /\ cell' = "running" /\ record' = "running" /\ call' = "waiting" /\ kernelBusy' = 1
  /\ UNCHANGED <<told, pendingTell, restarts>>

\* The cell ends before the delay: the tool call gets the result; nothing is told.
EndAttached ==
  /\ cell = "running" /\ call = "waiting"
  /\ cell' = "ended" /\ record' = "done" /\ call' = "returned_result" /\ kernelBusy' = 0
  /\ UNCHANGED <<told, pendingTell, restarts>>

\* The delay passes: the tool call returns "still running"; the CellHost keeps the cell.
Detach ==
  /\ cell = "running" /\ call = "waiting"
  /\ cell' = "detached" /\ record' = "detached" /\ call' = "returned_running"
  /\ UNCHANGED <<told, pendingTell, kernelBusy, restarts>>

\* The detached cell ends: record and <cell_done> in one commit, or (bug) in two.
EndDetached ==
  /\ cell = "detached"
  /\ IF ONE_COMMIT
       THEN /\ record' = "done" /\ told' = told + 1 /\ pendingTell' = FALSE
       ELSE /\ record' = "done" /\ told' = told /\ pendingTell' = TRUE
  /\ cell' = "ended" /\ kernelBusy' = 0
  /\ UNCHANGED <<call, restarts>>

\* With two commits, the second (the <cell_done>) may still come, unless a restart came first.
TellLate ==
  /\ pendingTell
  /\ told' = told + 1 /\ pendingTell' = FALSE
  /\ UNCHANGED <<cell, record, call, kernelBusy, restarts>>

\* Another python call in the conversation while the cell is detached.
SecondCall ==
  /\ cell = "detached" /\ kernelBusy <= 1
  /\ IF REFUSE_SECOND
       THEN UNCHANGED vars
       ELSE /\ kernelBusy' = kernelBusy + 1 /\ UNCHANGED <<cell, record, call, told, pendingTell, restarts>>

\* makora restarts: the kernel dies with any running cell; records survive; reportLost runs on reopen.
Restart ==
  /\ restarts < MAX_RESTARTS
  /\ restarts' = restarts + 1
  /\ kernelBusy' = 0
  /\ pendingTell' = FALSE
  /\ cell' = IF cell \in {"running", "detached"} THEN "ended" ELSE cell
  /\ call' = IF call = "waiting" THEN "returned_result" ELSE call
  /\ IF record = "detached"
       THEN /\ record' = "lost" /\ told' = told + 1
       ELSE IF record = "running"
            THEN /\ record' = "lost" /\ told' = told
            ELSE IF ~LOST_ONCE /\ record = "lost"
                 THEN /\ record' = record /\ told' = told + 1
                 ELSE /\ record' = record /\ told' = told

Next == Start \/ EndAttached \/ Detach \/ EndDetached \/ TellLate \/ SecondCall \/ Restart

Spec == Init /\ [][Next]_vars

\* A detached cell's end, or its loss, reaches the conversation at most once.
ToldAtMostOnce == told <= 1

\* A cell whose tool call returned its result is never also told.
AttachedNeverTold == call = "returned_result" /\ record = "done" => told = 0

\* One kernel runs at most one cell.
OneCellPerKernel == kernelBusy <= 1

\* A detached cell that ended (or was lost) has been told, once no <cell_done> is still on its way.
DetachedTold == (call = "returned_running" /\ cell = "ended" /\ ~pendingTell) => told >= 1
====
