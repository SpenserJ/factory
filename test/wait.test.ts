import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Run } from "../shared/index.ts";
import { daemonRequest, dev, fixture } from "./fixture.ts";
import { browserContext } from "./browser.ts";

const wait = { kind: "wait", condition: "issue-unblocked" };
const epoch = 1800000000000;

function setup(t: TestContext) {
  const { read, home, adopt, configure, cli, env, request } = fixture(t);
  const { workspace } = adopt();
  const path = (name: string) => join(home, name);
  function time(seconds: number) {
    writeFileSync(path("new"), String(epoch + seconds * 1000));
    renameSync(path("new"), path("now"));
  }
  time(0);
  Object.assign(env, { NODE_OPTIONS: `--import=${new URL("clock.mjs", import.meta.url)}` });
  writeFileSync(
    path("acli"),
    `#!/bin/sh
cd "$FACTORY_HOME"
echo "$*" >> calls
cat jira
test ! -f fail
`,
    { mode: 0o700 },
  );
  writeFileSync(
    path("gh"),
    `#!/bin/sh
if test "$1" = config; then echo https; exit; fi
if test "$4" = repos/example/app/pulls/42; then echo '{"number":42,"base":{"repo":{"full_name":"example/app"}},"head":{"repo":{"full_name":"example/app"}}}'; exit; fi
if test "$4" = repos/example/app/pulls/12; then tail -1 "$FACTORY_HOME/response"; exit; fi
cd "$FACTORY_HOME"
if test "$5" = graphql && test -f first; then
  case "$*" in *withThreads=false*) ;; *) exit 1 ;; esac
  case "$*" in
    *checks=next*) cat second ;;
    *) cat first ;;
  esac
  exit
fi
if test "$2" = --paginate; then
  test "$3" = --slurp || exit 1
  case "$4" in
    */issues/12/comments) file=general ;;
    */pulls/12/reviews) file=reviews ;;
    */pulls/12/comments) file=inline ;;
    *) exit 1 ;;
  esac
  if test -f "$file"; then cat "$file"; else echo '[[]]'; fi
  exit
fi
if test -f late; then
  trap '' TERM
  mv late stalled
  while test -f delay; do sleep 0.02; done
  cat stalled
  touch returned
  exit
fi
echo "$*" | tr '\\n' ' ' >> calls
echo >> calls
while test -f hold; do sleep 0.02; done
cat response
test ! -f fail
`,
    { mode: 0o700 },
  );
  function reply(...states: string[]) {
    const blockedBy = {
      totalCount: states.length,
      pageInfo: { hasNextPage: false },
      nodes: states.map((state, i) => ({
        state,
        id: String(i),
        number: i + 1,
        repository: { nameWithOwner: "example/lib" },
      })),
    };
    writeFileSync(
      path("response"),
      "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify({ data: { repository: { issue: { blockedBy } } } }),
    );
  }
  const calls = () => (existsSync(path("calls")) ? readFileSync(path("calls"), "utf8").trim().split("\n") : []);
  const queue = async (...args: string[]): Promise<Run> =>
    JSON.parse((await cli("queue", "dev", ...args, "--workspace", workspace)).stdout);
  async function until(id: string, ready: (run: Run) => boolean) {
    for (let i = 0; i < 30; i++) {
      const run: Run = await read("show", id);
      if (ready(run)) return run;
      await sleep(30);
    }
    throw Error(`Run did not settle: ${(await cli("show", id)).stdout}`);
  }
  configure({ dev: { ...dev, items: [wait, ...dev.items] } });
  writeFileSync(join(workspace, "finish"), "");
  return { home, workspace, cli, configure, path, time, calls, queue, reply, until, request };
}

function mergeWait(t: TestContext) {
  const context = setup(t);
  const { configure, path, request } = context;
  const pr = "https://github.com/example/app/pull/12";
  const wait = {
    kind: "wait",
    condition: "merged",
    pr,
    reactions: [
      { event: "review-feedback", debounce: 5, step: { kind: "step", name: "respond", prompt: "/respond {{.issue}}" } },
      { event: "ci-failed", step: { kind: "step", name: "repair", prompt: "/implement" } },
    ],
  };
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  const repo = { full_name: "example/app" };
  function state(status: string) {
    writeFileSync(
      path("response"),
      "HTTP/2.0 200 OK\n\n" +
        JSON.stringify({
          state: status === "merged" ? "closed" : status,
          merged: status === "merged",
          number: 12,
          head: { repo },
          base: { repo },
        }),
    );
  }
  state("open");
  const emit = (task: string, id: string, event = "review-feedback") =>
    request("POST", `/reactions/${task}`, { id, event });
  const readiness = readinessFixture(path, pr);
  readiness();
  return { ...context, wait, state, emit, readiness };
}

test("GitHub feedback survives restart, a posting Gate, a second round and external merge", async (t) => {
  const { cli, workspace, path, queue, until, time, state, configure, wait, request } = mergeWait(t);
  wait.reactions[0]!.step.prompt = "/factory-pr-respond";
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  const put = (name: string, data: unknown) => writeFileSync(path(name), JSON.stringify(data));
  put("general", [[{ id: 1, user: { type: "Bot" }, body: "Preview" }]]);
  put("reviews", [
    [
      { id: 2, state: "PENDING" },
      { id: 3, state: "COMMENTED", submitted_at: "2026-12-18", body: "Summary" },
      { id: 9, state: "COMMENTED", submitted_at: "2026-12-18", body: "" },
    ],
  ]);
  const root = { id: 1, pull_request_review_id: 3, body: "Fix this" };
  const reply = { id: 4, in_reply_to_id: 1, body: "More context" };
  put("inline", [[root], [reply, { id: 8, pull_request_review_id: 2 }]]);
  const { id } = await queue("app#1");
  const first = await until(id, (r) => !!r.hold?.pending?.length);
  const ids = ["comment:1", "review:3", "inline:1", "inline:4"];
  assert.deepEqual(first.hold?.pending?.[0]?.ids, ids);
  await cli("stop");
  writeFileSync(
    join(workspace, "decisions"),
    ids.map((id) => `- ${id} dismiss: Already fixed, see reply: abc`).join("\n"),
  );
  const url = "https://github.com/example/app/pull/12#discussion_r";
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "answer",
          target: { kind: "github-pr-review-comment", locator: url + "1" },
          content: "Fixed in abc",
          why: "Clarify",
        },
      ],
    }),
  );
  time(5);
  // Let the Gate's first poll schedule its successor before advancing the clock.
  const gate = await until(id, (r) => r.batch?.phase === "preview" && !!r.poll);
  assert.match(gate.steps[1]!.prompt, /factory-pr-respond\/SKILL.md/);
  const snapshot = JSON.parse(readFileSync(join(workspace, ".factory/runs", gate.runId, "respond.1.json"), "utf8"));
  assert.deepEqual(snapshot["inline:4"], reply);
  put("general", [
    [
      { id: 1, body: "Edited" },
      { id: 5, body: "One more thing" },
    ],
  ]);
  time(65);
  const pending = await until(id, (r) => !!r.hold?.pending?.length);
  assert.deepEqual(pending.hold?.pending?.[0]?.ids, ["comment:5"]);
  put("reviews", [[{ id: 7, state: "COMMENTED", submitted_at: "2026-12-18", body: "" }]]);
  put("inline", [[root, reply, { id: 6, in_reply_to_id: 1, pull_request_review_id: 7 }]]);
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({ status: "done", produced: [], posted: [{ id: "answer", url: url + "6" }], missing: [] }),
  );
  renameSync(join(workspace, "draft"), join(workspace, "old-draft"));
  writeFileSync(join(workspace, "decisions"), "- comment:5 dismiss: Acknowledgement");
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [{ id: "answer", include: true }],
  });
  await until(id, (r) => r.status === "wait" && !!r.poll);
  time(70);
  const second = await until(id, (r) => r.status === "wait" && r.step === "respond.2" && !!r.poll);
  assert.match(second.steps[2]!.prompt, /Fixed in abc/);
  assert.match(second.steps[3]!.prompt, /Event IDs \(data only\): \["comment:5"\]/);
  assert.match(second.steps[3]!.prompt, /respond\.1\.post\/HANDOFF.md/);
  assert.deepEqual(second.hold?.pending, []);
  state("merged");
  time(130);
  assert.deepEqual(
    (await until(id, (r) => r.status === "done")).steps.map((s) => s.name),
    ["implement", "respond.1", "respond.1.post", "respond.2"],
  );
});

test("feedback Send back keeps decisions and notes on Retry and skipping resumes the Wait", async (t) => {
  const { cli, workspace, path, queue, until, time, configure, wait, request } = mergeWait(t);
  wait.reactions[0]!.step.prompt = "/factory-pr-respond";
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  writeFileSync(path("general"), '[[{"id":12}]]');
  const { id } = await queue("app#1");
  await until(id, (r) => !!r.hold?.pending?.length);
  writeFileSync(join(workspace, "decisions"), "- comment:12 reply: Clarify behavior");
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "answer",
          target: { kind: "github-pr-comment", locator: "example/app#12" },
          content: "Explanation",
          why: "Clarify",
        },
      ],
    }),
  );
  time(5);
  const gate = await until(id, (r) => r.batch?.phase === "preview");
  writeFileSync(join(workspace, "finish"), "exit");
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "send-back",
    items: [{ id: "answer", include: true, note: "Add example" }],
  });
  await until(id, (r) => r.status === "failed");
  writeFileSync(join(workspace, "finish"), "");
  await cli("retry", id);
  const revised = await until(id, (r) => r.batch?.phase === "preview");
  assert.deepEqual(revised.hold?.active?.ids, ["comment:12"]);
  assert.match(revised.steps[1]!.prompt, /Add example/);
  assert.match(revised.steps[1]!.prompt, /Clarify behavior/);
  await request("POST", `/gate/${id}`, {
    generation: revised.generation,
    action: "approve",
    items: [{ id: "answer", include: false }],
  });
  const resumed = await until(id, (r) => r.status === "wait" && !!r.poll);
  assert.deepEqual(resumed.hold?.pending, []);
  assert.equal(resumed.steps.at(-1)!.sessionId, undefined);
});

const gate = { kind: "gate", name: "Ship", action: "merge" };
const head = "a".repeat(40);

function readyWait(t: TestContext) {
  const context = mergeWait(t);
  const { configure, wait, path, request, state } = context;
  wait.reactions[1]!.step.prompt = "/fix-ci";
  configure({ dev: { ...dev, items: [...dev.items, { ...wait, condition: "ready-to-merge" }, gate] } });
  state("merged");
  renameSync(path("response"), path("merged"));
  state("open");
  writeFileSync(
    path("gh"),
    `#!/bin/sh
cd "$FACTORY_HOME"
if test "$4" = repos/example/app/pulls/12; then
  tail -1 response
elif test "$2" = --paginate; then
  if test "$4" = repos/example/app/issues/12/comments && test -f general; then cat general; else echo '[[]]'; fi
elif test "$1" = pr; then
  echo "$*" >> calls
  if test -f slow; then sleep 5; fi
  if test -f reject; then echo "merge denied" >&2; exit 1; fi
  cp merged response
elif test "$5" = graphql; then
  case "$*" in
    *checks=next*) cat second ;;
    *) cat first ;;
  esac
else
  cat response
fi
`,
  );
  const approve = (run: Run) => request("POST", `/merge/${run.id}/${run.runId}/${run.generation}`);
  return { ...context, approve };
}

function readinessFixture(path: (name: string) => string, pr: string) {
  return function readiness(sha = head, blocked = false, failing = blocked, legacy = blocked ? "PENDING" : "SUCCESS") {
    const pageInfo = { hasNextPage: false, endCursor: null };
    const url = `${pr}#discussion_r1`;
    const thread = { id: "1", path: "src/app.ts", isResolved: false, comments: { nodes: [{ url }] } };
    const reviewThreads = { totalCount: 2, pageInfo, nodes: [thread, { ...thread, id: "2", isResolved: true }] };
    const run = { __typename: "CheckRun", id: "build", name: "build", status: "COMPLETED", conclusion: "SKIPPED" };
    const status = { __typename: "StatusContext", id: "lint", context: "lint", state: legacy };
    for (const name of ["first", "second"]) {
      const contexts = {
        totalCount: 3,
        pageInfo: name === "first" ? { hasNextPage: true, endCursor: "next" } : pageInfo,
        nodes:
          name === "first"
            ? [run]
            : [status, { ...run, id: "test", name: "test", conclusion: failing ? "FAILURE" : "NEUTRAL" }],
      };
      const pullRequest = {
        state: "OPEN",
        isDraft: false,
        headRefOid: sha,
        mergeStateStatus: blocked ? "BLOCKED" : "CLEAN",
        reviewDecision: blocked ? "REVIEW_REQUIRED" : "APPROVED",
        reviewThreads,
        commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { contexts } } }] },
      };
      writeFileSync(path(name), "HTTP/2.0 200 OK\n\n" + JSON.stringify({ data: { repository: { pullRequest } } }));
    }
  };
}

test("polled feedback withdraws a ready Merge Gate until the reaction completes", async (t) => {
  const { queue, until, time, path, approve, calls } = readyWait(t);
  const { id } = await queue("app#1");
  const ready = await until(id, (r) => r.status === "gate");
  writeFileSync(path("general"), '[[{"id":12}]]');
  time(60);
  await until(id, (r) => r.status === "wait" && !!r.hold?.pending?.length);
  await assert.rejects(approve(ready), /no longer pending/);
  time(65);
  await until(id, (r) => r.status === "gate" && r.step === "respond.1");
  assert.deepEqual(calls(), []);
});

test("readiness and merge action require each other, not an observation Wait", async (t) => {
  const { configure, queue, wait } = mergeWait(t);
  for (const items of [[gate], [wait, gate], [{ ...wait, condition: "ready-to-merge" }]]) {
    configure({ dev: { ...dev, items: [...dev.items, ...items] } });
    await assert.rejects(queue("app#1"), /immediately followed by a merge Gate/);
  }
});

test("readiness shows all blockers and advisory threads, resumes and merges the approved head once", async (t) => {
  const { cli, queue, until, readiness, time, calls, approve } = readyWait(t);
  readiness(head, true);
  const { id } = await queue("app#1");
  const blocked = await until(id, (r) => r.poll?.result === "blocked");
  assert.deepEqual(blocked.poll?.blockers, [
    "Merge status: BLOCKED",
    "Required approvals",
    "lint: PENDING",
    "test: FAILURE",
  ]);
  await assert.rejects(approve(blocked), /no longer pending/);
  await cli("stop");
  readiness();
  time(60);
  const ready = await until(id, (r) => r.status === "gate");
  assert.equal(ready.poll?.readiness?.threads.length, 1);
  assert.deepEqual(calls(), []);
  const page = await (await browserContext(t)).newPage();
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByRole("button", { name: "Context" }).click();
  await page.getByRole("link", { name: "src/app.ts" }).waitFor();
  await page.getByRole("button", { name: "Merge", exact: true }).click();
  const done = await until(id, (r) => r.status === "done");
  assert.equal(done.sessionId, blocked.sessionId);
  await assert.rejects(approve(ready), /no longer pending/);
  assert.deepEqual(calls(), [`pr merge https://github.com/example/app/pull/12 --squash --match-head-commit ${head}`]);
});

test("an optional failure on a clean PR holds Merge and dispatches its reaction without waiting a poll interval", async (t) => {
  const { queue, readiness, until, emit, calls, time } = readyWait(t);
  readiness(head, false, true, "ERROR");
  const { id } = await queue("app#1");
  const blocked = await until(id, (r) => r.poll?.result === "blocked");
  assert.deepEqual(blocked.poll?.blockers, ["lint: ERROR", "test: FAILURE"]);
  assert.equal(blocked.step, "repair.1");
  assert.match(blocked.steps[1]!.prompt, /fix-ci\/SKILL.md/);
  assert.ok(blocked.steps[1]!.prompt.includes(JSON.stringify([`${head}:lint`, `${head}:test`])));
  await emit(id, "check:123", "ci-failed");
  await until(id, (r) => r.poll?.result === "blocked");
  readiness();
  time(60);
  await until(id, (r) => r.status === "gate" && r.step === "repair.1");
  assert.deepEqual(calls(), []);
});

test("revalidate on approval, withdraw for reactions and recognize external merge at a restored Gate", async (t) => {
  const { cli, queue, until, readiness, time, emit, calls, approve, state } = readyWait(t);
  const { id } = await queue("app#1");
  const first = await until(id, (r) => r.status === "gate");
  readiness("b".repeat(40));
  await assert.rejects(approve(first), /Merge readiness changed/);
  const second = await until(id, (r) => r.status === "gate" && r.generation !== first.generation);
  await assert.rejects(approve(first), /no longer pending/);
  await emit(id, "feedback");
  await assert.rejects(approve(second), /no longer pending/);
  time(5);
  await until(id, (r) => r.status === "gate" && r.step === "respond.1");
  await cli("stop");
  state("merged");
  time(65);
  await until(id, (r) => r.status === "done");
  assert.deepEqual(calls(), []);
});

test("Merge returns the advanced Run and rejects repeated approval", async (t) => {
  const { home, queue, until } = readyWait(t);
  const { id } = await queue("app#1");
  const { runId, generation } = await until(id, (r) => r.status === "gate");
  const approve = () => daemonRequest(home, "POST", `/merge/${id}/${runId}/${generation}`);
  const response = await approve();
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.runId, runId);
  assert.equal(result.status, "done");
  const stale = await approve();
  assert.equal(stale.status, 409);
  assert.equal(await stale.json(), "Merge Gate no longer pending");
});

test("merge errors need human action and Retry never reuses approval", async (t) => {
  const { queue, path, until, calls, approve, cli, state } = readyWait(t);
  writeFileSync(path("reject"), "");
  const { id } = await queue("app#1");
  await assert.rejects(approve(await until(id, (r) => r.status === "gate")), /merge denied/);
  assert.match((await until(id, (r) => r.status === "failed")).error!, /merge denied/);
  await cli("retry", id);
  const again = await until(id, (r) => r.status === "gate");
  state("merged");
  await approve(again);
  await until(id, (r) => r.status === "done");
  assert.equal(calls().length, 1);
});

test("stopping the daemon during approval keeps the Merge Gate for restart", async (t) => {
  const { queue, path, until, calls, approve, cli } = readyWait(t);
  writeFileSync(path("slow"), "");
  const { id } = await queue("app#1");
  const pending = approve(await until(id, (r) => r.status === "gate")).catch(() => {});
  await until(id, () => calls().length === 1);
  await cli("stop");
  await pending;
  rmSync(path("slow"));
  const restored = await until(id, (r) => r.status === "gate");
  assert.equal(restored.error, undefined);
  await approve(restored);
  await until(id, (r) => r.status === "done");
  assert.equal(calls().length, 2);
});

test("a CI notification repolls a ready Merge Gate without withdrawing it", async (t) => {
  const { queue, until, emit, readiness } = readyWait(t);
  const { id } = await queue("app#1");
  const ready = await until(id, (r) => r.status === "gate");
  await emit(id, "check:1", "ci-failed");
  const kept = await until(id, () => true);
  assert.equal(kept.status, "gate");
  assert.equal(kept.generation, ready.generation);
  readiness(head, false, true);
  await emit(id, "check:2", "ci-failed");
  const repair = await until(id, (r) => r.step === "repair.1");
  assert.ok(repair.steps[1]!.prompt.includes(`${head}:test`));
});

test("merge Wait debounces across restart, serializes arrivals and keeps numbered Handoffs", async (t) => {
  const { cli, workspace, queue, until, time, emit, state, configure, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  const before = await until(id, (r) => r.poll?.result === "open");
  assert.equal(before.hold?.pr, "example/app#12");
  await emit(id, "one");
  time(3);
  await emit(id, "two");
  await cli("stop");
  configure({ dev });
  time(6);
  const resumed = await until(id, (r) => r.status === "wait");
  assert.deepEqual(resumed.hold?.pending, [{ event: "review-feedback", ids: ["one", "two"], due: epoch + 8000 }]);
  await emit(id, "one");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  time(8);
  const active = await until(id, (r) => r.status === "running" && r.step === "respond.1");
  assert.deepEqual(active.hold?.active?.ids, ["one", "two"]);
  readiness(head, false, true);
  await Promise.all([emit(id, "three"), emit(id, "four"), emit(id, "build", "ci-failed")]);
  time(14);
  const busy = await until(id, (r) => r.hold?.pending?.[0]?.ids.length === 2);
  assert.equal(busy.steps.length, 2);
  writeFileSync(join(workspace, "finish"), "");
  const after = await until(id, (r) => r.status === "wait" && r.steps.length === 4 && !!r.poll);
  assert.equal(after.steps[0]!.sessionId, before.sessionId);
  assert.deepEqual(after.steps.map((s) => s.name).sort(), ["implement", "repair.1", "respond.1", "respond.2"]);
  for (const step of after.steps) assert.ok(existsSync(join(workspace, step.folder, step.name, "HANDOFF.md")));
  await cli("stop");
  await until(id, (r) => r.status === "wait");
  await emit(id, "three");
  assert.deepEqual((await until(id, (r) => !!r.hold)).hold?.pending, []);
  await emit(id, "late");
  state("merged");
  time(19);
  assert.equal((await until(id, (r) => r.status === "done")).steps.length, 4);
  await assert.rejects(emit(id, "too-late"), /No matching/);
});

test("a review push invalidates queued CI before dispatch, even after restart", async (t) => {
  const { wait, configure, queue, until, time, readiness, path, workspace, cli, emit } = mergeWait(t);
  wait.reactions[1]!.debounce = 10;
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  writeFileSync(path("general"), '[[{"id":9}]]');
  readiness(head, false, true);
  const { id } = await queue("app#1");
  await until(id, (r) => r.hold?.pending?.length === 2);
  await cli("stop");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  time(5);
  await until(id, (r) => r.step === "respond.1" && r.status === "running");
  readiness("b".repeat(40));
  time(11);
  writeFileSync(join(workspace, "finish"), "");
  const resumed = await until(id, (r) => r.status === "wait" && r.poll?.result === "open" && !r.hold?.pending?.length);
  assert.equal(resumed.steps.length, 2);
  time(12);
  await emit(id, "old", "ci-failed");
  const idle = await until(id, (r) => r.poll?.nextCheck === epoch + 72000);
  assert.equal(idle.steps.length, 2);
  assert.deepEqual(idle.hold?.pending, []);
});

test("CI rechecks the head after Session startup and handles a new failure separately", async (t) => {
  const { queue, workspace, until, readiness, time } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(join(workspace, "hold-next"), "");
  readiness(head, false, true);
  time(60);
  await until(id, () => existsSync(join(workspace, "starting-next")));
  const next = "b".repeat(40);
  readiness(next, false, true);
  renameSync(join(workspace, "hold-next"), join(workspace, "release"));
  const resumed = await until(id, (r) => r.status === "wait" && r.step === "repair.2" && !!r.poll);
  assert.equal(resumed.steps[1]!.status, "cancelled");
  assert.ok(!existsSync(join(workspace, resumed.steps[1]!.folder, "repair.1", "HANDOFF.md.received")));
  assert.ok(resumed.steps[2]!.prompt.includes(`${next}:test`));
});

for (const result of ["unknown", "error"] as const) {
  test(`CI startup returns to the Wait on ${result} and retries a still-current failure`, async (t) => {
    const { queue, workspace, path, until, readiness, time, emit } = mergeWait(t);
    const { id } = await queue("app#1");
    await until(id, (r) => r.poll?.result === "open");
    writeFileSync(join(workspace, "hold-next"), "");
    readiness(head, false, true);
    time(60);
    await until(id, () => existsSync(join(workspace, "starting-next")));
    await emit(id, "one");
    const first = readFileSync(path("first"), "utf8");
    writeFileSync(path("first"), result === "unknown" ? first.replace(head, "b".repeat(40)) : "HTTP/2 503\n\n{}");
    renameSync(join(workspace, "hold-next"), join(workspace, "release"));
    const deferred = await until(id, (r) => r.status === "wait" && r.poll?.result === result);
    assert.equal(deferred.steps[1]!.status, "cancelled");
    assert.deepEqual(
      deferred.hold?.pending?.map((p) => p.ids),
      [[`${head}:test`], ["one"]],
    );
    assert.ok(!existsSync(join(workspace, deferred.steps[1]!.folder, "repair.1", "HANDOFF.md.received")));
    readiness(head, false, true);
    time(result === "unknown" ? 120 : 180);
    const resumed = await until(id, (r) => r.status === "wait" && r.steps.length === 4 && !!r.poll);
    assert.equal(resumed.steps[2]!.name, "repair.2");
    assert.equal(resumed.steps[2]!.status, "done");
    assert.equal(resumed.steps[3]!.name, "respond.1");
  });
}

test("closed PR needs intervention and Retry advances only after confirmed merge", async (t) => {
  const { configure, queue, wait, state, until, cli } = mergeWait(t);
  configure({ dev: { ...dev, items: [...dev.items, wait, { kind: "step", name: "next", prompt: "/next" }] } });
  state("closed");
  const { id } = await queue("app#1");
  const failed = await until(id, (r) => r.status === "failed");
  assert.match(failed.error!, /closed/);
  state("merged");
  await cli("retry", id);
  const done = await until(id, (r) => r.status === "done");
  assert.equal(done.steps[0]!.sessionId, failed.steps[0]!.sessionId);
  assert.equal(done.steps[1]!.status, "done");
});

test("the verified Task PR is watched by default and a missing PR never passes", async (t) => {
  const { cli, configure, workspace, path, queue, until, time, state } = mergeWait(t);
  const wait = { kind: "wait", condition: "merged" };
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  const missing = await queue("app#1");
  assert.match((await until(missing.id, (r) => r.status === "failed")).error!, /No recorded Task PR/);
  configure({ dev: { ...dev, items: [{ kind: "step", name: "pr", prompt: "/pr Open the PR." }, wait] } });
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  const { id } = await queue("app#2");
  const url = "https://github.com/example/app/pull/12";
  writeFileSync(join(workspace, "report"), JSON.stringify({ status: "done", produced: [url], prUrl: url }));
  writeFileSync(
    path("gh"),
    `#!/bin/sh
if test "$4" = repos/example/app/pulls/12; then
  echo '{"number":12,"state":"open","merged":false,"head":{"repo":{"full_name":"example/app"},"ref":"factory/${id}"},"base":{"repo":{"full_name":"example/app"}}}'
  exit
fi
test "$5" = repos/example/app/pulls/12 || exit 1
cat "$FACTORY_HOME/response"
test ! -f "$FACTORY_HOME/fail"
`,
  );
  writeFileSync(join(workspace, "finish"), "");
  assert.equal((await until(id, (r) => r.poll?.result === "open")).hold?.pr, "example/app#12");
  writeFileSync(path("response"), "HTTP/2.0 404 Not Found\n\n{}");
  writeFileSync(path("fail"), "");
  time(60);
  assert.match((await until(id, (r) => r.status === "failed")).error!, /missing/);
  renameSync(path("fail"), path("ok"));
  state("merged");
  await cli("retry", id);
  assert.equal((await until(id, (r) => r.status === "done")).steps.length, 1);
});

test("Retry after an interrupted reaction preserves queued work and rechecks the PR", async (t) => {
  const { workspace, queue, cli, until, emit, state, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  await until(id, (r) => r.step === "repair.1" && !!r.sessionId);
  await emit(id, "next");
  await cli("stop");
  const interrupted = await until(id, (r) => r.status === "failed");
  assert.deepEqual(interrupted.hold?.pending?.[0]?.ids, ["next"]);
  state("merged");
  await cli("retry", id);
  const done = await until(id, (r) => r.status === "done");
  assert.equal(done.steps.length, 2);
  assert.equal(done.steps[1]!.status, "cancelled");
});

test("a merge before Gate approval prevents posting", async (t) => {
  const { workspace, queue, until, emit, state, request, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "reply",
          target: { kind: "github-pr-comment", locator: "example/app#12" },
          content: "Fixed",
          why: "Feedback",
        },
      ],
    }),
  );
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  const gate = await until(id, (r) => r.batch?.phase === "preview");
  state("merged");
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [{ id: "reply", include: true }],
  });
  const done = await until(id, (r) => r.status === "done");
  assert.deepEqual(
    done.steps.map((s) => s.name),
    ["implement", "repair.1"],
  );
  assert.equal(done.batch, undefined);
});

test("a merge while a reaction Session starts suppresses its prompt", async (t) => {
  const { workspace, queue, until, emit, state, configure, wait, readiness } = mergeWait(t);
  configure({ dev: { ...dev, items: [...dev.items, wait, { kind: "step", name: "next", prompt: "/next" }] } });
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(join(workspace, "hold-next"), "");
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  await until(id, () => existsSync(join(workspace, "starting-next")));
  state("merged");
  renameSync(join(workspace, "hold-next"), join(workspace, "release"));
  const done = await until(id, (r) => r.status === "done");
  assert.equal(done.steps[1]!.status, "cancelled");
  assert.ok(!existsSync(join(workspace, done.steps[1]!.folder, "repair.1", "HANDOFF.md.received")));
  assert.equal(done.steps[2]!.status, "done");
  assert.doesNotMatch(done.steps[2]!.prompt, /repair\.1|Previous attempt failed/);
});

test("approved reaction posts return to the same Wait and preserve feedback received at the Gate", async (t) => {
  const { workspace, queue, until, emit, request, time, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "reply",
          target: { kind: "github-pr-comment", locator: "example/app#12" },
          content: "Fixed",
          why: "Feedback",
        },
      ],
    }),
  );
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  const gate = await until(id, (r) => r.batch?.phase === "preview");
  await emit(id, "follow-up");
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({
      status: "done",
      produced: [],
      posted: [{ id: "reply", url: "https://github.com/example/app/pull/12#issuecomment-1" }],
      missing: [],
    }),
  );
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [{ id: "reply", include: true }],
  });
  const resumed = await until(id, (r) => r.status === "wait" && r.step === "repair.1.post");
  assert.equal(resumed.hold?.active, undefined);
  assert.deepEqual(resumed.hold?.pending?.[0]?.ids, ["follow-up"]);
  time(5);
  const after = await until(id, (r) => r.status === "wait" && r.step === "respond.1");
  assert.match(after.steps.at(-1)!.prompt, /repair\.1\.post\/HANDOFF\.md/);
});

test("only confirmed native closure starts the waiting Run, never a paused request", async (t) => {
  const { workspace, cli, calls, time, queue, reply, until, path } = setup(t);
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#2")).stdout);
  reply("CLOSED", "OPEN");
  const { id } = await queue("app#1");
  const blocked = await until(id, (run) => run.poll?.result === "blocked");
  assert.equal(blocked.poll?.nextCheck, epoch + 60000);
  assert.deepEqual(blocked.poll?.blockers, ["example/lib#2"]);
  assert.match(calls()[0]!, /blockedBy.*owner=example.*repo=app.*number=1/);
  reply("UNKNOWN");
  time(60);
  assert.equal((await until(id, (run) => run.poll?.result === "unknown")).poll?.blockers, undefined);
  writeFileSync(path("fail"), "");
  writeFileSync(path("response"), "HTTP/2.0 429 Too Many Requests\r\nRetry-After: 300\r\n\r\n{}");
  time(120);
  const error = await until(id, (run) => run.poll?.result === "error");
  assert.equal(error.poll?.nextCheck, epoch + 420000);
  writeFileSync(path("response"), "HTTP/2.0 503 Unavailable\r\n\r\n{}");
  time(420);
  const retry = await until(id, (run) => run.poll?.failures === 2);
  assert.equal(retry.poll?.nextCheck, epoch + 660000);
  await cli("stop");
  renameSync(path("fail"), path("ok"));
  reply("CLOSED", "CLOSED");
  time(659);
  assert.equal((await until(id, (run) => run.status === "wait")).sessionId, "");
  assert.equal(calls().length, 4);
  assert.ok(!existsSync(join(workspace, ".factory/runs", id, "steps/implement")));
  time(660);
  await until(id, (run) => run.status === "done");
  time(900);
  const list = JSON.parse((await cli("list")).stdout);
  assert.equal(list.length, 2);
  assert.equal(list[1].id, paused.id);
  assert.equal(list[1].status, undefined);
  assert.equal(calls().length, 5);
});

test("restart preserves the Review target, Step cursor, override and following barriers", async (t) => {
  const { workspace, cli, configure, calls, time, queue, reply, until } = setup(t);
  const cwd = join(workspace, "example/app");
  execFileSync("git", ["config", `url.${cwd}.insteadOf`, "https://github.com/example/app.git"], { cwd });
  execFileSync("git", ["update-ref", "refs/pull/42/head", "HEAD"], { cwd });
  configure({
    dev: {
      ...dev,
      params: { issue: dev.params.issue, change: { type: "pr" } },
      key: ["change"],
      items: [
        ...dev.items,
        { ...wait, intervalSeconds: 7 },
        { kind: "step", name: "review", prompt: "/review" },
        wait,
        { kind: "gate", name: "trust" },
        { kind: "step", name: "post", prompt: "/post" },
      ],
    },
  });
  reply("OPEN");
  const { id } = await queue("app#1", "https://github.com/example/app/pull/42");
  const before = await until(id, (run) => run.poll?.result === "blocked");
  assert.equal(before.poll?.nextCheck, epoch + 7000);
  await cli("stop");
  configure({ dev });
  reply();
  time(7);
  const after = await until(id, (run) => run.status === "gate");
  assert.equal(after.reviewTarget, "example/app#42");
  assert.equal(after.runId, before.runId);
  assert.equal(after.steps![0]!.sessionId, before.sessionId);
  assert.deepEqual(
    after.steps!.map((s) => s.status),
    ["done", "done", "pending"],
  );
  assert.equal(after.steps![1]!.attempts.length, 0);
  assert.equal(calls().length, 3);
});

test("Check now replaces a stalled poll and bypass lasts for one visit only", async (t) => {
  const { configure, workspace, path, time, queue, reply, until, request } = setup(t);
  configure({ dev: { ...dev, items: [...dev.items, wait, { kind: "step", name: "review", prompt: "/review" }] } });
  writeFileSync(join(workspace, "block-review"), "");
  writeFileSync(path("delay"), "");
  t.after(() => rmSync(path("delay"), { force: true }));
  reply();
  renameSync(path("response"), path("late"));
  reply("OPEN");
  const { id } = await queue("app#1");
  const first = await until(id, (r) => r.status === "wait" && existsSync(path("stalled")));
  const recover = (run: Run, action: object) =>
    request("POST", `/recover/${id}`, { runId: run.runId, updatedAt: run.updatedAt, ...action });
  await recover(first, { action: "check" });
  const waiting = await until(id, (r) => r.poll?.result === "blocked");
  rmSync(path("delay"));
  await t.waitFor(() => assert.ok(existsSync(path("returned"))));
  time(60);
  const refreshed = await until(id, (r) => r.poll?.nextCheck === epoch + 120000);
  assert.equal(refreshed.status, "wait");
  assert.equal(refreshed.updatedAt, waiting.updatedAt);
  const move = { action: "move", destination: "review", mode: "fresh", note: "manual check", bypass: true };
  await assert.rejects(recover(waiting, { ...move, bypass: false }), /Confirm Wait/);
  await assert.rejects(recover(waiting, { ...move, note: " " }), /Confirm Wait/);
  await recover(waiting, move);
  const blocked = await until(id, (r) => r.status === "blocked");
  assert.match(blocked.steps[1]!.prompt, /condition NOT verified.*manual check/);
  await recover(blocked, { ...move, destination: "implement", note: "", bypass: false });
  const back = await until(id, (r) => r.poll?.result === "blocked");
  assert.equal(back.steps[1]?.status, "pending");
  assert.equal(back.hold?.bypassReason, undefined);
  assert.equal(back.status, "wait");
});

test("restarting the current Reaction keeps its event and returns to the same Wait", async (t) => {
  const { queue, until, emit, time, request, workspace } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  rmSync(join(workspace, "finish"));
  await emit(id, "comment:10");
  time(6);
  const active = await until(id, (r) => !!r.hold?.active && !!r.sessionId);
  await request("POST", `/recover/${id}`, {
    action: "move",
    runId: active.runId,
    updatedAt: active.updatedAt,
    destination: active.step,
    mode: "fresh",
    note: "try again",
    bypass: false,
  });
  const next = await until(id, (r) => !!r.sessionId && r.sessionId !== active.sessionId);
  assert.deepEqual(next.hold?.active, active.hold?.active);
  assert.equal(next.steps.length, active.steps.length);
  writeFileSync(join(workspace, "finish"), "");
  const returned = await until(id, (r) => r.status === "wait" && r.poll?.result === "open");
  assert.equal(returned.hold?.active, undefined);
  assert.equal(returned.hold?.seen?.length, 1);
  assert.equal(returned.steps.at(-1)?.attempts.length, 1);
});

test("in-flight checks do not overlap or advance a cancelled Run", async (t) => {
  const { cli, path, time, calls, queue, reply, until } = setup(t);
  writeFileSync(path("hold"), "");
  reply();
  const { id } = await queue("app#1");
  await until(id, () => calls().length === 1);
  time(600);
  await cli("cancel", id);
  renameSync(path("hold"), path("release"));
  assert.equal((await until(id, (run) => run.status === "cancelled")).sessionId, "");
  assert.equal(calls().length, 1);
});

test("partial reads cannot clear a terminal Wait and rate resets survive restart", async (t) => {
  const { configure, cli, path, time, queue, reply, until, calls } = setup(t);
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  const blockedBy = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [] };
  writeFileSync(
    path("response"),
    "HTTP/2.0 200 OK\n\n" + JSON.stringify({ data: { repository: { issue: { blockedBy } } } }),
  );
  const { id } = await queue("app#1");
  const before = await until(id, (run) => run.poll?.result === "unknown");
  writeFileSync(
    path("response"),
    `HTTP/2.0 403 Forbidden\nX-RateLimit-Remaining: 0\nX-RateLimit-Reset: ${epoch / 1000 + 600}\n\n{}`,
  );
  time(60);
  const limited = await until(id, (run) => run.poll?.result === "error");
  assert.equal(limited.poll?.nextCheck, epoch + 600000);
  await cli("stop");
  reply();
  time(601);
  const done = await until(id, (run) => run.status === "done");
  assert.equal(done.sessionId, before.sessionId);
  assert.equal(done.handoff, before.steps![0]!.handoff);
  assert.equal(calls().length, 3);
});

test("validate the interval and poll the selected required Jira work-item", async (t) => {
  const { configure, queue, calls, until, path } = setup(t);
  for (const intervalSeconds of [0, -1, 1.5]) {
    configure({ dev: { ...dev, items: [{ ...wait, intervalSeconds }, ...dev.items] } });
    await assert.rejects(queue("app#1"), /intervalSeconds/);
  }
  const params = { ...dev.params, target: { type: "work-item" } };
  configure({ dev: { ...dev, params, items: [wait, ...dev.items] } });
  await assert.rejects(queue("app#1", "", "ABC-1"), /required work-item/);
  configure({ dev: { ...dev, params, items: [{ ...wait, issue: "target" }, ...dev.items] } });
  writeFileSync(path("jira"), JSON.stringify({ key: "ABC-1", fields: { issuelinks: [] } }));
  const { id } = await queue("app#1", "", "ABC-1");
  await until(id, (run) => run.status === "done");
  assert.deepEqual(calls(), ["jira workitem view ABC-1 --json --fields issuelinks"]);
});

test("Jira resumes only after every blocker is Done and leaves paused requests alone", async (t) => {
  const { cli, queue, calls, until, path, time, workspace } = setup(t);
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "ABC-2")).stdout);
  const type = { inward: "is blocked by", outward: "blocks" };
  const blocker = (key?: string, issue = "ABC-3") => ({
    type,
    inwardIssue: { key: issue, fields: { status: { name: "Closed", statusCategory: { key } } } },
  });
  function reply(issuelinks?: object[]) {
    writeFileSync(path("jira"), JSON.stringify({ key: "ABC-1", fields: { issuelinks } }));
  }
  reply([blocker("done", "ABC-4"), blocker("indeterminate"), blocker("new", "ABC-5")]);
  const { id, runId } = await queue("ABC-1");
  const held = await until(id, (run) => run.poll?.result === "blocked");
  assert.equal(held.hold?.issue, "ABC-1");
  assert.deepEqual(held.poll?.blockers, ["ABC-3", "ABC-5"]);
  assert.equal(held.sessionId, "");
  reply([blocker()]);
  time(60);
  await until(id, (run) => run.poll?.result === "unknown");
  reply();
  time(120);
  await until(id, (run) => run.poll?.result === "unknown" && run.poll.nextCheck === epoch + 180000);
  writeFileSync(path("fail"), "");
  reply([]);
  time(180);
  await until(id, (run) => run.poll?.result === "error");
  await cli("stop");
  renameSync(path("fail"), path("ok"));
  reply([blocker("done"), { type, outwardIssue: {} }, { type: { inward: "relates to" }, inwardIssue: {} }]);
  time(299);
  assert.equal((await until(id, (run) => run.status === "wait")).sessionId, "");
  assert.ok(!existsSync(join(workspace, ".factory/runs", runId, "steps/implement")));
  assert.equal(calls().length, 4);
  time(300);
  const done = await until(id, (run) => run.status === "done");
  assert.equal(done.runId, runId);
  assert.match(done.steps![0]!.handoff!, /No changes needed/);
  const list = JSON.parse((await cli("list")).stdout);
  assert.equal(list.length, 2);
  assert.equal(list[1].id, paused.id);
  assert.equal(list[1].status, undefined);
  assert.equal(calls().length, 5);
});

test("a changed Wait PR blocks resume after restart until fresh verification succeeds", async (t) => {
  const { cli, configure, path, time, queue, reply, until } = setup(t);
  const merged = { kind: "wait", condition: "merged", pr: "https://github.com/example/app/pull/42" };
  configure({ dev: { ...dev, items: [wait, ...dev.items, merged] } });
  reply("OPEN");
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "blocked");
  await cli("stop");
  configure({ dev });
  const gh = readFileSync(path("gh"), "utf8");
  writeFileSync(path("gh"), gh.replace('"number":42', '"number":43'));
  reply();
  time(60);
  const held = await until(id, (r) => r.poll?.result === "error");
  assert.match(held.poll!.error!, /example\/app#42.*wrong PR number/);
  assert.equal(held.sessionId, "");
  assert.equal(held.poll?.nextCheck, epoch + 180000);
  writeFileSync(path("gh"), gh);
  time(180);
  await until(id, (r) => r.steps[0]?.status === "done");
});

test("a failed resume backs off and retries until the Run can start", async (t) => {
  const { workspace, time, queue, reply, until } = setup(t);
  reply("OPEN");
  const { id } = await queue("app#1");
  await until(id, (run) => run.poll?.result === "blocked");
  renameSync(workspace, `${workspace}.moved`);
  reply();
  time(60);
  const first = await until(id, (run) => run.poll?.result === "error");
  assert.match(first.poll!.error!, /Cannot resume/);
  assert.equal(first.poll?.nextCheck, epoch + 180000);
  time(180);
  assert.equal((await until(id, (run) => run.poll?.failures === 2)).poll?.nextCheck, epoch + 420000);
  renameSync(`${workspace}.moved`, workspace);
  time(420);
  await until(id, (run) => run.status === "done");
});
