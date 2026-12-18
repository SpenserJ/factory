# Workflows Software Factory

The factory drives agent Sessions through repeatable Pipelines for the user's development and Peer review work, in multi-repo Workspaces it creates with the Suite's `workspaces`. Workspace and Peer review keep the meaning they have in the Suite's `CONTEXT.md`; every other term here is the factory's own, even where the Suite uses the same word.

## Language

**Task**:
One piece of the user's work the factory carries through Pipelines, identified by a Pipeline and its key, such as an issue to implement or a PR to review. Has at most one Run in progress.
_Avoid_: job, ticket, Suite Task (the factory does not use the Suite's `tasks`)

**Review target**:
The PR identified by a Task's key for Peer review. Other PRs may provide context without being the Review target.

**Pipeline**:
A configured definition that carries one Task to a finished outcome, such as a merged PR or a posted Peer review: the input it is queued with, the Workspace and Brief its Task starts with, and its ordered chain of Steps, Gates, and Waits.
_Avoid_: workflow (a Suite Workflow; the factory does not use them), flow

**Run**:
One pass of a Task through a Pipeline, from kickoff until it finishes, fails, or is archived.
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
A Step's closing record of its outcome, what it produced, and the decisions it made and why, read by later Steps of the same Task.
_Avoid_: notes, summary, handover

**Session**:
One agent conversation the factory starts and watches.
_Avoid_: chat, run (a Run is a Task's pass through a Pipeline)

**Gate**:
A point between Steps where a Pipeline cannot continue until the human decides, such as approving a post or merging.
_Avoid_: checkpoint, approval, wait

**Wait**:
A point between Steps where a Pipeline pauses until an outside condition holds, such as a wayfinder map having no open tickets.
_Avoid_: gate, hold

**Question**:
A Session waiting mid-Step for the human's answer, such as a grilling question.
_Avoid_: prompt, gate, notification
