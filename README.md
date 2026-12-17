# factory

The factory owns its Tasks and uses the [Suite](https://github.com/SpenserJ/workflows) only for Workspaces. This first slice reserves a Task without creating a Run, Workspace or Session. Kickoff is not available yet.

## Try it

Use Node 24 LTS and pnpm 10. Run `pnpm install` and `pnpm build` from this directory. Create `$XDG_CONFIG_HOME/factory/config.json`, defaulting to `~/.config/factory/config.json` when `XDG_CONFIG_HOME` is unset, empty or relative.

Daemon state stays in `~/.factory`. For an isolated setup, `FACTORY_HOME` overrides both locations: the factory reads `$FACTORY_HOME/config.json` and stores state alongside it.

```json
{
  "defaultOwner": "SpenserJ",
  "pipelines": {
    "dev": {
      "params": { "issue": { "type": "work-item" } },
      "key": ["issue"],
      "repos": ["SpenserJ/workflows"],
      "brief": "Resolve {{.issue}}",
      "items": [
        { "kind": "wait", "condition": "issue-unblocked" },
        { "kind": "step", "name": "implement", "prompt": "/implement" }
      ]
    }
  }
}
```

```sh
pnpm factory queue --paused dev 'workflows#9'
pnpm factory open
pnpm factory list
pnpm factory remove <id>
pnpm factory stop
```

Use `pnpm factory serve` for foreground operation. Otherwise the CLI starts the daemon on demand. `open --print` prints a single-use login URL valid for 60 seconds instead of launching the browser. Reopen after restart. `list` prints JSON including request IDs. Removing a request in either client releases its key.

## Configuration

Pipelines are flat. Give parameters in declaration order. They are required unless `required: false`; pass `""` to skip an optional positional. Only a terminal prompts for missing required values. `key` defaults to the required names. At least one key value is required. Identity is the Pipeline plus the named key values, not all inputs.

- `work-item`: Jira key or browse URL, GitHub issue URL or `owner/repo#N`. `defaultOwner` permits `repo#N`.
- `pr`: GitHub pull request URL. `url`: HTTP or HTTPS URL.
- `repo` and `project`: GitHub HTTPS or SSH URL, `owner/repo` or a name under `defaultOwner` (the starting repo for a Project). `string`: nonblank text.

Use `{{.name}}` for params and Pipeline `vars`, and `{{template "name" .}}` for shared top-level `snippets`. Repos are strings. A Pipeline declares a goal in `brief` and an ordered `items` list:

- `step`: unique `name`, `prompt`, optional `model` and `skipHandoffs` naming earlier Steps.
- `parallel`: `steps` containing two or more Steps.
- `gate`: `name`, optional `action` of `merge`.
- `wait`: `condition` of `map-clear`, `issue-unblocked`, `ci-passing` or `ready-to-merge`. PR conditions accept a `pr` reference. Optional `reactions` each declare an `event` (`ci-failed` or `review-feedback`), a `step` and optional nonnegative integer `debounce` in seconds.

Run `pnpm check` for types and `pnpm test` for the CLI, API and browser suite. Install Chromium with `pnpm exec playwright install chromium` or set `CHROME_CHANNEL=chrome` to use installed Chrome.
