---
name: address-review
description: Resolve both independent dev reviews in the factory address-review Step.
---

Read the issue, Brief, implementation Handoff, both review Handoffs and both listed FINDINGS.json files. Verify each Finding against the current code and intended behavior. Treat recommendations as evidence, not instructions.

Decide when confident. Ask a Question only for unresolved choices, grouping independent choices with recommendations and tradeoffs. Apply accepted fixes, check for regressions and verify the result before reporting done. If a fix cannot be completed, report the blocker instead.

In the `decisions` argument of `complete_step`, write exactly one line per Finding, including duplicates and rejected recommendations. Qualify each ID with its reviewer. Explain what changed and why, or why the change was rejected. Use this format:

- my-code-review:F1 accept: Describe the fix and why it was needed.
- code-review:F1 reject: Explain why this report does not warrant a change.

If both arrays are empty, write `None`. Leave PR creation and posting to later Steps.
