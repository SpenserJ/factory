# Workflows Software Factory

The factory drives agent Sessions through repeatable Pipelines for the user's development and Peer review work, using the Suite for Tasks, Workspaces, and Workflows. Suite terms (Task, Workspace, Workflow, Run, Peer review, Brief) keep the meaning they have in the Suite's `CONTEXT.md`.

## Language

**Pipeline**:
A configured, ordered chain of Steps that carries one Task to a finished outcome, such as a merged PR or a posted Peer review.
_Avoid_: workflow (a Suite Workflow sets up one Task's Workspace), flow

**Step**:
One unit of a Pipeline, usually one skill invocation in a Session.
_Avoid_: stage, phase, job

**Session**:
One agent conversation the factory starts and watches.
_Avoid_: chat, run (a Run is one Suite Workflow invocation)

**Gate**:
A point between Steps where a Pipeline cannot continue until the human decides, such as approving a post or merging.
_Avoid_: checkpoint, approval

**Question**:
A Session waiting mid-Step for the human's answer, such as a grilling question.
_Avoid_: prompt, gate, notification
