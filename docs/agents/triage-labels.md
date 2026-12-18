# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Executable leaf issue for an AFK agent   |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

## Specs and implementation tickets

`spec` identifies a planning document outside the five triage roles. These repository rules override skill defaults:

- `/to-spec`: publish with `spec` instead of `ready-for-agent`, even before the first child exists. Keep `spec` after splitting.
- `/to-tickets`: apply `ready-for-agent` to executable implementation tickets, including blocked ones. Use native GitHub dependencies to control when work can start. A ticket can be a sub-issue and still be a leaf.
- Triage: standalone executable issues also qualify. Remove `ready-for-agent` when an issue becomes a parent, even if all its children are closed. Wayfinder maps and decisions keep only their `wayfinder:` labels.

Before handing off, verify that no open `ready-for-agent` issue has `spec` or any sub-issues. GitHub tracks children separately from blockers, so zero open blockers alone does not establish eligibility.
