# The factory owns Tasks and uses only the Suite's `workspaces`

The factory began as a layer over the Suite, but its own decisions replaced nearly everything `workflows` and `tasks` do: Pipelines are self-contained factory config, `factory queue` does its own prompting and matching, the daemon starts Sessions, and run records live in the factory. So the factory owns Tasks, Runs, and the Brief, and from the Suite uses only `workspaces`, whose multi-repo Workspace a Step can add repos to is a hard requirement and costly to rebuild. Reusing `workflows` would have meant generating Suite config so another tool could recompute what the factory already knows, and reusing `tasks` would have needed a `tasks create` the Suite lacks. Factory Workspaces live in the factory's own Workspaces folder, and the factory deletes only Workspaces it created there; an Adopted Workspace is never deleted. After v1 the factory is expected to absorb `workspaces` so it can own `AGENTS.md` and expose Workspace operations through a factory MCP server ([What the factory needs from the Suite](https://github.com/SpenserJ/workflows-software-factory/issues/15)).

## Consequences

- Factory Tasks do not appear in `tasks list`, and `tasks prune` does not clean up factory Workspaces; the factory's interface is the one screen for factory work.
- Until the Suite can override its Workspaces folder per call, the factory cannot create Workspaces outside the Suite's configured folder.
