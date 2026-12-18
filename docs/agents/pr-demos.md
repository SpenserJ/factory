# PR demos

1. Adapt the scenarios in `test/demo.ts` to the feature. Show the main interaction and a second meaningful path such as recovery or an alternate choice. Use `await click(locator)` from `record` instead of `locator.click()` so viewers can follow the highlighted cursor and see the press. Wait for visible results, then use `shot` at the starting point, key decision and outcome. For a CLI or daemon feature, show the observable effect on Tasks or Runs.
2. Run `pnpm demo` (see [setup](../../README.md#preview-a-branch)). Inspect the new `pr-media/demo-*` directory it prints. Watch both clips and check the screenshots for readability, synthetic data only and no private paths or login URLs. Recapture after relevant changes. Never record the active dashboard.
3. When authorized to publish the PR, include at least two distinct screenshots with descriptive alt text and two short videos in the description. Use `gh` 2.99+ with one `--attach` per file on `gh pr create` or `gh pr edit`. For example, append to an existing PR using the actual directory, filenames and PR URL:

   ```sh
   gh pr edit "$PR_URL" --repo SpenserJ/factory \
     --attach "$dir/isolation-preview.png#Development dashboard with its own paused Task" \
     --attach "$dir/retry-done.png#Successful retry with earlier attempt" \
     --attach "$dir/isolation.webm" --attach "$dir/retry.webm"
   ```

4. Read back `gh pr view "$PR_URL" --json body -q .body`. Verify each new attachment has a GitHub asset URL, each video URL stands alone in its own paragraph and no local paths remain. Preserve unrelated text when replacing stale demos. On partial failure retry only missing files. If publishing is blocked, report the local directory and blocker instead of claiming the PR has media.
