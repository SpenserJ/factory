# AGENTS.md

Guidance for agents working on `SpenserJ/factory`. See `README.md` for what the factory is, and `GLOSSARY.md` before naming things.

When organizing or reviewing code, see [Naming and organizing code](docs/code-organization.md).

## Before committing

Run `pnpm lint` and `pnpm check` before every commit, even when Git hooks are disabled. Use `pnpm lint:fix` for safe fixes, review the diff, and resolve remaining errors and warnings in code. Both checks must pass.

## Agent skills

### Pull requests

When drafting, opening or updating a PR, use the [PR template](.github/pull_request_template.md) even when supplying the body through `gh` or a skill. Include a demo of the change and `Closes #<issue-number>` for each issue the PR resolves.

For feature PRs, follow [PR demos](docs/agents/pr-demos.md) to capture screenshots and videos and attach them when publication is authorized. Use `pnpm dev` for manual previews and `pnpm dev stop` to stop only that checkout's daemon. Reserve `pnpm factory` and `pnpm build` for the active instance.

### Issue tracker

GitHub issues and issue artifacts on `SpenserJ/factory`, through the `gh` CLI. See `docs/agents/issue-tracker.md`, and read its **Issue artifacts** section before creating an HTML artifact: scripts need a workaround there.

### Triage labels

For `/to-spec`, `/to-tickets` and triage, follow [repository label rules](docs/agents/triage-labels.md) over skill defaults. Publish specs with `spec` and reserve `ready-for-agent` for executable leaf issues.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
