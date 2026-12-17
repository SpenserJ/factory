# factory

The factory owns its Tasks and uses the [Suite](https://github.com/SpenserJ/workflows) only for Workspaces. Run one Copilot Step in an existing Workspace or pause a request for later.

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
pnpm factory start <id> --workspace /path/to/workspace
pnpm factory show <id>
pnpm factory stop
```

Use `pnpm factory queue dev 'workflows#9' --workspace /path/to/workspace` to start immediately. A paused request can also save `--workspace` for Start. In the browser, enter or edit the absolute Workspace path and select Start to watch output and read the Handoff. Setup errors leave paused requests available for another attempt. `remove <id>` or Remove releases a paused key.

Only start trusted Workspaces. The daemon launches a signed-in `copilot --acp --stdio` at the Workspace root with Copilot's defaults and grants tool requests automatically. The contract instructs Copilot not to post or merge, but does not enforce this. The starting SHA comes from the first declared `owner/repo` directory or the Git root itself if that directory is absent. The factory writes the Brief, contract and Step output under `.factory/<id>/` in the Workspace and stores Run records and ACP logs under `runs/` in daemon state. It never deletes the Workspace.

Use `pnpm factory serve` for foreground operation. Otherwise the CLI starts the daemon on demand. `open --print` prints a single-use login URL valid for 60 seconds instead of launching the browser. Reopen after restart. `list` prints paused requests and Runs as JSON. `show <id>` includes current output. Stopping the daemon interrupts running Steps.

## Configuration

Kickoff currently supports one `step` using Copilot's default model. Other Pipeline shapes can be paused.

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
