# Workflows Software Factory

The factory drives agent Sessions through repeatable Pipelines for the user's development and Peer review work, in multi-repo Workspaces it creates with the Suite's `workspaces`. Workspace and Peer review keep the meaning they have in the Suite's `CONTEXT.md`; every other term here is the factory's own, even where the Suite uses the same word.

## Language

**Task**:
One piece of the user's work the factory carries through Pipelines, identified by a Pipeline and its key, such as an issue to implement or a PR to review. Has at most one Run in progress.
_Avoid_: job, ticket, Suite Task (the factory does not use the Suite's `tasks`)

**Source**:
An issue or PR that identifies a Task's work or provides context for it. Its own description is distinct from the Task's Brief.

**Produced PR**:
The PR a Run delivers for its implementation issue.
_Avoid_: Task PR

**Related PR**:
A PR supplied for context, distinct from the Review target and the Produced PR.

**Decision**:
A child issue that asks one planning question about a Map.

**Map**:
The parent issue that describes a plan and records the resolutions of its Decisions.

**Review target**:
The PR identified by a Task's key for Peer review. Other PRs may provide context without being the Review target.

**Pipeline**:
A configured definition that carries one Task to a finished outcome, such as a merged PR or a posted Peer review: the input it is queued with, the Workspace and Brief its Task starts with, and its ordered chain of Steps, Gates, and Waits.
_Avoid_: workflow (a Suite Workflow; the factory does not use them), flow

**Run**:
One pass of a Task through a Pipeline, from kickoff until it succeeds, is cancelled or archived, or is superseded by a newer Run. Skipping or revisiting Steps keeps the same Run and Workspace and does not undo work.
_Avoid_: execution, job, Suite Run (one Suite Workflow invocation)

**Brief**:
The goal and context a Pipeline gives its Task, read by every Step; never the procedure.
_Avoid_: prompt (a Step's prompt scopes one Step), instructions

**Adopted Workspace**:
A Workspace the human made outside the factory that a Task runs in. The factory never deletes it.
_Avoid_: imported workspace, external workspace

**Step**:
One unit of a Pipeline: one skill invocation in one Session.
_Avoid_: stage, phase, job

**Handoff**:
A Step's closing record of its outcome, what it produced, and the decisions it made and why. A skipped Step has no Handoff; revisiting a Step makes its previous Handoff and those of later Steps historical rather than current.
_Avoid_: notes, summary, handover

**Review round**:
The independent reviews of one revision that together determine whether the Run can advance or must return for changes.

**Clearance**:
One reviewer's conclusion that no required changes remain for a particular revision and set of review inputs. Advisory findings do not prevent clearance.

**Session**:
One agent conversation the factory starts and watches.
_Avoid_: chat, run (a Run is a Task's pass through a Pipeline)

**Gate**:
A point between Steps where a Pipeline cannot continue until the human decides, such as approving a post or merging.
_Avoid_: checkpoint, approval, wait

**Posting Gate**:
A Gate where the human decides which proposed posts to publish, if any. Skipping all posts lets the Pipeline continue without publishing.
_Avoid_: merge Gate, Question

**Own-PR Gate**:
A Posting Gate for reviewed pushes and the Produced PR. Every-time approval covers one changed publication; first-time approval also covers later reviewed changes to the same PR in the same Run once publication is confirmed.

**Wait**:
A point in a Pipeline where progress pauses for an outside condition, such as a PR merging or becoming ready for a merge Gate. A human bypass applies only to the current visit and does not mean the condition was met.
_Avoid_: gate, hold

**Reaction**:
The configured response to an event during a Wait. A dedicated Step returns to the Wait, while a routed event can revisit an earlier Step directly or through triage and then proceed in normal Pipeline order.
_Avoid_: Trigger

**Triage Step**:
A Step that decides whether a Wait event warrants a return to a declared earlier Step or can be handled without a return.

**Disposition**:
The recorded result of handling a batch of Wait events, such as requesting a rerun or discarding obsolete failures.

**Trigger**:
A standing rule that can initiate zero or more Tasks outside a Pipeline, for example when a Run succeeds or a scheduled time arrives.
_Avoid_: Wait, reaction

**Activation**:
One occurrence of a Trigger. An Activation can wait for one eligible item or take up to a limit or all eligible items available now.
_Avoid_: Run

**Activation item**:
One selection from a Pool that counts toward the Activation's limit even if it needs a retry or is skipped.
_Avoid_: slot

**Pool**:
A source of eligible work for a Trigger, such as unblocked issues to implement or open PRs awaiting Peer review. The Pool determines whether selection requires a Claim.
_Avoid_: queue

**Claim**:
An explicit reservation of work for a Task, such as assigning an implementation issue to yourself. Selecting a PR for Peer review does not require a Claim.
_Avoid_: lock

**Question**:
A Session waiting mid-Step for the human's answer, such as a grilling question.
_Avoid_: prompt, gate, notification
