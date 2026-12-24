---------------------------- MODULE BoxLaunch ----------------------------
(***************************************************************************)
(* A project launch on an instabox box (apps/server/src/nuko/boxes/        *)
(* controller.ts): create the box, wait until git there can sign in with   *)
(* the box's GitHub credential, clone with bounded retries, register the   *)
(* project, start the thread. A failure records the error in the ledger    *)
(* and marks the row failed, then deletes the box; a delete that fails     *)
(* leaves the row open, and the sweep tries again. Several launches run at *)
(* once under the org's box limit, and the server can restart mid-way,     *)
(* after which the start sweep fails what the restart cut short.           *)
(*                                                                         *)
(* The caller is promised one message, ready or failed. The row is closed  *)
(* (`step` running, or `ended_at`) only after the message is accepted, so  *)
(* a stop between the two leaves a row the next start tells again, under   *)
(* the same key.                                                           *)
(*                                                                         *)
(* Boot, publish and link are left out: they come before the clone and     *)
(* fail the same way (delete, record). What decides the clone is when the  *)
(* credential becomes usable, which shell the command runs in, and which   *)
(* failures are tried again.                                               *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Launches,          \* launch requests running at once
    MaxBoxes,          \* the org's live box limit
    MaxProbes,         \* credential probes before the wait gives up (3 minutes)
    MaxAttempts,       \* clone tries (CLONE_ATTEMPTS)
    MaxFaults,         \* transient clone failures (dropped connection, GitHub 5xx) per launch
    BadCredential,     \* launches whose box credential never works
    MissingBranch,     \* launches whose branch is not on origin
    StepFails,         \* launches whose project registration or thread start fails
    MaxRestarts,       \* server restarts
    MaxDeleteFaults,   \* failed `instabox rm` calls per box before instabox deletes it
    RetryDelete,       \* FALSE: a failed delete closes the row, so nothing tries again
    LoginShell,        \* FALSE: commands run in a non-login shell, without Secrets (Dec 10)
    WaitForCredential, \* FALSE: clone without waiting for the credential
    KeepStderr,        \* FALSE: the error drops git's exit code and stderr (Dec 11)
    Promised,          \* launches whose caller's message is modeled ({} keeps the other configs small)
    TellBeforeClose,   \* FALSE: the row is closed first, and only the running fiber tells (Dec 24)
    KeyedWake          \* FALSE: a message sent again is a second message

VARIABLES
    pc,          \* each launch's step
    box,         \* whether the launch's box exists on instabox
    credAt,      \* the launch's clock reading from which its credential works: the race
    clock,       \* each launch's own time, one tick per probe or clone try
    probes,      \* probes in the current wait
    attempts,    \* clone tries so far
    faults,      \* transient failures so far
    cloned,      \* the clone finished
    cloneBlind,  \* some clone started before its credential worked
    error,       \* the ledger's last_error kind, "none" until a failure
    explained,   \* that error carries the command's exit code and stderr
    restarts,
    deleteFaults, \* failed deletes of the launch's box so far
    closed,      \* the row has ended_at, or step running once ready: no sweep looks at it again
    told,        \* messages the caller got about how the launch ended (2 is too many)
    teller       \* the fiber that ended the launch still runs, so it can tell the caller

vars == <<pc, box, credAt, clock, probes, attempts, faults, cloned, cloneBlind, error,
          explained, restarts, deleteFaults, closed, told, teller>>
others == <<restarts, deleteFaults, closed, told, teller>>

Steps == {"new", "refused", "probing", "cloning", "registering", "launching", "ready",
          "failed", "orphan"}
Ended == {"ready", "failed", "refused"}
Errors == {"none", "credential", "branch", "transient", "auth", "step", "restart"}

Good == Launches \ (BadCredential \cup MissingBranch \cup StepFails)
MaxClock == MaxAttempts * (MaxProbes + 1)
LiveBoxes == {l \in Launches : box[l]}

\* Git on the box can sign in: the command sees the Secrets and the credential is ready.
CredentialWorks(l) == LoginShell /\ l \notin BadCredential /\ clock[l] >= credAt[l]

\* The row stays open until its caller is told.
TellsFirst(l) == l \in Promised /\ TellBeforeClose

TypeOK ==
    /\ pc \in [Launches -> Steps]
    /\ box \in [Launches -> BOOLEAN]
    /\ credAt \in [Launches -> 0..(MaxProbes - 1)]
    /\ clock \in [Launches -> 0..MaxClock]
    /\ probes \in [Launches -> 0..MaxProbes]
    /\ attempts \in [Launches -> 0..MaxAttempts]
    /\ faults \in [Launches -> 0..MaxFaults]
    /\ cloned \in [Launches -> BOOLEAN]
    /\ cloneBlind \in BOOLEAN
    /\ error \in [Launches -> Errors]
    /\ explained \in [Launches -> BOOLEAN]
    /\ restarts \in 0..MaxRestarts
    /\ deleteFaults \in [Launches -> 0..MaxDeleteFaults]
    /\ closed \in [Launches -> BOOLEAN]
    /\ told \in [Launches -> 0..2]
    /\ teller \in [Launches -> BOOLEAN]

Init ==
    /\ pc = [l \in Launches |-> "new"]
    /\ box = [l \in Launches |-> FALSE]
    \* Every order of box creation and credential readiness within the wait.
    /\ credAt \in [Launches -> 0..(MaxProbes - 1)]
    /\ clock = [l \in Launches |-> 0]
    /\ probes = [l \in Launches |-> 0]
    /\ attempts = [l \in Launches |-> 0]
    /\ faults = [l \in Launches |-> 0]
    /\ cloned = [l \in Launches |-> FALSE]
    /\ cloneBlind = FALSE
    /\ error = [l \in Launches |-> "none"]
    /\ explained = [l \in Launches |-> FALSE]
    /\ restarts = 0
    /\ deleteFaults = [l \in Launches |-> 0]
    /\ closed = [l \in Launches |-> FALSE]
    /\ told = [l \in Launches |-> 0]
    /\ teller = [l \in Launches |-> TRUE]

\* failOnError: the row is marked failed with its error; DeleteBox then removes the box.
Fail(l, kind) ==
    /\ pc' = [pc EXCEPT ![l] = "failed"]
    /\ error' = [error EXCEPT ![l] = kind]
    /\ explained' = [explained EXCEPT ![l] = KeepStderr]

\* Admission: one at a time, so two launches never take the last slot.
Create(l) ==
    /\ pc[l] = "new"
    /\ IF Cardinality(LiveBoxes) < MaxBoxes
         THEN /\ box' = [box EXCEPT ![l] = TRUE]
              /\ pc' = [pc EXCEPT ![l] = "probing"]
         ELSE /\ pc' = [pc EXCEPT ![l] = "refused"]
              /\ UNCHANGED box
    /\ UNCHANGED <<credAt, clock, probes, attempts, faults, cloned, cloneBlind, error,
                   explained, others>>

\* `git ls-remote` with the box's credential, polled until it answers or the wait ends.
Probe(l) ==
    /\ pc[l] = "probing"
    /\ IF ~WaitForCredential \/ CredentialWorks(l)
         THEN /\ pc' = [pc EXCEPT ![l] = "cloning"]
              /\ UNCHANGED <<clock, probes, error, explained>>
         ELSE IF probes[l] + 1 >= MaxProbes
           THEN /\ Fail(l, "credential")
                /\ UNCHANGED <<clock, probes>>
           ELSE /\ probes' = [probes EXCEPT ![l] = @ + 1]
                /\ clock' = [clock EXCEPT ![l] = @ + 1]
                /\ UNCHANGED <<pc, error, explained>>
    /\ UNCHANGED <<box, credAt, attempts, faults, cloned, cloneBlind, others>>

\* After a failed try: another try, which waits for the credential again, or the end.
Retry(l, kind, final) ==
    IF final \/ attempts[l] + 1 >= MaxAttempts
      THEN Fail(l, kind)
      ELSE /\ pc' = [pc EXCEPT ![l] = "probing"]
           /\ UNCHANGED <<error, explained>>

Clone(l) ==
    /\ pc[l] = "cloning"
    /\ cloneBlind' = (cloneBlind \/ ~CredentialWorks(l))
    /\ attempts' = [attempts EXCEPT ![l] = @ + 1]
    /\ clock' = [clock EXCEPT ![l] = IF @ < MaxClock THEN @ + 1 ELSE @]
    /\ probes' = [probes EXCEPT ![l] = 0]
    /\ \/ /\ ~CredentialWorks(l)
          /\ Retry(l, "auth", FALSE)
          /\ UNCHANGED <<faults, cloned>>
       \/ /\ CredentialWorks(l)
          /\ l \in MissingBranch
          /\ Retry(l, "branch", TRUE)
          /\ UNCHANGED <<faults, cloned>>
       \/ /\ CredentialWorks(l)
          /\ faults[l] < MaxFaults
          /\ faults' = [faults EXCEPT ![l] = @ + 1]
          /\ Retry(l, "transient", FALSE)
          /\ UNCHANGED cloned
       \/ /\ CredentialWorks(l)
          /\ l \notin MissingBranch
          \* The network may still fail it while faults remain; once they are spent it works.
          /\ cloned' = [cloned EXCEPT ![l] = TRUE]
          /\ pc' = [pc EXCEPT ![l] = "registering"]
          /\ UNCHANGED <<faults, error, explained>>
    /\ UNCHANGED <<box, credAt, others>>

\* Registers the clone as the box's project, then starts the thread there.
Register(l) ==
    /\ pc[l] = "registering"
    /\ IF l \in StepFails
         THEN /\ pc' = [pc EXCEPT ![l] = "failed"]
              /\ error' = [error EXCEPT ![l] = "step"]
              \* A register or launch error is the tool's own message, kept as it is.
              /\ explained' = [explained EXCEPT ![l] = TRUE]
         ELSE /\ pc' = [pc EXCEPT ![l] = "launching"]
              /\ UNCHANGED <<error, explained>>
    /\ UNCHANGED <<box, credAt, clock, probes, attempts, faults, cloned, cloneBlind, others>>

Launch(l) ==
    /\ pc[l] = "launching"
    /\ pc' = [pc EXCEPT ![l] = "ready"]
    /\ closed' = [closed EXCEPT ![l] = ~TellsFirst(l)]
    /\ UNCHANGED <<box, credAt, clock, probes, attempts, faults, cloned, cloneBlind, error,
                   explained, restarts, deleteFaults, told, teller>>

\* cleanUp: `instabox rm`. It can fail; the row then stays open and the sweep tries again
\* (RetryDelete), until instabox deletes the box (after MaxDeleteFaults failures here).
DeleteBox(l) ==
    /\ pc[l] = "failed"
    /\ box[l]
    /\ ~closed[l]
    /\ \/ /\ deleteFaults[l] < MaxDeleteFaults
          /\ deleteFaults' = [deleteFaults EXCEPT ![l] = @ + 1]
          /\ closed' = [closed EXCEPT ![l] = ~RetryDelete]
          /\ UNCHANGED box
       \/ /\ box' = [box EXCEPT ![l] = FALSE]
          /\ closed' = [closed EXCEPT ![l] = ~TellsFirst(l)]
          /\ UNCHANGED deleteFaults
    /\ UNCHANGED <<pc, credAt, clock, probes, attempts, faults, cloned, cloneBlind, error,
                   explained, restarts, told, teller>>

\* wake: accepted by the caller's thread, which keeps one message per key. A failure is told once
\* its cleanup was tried. An open row is told by whoever finds it, a closed one only by its fiber.
Tell(l) ==
    /\ l \in Promised
    /\ pc[l] \in {"ready", "failed"}
    /\ pc[l] = "failed" => ~box[l] \/ deleteFaults[l] > 0
    /\ IF TellBeforeClose THEN ~closed[l] ELSE teller[l] /\ told[l] = 0
    /\ told' = [told EXCEPT ![l] = IF KeyedWake \/ @ = 2 THEN IF @ = 0 THEN 1 ELSE @ ELSE @ + 1]
    /\ UNCHANGED <<pc, box, credAt, clock, probes, attempts, faults, cloned, cloneBlind, error,
                   explained, restarts, deleteFaults, closed, teller>>

\* The write after the wake: `ended_at` once the box is gone, or step running.
Close(l) ==
    /\ TellsFirst(l)
    /\ pc[l] = "ready" \/ (pc[l] = "failed" /\ ~box[l])
    /\ told[l] > 0
    /\ ~closed[l]
    /\ closed' = [closed EXCEPT ![l] = TRUE]
    /\ UNCHANGED <<pc, box, credAt, clock, probes, attempts, faults, cloned, cloneBlind, error,
                   explained, restarts, deleteFaults, told, teller>>

\* A restart interrupts every launch in flight; its row stays `creating`. It also ends the fiber
\* of a launch that ended, wherever it stood between its writes, its cleanup and its wake.
Restart ==
    /\ restarts < MaxRestarts
    /\ restarts' = restarts + 1
    /\ pc' = [l \in Launches |->
                IF pc[l] \in {"probing", "cloning", "registering", "launching"}
                  THEN "orphan" ELSE pc[l]]
    \* Kept only where the row alone does not decide who is told.
    /\ teller' = [l \in Launches |->
                    IF l \in Promised /\ ~TellBeforeClose THEN pc[l] = "new" ELSE teller[l]]
    /\ UNCHANGED <<box, credAt, clock, probes, attempts, faults, cloned, cloneBlind, error,
                   explained, deleteFaults, closed, told>>

\* The start sweep fails a row a restart left `creating`, and says so; DeleteBox follows.
Sweep(l) ==
    /\ pc[l] = "orphan"
    /\ pc' = [pc EXCEPT ![l] = "failed"]
    /\ error' = [error EXCEPT ![l] = "restart"]
    /\ explained' = [explained EXCEPT ![l] = TRUE]
    /\ teller' = [teller EXCEPT ![l] = TRUE]
    /\ UNCHANGED <<box, credAt, clock, probes, attempts, faults, cloned, cloneBlind, restarts,
                   deleteFaults, closed, told>>

Step(l) == Create(l) \/ Probe(l) \/ Clone(l) \/ Register(l) \/ Launch(l) \/ DeleteBox(l)
           \/ Sweep(l) \/ Tell(l) \/ Close(l)

Next == Restart \/ \E l \in Launches : Step(l)

Spec == Init /\ [][Next]_vars /\ \A l \in Launches : WF_vars(Step(l))

-----------------------------------------------------------------------------
(* Safety *)

\* No clone starts before git on the box can sign in.
NeverCloneBeforeCredential == ~cloneBlind

\* A refused launch never made a box, and a failed launch's box is gone or still has an open
\* row, so the sweep tries its delete again.
NoBoxLeftOnFailure ==
    \A l \in Launches : /\ pc[l] = "refused" => ~box[l]
                       /\ pc[l] = "failed" /\ box[l] => ~closed[l]

\* Success is never reported without a finished clone.
NoSuccessWithoutClone == \A l \in Launches : pc[l] \in {"registering", "launching", "ready"}
                                               => cloned[l]

\* A failure names its cause and keeps the command's exit code and stderr.
FailureExplained == \A l \in Launches : pc[l] = "failed" => error[l] # "none" /\ explained[l]

WithinBoxLimit == Cardinality(LiveBoxes) <= MaxBoxes

\* The caller never hears twice how one launch ended.
ToldAtMostOnce == \A l \in Launches : told[l] <= 1

(* Liveness *)

\* A failed launch's box is deleted in the end, given instabox deletes after a few failures.
FailedBoxesDeleted == \A l \in Launches : (pc[l] = "failed") ~> ~box[l]

\* The caller hears how each launch it was promised a message for ended, wherever a restart falls.
Told == \A l \in Promised : <>(told[l] > 0 \/ pc[l] = "refused")

\* Every launch ends: ready, refused at the limit, or failed with its box deleted.
Terminates == \A l \in Launches : <>(pc[l] \in Ended)

\* A launch with a working credential and branch, whose network fails less often than it
\* tries, ends ready unless the box limit refused it or a restart cut it short.
GoodLaunchSucceeds ==
    \A l \in Good : <>(pc[l] \in {"ready", "refused"} \/ error[l] = "restart")

\* Any other launch ends ready, refused, or failed with git's real error.
EndsWithRealError ==
    \A l \in Launches : <>(pc[l] \in {"ready", "refused"} \/ (pc[l] = "failed" /\ explained[l]))
=============================================================================
