import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import type { Run } from "../shared/index.ts";
import { dev, fixture } from "./fixture.ts";
import { defined } from "../shared/defined.ts";

export const wait = { kind: "wait", condition: "issue-unblocked" };
export const epoch = 1800000000000;

export function setup(t: TestContext) {
  const { read, home, adopt, configure, cli, setTime, request, expectDaemonDiagnostic } = fixture(t);
  const { workspace } = adopt();
  const path = (name: string) => join(home, name);
  function time(seconds: number) {
    setTime(epoch + seconds * 1000);
  }
  time(0);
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
if test "$4" = user; then echo '{"id":7}'; exit; fi
if test "$4" = repos/example/app/pulls/42; then echo '{"number":42,"base":{"repo":{"full_name":"example/app"}},"head":{"repo":{"full_name":"example/app"}}}'; exit; fi
if test "$4" = repos/example/app/pulls/12; then tail -1 "$FACTORY_HOME/response"; exit; fi
cd "$FACTORY_HOME"
if test "$5" = repos/example/app/actions/runs/81; then
  echo 'HTTP/2.0 200 OK'
  echo
  cat attempt
  exit
fi
if test "$5" = POST; then
  echo "$*" >> writes
  while test -f pending-write; do sleep 0.02; done
  if test -f reply-result; then cat reply-result; fi
  exit 0
fi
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
      `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify({ data: { repository: { issue: { blockedBy } } } })}`,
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
  return { home, workspace, cli, configure, path, time, calls, queue, reply, until, request, expectDaemonDiagnostic };
}

export function mergeWait(t: TestContext) {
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

export const gate = { kind: "gate", name: "Ship", action: "merge" };
export const head = "a".repeat(40);

export function readyWait(t: TestContext) {
  const context = mergeWait(t);
  const { configure, wait, path, request, state } = context;
  defined(wait.reactions[1]).step.prompt = "/fix-ci";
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

export function readinessFixture(path: (name: string) => string, pr: string) {
  return function readiness(
    sha = head,
    blocked = false,
    failing = blocked,
    legacy = blocked ? "PENDING" : "SUCCESS",
    testId = "test",
    jobs: { id: string; workflow: number; run: number }[] = [],
  ) {
    const pageInfo = { hasNextPage: false, endCursor: null };
    const url = `${pr}#discussion_r1`;
    const thread = { id: "1", path: "src/app.ts", isResolved: false, comments: { nodes: [{ url }] } };
    const reviewThreads = { totalCount: 2, pageInfo, nodes: [thread, { ...thread, id: "2", isResolved: true }] };
    const run = { __typename: "CheckRun", id: "build", name: "build", status: "COMPLETED", conclusion: "SKIPPED" };
    const status = { __typename: "StatusContext", id: "lint", context: "lint", state: legacy };
    for (const name of ["first", "second"]) {
      const contexts = {
        totalCount: 3 + jobs.length,
        pageInfo: name === "first" ? { hasNextPage: true, endCursor: "next" } : pageInfo,
        nodes:
          name === "first"
            ? [run]
            : [
                status,
                {
                  ...run,
                  id: testId,
                  name: "test",
                  conclusion: failing ? "FAILURE" : "NEUTRAL",
                  checkSuite: { workflowRun: { databaseId: 81, workflow: { databaseId: 7 } } },
                },
                ...jobs.map((job) => ({
                  ...run,
                  id: job.id,
                  name: job.id,
                  conclusion: "FAILURE",
                  checkSuite: { workflowRun: { databaseId: job.run, workflow: { databaseId: job.workflow } } },
                })),
              ],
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
      writeFileSync(path(name), `HTTP/2.0 200 OK\n\n${JSON.stringify({ data: { repository: { pullRequest } } })}`);
    }
  };
}
