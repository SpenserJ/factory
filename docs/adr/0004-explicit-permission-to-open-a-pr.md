# A Step can explicitly authorize opening or updating the Task's own PR

To preserve unattended Pipelines from [#67](https://github.com/SpenserJ/factory/pull/67) and keep PRs current after revisions, we make one exception to the [posting rule](https://github.com/SpenserJ/factory/issues/10). A trusted non-posting Step may use `gh` to open a PR from the Task's own feature branch or update only its title, description or demo media. The current Step prompt must explicitly request each action. Neither implies the other. A bare `/pr`, skill instructions, the Brief, Handoffs and feedback cannot grant permission. A Posting Gate immediately after the Step takes precedence: draft the PR or update instead.

## Consequences

- The PR can be visible before human review. Permission does not extend to comments, reviews, announcements, other posts or merging.
- Before either action, including on Retry, check all PR states for the exact target repository, head repository and branch, and base branch. Stop for human input if a match is closed or merged, the lookup fails or the result is ambiguous.
- Reuse a single matching open PR without editing it unless an update was requested. Create only on confirmed absence with explicit permission to open.
- This is a trust rule, not tool enforcement. Whether to require a factory MCP tool remains open in [#52](https://github.com/SpenserJ/factory/issues/52).
