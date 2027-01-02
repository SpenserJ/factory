# factory

The factory owns its Tasks and uses the [Suite](https://github.com/SpenserJ/workflows) only for Workspaces. Run Copilot Steps in a new or existing Workspace, or pause a request for later.

## Try it

Use Node 24 LTS and pnpm 10. Run `pnpm install` and `pnpm build` from this directory. Create `$XDG_CONFIG_HOME/factory/config.json`, defaulting to `~/.config/factory/config.json` when `XDG_CONFIG_HOME` is unset, empty or relative.

Daemon state stays in `~/.factory`. For an isolated setup, `FACTORY_HOME` overrides both locations: the factory reads `$FACTORY_HOME/config.json` and stores state alongside it.

```json
{
  "defaultOwner": "SpenserJ",
  "defaultModel": "mai-code-2-flash",
  "pipelines": {
    "dev": {
      "params": { "issue": { "type": "work-item" } },
      "key": ["issue"],
      "repos": ["SpenserJ/workflows"],
      "brief": "Resolve {{.issue}}",
      "items": [
        { "kind": "wait", "condition": "issue-unblocked" },
        { "kind": "step", "name": "implement", "prompt": "/implement {{.issue}}" },
        { "kind": "parallel", "steps": [
          { "kind": "step", "name": "my-code-review", "prompt": "/my-code-review", "skipHandoffs": ["implement"] },
          { "kind": "step", "name": "code-review", "prompt": "/code-review", "skipHandoffs": ["implement"] }
        ] },
        { "kind": "step", "name": "address-review", "prompt": "/address-review" },
        { "kind": "step", "name": "pr", "prompt": "/pr" },
        { "kind": "gate", "name": "publish" },
        { "kind": "wait", "condition": "merged", "reactions": [
          { "event": "review-feedback", "debounce": 300, "step": { "kind": "step", "name": "respond", "prompt": "/factory-pr-respond" } }
        ] }
      ]
    }
  }
}
```

This `dev` Pipeline handles review feedback while the PR is open and waits for someone to merge it outside the factory. To approve a squash merge in the dashboard instead, [replace the final Wait](#choose-a-pr-wait).

```sh
pnpm factory queue --paused dev 'workflows#9'
pnpm factory open
pnpm factory list
pnpm factory start <id>
pnpm factory show <id>
pnpm factory stop
```

## How a Pipeline moves work

The **Brief** is the goal for the whole Run. Each **Step** gets that Brief, its own prompt, an output directory and the earlier Handoffs it may read. Put the procedure in `prompt`, not `brief`. Items run in order unless a Step explicitly requests a configured return. A **Session** is the conversation doing the work, not the Step itself: two visits to the same Step can use the same conversation but always produce separate output.

| Item | What lets work continue |
| --- | --- |
| Step | A valid `done` Handoff. `blocked` needs help; `failed` needs recovery. Neither asks for a code change. |
| Parallel reviews | Both reviewers finish independently before `address-review` reads their results. This is the supported dev review group, not arbitrary parallel execution. |
| Gate | A human decision. For example, a `publish` Gate immediately following a drafting Step requires `DRAFT.json`. Approval runs a separate posting Step for the selection. Skipping posts nothing. Sending a Draft back revises that proposal, not the implementation. |
| Wait | The daemon checks a condition without holding a Session open. A Reaction handles its event and goes back to the Wait. It does not replay the Pipeline. |

### Submit a Step

Copilot must support ACP stdio MCP servers. Each new or resumed Session gets a fresh factory binding and must discover its tools within 10 seconds of Session setup or the Step fails before the assignment is sent. Use `complete_step` with `status`, `produced` (a list of paths, branches and URLs), `decisions` (Markdown describing choices and reasons) and `openItems` (Markdown describing unresolved concerns). Use `[]` or `None` for empty results. Resolve Questions first and put any required `DRAFT.json` or `FINDINGS.json` in the supplied output directory.

The factory validates submissions before accepting them and generates `HANDOFF.md`. A handwritten file cannot finish a Step. Correct rejected calls in the same Session without repeating external writes. An identical repeat returns the same receipt; a conflicting submission is rejected. Once accepted, end the turn. A missing factory server is a setup error, not a reason to switch to files.

Posting Sessions submit receipts through `complete_step`, never by editing the draft Handoff. Only native Questions or valid `QUESTIONS.json` files pause posting for input. A reply cannot expand approval or reset the two-repair limit. If receipts remain unresolved, reconcile them before retrying.

### Return work with evidence

Add this definition under `pipelines` in `config.json`. It runs locally without a PR. `check` can ask for an implementation change. `inspect` can ask for either a code change or a better check. The agent reports an outcome, never a destination.

```json
{
  "local": {
    "params": { "goal": { "type": "string" } },
    "repos": ["example/app"],
    "brief": "{{.goal}}",
    "items": [
      { "kind": "step", "name": "implement", "prompt": "Implement the requested change locally." },
      { "kind": "step", "name": "check", "prompt": "Run the tests.", "returnLimit": 3, "routes": { "changes": { "target": "implement", "description": "Request a fix for a reproducible defect." } } },
      { "kind": "step", "name": "inspect", "prompt": "Inspect the result and test coverage.", "returnLimit": 5, "routes": {
        "changes": { "target": "implement", "description": "Request a code change." },
        "retest": { "target": "check", "description": "Repeat verification when evidence is insufficient." }
      }, "onRevisit": "fresh" }
    ]
  }
}
```

Replace `example/app` with your repository. Queue with `pnpm factory queue local 'Round line items before summing' --workspace /absolute/path/to/checkout`. Step names must be unique, including case variants. Route keys and targets use Step-name syntax. A route connects a serial Step to an earlier serial Step, never a Gate, Wait, Reaction or individual parallel reviewer. Each Step with `routes` needs a positive integer `returnLimit`. A Pipeline-level `returnLimit` is ignored.

Replace string route values in configuration with objects containing `target` and a nonblank `description` before kickoff. Saved Runs with string routes retain their targets and get descriptions based on the outcome names.

Only Steps with routes discover `request_return`, and not while revising or posting a Draft batch. Its schema lists each outcome and its description. Group feedback for the same outcome and revision in one call. Both `reason` and `evidence` are strings. Use a Markdown list in either field for multiple items. Number both lists only when matching a reason to its evidence helps the reader. For example, `check` can give one reason supported by two observations:

```json
{
  "outcome": "changes",
  "reason": "Round each line item before summing so the total matches the displayed prices.",
  "revision": "local-r1",
  "evidence": "1. totals.test.ts:42 expects 102 cents for two 50.5 cent items, but got 101.\n2. totals.ts:18 rounds only after summing the unrounded prices."
}
```

Use `complete_step` with `done` to continue forward or `failed` if the test runner itself crashes. Unknown outcomes and incomplete requests are correctable errors, not returns. Keep routing separate from Drafts, posting and Findings. `revision` is a string identifying what the agent inspected, not a verified Git SHA or authorization to publish.

This example now runs `implement`, `check`, then `inspect`. The factory records the request separately from the Handoff and delivers the evidence to `implement`. Old Handoffs from `implement` onward become history. Files, commits and external writes stay in place. A return across a review pair runs another review round. A return across a publishing Gate requires a new decision, not a replay of an earlier approval.

First visits start normally. On the way forward each revisited Step resumes **its own** Session unless it sets `onRevisit: "fresh"`. A failed resume stops the Run. **Retry** tries that Session again; **Start fresh** explicitly starts another with permitted history and the same addressed feedback. A manual rewind keeps the routed evidence for its destination and honors the human's Session choice. `skipHandoffs` and reviewer isolation still apply.

Each automatic backward move costs the requesting Step one return for this Run. `check` can return to `implement` three times. `inspect` gets five returns total across `changes` and `retest`, even if `check` has used all three. First visits, forward progress, retries, manual moves and daemon restarts cost nothing. A fourth request from `check` pauses before moving. Inspect the evidence and attempts in the Task, then **Cancel Run** or **Allow one extra visit** with optional guidance. This authorizes only that return. The next request from `check` pauses again.

Open **Visits by Step** in the Task or run `pnpm factory show <id>`. `routing.bySource` lists each requesting Step's `limit` and `remaining` allowance, `routing.pending` is the request awaiting a decision, and `routing.returns` records the moves in order. Each Step has its current Session and earlier `attempts`. A routed `visit.returnNumber` refers to the corresponding return, starting at 1. `visit.continuity` distinguishes a requested resume, a successful resume and a fresh Session.

## Plan with Wayfinder

`chart` and `ticket` are built-in Pipelines. Defining either name in `config.json` fails validation. For planning alone, use `{ "pipelines": {} }`. Install `/wayfinder` for Copilot, authenticate `gh`, and use a repository with native GitHub sub-issues.

```sh
pnpm factory queue chart SpenserJ/factory 'Plan a new dashboard'
pnpm factory open
```

Review the map and proposed tickets at the posting Gate. Edit individual items or **Send back** to refine the plan. Approve the map with any selected tickets, or skip the whole batch. After successful publication the factory queues each new child once, paused. Start tickets when you are ready for Questions. For an existing child, use `pnpm factory queue ticket 'SpenserJ/factory#100' 'SpenserJ/factory#101'` (map first, then ticket).

Each ticket reads decisions from GitHub, not the chart's Workspace. Approve its resolution comment, Decisions-so-far append and closure together, or skip them all. Follow-up tickets can be selected at the same Gate and are also queued paused. The posting Step links children before closing the resolved ticket. When reconciling, verify native links and use plain issue URLs for issues, updates and closures, and the comment permalink for a resolution.

Both Pipelines create context-only Workspaces without a feature branch. Neither implements changes nor opens a PR. The chart shows `map-clear` in Waiting until GitHub confirms no open native children, including ones added externally. Cross-references and Markdown checklists do not count. Restart preserves the map and polling schedule. Without a `dev` Pipeline, a cleared chart finishes here.

### Split a cleared map

New charts started with `dev` configured run `/to-tickets` directly on the cleared map and revised decisions. Install that skill and configure `dev` as above: the first parameter must be a keyed work item, the first item its `issue-unblocked` Wait, and any other required parameters need defaults. Charts support GitHub only. All implementation issues stay in the map's repository.

One Gate shows each full Draft, its sources, destination, fields and blockers in filing order. Approve as shown, deselect everything to skip, or **Send back** any changes. Cycles and missing blockers cannot pass. Implementation issues are not map children.

On partial failure, check GitHub before marking an item missing or confirming its plain issue URL. Retry posts only missing items. After filing, the daemon checks parentage and reads back native blockers, including closed ones. If a slice is a map child or a blocker is missing, repair the link and Retry to verify again without reposting. The posting Handoff lists `POSTED.json`, keyed by Draft ID with `ref` and `url`. Only after successful verification does the factory reserve the full batch as paused dev Tasks, skipping existing keys. Start each when ready; open blockers hold the Run.

## Independent dev reviews

### Routed review rounds

To send required changes back to their owners, replace the example's parallel group and `address-review` immediately after `implement` with this group:

```json
{
  "kind": "parallel",
  "returnLimit": 3,
  "routes": { "changes": { "target": "implement", "description": "Fix the defect or explain why the finding does not apply." } },
  "steps": [
    { "kind": "step", "name": "my-code-review", "prompt": "/my-code-review" },
    { "kind": "step", "name": "code-review", "prompt": "/code-review" }
  ]
}
```

Commit locally first. The daemon checks the clean primary revision before and after both reviews. With an Own-PR Gate, the checkout must be on `factory/<task-id>`. Without that Gate, reviews use the primary checkout's current `HEAD`, even on another branch or a detached `HEAD`.

Reviewers submit `complete_step` with `fields.findings` instead of files. Use the dev Finding format below plus an optional `outcome` from the group routes. Omit it for advice, regardless of rank. An empty array clears the review. Retry failed reviews before routing. All blockers cost one return from `parallel.<one-based item position>` to the earliest requested serial Step. Each owner gets its assigned work in forward order and answers every ID in `fields.responses`, for example `[{"id":"code-review:F1","action":"reject","reason":"The caller already rejects empty input."}]`. Use `accept` for fixes.

Each reviewer resumes its own Session by default. Even with `onRevisit: "fresh"`, it receives its own prior findings, targeted responses and the Git comparison from its last completed revision. Unavailable or unrelated history calls for a full current review. A disputed blocker always needs another decision. Clearance can be reused only for identical revisions and unchanged review inputs. Inspect each visit and revision in the dashboard or `factory show`.

### Configurable Handoff fields

Any Step can declare a `handoff` map, for example `"handoff": {"checks":{"type":"array","items":{"type":"string","enum":["unit","integration"]}}}`. The factory adds the declared fields to `complete_step`, validates them on `done` and stores them under `fields` in Handoff frontmatter. They are optional on failure or blockage. The supported JSON Schema subset accepts `string` (optional `enum`), `number`, `boolean`, `array` with `items`, and `object` with `properties`. All declared properties are required, objects are closed, and each field can have a `description`. The factory reserves top-level `findings` and `responses`.

### Legacy reviews without routes

To opt in, use the Step names and order above. Both review Sessions receive the Brief, issue inputs and instructions to inspect the full working tree diff from kickoff (or from the merge-base with the base branch once newer base commits are integrated), without earlier Handoffs or each other's results. Each must return a `done` Handoff and a valid `FINDINGS.json` array (empty if clean). Dev Findings use the Peer review fields without `draftComment`. Retry preserves a successful review and reruns unsuccessful reviewers. If one reviewer failed and the other blocked, Retry also clears the blocker. If both blocked, Clear restarts both. Resolve all displayed blockers first. If the code changed, restart the review pair together.

The factory's `address-review` skill reads all three Handoffs and both Findings files, applies accepted fixes and asks only when uncertain. Its Handoff must include a reason for every Finding under `## Decisions and why`, for example `- code-review:F1 reject: Already covered by the existing guard.` Use `accept` for applied changes. No Findings Gate is needed.

## Open the Task's PR

After `address-review`, the example runs `/pr` and previews one `github-pr` Draft at the posting Gate. Check the action, repository, head, base, title and body. Approve as shown, send it back for revision or skip posting. A bare `/pr` requires a Draft even without a declared Gate. Any PR Draft from a `/pr` Step uses the same format and receipt check. Only `factory/<task-id>` in the primary repository may be pushed, including in an adopted Workspace.

On approval a fresh posting Session uses `gh` to open the PR or reuse an exact open match. An approved update cannot create a PR. The daemon checks the supplied PR number, approved base, Task branch and repositories against GitHub. The PR must be open except when manually reconciling an approved `open` action. In that case, GitHub confirmation that the exact PR merged also suffices. A closed, unmerged PR never qualifies, and a merge cannot prove an update occurred.

The URL appears in the posting Handoff's `produced` list and as `prUrl` in `factory show`. For an explicitly authorized unattended action, report the URL in both `prUrl` and `produced` in `complete_step`. Links in `produced` alone never select the Task's PR.

### Publish reviewed commits on manual revisits

To opt in after routed reviews or legacy `address-review`, use this pair instead of a generic Posting Gate. In this Run, only the daemon may push or publish the Produced PR, including after a Reaction ([ADR-0005](docs/adr/0005-gate-reviewed-publication.md)).

```json
[
  { "kind": "step", "name": "open-pr", "prompt": "/pr" },
  { "kind": "gate", "name": "Publish", "action": "own-pr", "approval": "every-time" }
]
```

Commit locally on `factory/<task-id>` before review. Both reviewers must start and finish on the same clean commit. If fixes change it, revisit both reviews. The PR Step drafts `Action: sync` with the Task head, base, title and full desired description, including any demo links. The daemon checks the GitHub push destination and all PR states before preview and publication. It pushes only a fast-forward or new branch, creates only on confirmed absence and edits only changed fields. Retry checks live state before repeating any write. If the PR closes or merges, inspect the unpublished Draft and revision.

`every-time` is the default. To add a missing video, manually revisit `open-pr`. Compare the live and proposed descriptions, then approve the edit or skip it. An unchanged revision needs no push. An unchanged publication needs no approval. With `first-time`, the first confirmed approval also covers later reviewed pushes and title, description or demo link edits on this exact PR in this Run. Skipping grants nothing. Comments, reviews and merges still require independent decisions.

### GitHub Draft attachments

In a GitHub issue, PR, review or comment body, write `![pr-media/preview.png]()` for a pending upload. Use real files under the primary checkout's `pr-media/` directory, not symlinks. The Gate previews PNG, JPEG, GIF and WebP images (up to 10 MiB) and WebM, MOV and MP4 videos (up to 100 MiB). Put each video on its own line in a separate paragraph. Documents and archives (PDF, TXT, LOG, CSV, MD, DOCX, XLSX, PPTX and ZIP, up to 25 MiB) appear as download links.

New uploads always require explicit approval, even with `first-time`. The daemon verifies the approved bytes, uploads only selected items' files to their target repositories and substitutes image Markdown, standalone video URLs or document links before posting. Retry reuses confirmed uploads. If an upload result is unknown, check GitHub and revisit the Draft instead of retrying blindly. Other destinations, including Jira, do not upload files.

For unattended Session publication instead, remove the Gate and explicitly request opening and updating separately in the Step prompt, for example `/pr Open the Produced PR if absent. Update its title and description if already open.` Removing the Gate alone does not authorize a bare `/pr`. Existing Gates keep their original behavior.

## Triage Tasks

Each decision shows the Pipeline and exact Task key beside the controls, or above them on narrow screens. **Show source** expands the GitHub text in place. The **Brief** is separate, rendered from the Pipeline for paused requests and captured at kickoff for Runs. The implementation issue stays primary at Merge. Peer review distinguishes the keyed Review target from Related PRs. Planning shows the child decision and its map, or the chart idea and repository before publication.

Opening a Task and returning to the queue refresh visible sources through `gh`. **Show changes** replaces the passage you are reading. A temporary failure marks text stale with the last check and **Retry source**. Denied or missing sources lose their cached text immediately. Source text stays in page memory only. The dashboard does not look up Jira or invent links. Missing context never changes which actions are available.

`factory open` starts on **All**. Each Pipeline tab counts pending requests and shows the oldest wait. Concurrent Questions get separate rows, but a Question with several fields counts once. **Quick** lists Retry and eligible Merge decisions, **Read, then decide** lists other Gates and blockers, and **Needs thought** lists Questions. Each group shows the oldest requests first and unknown ages last.

Open **Full path** or follow a Step link in **Earlier decisions** to inspect its original decisions, **Full Handoff** and **Session output** in place. In compact Failure rows, open **Context** first. Earlier decisions lists only Steps before the current one. Handoff web links and images open in a new tab when selected. Relative paths appear as text. Tool activity starts collapsed. Expanded Steps follow you across views on this page, but not into a new attempt or Run. Diffs show recorded tool edits and fenced `diff` or `patch` blocks, not a Git snapshot.

Act inline or click a row or **Open Task** to see that request with its Pipeline. Select a node to inspect its Handoff, input, Session output or recorded diffs. Use Task view for paused requests, recovery and archive. **Stop Step** and **Cancel Run** affect all reviewers in that Run. Switch between pending Questions or answer one to see the oldest remaining sibling. Browser Back, **Back to queue** or Escape returns directly to your place in the filtered queue, even after switching siblings. Unsent replies stay in this page only while their Run and Question remain pending.

Expand **Conversation** for your last reply and the Session output leading up to the ask, or the exchange from the start for a first ask. Expand **Earlier Session history** or **Tool activity** for more detail. **Jump to reply** focuses the fields. If the factory cannot place the ask or your last reply, including after a resume without a verified reply, **Recent context unavailable** leaves the form usable. Open **Raw Session output** separately when the factory can identify the matching attempt and Session.

Answer every item, then choose **Preview reply** to check the exact message, Task, Run, Step and Question. Choose **Edit** to revise it or **Send reply** to answer just that Question. Each pending Question keeps its own draft and preview while you switch Tasks or Pipelines on the same page. Reloading the page clears them.

Pipeline tabs filter both the queue and the Running, Waiting (including paused Tasks) and Done sidebar. Open a Wait for its condition, known blockers, check errors or unknown readiness, and the next check when available. Neither a Wait nor PR readiness alone counts as a request or enables Merge.

Progress counts completed Steps against all known Steps, excluding Gates and Waits. Posting Steps and Reactions increase the total when added. Skipped and cancelled Steps count toward the total but not as completed. Parallel reviews show each outcome and error. Retry explains what will repeat, and Clear shows the blocked Step's Open items or Handoff when available. Done includes cancelled Runs and initially shows the latest three.

In the queue or Task, review each proposed post and its destination before approving the selection. Deselect all and choose **Skip posting** to continue without publishing. At Merge, compare the implementation issue and produced PR with the merge target, checks and open threads. A Wait alone never offers **Merge**. If a Gate rejects your decision, the error stays visible until dismissed, even if the Gate disappears.

Choose **Enable alerts** to allow browser notifications. Keep a connected page open. One tab receives each new Question, Gate or actionable failure with only its type and count. Click the notification to focus All. Blockers, Steps you stop, pauses, Waits, silence flags and completions stay quiet. Opening or reconnecting never replays alerts, including failures discovered before the page connects on daemon restart. The queue remains authoritative when alerts are unavailable.

Use `pnpm factory queue dev 'workflows#9'` to start immediately. Otherwise, creation waits until Start. Install the Suite's `workspaces` CLI with support for `WORKFLOWS_WORKSPACES_ROOT` and `list --json` on the daemon's PATH. Set `workspacesRoot` in the factory config to override `~/src/factory-workspaces`.

The first `repos` entry must be a repository or a template resolving to the keyed Review target. The factory gives the primary repository a writable `factory/<id>` branch except in the built-in Wayfinder Pipelines. Later entries can be read-only repositories or GitHub PR URLs, including templates such as `["SpenserJ/workflows", "SpenserJ/factory", "{{.pr}}"]` with a `pr` parameter from another repo. If the Suite skips a requested PR, setup fails before launch. A Session can run `workspaces add <owner/repo>` at the Workspace root.

Pass `--workspace /path/to/workspace` at queue or Start to adopt an existing Workspace. In the browser, leave the path blank to create a Workspace or supply an absolute path to adopt one. Review Tasks update the PR checkout even in adopted Workspaces.

If setup fails after creation, even an immediate queue keeps the request paused with its factory-owned Workspace. Use `pnpm factory list` to find the ID, then Start to retry in the same Workspace or `remove <id>` to release the key without deleting the Workspace.

Only start trusted Workspaces. The daemon launches a signed-in `copilot --acp --stdio` at the Workspace root and grants tool requests automatically. Gates rely on trusted Sessions, not enforced permissions. A Session may push the Task's own feature branch, never another branch or a merge. Declared bookkeeping such as changing an Owned issue's status belongs to the factory, not a Session or a posting Gate.

The current Step prompt may explicitly authorize `gh` to open a PR from the Task's own feature branch or update only its title, description or demo media. Neither permission implies the other. A bare `/pr`, skill instructions, the Brief, Handoffs and feedback cannot grant permission. A Posting Gate takes precedence. Before either action, including on Retry, the Session must check for an exact match. Reuse a single open match, ask about closed or merged matches and failed or ambiguous lookups, and create only on confirmed absence with permission to open ([ADR-0004](docs/adr/0004-explicit-permission-to-open-a-pr.md)). Other posts still require approval.

The starting SHA for development comes from the Suite's primary checkout or, for adopted Workspaces, the first declared `owner/repo` directory or the Git root itself.

For a done Task, select **Archive** in the browser and confirm. Archiving hides the Task from the browser and `list`, releases its key, and keeps its Run accessible by ID. Adopted Workspaces are never deleted. For factory-created Workspaces under the current `workspacesRoot`, the daemon requests checked removal from the Suite (`remove --yes --json`), which requires a Suite version supporting those flags. This also removes Workspace-local transcripts and Handoffs.

To allow checked removal without treating factory output as unexpected content, add `.factory/` and `.scratch/` to the top-level `knownContent` list in your Suite configuration, normally `~/.config/workflows/config.yaml`. Preserve any existing entries:

```yaml
knownContent:
  - .factory/
  - .scratch/
```

The Suite may delete all matching content when removing any Workspace, including transcripts, Handoffs and scratch files. Keep anything you need before archiving.

If removal fails, the Task stays visible with the reason. **Keep Workspace** archives without deleting anything. **Cancel** leaves the Task unarchived. Only when the Suite reports a bypassable refusal does **Delete anyway** appear. It skips content and Git checks and can discard uncommitted changes and unpushed commits. The Suite checks content before Git, so after a content refusal (such as `.factory/` not being `knownContent`) the browser warns that uncommitted changes and unpushed commits were never checked.

Each Run keeps `BRIEF.md` and a shared `CONTRACT.md` under `.factory/runs/<runId>/`. Each Step has its own `HANDOFF.md` and `TRANSCRIPT.md` under `steps/<name>/`, with separate directories for retries. **Transcripts include prompts, visible agent output and human replies.** Keep `.factory/` out of version control. Run records and raw ACP logs stay in daemon storage.

Use `pnpm factory serve` for foreground operation. Otherwise the CLI starts the daemon on demand. `open --print` prints the dashboard URL instead of launching the browser. You can bookmark it. `list` prints paused requests and Runs as JSON. `show <id>` includes current output. Stopping the daemon interrupts running Steps.

The dashboard has no login. Anyone on this machine can view and control Tasks. CLI-only operations such as stopping the daemon still require a local token.

For a trusted LAN only, put the IPv4 network (for example, `192.168.1.0/24`) in `~/.factory/lan-subnet` or `$FACTORY_HOME/lan-subnet` and restart the daemon. This binds to `0.0.0.0` and gives everyone on that `/24` subnet the same dashboard access over unencrypted HTTP. Run `pnpm factory open --lan` to print the current URL. After switching between Ethernet and Wi-Fi, run it again without restarting. All matching interfaces work, even when both are connected. Remove `lan-subnet` and restart to restore loopback-only listening.

## Queue a Peer review

Add this entry inside `pipelines` in `~/.config/factory/config.json` (or the config directory above). As the first `repos` entry, `{{.pr}}` selects the keyed Review target's base repository. In prompts it remains the PR URL. Choose `/my-code-review` for code or `/oas-review` for OpenAPI in the Step prompt. Install the chosen skill in Copilot's normal environment and authenticate `gh` for github.com.

```json
{
  "review": {
    "params": { "pr": { "type": "pr" } },
    "repos": ["{{.pr}}"],
    "brief": "Review {{.pr}}",
    "items": [
      { "kind": "step", "name": "inspect", "prompt": "/my-code-review {{.pr}}" },
      { "kind": "gate", "name": "triage", "action": "findings" }
    ]
  }
}
```

Run `pnpm factory queue review https://github.com/SpenserJ/workflows/pull/123` with a real PR URL, then `pnpm factory open`. The factory refuses forks, with no opt-in or override. GitHub must confirm the requested PR number and the same requested repository for both base and head. The factory checks PR parameters, Workspace PRs and explicit Wait PRs before setup and each new or resumed Session. A failed lookup blocks launch. Retry after resolving the error.

Paused requests are checked when saved. Start checks both the queued and current Pipeline declarations and saves their union with the Run. Later Pipeline edits do not change that list. If an older Run lacks the list, its history stays readable but you must queue a fresh Run. For an older paused request without a list, Start uses current declarations unless factory Workspace setup already began, in which case remove the request and requeue. A fresh Run checks its own declarations, not every file in a reused or Adopted Workspace. These checks do not sandbox Sessions or pin same-repository branches.

The `findings` action requires a keyed PR and goes immediately after the review Step. Without it, the usual Draft behavior applies. The Step writes `FINDINGS.json` as an array using the schema in the Run contract. The factory validates it, asks for up to two repairs, then shows Findings in rank order. A clean review continues automatically.

Choose **Keep** or **Drop** for each Finding, initially set to its recommendation. Entering **Ask or refine** notes sends all questions together when you submit the preview. The factory resumes the review Session when possible, otherwise starts fresh with the earlier files and feedback. Review the refreshed Findings and repeat as needed.

**Draft** records the decisions and copies only kept `draftComment` text into a separate posting Gate. Line locations produce inline comments anchored to the reviewed commit; surfaces produce PR comments. Nothing posts until you approve. **Send back** reopens the review. If you drop everything, **Continue without posting** skips the Draft and posting Session.

### Submit one GitHub review

To group the comments into one review instead, append these two items immediately after the `findings` Gate:

```json
[
  { "kind": "step", "name": "compose", "prompt": "Summarize the review and recommend a verdict." },
  { "kind": "gate", "name": "publish", "action": "submit-review" }
]
```

Once decisions are settled, `compose` drafts a body even for a clean review or when you drop everything. Its `DRAFT.json` uses `{"event":"COMMENT","body":"Review summary","why":"Reason for the recommendation"}` instead of an item list. Factory appends kept general comments to the body and attaches kept line comments to the reviewed commit. The rationale stays private.

Choose **Approve**, **Request changes** or **Comment** before submitting. The agent's recommendation is preselected. Send the draft back for revision or uncheck **Include** to skip. Submission requires an open PR at the reviewed SHA and records one review permalink. If the head changed, skip posting and requeue the PR.

## Review posts

A Step that proposes posts writes `DRAFT.json` alongside its `done` Handoff. This opens one Gate for the batch, closes the Session and holds the next Step, including across daemon restarts. To require a Draft, place `{ "kind": "gate", "name": "publish" }` immediately after the drafting Step.

```json
{
  "items": [
    {
      "id": "update",
      "target": { "kind": "github-issue-comment", "locator": "example/app#42" },
      "content": "The fix is ready for review.",
      "why": "Notify the reporter.",
      "include": true
    }
  ]
}
```

Use unique IDs, nonblank Markdown and a rationale. `include` defaults to true and `sourceFinding` is optional. For `github-issue` and `github-pr`, supply a repository. For `github-issue-comment`, `github-pr-comment` and `github-pr-review-comment`, supply `owner/repo#N` or the issue or PR URL. For `jira-comment`, `confluence-comment` and `slack-message`, use a Jira key, page ID or channel ID (optionally `channelID:thread_ts`), respectively.

In the browser, select items and enter per-item changes. Notes, even on excluded items, require **Send back** for a revised preview or explicitly clearing them before approving or skipping. **Send back** resumes the drafting Session by ID when supported, otherwise starts fresh with the previous Handoff and feedback. Each revision has its own directory. **Approve** starts a fresh posting Session with just the selected items. The daemon loads the bundled `/factory-post` skill only for this Session using `--add-dir`. It uses existing CLI or MCP tools and records URLs in the posting Handoff. Deselect all items to **Skip posting**. The Handoff records the skip and the Pipeline continues without a posting Session.

Inline review comments show matching GitHub patch hunks when the PR head matches the reviewed commit before and after fetching the files. A changed head, missing patch or unavailable lookup is flagged instead of substituting a different revision. The Task's **Diff** tab shows recorded tool edits and fenced `diff` or `patch` blocks, not a Git snapshot.

For GitHub comment receipts, use the new comment's permalink on the approved issue or PR. Use `#issuecomment-...` for conversation comments and `#discussion_r...` for inline replies. A page URL or the original comment's link won't count. Correct the receipt without reposting.

For a partial failure, **Retry** sends only confirmed missing items. If the Session was interrupted or its results are uncertain, check the destinations and mark each unresolved item missing or supply its posted URL. If all were posted, record completion without another posting Session. Material changes require a revised Draft and renewed approval, not **Clear**. At renewed approval, **Send back** starts a fresh, non-posting Session to revise only the missing items. Confirmed receipts are preserved.

## Cancel or re-queue a Task

Use **Cancel Run** or `factory cancel <id>` to stop a Task, including at a Question, blocker, Gate or Wait. Cancellation stops the Session without posting, leaves files in place and ends the Run without a result. It does not undo work already performed.

After a Run finishes, fails or is cancelled, use `factory queue` with the same Pipeline and key to start again from the first Step. The Task keeps its `id` and Workspace, including development edits, unless it was archived. Queueing an archived key creates a new Task. Each new Run gets its own `runId` and increasing `number`. `list`, `show <id>` and the browser show the Task once with earlier Runs in `history`. Removing a paused re-queue leaves the earlier Runs intact.

Steps receive read-only references to the latest successful Run's Handoffs and `FINDINGS.json`, skipping failed and cancelled Runs. Queue the same PR again to review the full current head and its delta from the previous successful Run's SHA, even after a force-push. If that commit is unavailable, the reviewer reports the missing delta in the Handoff and still reviews the full PR.

Re-reviews receive prior `DECISIONS.json` files and a `prior/<step>/POSTED.json` snapshot in the new Run showing which settled Findings were dropped, skipped or posted. Findings posted together share a GitHub review URL. The reviewer checks current GitHub comments, reviews and replies in `COMMENTS.json` (requires authenticated `gh`) and links repeats with `priorUrl`, preferring the exact comment over the shared review. The factory does not deduplicate Findings.

Review kickoff fetches `refs/pull/<number>/head` directly from the base repository named in the PR URL and records that SHA. It uses GitHub CLI's `git_protocol` for `github.com` (HTTPS by default). Even in an Adopted Workspace, it never changes or falls back to `origin`. A dirty checkout or failed fetch stops kickoff.

## Queue work after a successful Run

Choose what should happen after each successful Run:

| Pattern | When to use it | What Factory does today |
| --- | --- | --- |
| `dev -> review -> dev -> review` | Balance writing PRs with reviewing teammates' work so they stay unblocked. | Pair a review Trigger with an implementation Trigger sourced from `review`. |
| `review -> review -> review` | Work through a repository where you review every eligible PR. | Start one review manually. Each successful review looks for the next PR. |
| `dev -> dev -> dev` | Keep writing PRs from an issue backlog. | Each successful `dev` Run starts a search for the next unblocked issue. |

### Claim an implementation issue

Add this top-level entry alongside `pipelines` for the [example dev Pipeline](#try-it). Start the first Task manually. To alternate with Peer review, change `source.pipeline` to `review` and include `nextReview` below in the same `triggers` object.

```json
{
  "triggers": {
    "nextIssue": {
      "source": { "pipeline": "dev", "repo": "SpenserJ/workflows" },
      "repo": "SpenserJ/workflows",
      "selection": "wait-for-one",
      "target": { "pipeline": "dev", "issue": "issue" }
    }
  }
}
```

`target.issue` names a required `work-item` input in the target key. Use `target.inputs` or Pipeline defaults for other required values. Set `label` alongside `repo` to override `ready-for-agent`. Omit `selection` to take up to one issue now, or use `take` with a positive count or `"all"` for a batch.

The daemon checks oldest first for open, unassigned issues with that label, no `spec` label, zero open native blockers and zero native sub-issues (even closed). A leaf can have a parent. Unknown counts never qualify. If no confirmed candidate remains and counts are unknown, the scan backs off instead of reporting empty. Any existing Task with the same Pipeline and canonical key reserves the issue, including paused and archived Tasks.

The daemon rechecks eligibility, assigns the authenticated `gh` user and verifies sole assignment before queueing. This serializes Claims within one daemon, not across daemons using the same account. A pre-existing assignment, even to you, is not permission to start.

Inspect `pnpm factory triggers` for `items[].claim`, `error`, `nextCheck` and `task`. Use the **Activation item ID** for Claim actions:

- `pnpm factory triggers confirm <item-id>`: confirm uncertain ownership only after checking who assigned the issue. Sole assignment is required. An active rule retries that item.
- `pnpm factory triggers reject <item-id>`: abandon an uncertain Claim without changing GitHub.
- `pnpm factory triggers release <item-id>`: remove only the verified user's assignment from an unstarted issue and abandon that selection. Other assignees stay assigned.

If someone else is assigned during the assignment request, the Claim can be uncertain even when GitHub lists you both. You cannot confirm while another assignee remains or release an unverified Claim. To abandon it, reject the Claim, then remove your own assignment on GitHub if appropriate.

Transient failures retry the same item. For permanent failures, correct the problem and use `pnpm factory triggers retry <activation-id>`. Cancelling, disabling or removing a rule preserves Claims for resolution only. Confirmation then records ownership without starting work, even after re-enabling. Once a Task is accepted, manage it directly. A failed Run never triggers a substitute or automatic release.

### Queue Peer review after a successful Run

For the first pattern, keep the [`dev` Pipeline](#try-it) and add `review` alongside it inside `pipelines`:

```json
{
  "review": {
    "params": {
      "change": { "type": "pr" },
      "scope": { "type": "string" },
      "style": { "type": "string", "default": "brief" }
    },
    "key": ["change"],
    "repos": ["SpenserJ/workflows"],
    "brief": "Review {{.change}}",
    "items": [{ "kind": "step", "name": "inspect", "prompt": "Produce a {{.style}} review of {{.scope}} for {{.change}}. Do not post." }]
  }
}
```

Add this top-level `triggers` entry alongside `pipelines`:

```json
{
  "triggers": {
    "nextReview": {
      "source": { "pipeline": "dev" },
      "repo": "SpenserJ/workflows",
      "target": { "pipeline": "review", "pr": "change", "inputs": { "scope": "all changes" } }
    }
  }
}
```

For the review-only pattern, replace `source` with `{ "pipeline": "review" }`. Start with `pnpm factory queue review https://github.com/SpenserJ/workflows/pull/123 'all changes'`, substituting a real PR URL. There is no chain-length limit. If a Run fails or the scan finds no eligible PR, the chain stops. Queue another review to restart it.

The daemon validates the entire configuration at completion. Each matching rule fires once per successful Run, including Runs underway when enabled, never past successes. To narrow the source, set `source.repo` to the resolved primary Workspace repository or `source.inputs` to exact values such as `{ "issue": "SpenserJ/workflows#9" }` for `dev`. The separate `repo` names the PR Pool. `target.pr` must name a required `pr` input in the target key. Supply other required inputs as literals or parameter defaults. Defaults also apply to omitted or blank manual queue arguments. Trigger values are never evaluated or prompted for.

With `gh` authenticated on github.com, the daemon scans oldest first across all open PRs, without assigning or requiring a review request. It excludes drafts, forks, your PRs, your submitted non-dismissed reviews and any PR already keyed for review, including paused, failed and archived Tasks across Pipelines. Use manual queueing for re-review.

`pnpm factory triggers` prints configured rules and Activations as JSON. Match `sourceRun` to `runId` on the Task or in its `history` in `list`. For archived Tasks, use `show <task-id>` instead. Each successful re-run gets a new `sourceRun` even though the Task ID stays the same. Failed and cancelled Runs do not fire.

Open **Triggers and Activations** above the Task queue to inspect searches and scheduled batches. Expand an Activation for its last result, next check, errors, Claims and Task links. Archived or removed Tasks show their ID as unavailable. **Retry failed work** leaves accepted items alone. **Cancel Activation** stops outstanding work but preserves accepted Tasks and Claims. You can still confirm or reject uncertain ownership and release verified unstarted Claims after disabling a Trigger. Rejection does not change GitHub. Release cancels that replacement and removes only the verified assignment.

### Scheduled Triggers

To scan independently of Run completions, replace `source` above with `{ "cron": "0 7 * * *", "timeZone": "America/New_York" }`. Add `"take": "all"` alongside `source` to queue all eligible PRs at 7 a.m. For every other hour, use `"0 */2 * * *"`. Both Pools support the same selection modes and target inputs as Run-based Triggers.

Use five fields (minute, hour, day of month, month, day of week) and an optional named time zone, defaulting to the daemon's local zone. As an extension, a step starting at a single value runs through the field maximum (`5/15` in minutes means `5-59/15`). The first check is the next match after enabling or changing the schedule. Skipped local times fire at the first valid instant, repeated times fire only on their first occurrence, and matches at the same instant count once.

`pnpm factory triggers` shows `schedules.<name>.nextCheck` and each scheduled Activation's `scheduledAt` instead of `sourceRun` (Unix milliseconds). After downtime or a slow batch, including automatic retries, only the latest missed occurrence fires. A pending `wait-for-one` absorbs ticks without changing its polling deadline. Pending Activations keep their original selection and inputs. Disable or remove a Trigger to cancel pending searches without stopping accepted Tasks.

Each scheduled Trigger keeps its latest 100 finished Activations, including failures, plus pending work and unresolved Claims. A failed Activation does not block future ticks. Retry it while it is retained and no other occurrence of that Trigger is pending. If confirming ownership would overlap another occurrence, the Claim stays verified for a later retry.

### Waiting for one PR

Omit `take` or set it to `1` when using `wait-for-one`. Combine `rule.repo` and `selection` (PR number) to identify the PR. An `accepted` Activation links to `task`, even if setup leaves a paused request or its Run later fails.

To keep searching until one Task is accepted, add `"selection": "wait-for-one"` to the Trigger alongside `source`. Each matching completion gets its own `pending` Activation. It checks immediately, then every 60 seconds without a Session. Set `intervalSeconds` to a positive integer on a waiting Trigger to change that interval. Due searches share the repository scan, oldest Activation first. A PR that loses eligibility on recheck gives way to the next candidate. An unknown recheck keeps the selection for retry instead.

`pnpm factory triggers` shows the last `poll.result`, `poll.failures`, `poll.nextCheck` (Unix milliseconds) and any `error`. Unknown or transient reads back off and respect GitHub retry guidance. The daemon restores pending searches and deadlines after restart. Rule edits and changed input defaults apply to future completions. Queueing still uses the current target Pipeline and fails if it is incompatible.

Use `pnpm factory triggers retry <activation-id>` for a `failed` Activation or `pnpm factory triggers cancel <activation-id>` to stop a pending or failed search. Removing a rule or setting `"enabled": false` cancels outstanding searches when the daemon observes the change. Re-enabling does not revive them. Neither action stops an accepted Task.

### Selecting from the current Pool (default)

Set `"take": 5` alongside `repo` to queue up to five eligible PRs per successful Run, or `"take": "all"` for every eligible PR. Omit `take` for one. Numeric limits must be positive integers. Each scan selects oldest first across all pages, finishes even if fewer qualify, and returns `empty` if none qualify. A failed eligibility read holds selection until recovery rather than allowing newer PRs to jump ahead.

After selection, `items` records each Activation item's PR number (`selection`), `result`, any `error` and the accepted `task` ID. Single-item rules also expose `selection` and `task` on the Activation. Each item is rechecked independently. A lost eligibility check or removed rule skips work without replacement. Accepted Tasks never replay, even if setup leaves a paused request or a Run fails. Inspect them with `list` or `show <id>`.

Transient errors remain `pending` and retry with backoff at `nextCheck` (Unix milliseconds), including after restart. Use `pnpm factory triggers retry <activation-id>` to retry a `failed` scan or just the `failed` items, even while others await automatic retry. The Activation stays `pending` while any item is pending, then reports `failed` if any failures remain, `accepted` if at least one Task was accepted, or `skipped` if all were skipped.

## Preview a branch

For contributors and reviewers: [Naming and organizing code](docs/code-organization.md).

After `pnpm install`, run **`pnpm dev`** in the checkout you want to try. It builds and opens a dashboard labeled `dev` with a paused example Task on first use. Click Start to run a simulated Step. `pnpm dev queue --paused dev app#2` adds another. Use only disposable Workspaces: adopting a path still writes Run files there.

`pnpm dev list` and `pnpm dev stop` target only this checkout. Reopen with `pnpm dev` for web changes. For daemon changes, run `pnpm dev stop` first. State, config and simulated Workspaces persist in `.factory-dev/`. Use separate worktrees for simultaneous branches.

**`pnpm test`** and **`pnpm demo`** use disposable instances. Install `pnpm exec playwright install chromium` once, or run `pnpm exec playwright install ffmpeg` and set `CHROME_CHANNEL=chrome` for installed Chrome. `pnpm demo` records [feature scenarios](docs/agents/pr-demos.md) into a fresh ignored `pr-media/demo-*` folder without publishing them.

Development and test builds use `.factory-dev/dist` and `dist/test`. Keep **`pnpm factory`** and **`pnpm build`** for the active instance: `pnpm build` replaces its `web/dist`, and `pnpm factory stop` interrupts its agents.

## Recover a Step

The browser and `show <id>` flag a running Session after 15 minutes without agent output or tool activity. This does not stop it. Questions pause the timer until you reply. Copilot gets up to two repair turns for invalid submissions before the Step fails with Retry. A posting Session missing receipts gets receipt-only repairs, then human reconciliation for unresolved writes. The daemon saves accepted results before acknowledging them and resumes processing them after a restart without relaunching the submitting Session. Interrupted work without an accepted result needs recovery.

Cancel, Stop Step, Retry and Clear apply only to the Run and Step attempt shown in the browser or looked up once by Task ID in the CLI. If either changes, inspect the current Task before trying again. The factory never redirects the action to the new attempt.

Use **Stop Step** (`factory stop-step <id>`) to stop just that Session. **Retry** (`factory retry <id>`) starts a fresh Session for a failed Step with its original inputs and failure reason, except when retrying a [failed routed resume](#return-work-with-evidence). **Clear** (`factory clear <id>`) starts a fresh Session after you resolve a blocker and includes the blocked Handoff. It cannot override a return limit. Both keep the same Run and Workspace edits. Each attempt has its own output folder and log. There is no manual retry limit.

In the browser, **Restart Step** or **Move to Step** previews what will stop, which Steps will be skipped and which Handoffs will become historical. Only the latest active, blocked or failed Run is eligible, even during a Question. Choose **Resume Session** for a follow-up or **Start fresh** for a stuck Session. Resume can have stale context and never silently starts fresh. A failed launch keeps the destination and instructions. Restarting an unfinished revision keeps the human's Gate notes. Rewinds rerun later Steps without undoing Workspace changes or external writes. Older Runs cannot rewind across unrecorded Gates and Waits.

Skipped Steps have no Handoff. Later Steps receive skip names and applicable instructions, subject to their context restrictions. Independent reviewers receive only direct recovery instructions and skip names. **Check now** replaces an outstanding Wait poll. Restarting a Reaction keeps its event. Moving beyond a Wait requires a reason and explicit confirmation for that visit. You cannot jump across an undecided Gate or directly into posting. Stop and reconcile uncertain posts first. Finish pending posting or verification retries before moving. To revise a proposal, revisit its preparing Step and decide the new Gate.

On startup the daemon warns and skips malformed or incompatible Run records, including the older flat format. It leaves the files untouched. Skipped Runs are absent from history and do not prevent the same Task from being queued again.

## Configuration

Kickoff supports sequential `step` items, one [parallel dev review pair](#independent-dev-reviews), posting, Findings and merge Gates, GitHub or Jira blocker Waits, PR merge Waits and the Wayfinder chart's `map-clear` Wait. Each Step starts a fresh Session using the Step's `model`, then the optional top-level `defaultModel` if the Step omits it, otherwise Copilot's default. Only a valid `done` Handoff with no pending Gate or Wait starts the next Step. Other Waits and Gates without a preceding Step hold the Run across restarts until cancellation. Pipelines with other parallel groups can only be paused.

Place `{ "kind": "wait", "condition": "issue-unblocked" }` before a Step. The Wait uses the only required `work-item` parameter. If there are several, name one with `"issue": "target"`. Set `intervalSeconds` to a positive integer to override the 60-second interval.

An active Run checks immediately without a Session. GitHub requires every native blocker to be closed (`gh`). Jira requires every "is blocked by" link to point to a work item in the Done category, regardless of status name (`acli`). Other links do not count. No blockers passes immediately. Unknown status or incomplete data holds the Run. Authenticate the relevant CLI on the daemon's PATH. For `pnpm factory queue dev ABC-123`, use the intended active Jira site in `acli` and configure `dev.repos` for the project. Expand the Pipeline in the dashboard to read the `implement` Handoff.

The dashboard lists outstanding GitHub issues or Jira keys beside the next check. `factory list` and `factory show` expose the target in `hold.issue`, remaining tickets in `poll.blockers` when blocked, and the last result, error and next check (Unix milliseconds) in `poll`. An incomplete or failed check replaces the list instead of showing stale tickets.

Checks never overlap for a Wait. Errors double the delay up to 32 times the interval, or longer if GitHub requests it. Restart preserves the schedule and remaining plan, including previously held active Jira Waits. Paused requests never poll. Older Waits saved without a target stay held; cancel and requeue an old Run to enable polling.

### Choose a PR Wait

After publishing, choose **one** Wait for the PR. The `condition` says what the Pipeline waits for. `reactions` say what to do **while the PR is open**, including gathering and responding to review feedback.

| Where do you want to merge? | Configure | What happens when checks and approvals pass? |
| --- | --- | --- |
| Outside the factory | `merged` | The factory keeps watching until GitHub confirms the merge. It never offers or performs a merge. |
| In the dashboard | `ready-to-merge` immediately followed by a merge Gate | The dashboard offers **Merge** when the PR is ready. The daemon squash-merges only after you approve. |

Don't put `merged` before `ready-to-merge` for the same PR. The second Wait would start only after the PR had already merged. You don't need `merged` afterward either: the merge Gate checks that GitHub confirmed the merge, and an external merge completes either path without another merge attempt.

Both Waits watch the Task's recorded PR unless you set `pr` to a GitHub PR URL or template. The daemon polls without a Session every 60 seconds by default (`intervalSeconds` overrides this). A PR that is missing, unverifiable or closed without merging needs intervention. Retry checks the same PR without repeating completed Steps. If no PR was recorded, requeue with a PR Step or explicit target.

**Merge outside the factory.** This Wait runs `respond` after 60 seconds without new feedback, then resumes watching for more rounds until merge.

```json
{
  "kind": "wait",
  "condition": "merged",
  "reactions": [{
    "event": "review-feedback",
    "debounce": 60,
    "step": { "kind": "step", "name": "respond", "prompt": "/factory-pr-respond" }
  }]
}
```

**Merge in the dashboard.** Replace the Wait above with these two adjacent `items`. Keep the reaction on `ready-to-merge` to handle the same feedback before approval.

```json
[
  { "kind": "wait", "condition": "ready-to-merge", "reactions": [
    { "event": "review-feedback", "debounce": 60, "step": { "kind": "step", "name": "respond", "prompt": "/factory-pr-respond" } },
    { "event": "ci-failed", "debounce": 60, "step": { "kind": "step", "name": "repair", "prompt": "/fix-ci" } }
  ] },
  { "kind": "gate", "name": "Merge", "action": "merge" }
]
```

The dashboard shows outstanding checks, GitHub's review decision and unresolved threads. Merge requires a clean GitHub merge status and passing checks on the latest head, including optional checks and commit statuses. Skipped and neutral checks pass, as does an empty check list. Threads are advisory. Polling continues across restart and while approval is pending. New reactions withdraw the offer until handled. A changed head requires new approval. On **Merge**, the daemon rechecks readiness and runs `gh pr merge --squash --match-head-commit` without a Session. Retry after a merge error checks again, never repeats approval.

### Reactions during either PR Wait

Choose one behavior per event. A dedicated `step` returns to the Wait as above. A `target` returns directly to an earlier serial Step. A `triage` Step can request a declared outcome or finish without returning. Both routed forms replay the normal forward order, including reviews and Gates. Each routed event has its own positive `returnLimit`, shared across its outcomes and visits. The dashboard and `factory show` identify the source by one-based Pipeline item position and event, for example `wait.3.ci-failed`.

For a dev Pipeline with an earlier `implement` Step and a recorded open Task PR, use this Wait instead of a dedicated CI repair Step:

```json
{
  "kind": "wait", "condition": "merged",
  "reactions": [
    {
      "event": "ci-failed", "debounce": 60, "returnLimit": 3,
      "triage": {
        "kind": "step", "name": "diagnose", "prompt": "Diagnose CI. Ask on uncertainty.",
        "routes": { "code": { "target": "implement", "description": "Fix a reproducible code failure using the failing jobs and log evidence." } }
      }
    },
    { "event": "review-feedback", "debounce": 60, "step": { "kind": "step", "name": "respond", "prompt": "/factory-pr-respond" } }
  ]
}
```

CI triage is instructed to diagnose without editing or pushing. It groups failed jobs by workflow on the current head. `request_return` carries the reason, SHA and evidence to implementation. For a likely transient failure, `complete_step` with `rerun: true` asks the daemon to rerun failed jobs once per workflow and SHA without spending a return. This requires GitHub Actions write permission. The daemon verifies the run and PR, records intent before sending the request and sends uncertain outcomes back to triage for a Question rather than repeating the write. Checks without a verifiable workflow cannot be rerun automatically.

On Wait re-entry the daemon checks GitHub for unseen IDs, preserves queued work and discards superseded failures. A new event does not interrupt an active pass. Inspect `routing.returns` for routed evidence and `routing.events` for reruns and other dispositions.

Any `review-feedback` reaction enables paginated GitHub polling, including for custom Steps. The first scan includes existing feedback from all authors, including bots. General comments (`comment:123`), inline comments and thread replies (`inline:123`) and submitted reviews (`review:123`) use GitHub REST IDs. Bodyless comment-only reviews are skipped because their inline comments are already collected. Edits do not retrigger a reaction. Confirmed posting receipts identify the factory's own replies. Each reaction gets a discussion snapshot for context; only the listed IDs require decisions.

For read-only `review-feedback` triage, declare outcomes for the earlier serial Steps that can act on feedback. For example, with `implement` before `pr`:

```json
{
  "event": "review-feedback",
  "returnLimit": 3,
  "triage": {
    "kind": "step", "name": "classify", "prompt": "Classify each new review item.",
    "routes": {
      "code": { "target": "implement", "description": "Change code or tests" },
      "description": { "target": "pr", "description": "Edit the PR description" }
    }
  }
}
```

Feedback triage uses `complete_step` instead of `request_return`. On `done`, include one entry in `plans` per new ID with `id`, `decision`, a reviewer-facing `responsePlan` and `requests`. Each request pairs a declared `outcome` with private `instructions`. One ID can request both changes. The daemon charges one return to the earliest required Step across the batch and saves later instructions for their owners on the normal forward pass.

Use `requests: []` for a reply without changes, including a disagreement. For an explicit dismissal with no work or reply, also set `noReply: true` and explain why. Inspect `routing.feedback` in `factory show` or the dashboard's Visit history for the reason, delivery and response state. A delivered instruction is not confirmation of publication. Reply-only plans are ready for response preparation immediately; change-dependent plans await publication. Triage never posts replies or resolves threads.

The bundled `/factory-pr-respond` checks related threads and earlier decisions, fixes confident in-scope issues on the Task branch and asks Questions about uncertain choices. It records a reason for every ID, including dismissals. No Draft means no Gate. Otherwise one posting Gate covers all replies. Approve the selected replies as shown, **Send back** notes for revision or **Skip posting**. Manual `/pr-respond` is unchanged.

Any `ci-failed` reaction polls the latest PR head for completed `FAILURE` or `TIMED_OUT` checks and `FAILURE` or `ERROR` commit statuses. Each failure is identified by `SHA:GitHub node ID`. Polling drops queued failures that no longer apply, including after a review fix. The bundled `/fix-ci` diagnoses the failure, pushes a targeted fix or reruns likely transient failures once per workflow and SHA. It asks about uncertain cases and never merges.

Trusted producers can still submit `POST /reactions/<task-id>` with the daemon bearer token and JSON such as `{"event":"review-feedback","id":"comment:123"}`. Use the same feedback IDs as polling to avoid duplicates. A `ci-failed` notification no longer queues a Step directly. It requests a fresh poll without interrupting an active reaction or bypassing poll backoff. External CI must report failures in GitHub's check rollup.

The debounce defaults to zero. The example uses 60 seconds to group checks that fail close together without waiting for every check to finish. Each new ID restarts that kind's delay in seconds. Duplicates do not extend it. Ready groups run one at a time, with separate numbered Handoffs (`respond.1`, `repair.1`, `respond.2`). Arrivals during a reaction queue for a later Step. `factory show` and `factory list` expose `hold.pr`, `poll`, `hold.pending` and `hold.active`; the dashboard shows the same state.

Reactions return to the Wait after completion, including any posting Gate. Merge discards pending work. The daemon checks before dispatch, Retry and posting, and instructs trusted Sessions to verify the PR is still open before each push or post. A check cannot undo an external write already in flight.

### Pipeline inputs and items

Open **Inputs** on a Step in the Task flowchart to inspect its first message, model and contract. The first message includes the Brief, assignment, output directory and references to earlier Handoffs. Consult the adjacent transcripts only for details missing from the Handoffs. `skipHandoffs` omits both references for the named Steps. Exclusions are instructions, not filesystem restrictions.

Pipelines are flat. Give parameters in declaration order. They are required unless `required: false`; pass `""` to skip an optional positional. Only a terminal prompts for missing required values. `key` defaults to the required names. At least one key value is required. Identity is the Pipeline plus the named key values, not all inputs.

The explicit or default `key` can include at most one `pr` parameter, which must be required. That PR is the Review target. Other PR inputs provide context only. For example, with two required PRs named `change` and `dependency`, set `"key": ["change"]` to review only `change`. Without a keyed PR, kickoff skips review setup.

- `work-item`: Jira key or browse URL, GitHub issue URL or `owner/repo#N`. `defaultOwner` permits `repo#N`.
- `pr`: GitHub pull request URL. `url`: HTTP or HTTPS URL.
- `repo` and `project`: GitHub HTTPS or SSH URL, `owner/repo` or a name under `defaultOwner` (the starting repo for a Project). `string`: nonblank text.

Use `{{.name}}` for params and Pipeline `vars`, and `{{template "name" .}}` for shared top-level `snippets`. Repos are strings. A Pipeline declares a goal in `brief` and an ordered `items` list:

- `step`: `name` (unique even ignoring case), `prompt`, optional `model` and `skipHandoffs` naming earlier Steps with their exact spelling.
- `parallel`: `steps` containing two or more Steps. The supported dev review pair can declare group `routes` with a positive `returnLimit` instead of using `address-review`.
- `gate`: `name`, optional `action` of `merge`, `findings` or `submit-review`.
- `wait`: `condition` of `map-clear`, `issue-unblocked`, `merged`, `ci-passing` or `ready-to-merge`. PR conditions accept a `pr` reference. `merged` and `ready-to-merge` run reactions. Each declares an `event` (`ci-failed` or `review-feedback`), exactly one of `step`, `target` or `triage`, and optional nonnegative integer `debounce` in seconds. `target` and `triage` require a positive integer `returnLimit` on the event.

## Pull request checks

To reproduce the checks on Linux, start at the repository root with Node 24. Corepack uses the pnpm version pinned in `package.json`.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm check                                  # TypeScript
pnpm lint                                   # Lint and format
CHROME_CHANNEL=chrome TEST_CONCURRENCY=4 pnpm test  # Tests
```

**Lint and format** runs Biome on JavaScript and TypeScript files (including JSX, TSX and module variants). `pnpm lint` checks the whole repository. `pnpm lint:fix` formats files and applies safe fixes. Resolve remaining diagnostics manually and rerun the check.

CI runs `pnpm lint` and `pnpm check` across the repository. Biome errors and warnings both fail lint. Git-ignored files, `generated/` and `*.generated.*` are excluded from Biome.

To opt into pre-commit checks, run `git config --local core.hooksPath .githooks` if you don't already use a custom hooks directory. This applies to all worktrees of this clone. The hook applies and stages safe Biome fixes on staged JavaScript and TypeScript files, preserving unstaged edits. Remaining warnings or errors block the commit. It then runs `pnpm check` on the working tree, even for documentation-only commits. To opt out, run `git config --local --unset core.hooksPath`.

The checks run independently. `pnpm test` builds the UI in test mode, then runs unit, CLI, API and browser tests together in Vitest. The **Tests** job uses Google Chrome preinstalled on GitHub's Ubuntu runner and sets `TEST_CONCURRENCY=4` to run up to four files at once. Locally, omit it to use Vitest's default parallelism. Without Chrome, run `pnpm exec playwright install --with-deps chromium` and omit `CHROME_CHANNEL`.

Run `pnpm test web/questions.spec.tsx` for Question replies or `pnpm test web/gate.spec.tsx` for Posting Gate selection, approval counts, edits and Skip posting. These jsdom tests check rendered controls and outgoing requests without a daemon or browser. The Gate demos and daemon tests still check posting Session effects.

For a focused check without a build, run `pnpm exec sh test/offline vitest run web/questions.spec.tsx`. Add `// @vitest-environment jsdom` for rendered controls. Keep browser behavior such as passage positioning and multi-tab alerts in `test/*.test.ts`.

CI and `pnpm test` exclude demos. Run `pnpm test:demos` to check only `test/demos/*.test.ts` without recording media, or `pnpm demo isolation` to record a specific demo.

Run `pnpm test test/archive.spec.ts` without Chrome. `withDaemon` runs the production HTTP handler in a Node worker thread with a disposable home, simulated Suite, GitHub CLI and Copilot, and real files. The archive checks are split by behavior:

- `test/archive.spec.ts` verifies that simultaneous daemons cannot see each other's Tasks and that disposable homes are removed after success and failure. It checks clean deletion, Adopted Workspace retention, redirected symlink protection, dirty keep/delete and unexpected content. It verifies refusal IDs, rejected confirmations for active, re-queued and superseded Runs, file contents, saved Runs, list visibility and fresh Task identity.
- `test/browser-tasks.test.ts` checks confirmation on the current Run, refusal messages, when force deletion is offered, reload, cancellation, retry, keep and delete. After a real daemon restart it checks the archived Task by ID, its absence from `list` and a fresh Task at Run 1.

Run `pnpm test test/findings.spec.ts` without Chrome. It checks schema rejection and verifies that duplicate Finding IDs fail the Run after exactly two repairs recorded in the transcript. For reviews that post individual comments, it checks that clean reviews and dropping all Findings produce no Draft, batch or posting Session, and that dropping the last Finding advances to the next Step without repeating review. `web/tasks.spec.tsx` checks the visible validation error in jsdom. `test/findings.test.ts` checks refinement and separate Draft approval in the browser and posting outcomes through the daemon.
