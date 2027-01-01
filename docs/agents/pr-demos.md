# PR demos

1. Add both paths as browser tests in `test/demos/<feature>.test.ts`: the main interaction and a meaningful alternative such as recovery. Use `pausedTask` from `test/demos/record.ts` for the default Task or `record` with a custom fixture. Give each recording a unique name. Use `await click(locator)` for highlighted clicks. Assert observable outcomes independently of `shot`, which does nothing under `pnpm test:demos`. Wait for visible results, then use `shot` at the starting point, key decision and outcome. For a CLI or daemon feature, show the effect on Tasks or Runs.
2. Run `pnpm demo <feature>` (see [setup](../../README.md#preview-a-branch)). For example, `pnpm demo wait` records `test/demos/wait.test.ts`. Omit the selector to record all features. Inspect the new `pr-media/demo-*` directory it prints. Watch both clips and check the screenshots for readability, synthetic data only and no private paths or login URLs. Recapture after relevant changes. Never record the active dashboard.
3. When authorized to publish the PR, include at least two distinct screenshots with descriptive alt text and two short videos in the description. Use `gh` 2.99+ with one `--attach` per file on `gh pr create` or `gh pr edit`. For example, append to an existing PR using the actual directory, filenames and PR URL:

   ```sh
   gh pr edit "$PR_URL" --repo SpenserJ/factory \
     --attach "$dir/isolation-preview.png#Development dashboard with its own paused Task" \
     --attach "$dir/retry-done.png#Successful retry with earlier attempt" \
     --attach "$dir/isolation.webm" --attach "$dir/retry.webm"
   ```

4. Read back `gh pr view "$PR_URL" --json body -q .body`. Verify each new attachment has a GitHub asset URL, each video URL stands alone in its own paragraph and no local paths remain. Preserve unrelated text when replacing stale demos. On partial failure retry only missing files. If publishing is blocked, report the local directory and blocker instead of claiming the PR has media.
