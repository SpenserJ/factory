# Naming and organizing code

In review, ask where a contributor would look for the next change and what else they would need to read. These are judgment calls, not CI checks or file size limits.

- **Name the work.** Use the [glossary](../GLOSSARY.md) and the surrounding domain. `wayfinderPipelines` tells a reader which definitions to expect; `getDefaults` does not.
- **Split by what changes together.** Extract a responsibility when it can change independently behind a small interface. Keep related details together if a reader would always open both files to understand one change.
- **Start with the owner.** Put command handling in `cli/`, Run execution in `daemon/`, and dashboard behavior in `web/`. Put contracts and logic used across those boundaries in `shared/`.
- **Follow nearby tests.** Vitest runs `test/*.test.ts` for integration scenarios (including `test/browser*.test.ts` for browser tests) and `*.spec.ts` or `*.spec.tsx` for focused checks. Use `test/demos/` for opt-in [recorded PR demos](agents/pr-demos.md).
- **Keep helpers private.** Start in the file that uses them. If a sibling needs a helper, import it directly within the package. Expand the package interface only when another package needs that capability. Test through the existing caller when possible.

## Example: changing Wayfinder

To change how `chart` and `ticket` propose children, edit the shared wording in [shared/wayfinder.ts](../shared/wayfinder.ts). Both Pipelines use it. The same file shows where the optional `split` Step and its Gate follow the `map-clear` Wait when `dev` exists. Moving each prompt or Gate into its own file would make the sequence harder to follow.

If you change the Draft format rather than just the wording, keep planning IDs and targets in sync with `validatePlanning` and `childTickets` in [daemon/wayfinder.ts](../daemon/wayfinder.ts), and split fields with `splitBatch` in [daemon/split.ts](../daemon/split.ts).

Changing how **all** Pipelines validate parameters or resolve requests belongs in [shared/pipelines.ts](../shared/pipelines.ts). It parses the built-ins with the same schema as user definitions. [Wayfinder scenarios](../test/wayfinder.test.ts) exercise `parseConfig` and `resolveRequest` without exposing the definition builder to other packages.
