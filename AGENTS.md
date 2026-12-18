# AGENTS.md

Guidance for agents working on `SpenserJ/factory`. See `README.md` for what the factory is, and `GLOSSARY.md` before naming things.

## Agent skills

### Feature PRs

Lead the PR description with what changes for the user and why it helps. Before the demos, show how to use the feature and what result to expect. For new configuration options, include a minimal working example in the description, name the file and where the settings belong, explain defaults and what happens if omitted, and show how to verify the result.

Before opening or updating a feature PR here, follow [PR demos](docs/agents/pr-demos.md) to capture and attach feature-specific screenshots and videos. Use `pnpm dev` for manual previews and `pnpm dev stop` to stop only that checkout's daemon. Reserve `pnpm factory` and `pnpm build` for the active instance.

### Issue tracker

GitHub issues and issue artifacts on `SpenserJ/factory`, through the `gh` CLI. See `docs/agents/issue-tracker.md`, and read its **Issue artifacts** section before creating an HTML artifact: scripts need a workaround there.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
