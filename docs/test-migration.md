# Full-suite migration results (#119, December 2026)

Neither soft target was met. The local median rose from **26.27s to 132.28s** (target under 30s). Hosted Tests took **133s at #102 and 199s at #166** (target under 60s). Only one hosted run is available per endpoint, so there is no hosted median per revision. The suite grew from 110 to 275 cases and the runner image changed. These timings cannot isolate the effect of the migration.

**The `node:test` phase dominates elapsed time.** It took 123.00s of 132.28s locally and 177.92s of 199s on #166, versus 7.51s and 10.10s for Vitest. The two longest hosted cases, CLI first-open and preview isolation, took 7.19s and 4.95s. Together they account for only 3.9% of the 312.28s summed across 205 cases, not 3.9% of wall time because cases overlap. Profile startup, waits and teardown across the process suite next. These measurements do not identify which accounts for the slowdown.

## Local measurements

Timed `/usr/bin/time -p pnpm test` from each checkout, including the test UI build. Same macOS arm64 M4 Pro (14 logical CPUs), Node 24.13.0, pnpm 10.28.2, Playwright 1.66.0, installed Chrome 159.0.8154.108 (`CHROME_CHANNEL=chrome`). Frozen installs outside the timer, default concurrency (`TEST_CONCURRENCY` unset), no simultaneous benchmarks. Each checkout ran the full suite before measurement and reused its own warm `node_modules/.cache/node` compile cache. Vitest 4.1.12 ran with default workers on the final revision.

| Revision | First three passing runs (seconds) | Median |
| --- | --- | ---: |
| #102 `ab6baa27ac6416b0601f95efc5f63151cc4a0f80` | 29.27, 26.27, 24.94 | 26.27 |
| After #115 to #118, `b469c6a554d6993aeb1616899301d1300330342d` | 138.09, 132.28, 121.06 | 132.28 |

The initial three alternating pairs included failures. Additional complete runs supplied the remaining passing samples. Outside the medians: baseline attempts 2, 3 and 5 reported daemon unavailable (30.54s, 26.87s, 26.55s); final attempt 3 failed the pending Question exchange case (122.10s). Warmups also exposed intermittent daemon startup and Question polling failures. No cases were filtered or timeouts changed.

**Follow-up:** Investigate intermittent daemon startup and pending Question polling failures. Passing-run medians exclude the cost of retries and may understate the time to a green suite.

## Hosted history

The first three successful PR checks starting with #102 had a median of 219s, and the last three through #166 had a median of 198s. These groups mix different revisions and case counts. Their medians describe historical PR wait times, not a speedup between the two endpoints.

Each duration is the Tests job's `completedAt - startedAt` including checkout, setup, frozen install and build, excluding queue time and sibling jobs. Each ran on fresh `ubuntu-latest` (Ubuntu 26.04), preinstalled Chrome, pnpm 10.28.2, Playwright 1.66.0, `TEST_CONCURRENCY=2` for Node, default Vitest workers where present. Installs reported zero packages reused; no Node compile cache was restored.

| Tests job | PR head / tested merge | Vitest + Node passes | Seconds |
| --- | --- | ---: | ---: |
| [#102](https://github.com/SpenserJ/factory/actions/runs/50239317618) | `ab6baa2` / `da4dc7d` | 0 + 110 | 133 |
| [Wait reactions](https://github.com/SpenserJ/factory/actions/runs/50315689317) | `48ab33f` / `d4ee40c` | 0 + 126 | 219 |
| [Review feedback](https://github.com/SpenserJ/factory/actions/runs/50329102587) | `363c9f0` / `b1e2c52` | 0 + 128 | 223 |
| [#164](https://github.com/SpenserJ/factory/actions/runs/50432859806) | `044c74f` / `d471f07` | 65 + 200 | 198 |
| [#165](https://github.com/SpenserJ/factory/actions/runs/50433227779) | `a2c65d4` / `aea68a1` | 57 + 197 | 168 |
| [#166](https://github.com/SpenserJ/factory/actions/runs/50436484512) | `6f18089` / `5e085fc` | 70 + 205 | 199 |

#102 used Node 24.22.3 and [image 20261129.15](https://github.com/actions/runner-images/blob/ubuntu26/20261129.15/images/ubuntu/Ubuntu2604-Readme.md) with Chrome 158.0.8127.88. The other five used Node 24.24.0 and [image 20261214.36](https://github.com/actions/runner-images/blob/ubuntu26/20261214.36/images/ubuntu/Ubuntu2604-Readme.md) with Chrome 159.0.8154.58. Only #166 has the complete final tree; its checkout matches `b469c6a`.

## Coverage audit

Compared full Node result names across all passing samples with `pnpm exec vitest list --json` and the tracked test files. At `b469c6a`, the 9 spec files and 35 process files are disjoint. All 70 Vitest and 205 Node names were unique, with zero skipped, cancelled or pending cases. Each revision's Node inventory was stable. Of 110 original names, 98 remained verbatim. The other 12 are accounted for below.

| Original cases | Replacement assertions | Retained journey |
| --- | --- | --- |
| #115: one native preview in `test/browser-questions.test.ts` | `web/questions.spec.tsx`: preserve free text across option changes and recommendations, multi-select, clear, exact previews, edit and submitted body | Native and repaired-file replies resume the Session and appear in the transcript. |
| #116: six archives in `test/browser-tasks.test.ts` | `test/archive.spec.ts`: clean delete, adopted retention, redirected symlink, dirty keep/delete and undeclared content; reject stale, active, re-queued and superseded confirmations; verify files and durable state | Browser confirmation, refusal across reload, cancel, keep/delete and restart with fresh Task identity. |
| #117: four cases in `test/findings.test.ts` | `test/findings.spec.ts`: invalid schema, duplicate IDs through exactly two repairs, clean/drop-all without Draft or posting, last drop advances without repeating review | Visible validation error, refinement and separate Draft approval. Bundled reviews can still draft a verdict even without inline comments. |
| One send-back retry in `test/posts.test.ts` | Renamed and expanded in place to check restart as well as retry | Send-back notes survive both. |
| #118: no removed case | `web/gate.spec.tsx` adds defaults, counts, edit labels and exact approval/skip requests, including exclusion flags | `test/demos/posts.test.ts` checks the actual posting prompt excludes unselected content and Skip creates no Session; `test/posts.test.ts` checks persistent decisions. |

All 18 original demos still ran once in `test/demos`: `dev-reviews` (both reviews, missing decision retry), `findings` (refine/approve, drop all), `isolation` (stop preview), `posts` (edit/approve, skip), `retry` (stop/retry), `triage` (mixed Pipelines, live Question, single-tab alert delivery), `triggers` (immediate and delayed Peer review), `wait` (GitHub blocked, unknown and Jira blocked), `wayfinder` (chart approval and skip). The final suite has 37 demos. CLI startup, one-time login, live streaming, reload and restart remain real process or browser checks.

`CHROME_CHANNEL=chrome pnpm demo posts` separately recorded both journeys. Decoded and visually checked six full-page PNGs and two 1280x800 VP9 WebMs (11.80s approval, 10.08s skip). The frames showed the selection, edit or skip action and resulting state using synthetic data.

## Failure controls

Added one temporary throwing test at a time, ran full `pnpm test` alongside `pnpm check` and collected both exit codes. With only the `*.spec.ts` control failing, 70 Vitest and all 205 Node cases passed. With only the `*.test.ts` control failing, all 70 Vitest and 205 other Node cases passed. Both controls produced Tests exit 1 and TypeScript exit 0. Removed both and reran clean: both exited 0. An intermittent Question poll also failed on the first Vitest control and first clean attempt; the isolated results above are from repeats.

The local controls demonstrate exit codes, not hosted cancellation behavior. The [PR checks matrix](../.github/workflows/pr-checks.yml) sets `fail-fast: false` so a failed Tests job should not cancel TypeScript. No hosted failure was injected. After #168 landed, a separate clean local run at `d702ca1` passed TypeScript, 75 Vitest and 206 Node cases. It is not mixed into the benchmark.
