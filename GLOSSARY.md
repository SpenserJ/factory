# Workflows Software Factory

The factory drives agent Sessions through repeatable Pipelines for the user's development and Peer review work, using the Suite for Tasks, Workspaces, and Workflows. Suite terms (Task, Workspace, Workflow, Run, Peer review, Brief) keep the meaning they have in the Suite's `CONTEXT.md`.

## Language

**Pipeline**:
A configured, ordered chain of Steps that carries one Task to a finished outcome, such as a merged PR or a posted Peer review.
_Avoid_: workflow (a Suite Workflow sets up one Task's Workspace), flow

**Step**:
One unit of a Pipeline: one skill invocation in one Session.
_Avoid_: stage, phase, job

**Handoff**:
A Step's closing record of its outcome, what it produced, and the decisions it made and why, read by later Steps of the same Task.
_Avoid_: notes, summary, handover

**Session**:
One agent conversation the factory starts and watches.
_Avoid_: chat, run (a Run is one Suite Workflow invocation)

**Gate**:
A point between Steps where a Pipeline cannot continue until the human decides, such as approving a post or merging.
_Avoid_: checkpoint, approval, wait

**Wait**:
A point between Steps where a Pipeline pauses until an outside condition holds, such as a wayfinder map having no open tickets.
_Avoid_: gate, hold

**Question**:
A Session waiting mid-Step for the human's answer, such as a grilling question.
_Avoid_: prompt, gate, notification
