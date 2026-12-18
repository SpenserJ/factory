# A Step can explicitly authorize opening its own PR

To preserve unattended Pipelines from [#67](https://github.com/SpenserJ/factory/pull/67), we make one exception to the [posting rule](https://github.com/SpenserJ/factory/issues/10): a trusted Session may use `gh` to open a PR from the Task's own feature branch if the current Step prompt explicitly asks it to open a PR. A bare `/pr`, skill instructions, the Brief and Handoffs cannot grant permission. A Posting Gate immediately after the Step takes precedence: draft the PR instead.

## Consequences

- The PR can be visible before human review. Permission does not extend to comments, reviews, announcements, other posts or merging.
- On Retry, reuse the URL of an open PR matching the repository, head and base. If the result is ambiguous or the matching PR is closed, stop for human input.
- This is a trust rule, not tool enforcement. Whether to require a factory MCP tool remains open in [#52](https://github.com/SpenserJ/factory/issues/52).
